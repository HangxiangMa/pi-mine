/**
 * subagent-model-router — pi port of claude/subagent-model-router.py, plus
 * availability-aware, weighted model routing across QGenie + Breeze.
 *
 * Three jobs, all on the `tool_call` hook (pi's PreToolUse analog, mutate
 * event.input in place; fail-open):
 *
 *  1. TIER CLASSIFICATION — when a `subagent_routed` call names no agent, classify the
 *     task text and inject a tier AGENT (role: system prompt + tools). (The tool is named
 *     `subagent_routed`, not `subagent`, to coexist with nicobailon's pi-subagents package,
 *     whose own generic `subagent` tool is left unrouted.) Classification is by SCOPE —
 *     breadth, named targets, mutation, whether the output is mechanically checkable —
 *     not by phrase match; see the signal block below.
 *  2. AVAILABILITY ROUTING — pick the MODEL for that AGENT from its own ranked
 *     candidate list (capability floor + price ascending, from aicp), skipping any
 *     model in cooldown, and inject it as `input.model` (the vendored subagent tool
 *     honors a per-invocation `model` over the agent's frontmatter). Candidates span
 *     both gateways / upstreams (azure/vertex/anthropic/bedrock) so a quota-throttled
 *     upstream falls through to a healthy one. No candidate list names a 1M-context
 *     model: this router never widens the window on its own. A 1M model is used ONLY
 *     when a caller sets `model` explicitly; explicit models still participate in
 *     cooldown routing unless `forceModel` is true.
 *  3. RETURN CONTRACT — append the anchors/coverage/confidence/length constraints to a
 *     dispatch this router assigned, so its conclusion is checkable instead of being
 *     re-derived by the parent. Skipped when the caller already demanded a shape.
 *
 * Cooldown is REACTIVE: the subagent tool writes a model into
 * <agentDir>/router-health.json when it hits a quota/429/rate-limit error; this
 * router reads that file and avoids cooling-down models. The failing dispatch
 * returns an error to the main model, whose natural retry then re-routes here
 * around the cooled-down model.
 *
 * Explicit caller-set agents are always respected. An explicit Claude model other than
 * Opus or a 1M id is routed as if absent (see routableClaudeModel); other explicit
 * models are budgeted and rerouted around cooldown. `forceModel` keeps any model. Ranking weights are from
 * aicp.qualcomm.com/models (intelligence index II + price multiplier vs GPT-6 Astra);
 * the cheap tier uses QGenie Claude Haiku 5.5 as its primary model.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { contextBudgetForModel, type ContextBudget } from "./context-budget.ts";
import { HANDOFF_CONTRACT } from "./subagent/packet.ts";
import { activeTakeoverForCwd, isTaskPathAllowed } from "./subagent/task-state.ts";
import { finalizeGroup, upsertTask } from "./task-dock.ts";
import {
	cooldownText,
	coolingModels,
	type CooldownEntry,
	type CooldownMap,
} from "./subagent/router-health.ts";

export interface RoutedCallItem {
	agent: string;
	model?: string;
	contextBudget?: ContextBudget;
	routerFallbackFromModel?: string;
	routeEvidence?: RouteEvidence;
	task: string;
}

const routedCalls = new Map<string, RoutedCallItem[]>();

/** Route metadata used by subagent_routed's call renderer before execution starts. */
export function getRoutedCallItems(toolCallId: string): RoutedCallItem[] | undefined {
	return routedCalls.get(toolCallId);
}

// ---- tier classification (mirror of the claude classifier) ----------------
// Signals, not phrase matches. The keyword ladder this replaces misfired in both
// directions for one reason: a word is not an operation. `dependenc`/`complex` priced
// a one-file lookup as architecture work, while `words <= 40` alone demoted ANY short
// brief to the cheap tier — so "why does quota_read return None" (6 words, pure
// judgment) drew a cheap-tier model. See claude/subagent-model-router.py for the full
// rationale and the measurement behind each bound.
//
// This file and claude/subagent-model-router.py must stay in step: same regexes, same
// thresholds, same rung order. An unexplained difference is a bug in one of them. The
// four deliberate divergences all come from ONE asymmetry — the Claude hook injects a
// model ALIAS, which sets only a price, while this router injects an AGENT NAME, which
// also sets the TOOLSET, so handing a write-needing dispatch a read-only agent is a
// functional failure here and a rounding error there. They are marked "pi-only
// divergence" at rungs 7b, 9 and 10 of routeTask() below, and listed together under "WHERE THIS ROUTER
// AND pi's DELIBERATELY DIVERGE" in the Python file. The fourth: this router computes
// no `contract` / `raw_words` / `*_hits` signal, because it has no decision log to
// calibrate from and nothing else reads them.
const BREADTH =
	/\b(all|every|each|across|entire|whole|throughout|everywhere|exhaustive|complete(ly)?|both|repo[- ]?wide|codebase)\b/i;
// `each` is breadth, but "for each" is NOT: "for each finding give a severity" states
// how the ANSWER is shaped, one row per item, and says nothing about how much code is
// in scope. It is stripped by CONTRACT_PHRASE before this runs, so this regex is left
// alone; "for each OF the modules" is exempted from that strip, since there the phrase
// really does enumerate a set. Same bug class as `contract` in DEPTH: a shape demand
// read as scope, always in the expensive direction.
const DEPTH =
	/\b(why|how|explain|root[- ]?cause|rationale|trace|invariant|because|reason\s+about|implication)\b/i;
// Changes code or document text. Base and -ing forms only: the -ed and -s forms name a fact
// about the subject on a research brief ("fixed header fields", "the page was updated"),
// not an order to change it. The -ing forms stay because wording edits are written as
// gerunds ("Removing the parentheses"). `write` is base-only ("writing rules" is a noun).
const MUTATE =
	/\b(?:edit(?:ing)?|write|add(?:ing)?|remov(?:e|ing)|delet(?:e|ing)|chang(?:e|ing)|implement(?:ing)?|fix(?:ing)?|patch(?:ing)?|refactor(?:ing)?|renam(?:e|ing)|port(?:ing)?|rewrit(?:e|ing)|migrat\w+|mov(?:e|ing)|shorten(?:ing)?|tighten(?:ing)?|reword(?:ing)?|updat(?:e|ing)|replac(?:e|ing)|modif(?:y|ying)|alter(?:ing)?|insert(?:ing)?|trim(?:ming)?|(?:re)?draw(?:ing)?)\b/i;
// ...and the briefs that say the opposite. A read-only brief spends most of its words
// on mutation verbs precisely BECAUSE it is forbidding them, so matching MUTATE
// without reading the negation inverts the signal on exactly the dispatches that were
// clearest about their scope. Measured on five real dispatches that each said "Do not
// edit any host file and do not fix anything — report only": all five were classified
// `mutate: true`, met `mutate && targets >= 3`, and priced a read-only investigation
// at the refactor tier. On pi the consequence is worse than a price: `mutate` is what
// steers a dispatch onto `coder`/`deep-coder`, which carry edit+write, so a brief
// that forbids editing was being handed the tools to edit.
//
// HOW the negation is read matters, and a global veto was the wrong mechanism — it
// failed in the other direction on briefs that merely fence off a thing they must not
// break. `there is no need to change the API, just add the flag to ccx.sh, ccx.ps1 and
// install.sh` and `the credential path must never change; add do_link support to
// install.sh, ccx.sh and common.sh` both read as read-only, and rung 5 then handed a
// THREE-FILE EDIT to `investigator` (then `reviewer`), which has no edit tool. So signals() CUTS the
// read-only clauses out and looks for a mutation verb in what is left: a brief that
// only forbids keeps nothing to match, a brief that forbids one thing and asks for
// another keeps the ask. Branch-by-branch reasoning (bare `no` is not a negator; one
// stemmed verb list for every branch; the "I apply" branch swallows its object) lives
// in the Python READ_ONLY comment.
const RO_VERB = String.raw`(?:edit\w*|writ\w+|modif\w+|chang\w+|alter\w*|fix\w*|patch\w*|touch\w*|mutat\w+|creat\w+|delet\w+|remov\w+|rewrit\w+|refactor\w*|appl\w+|shorten\w*|tighten\w*|reword\w*|updat\w*|replac\w*|renam\w*|insert\w*|implement\w*|mov(?:e|es|ed|ing)\b)`;
const RO_NEG = String.raw`(?:do\s*n[o']?t|does\s+not|did\s+not|must\s+not|should\s+not|shall\s+not|will\s+not|won'?t|cannot|can\s*not|may\s+not|never|avoid|refrain\s+from|without)`;
const RO_SRC =
	// The gap takes a comma list as well as plain words: "do not send, reply, move or flag".
		String.raw`\b${RO_NEG}\s+(?:[\w,]+\s+){0,2}${RO_VERB}\b` +
	String.raw`|\bno\s+(?:more\s+|further\s+|new\s+)?${RO_VERB}\b` +
	String.raw`|\bnothing\s+(?:\w+\s+){0,3}${RO_VERB}\b` +
	String.raw`|\b(?:report|observation|analysis|investigation|inspection|audit|review|diagnos\w+|read)\s+(?:\w+\s+){0,2}only\b` +
	String.raw`|\bread[-\s]?only\b|\bnon[-\s]?(?:destructive|mutating|invasive|modifying)\b` +
	String.raw`|\bhands\s+off\b|\bleave\s+(?:\w+\s+){0,3}alone\b` +
	String.raw`|\bI(?:\s+will|\s+shall|'ll)?\s+apply\b(?:\s+(?:the|any|all)\b)?(?:\s+${RO_VERB})?`;
const READ_ONLY = new RegExp(RO_SRC, "i");
// Global twin of the same source, used ONLY with .replace() to cut the forbidding
// clauses out. Never call .test() on this one: a global regex carries lastIndex.
const READ_ONLY_ALL = new RegExp(RO_SRC, "gi");

// The output is checkable WITHOUT judgment — this is what makes a cheap tier safe.
const VERIFIABLE =
	/\b(grep|locate|list|enumerate|count|inventory|dedupe|collate|tally|glob|collect|find|search|look\s+up|where|which|what\s+calls|file\s+names?)\b/i;
// Mechanical edit vocabulary: bounded no matter how many files it spans. Keeps a
// broad-but-mechanical sweep out of the heavy tier; never earns a demotion alone.
const TRIVIAL =
	/\b(typo|whitespace|re-?indent|reformat|formatting|comment|one[- ]?line|single[- ]?line|small\s+(edit|fix|change|tweak)|tweak|bump|lint)\b/i;
// A word inside a file name is not a request for review: `v5-review.md`, `review-android`
// and `review.md` name a document (see FILE_SAFE_L/FILE_SAFE_R).
const REVIEW =
	/(?<![\w./-])(review|audit|critique|code[- ]?review|correctness|vulnerab\w+)(?![/\w-]|\.\w)/i;
// A remote service is named: the answer comes back from an MCP server, not this repo.
// A path carrying a server name is read locally, so `/`, a word char or `.word` next to it
// disqualifies the match.
const MCP_CALL =
	/\bmcp__\w+|(?<![\w/-])(?:ip[_ -]?cat(?:alog)?s?|atlassian(?:[_-]rovo)?|confluence|qgenie[_-]chat)(?![\w/-]|\.\w)/i;
// Batch wording edits to documents: mechanical per sentence, checkable by a lint.
const DOC_EDIT =
	/\b(markdown|\.md|docs?|documents?|guide|spec|readme|wording|sentences?|paragraphs?|parenthes[ei]s|punctuation|typos?|table\s+cells?)\b/i;
const DRAW =
	/\b(draw\w*|diagram\w*|figures?|svg|charts?|plots?|graphs?|mermaid|pictures?|illustrat\w*|icons?|layouts?|wireframes?|mockups?)\b/i;
const ARCH =
	/\b(architect\w*|re-?architect|redesign|design\s+(a|an|the)\s|root[- ]?cause|migration\s+(plan|strategy)|trade[- ]?offs?|race\s+condition|deadlock|concurren\w+)\b/i;
// An explicitly stated planning / investigation / information-gathering ask. This one
// has NO analog in the Claude router, and the divergence is deliberate: there, an
// alias only picks a price tier, whereas here the agent name also picks the TOOLSET,
// so a "plan/investigate/trace X" dispatch must land on a read-only role rather than
// on `coder`, which carries edit+write. WHICH read-only role is a tier question,
// answered at rung 4: `investigator` (read/grep/find/bash, cheap) for a bounded ask,
// `planner` (heavy) only when it is at scale. Sending every one of these to `planner`
// was paying opus rates purely to withhold the edit tool — the exact trade rung 5
// rejects; sending every bounded one to `reviewer` (mid) was paying sonnet rates for
// the same reason once `investigator` existed to do it cheaper. Two vocabularies feed
// this rung: planning/strategy words (plan, approach, scope out) and pure fact-finding
// words (trace, call stack, gather, collect) — both land on the same read-only agent,
// because on pi WHICH read-only agent is priced by SCOPE (bounded vs at-scale), not by
// whether the ask wants a decision or just the facts; a wrong recommendation and a
// wrong trace are both re-derived by the caller either way.
const INVESTIGATE =
	/\b(plan|strateg\w*|approach|investigat\w*|explore|research|how\s+should|figure\s+out|scope\s+out|trace\w*|call[-\s]?stack|call[-\s]?graph|call\s+chain|data[-\s]?flow|walk\s+(?:me\s+)?through|map\s+out|gather|collect)\b/i;
// Concrete things named in the brief, in two counts that answer two questions.
// FILE_TARGET is a FILE (known source extension, or an absolute path): `files >= 3` is
// what "changing several named files" means in the escalation rung, and counting
// identifiers there priced every single-file edit that mentioned two helpers as a
// cross-file refactor — `rename render_backend to render_target in install.sh` named
// three targets, edited ONE file, and drew `deep-coder` + opus. TARGET adds snake_case
// and ALL_CAPS identifiers, because for the CHEAP rung an identifier is another thing
// to go find. Both counted UNIQUE — repetition is not scope. Composed from shared
// fragments so the two counts cannot drift apart; both are global and both are used
// only with matchAll(), never .test().
const T_FILE = String.raw`\b[\w./-]+\.(?:py|sh|ps1|ts|tsx|js|jsx|c|h|cc|cpp|hpp|rs|go|java|md|json|ya?ml|toml|template|txt|log|csv)\b|(?<![\w.])/(?:[\w.-]+/)+[\w.-]+`;
const T_IDENT = String.raw`\b[a-z_][a-z0-9_]*_[a-z0-9_]+\b|\b[A-Z][A-Z0-9]{2,}(?:_[A-Z0-9]+)+\b`;
const FILE_TARGET = new RegExp(T_FILE, "g");
const TARGET = new RegExp(`${T_FILE}|${T_IDENT}`, "g");

// ---- roles (mirror of the claude router's "roles" block) -------------------------------
// A tier follows the ROLE a dispatch plays. Executing a spec that exists and gathering
// facts with a checkable output need no judgment (cheap); deciding what a figure shows or
// which parts a document has, once, is the structure/outline role (mid). FILE_SAFE_* keep a
// word inside a file name (design.md, v5-review.md) from counting as the word.
const FILE_SAFE_L = String.raw`(?<![\w./-])`;
const FILE_SAFE_R = String.raw`(?![/\w-]|\.\w)`;
// Explicit word forms, not \w* stems: a stem also swallows identifiers (render_backend).
const DRAW_VERB = new RegExp(
	FILE_SAFE_L +
		String.raw`(?:(?:re)?draw(?:s|n|ing)?|illustrat(?:e|es|ed|ing)|sketch(?:es|ed|ing)?|mock(?:s|ed|ing)?\s+up|wireframes?|mockups?)` +
		FILE_SAFE_R,
	"i",
);
const FIGURE_OBJ = new RegExp(
	FILE_SAFE_L +
		String.raw`(?:figures?|diagrams?|svgs?|charts?|plots?|graphs?|mermaid|pictures?|icons?)` +
		FILE_SAFE_R,
	"i",
);
// A figure's structure is being decided: which parts, what it shows, how they group.
const STRUCTURE_DRAW = new RegExp(
	FILE_SAFE_L +
		String.raw`(?:decid\w*|choos\w*|propos\w*|structur\w*|hierarch\w*|design(?:s|ed|ing)?\s+(?:an?|the|this|these|how|what|which|it|them)\b|narrative|emphasi[sz]\w*|redesign\w*|trade-?offs?|which\s+(?:nodes?|parts?|components?|blocks?|boxes|layers?|flows?|steps?|fields?|groups?)|what\s+(?:to\s+)?(?:show|cover|include)\w*)` +
		FILE_SAFE_R,
	"i",
);
// A document is being written: draft, write, compose (not rewrite, which is wording).
const WRITE = new RegExp(FILE_SAFE_L + String.raw`(?:write|draft|compose)` + FILE_SAFE_R, "i");
// Someone has to own the outline or the scope of the document.
const OUTLINE_OWNER = new RegExp(
	FILE_SAFE_L +
		String.raw`(?:(?:draft|write|produce|propose|decide|choose|plan|sketch)\s+(?:an?\s+|the\s+)?(?:outline|scope|structure|table\s+of\s+contents)|outline\s+(?:the|this|it)|scope\s+(?:the|this|it)|what\s+(?:to\s+)?(?:cover|include|scope)|decide\s+(?:on\s+)?(?:the\s+)?(?:scope|structure|sections?|outline|order)|which\s+(?:sections?|headings?))` +
		FILE_SAFE_R,
	"i",
);
// The outline is already given, so the writer follows it.
const OUTLINE_GIVEN = new RegExp(
	FILE_SAFE_L +
		String.raw`(?:(?:following|per|according\s+to|from|using|against|to\s+match)\s+(?:the\s+|this\s+|these\s+|above\s+)?(?:outline|spec|structure|sections?|plan|headings?)|outline\s*:)` +
		FILE_SAFE_R,
	"i",
);
const NUMBERED_LINE = /^\s*\d+[.)]\s+/gm; // global: used only with .match(), never .test()
// Word bound for the collection rung: multi-file collection is cheap at any file count;
// this bounds only the length of the brief itself.
const COLLECT_WORDS = 400;

const CHEAP_WORDS = 25; // the cheap tier only for genuinely small dispatches
const ARCH_WORDS = 25; // ...and "architecture" only when the brief is substantial
// Long-text cheap routing: a cheap-tier brief over this many words goes to LUNA instead of
// Haiku, because Haiku hits its output limit on long work. The router only sees the brief,
// so brief length is the proxy. Only 8 of 150 measured routed briefs reach this size.
const LONG_TEXT_WORDS = 150;

// Lines stating how the ANSWER must be shaped, not what the work is. Stripped before
// any signal is computed, because classifying on them is a self-inflicted loop: this
// extension appends a return contract demanding `path:line` anchors, a coverage line
// and confirmed/inferred/unverified marks, the agent bodies restate it, the main
// thread then writes dispatches in the same vocabulary — and the classifier read
// those demands back as evidence about the work. Measured in the Claude router's
// decision log: `depth && breadth` was true on 8 of 8 dispatches over 150 words and 0
// of 12 under 50, i.e. it had stopped measuring scope and started measuring verbosity.
// The demand PHRASE is cut, and the whole line goes only when the phrase WAS the
// line's substance. Dropping whole lines unconditionally broke the canonical cheap
// dispatch — `find every caller of parse_args and report file:line` states its task
// on the same line as its demand, so line-stripping deleted the task and a mechanical
// sweep drew a mid-tier agent. Caught by the suite in both routers.
// No `.test()` on this regex: it is global, so `test()` would carry `lastIndex` state.
// A match is detected by comparing the replaced string, which resets that index.
// `for each` is in here as a shape demand — see BREADTH for why, and note the
// `(?!\s+of\b)` guard that keeps "for each of the modules" reading as a set.
const CONTRACT_PHRASE =
	/\b(?:confirmed\s*\/\s*inferred(?:\s*\/\s*unverified)?|inferred\s*\/\s*unverified|(?:did|do)\s+not\s+check|not\s+checked|(?:report|anchor\w*|cite|give|with)?\s*\b(?:path|file)\s*:\s*line|final\s+line|shortest\s+decisive\s+line|mark\s+(?:each|every)\s+conclusion|for\s+each(?!\s+of\b)|(?:return|output)\s+contract)\b/gi;

// The block THIS extension appends (see RETURN_CONTRACT). Everything from the marker
// on is our own output, so it is cut before any signal is computed. Injection was
// already idempotent — HAS_CONTRACT sees the block and skips — but CLASSIFICATION was
// not: the contract's own ANCHORS line says "**Every** factual claim …", a BREADTH hit,
// so re-dispatching a brief that already carried the block escalated it (`review the
// quota helper in cache.py` went `reviewer` on the first pass and `deep-reviewer` on
// the second). The marker was already used to size the task for the status bar; it now
// gates every read of the text, because half-applying it left this file inconsistent
// with itself.
const INJECTED_MARKER = "\n\n--- Return contract (injected";

/** Remove router-owned sections before reading task signals. */
function stripInjected(text: string): string {
	if (typeof text !== "string") return text;
	return text.split(INJECTED_MARKER)[0];
}

/** Word count of the brief the subagent reads, without router-appended sections. */
function briefWords(text: string): number {
	return stripInjected(text).split(/\s+/).filter(Boolean).length;
}

// A line left with only bullet punctuation once the phrase is gone was pure
// boilerplate; keeping its debris leaves breadth/depth tokens behind.
const CONTRACT_RESIDUE_WORDS = 4;

/** The part of the brief that describes the WORK, with return-format demands removed.
 *  Over-stripping is the safe direction: it loses signal and lands on the DEFAULT
 *  mid tier, never on the cheap one, which needs `verifiable` to survive the strip.
 *
 *  STRIPPING NEVER EMPTIES THE TEXT. The residue rule drops a line whose task
 *  statement is <= CONTRACT_RESIDUE_WORDS real words, and a terse cheap dispatch is
 *  exactly that shape: `list the callers - give path:line`, `grep for TODO; report
 *  path:line`, `where is main defined? path:line`, `find get_user (path:line please)`
 *  each stripped to the EMPTY STRING, lost `verifiable`, and fell off the cheap rung.
 *  So when dropping would leave nothing at all, the phrase-stripped lines are kept
 *  instead — the demand still goes, the task survives. */
function taskText(text: string): string {
	const lines = stripInjected(text || "").split("\n");
	const kept: string[] = [];
	const soft: string[] = [];
	for (const line of lines) {
		const rest = line.replace(CONTRACT_PHRASE, " ");
		if (rest === line) {
			kept.push(line);
			soft.push(line);
			continue;
		}
		soft.push(rest); // the same line with only the demand removed
		const words = rest.replace(/[-*\d.)(:;,\s]+/g, " ").trim();
		if (words !== "" && words.split(/\s+/).length > CONTRACT_RESIDUE_WORDS) kept.push(rest);
	}
	const out = kept.join("\n");
	return out.trim() === "" ? soft.join("\n") : out;
}

export interface RouteSignals {
	words: number;
	breadth: boolean;
	depth: boolean;
	mutate: boolean;
	readOnly: boolean;
	verifiable: boolean;
	trivial: boolean;
	review: boolean;
	mcp: boolean;
	arch: boolean;
	docEdit: boolean;
	draw: boolean;
	targets: number;
	files: number;
}

export type RouteCertainty = "high" | "medium" | "low";

/** The role a dispatch plays; the same vocabulary as signals["role"] in the Claude router. */
type RouteRole =
	| "review"
	| "draw-structure"
	| "mcp-collect"
	| "draw-execute"
	| "draw-collect"
	| "draw-ambiguous"
	| "write-execute"
	| "write-outline"
	| "wording-execute"
	| "collect"
	| "judgment"
	| "default";

export interface RouteEvidence {
	agent: string;
	effectiveAgent?: string;
	fallbackReason?: "low-certainty";
	rule:
		| RouteRole
		// pi-only rungs (no Claude analog): see the "pi-only divergence" markers in routeTask().
		| "cheap-trivial"
		| "investigate"
		| "read-only";
	certainty: RouteCertainty;
	signals: RouteSignals;
}

function signals(text: string): RouteSignals {
	const t = taskText(text || "");
	const uniq = new Set<string>();
	for (const m of t.matchAll(TARGET)) uniq.add(m[0]);
	const files = new Set<string>();
	for (const m of t.matchAll(FILE_TARGET)) files.add(m[0]);
	// `mutate` reads the text with the read-only CLAUSES cut out rather than vetoing on
	// their presence, so a brief that forbids one thing and asks for another keeps the
	// ask — and keeps its write-capable agent. See READ_ONLY.
	const unforbidden = t.replace(READ_ONLY_ALL, " ");
	const mutate = MUTATE.test(unforbidden);
	return {
		words: t.split(/\s+/).filter(Boolean).length,
		breadth: BREADTH.test(t),
		depth: DEPTH.test(t),
		mutate,
		readOnly: READ_ONLY.test(t),
		verifiable: VERIFIABLE.test(t),
		trivial: TRIVIAL.test(t),
		review: REVIEW.test(t),
		mcp: MCP_CALL.test(t),
		arch: ARCH.test(t),
		docEdit: mutate && DOC_EDIT.test(t),
		draw: DRAW.test(t),
		targets: uniq.size,
		files: files.size,
	};
}

interface RoutedTask {
	agent: string;
	role: RouteRole | "cheap-trivial" | "investigate" | "read-only";
	s: RouteSignals;
}

// Role -> agent. The Claude router returns a tier alias; pi must return an AGENT, which
// also fixes the TOOLSET (see the divergence list in the Python docstring). So:
//   review                      -> reviewer / deep-reviewer
//   executor that edits         -> editor (<= 2 files, no breadth; its frontmatter refuses
//                                  3+ files) else coder; both cheap-chain, edit+write
//   collector (read-only)       -> investigator (cheap-chain, no edit/write; unbounded files)
//   structure / outline (mid)   -> coder (the existing mid default; edit+write)
//   judgment (heavy)            -> deep-coder if it mutates, else planner
// A brief that forbids mutation and asks for nothing after the cut (`readOnly && !mutate`)
// gets investigator in place of any write-capable agent (divergence 1).
function routeTask(text: string): RoutedTask {
	const raw = text || "";
	const s = signals(raw);
	const t = taskText(raw);
	const readOnlyAsk = s.readOnly && !s.mutate;
	const execAgent = readOnlyAsk ? "investigator" : s.breadth || s.files > 2 ? "coder" : "editor";
	const midAgent = readOnlyAsk ? "investigator" : "coder";
	const to = (agent: string, role: RoutedTask["role"]): RoutedTask => ({ agent, role, s });

	// 1) Review is never cheap. Sonnet is the floor; an unbounded or multi-file review goes
	//    to the deep reviewer. First, so no later rule can talk a review down.
	if (s.review) return to(s.breadth || s.files >= 3 ? "deep-reviewer" : "reviewer", "review");

	// 2) Drawing. A structure decision is made once, by the mid tier. Executing a drawn spec,
	//    or gathering the facts a figure needs, is cheap at any breadth. A figure noun alone
	//    (no drawing verb, no change, no structure) is not drawing; it falls through.
	const drawing =
		DRAW_VERB.test(t) || (FIGURE_OBJ.test(t) && (s.mutate || STRUCTURE_DRAW.test(t)));
	if (drawing) {
		if (s.arch || s.depth || STRUCTURE_DRAW.test(t)) return to(midAgent, "draw-structure");
		if (s.mcp && !s.mutate) return to("investigator", "mcp-collect");
		if (s.mutate) return to(execAgent, "draw-execute");
		if (s.verifiable) return to("investigator", "draw-collect");
		return to(midAgent, "draw-ambiguous");
	}

	// 3) Writing. The outline and scope owner is the mid tier, once. A document that follows
	//    an outline that already exists (a spec, or a numbered list) is cheap. Judgment words
	//    (depth, architecture) keep the rungs below.
	if (WRITE.test(t) && !(s.depth || s.arch)) {
		const given = (t.match(NUMBERED_LINE) ?? []).length >= 3 || OUTLINE_GIVEN.test(t);
		if (given && !OUTLINE_OWNER.test(t)) return to(execAgent, "write-execute");
		return to(midAgent, "write-outline");
	}

	// 4) Batch wording edits to documents, whatever the file count. Design keeps its own tier.
	if (s.docEdit && !s.arch) return to(execAgent, "wording-execute");

	// 5) An MCP lookup is a collector's job unless the dispatch edits or designs.
	if (s.mcp && !(s.mutate || s.arch)) return to("investigator", "mcp-collect");

	// 6) (Python rung 6, CHEAP_AGENTS, has no pi analog: it keys on an agent the CALLER chose,
	//    and this classifier only runs when the caller named none. The set is empty there.)

	// 7) Collection. A checkable output, read-only, no judgment: cheap at any breadth and any
	//    number of files, because the return contract carries the anchors back. No `targets`
	//    or `files` bound. The collector is investigator (read-only, no 3-file refusal).
	if (s.verifiable && !s.depth && !s.mutate && s.words <= COLLECT_WORDS)
		return to("investigator", "collect");

	// 7b) pi-only divergence (2 of 4): a bounded mechanical edit goes to `editor`, whose own
	//     frontmatter refuses 3+ FILE scope. The Claude hook has no analog: it cannot swap
	//     the agent, only price it, so `fix the typo in parse_args` is sonnet there.
	if (s.trivial && !s.breadth && s.files <= 2 && s.words <= CHEAP_WORDS)
		return to("editor", "cheap-trivial");

	// 8) Judgment at scale: unbounded explanation, several named FILES changed, an unbounded
	//    non-mechanical change, or architecture work that is unbounded or briefed at length.
	//    Mutating heavy work goes to deep-coder, read-only heavy work to planner.
	if (
		(s.depth && s.breadth) ||
		(s.mutate && s.files >= 3) ||
		(s.mutate && s.breadth && !s.trivial) ||
		(s.arch && (s.breadth || s.words >= ARCH_WORDS))
	) {
		return to(s.mutate ? "deep-coder" : "planner", "judgment");
	}

	// 9) pi-only divergence (3 of 4): an explicit planning/investigation/gathering ask keeps a
	//    READ-ONLY role even when small (see INVESTIGATE): `investigator` for a bounded ask,
	//    `planner` only at scale. The Claude hook has no INVESTIGATE signal.
	if (INVESTIGATE.test(t)) {
		const atScale = s.breadth || s.files >= 3 || s.words >= ARCH_WORDS;
		return to(atScale ? "planner" : "investigator", "investigate");
	}

	// 10) pi-only divergence (1 of 4): a brief that forbids mutation and asks for nothing that
	//     survives the forbidding gets the read-only agent. `!mutate` is load-bearing: a brief
	//     can fence off one thing and still ask for an edit, which needs the edit tool.
	if (readOnlyAsk) return to("investigator", "read-only");

	// 11) Everything ambiguous: the mid tier's general agent, which simply need not edit.
	return to("coder", "default");
}

function classify(text: string): string {
	return routeTask(text).agent;
}

/** Explain the deterministic classifier without retaining the task text. */
function classifyWithEvidence(text: string): RouteEvidence {
	const { agent, role, s } = routeTask(text);
	const rule: RouteEvidence["rule"] = role;
	const conflictingSignals = Number(s.mutate) + Number(s.readOnly) + Number(s.review) > 1;
	const signalPoor =
		rule === "default" &&
		!s.depth &&
		!s.breadth &&
		!s.arch &&
		!s.mutate &&
		!s.review &&
		!s.verifiable &&
		!s.trivial &&
		s.files === 0 &&
		s.targets === 0;
	const certainty: RouteCertainty = signalPoor
		? "low"
		: rule === "default" || conflictingSignals
			? "medium"
			: "high";
	return { agent, rule, certainty, signals: s };
}

// ---- return contract ------------------------------------------------------
// Appended to the dispatch task when this router assigned the agent. Measured on the
// Claude side over 143 real subagent returns: 49% carried ZERO path:line anchors, 99%
// never said what they had not checked, 53% marked no confidence — which is why the
// parent re-reads and re-derives work a subagent already did. The length rule is a CAP
// (p90 was already ~3,150 tokens of parent context per dispatch), not a floor.
const RETURN_CONTRACT = `

--- Return contract (injected by subagent-model-router) ---
Your final message is the ONLY thing the caller sees; it is data for another model,
not a report for a human. It must carry:
1. ANCHORS. Every factual claim cites a verifiable location — \`path:line\`, a commit
   sha, or a page/issue key. Never paraphrase an identifier away.
2. COVERAGE. One line stating what you searched AND what you did not check.
3. CONFIDENCE. Mark each conclusion \`confirmed\` (you read it), \`inferred\` (deduced
   from what you read), or \`unverified\` (assumed).
4. LENGTH. At most ~1200 tokens of prose; anchor lines are exempt. Drop narration of
   your own process — the caller needs the conclusion and its evidence, not the walk.
5. COMPRESS, DO NOT TRUNCATE. If the full result would exceed the length cap, do not
   stop mid-answer and do not start over. Write the complete detail to a short named
   artifact file (for example \`.pi/artifacts/<task>.md\`), then return the conclusion,
   the ANCHORS, and the artifact path. The caller can read the file on demand.
`;

// Skip when the caller already demanded a shape of their own: a second, generic
// contract only competes with theirs. Also makes the injection idempotent.
const HAS_CONTRACT = /(path:line|file:line|Return contract)/i;
const HAS_HANDOFF_CONTRACT = /(Handoff contract|task-packet)/i;

// ---- per-agent model ranking (capability floor + price ascending) ---------
// One ordered candidate list PER AGENT (not per tier — coder and reviewer are both
// mid-tier but want different primaries), each an explicit, fully-authored chain:
// [pinned primary, ...pinned fallbacks in cooldown order]. There is no shared
// “universal default” entry injected into every list — each chain says exactly
// what it wants, in order. Keep these ids in sync with models.json (provider/id).
//
// NO list here contains a 1M-context model ref (no "-1m/" or ":1M" id). This router
// never widens the context window on its own; a 1M model is reachable only when the
// caller sets `model` explicitly on the subagent_routed call. Explicit models still
// participate in cooldown routing unless `forceModel` is set. Do not add a 1M id to
// any of these lists.
const QGENIE_HAIKU_MODEL = "qgenie/anthropic::claude-5-5-haiku";
const BREEZE_HAIKU_MODEL = "breeze/claude-haiku-5-5";
const DEEPSEEK_MODEL = "qgenie-deepseek/deepseek-v4-flash";
const ASTRA_MODEL = "qgenie-openai/gpt-6-astra";
// Cross-vendor lightweight fallback. Chosen over qgenie-openai/gpt-5.6-sol and the
// Gemini/Terra family: ~0.5% session failure rate on 21K turns, vs 21% for the QGenie
// Sol route (rate-limited). Priced $1/$6 per 1M.
const LUNA_MODEL = "qgenie-openai/gpt-5.6-luna";
// Reviewer chain: Claude 5.5 Sonnet on the Breeze route only (QGenie Sonnet is not used for subagents).
const BREEZE_SONNET_MODEL = "breeze/claude-sonnet-5-5";
// QGenie Claude Opus 5 as the deep-review fallback. Not cheap, so it is never
// added to the reviewer chain; reached only from deep-reviewer, which is exempt
// from the Opus confirmation gate by design.
const QGENIE_OPUS_MODEL = "qgenie/anthropic::claude-5-opus";
const OPUS_MODEL = "breeze/claude-opus-5-5";

// Budget policy: lightweight and mid roles prefer Breeze Haiku, then QGenie Haiku.
// Single-file review uses Claude 5.5 Sonnet (Breeze). Deep coding uses GPT-6 Astra;
// deep review uses Opus. Planner inherits the current model by default; its
// higher-level choices are offered interactively, while this list remains the
// fallback chain for explicit or non-interactive planner routes.
const AGENT_CANDIDATES: Record<string, string[]> = {
	// Reviewer is never cheap-tier, so no Haiku or LUNA model appears here.
	editor: [BREEZE_HAIKU_MODEL, QGENIE_HAIKU_MODEL, LUNA_MODEL],
	investigator: [BREEZE_HAIKU_MODEL, QGENIE_HAIKU_MODEL, LUNA_MODEL],
	coder: [BREEZE_HAIKU_MODEL, QGENIE_HAIKU_MODEL, LUNA_MODEL],
	reviewer: [BREEZE_SONNET_MODEL],
	"deep-coder": [ASTRA_MODEL, BREEZE_SONNET_MODEL],
	"deep-reviewer": [OPUS_MODEL, QGENIE_OPUS_MODEL],
	planner: [OPUS_MODEL, ASTRA_MODEL, BREEZE_SONNET_MODEL],
};

// Cheap-tier roles: their chain starts on Haiku and includes LUNA. Long briefs on these
// roles route to LUNA (see LONG_TEXT_WORDS). Reviewer is excluded on purpose: review is
// never cheap-tier.
const CHEAP_ROUTE_AGENTS = new Set(["editor", "investigator", "coder"]);

function candidateListForAgent(agent: string | undefined): string[] | undefined {
	return agent && Object.hasOwn(AGENT_CANDIDATES, agent) ? AGENT_CANDIDATES[agent] : undefined;
}
function isOpusModel(model: unknown): model is string {
	return typeof model === "string" && /(?:^|[/:_-])opus(?:$|[/:_-])/i.test(model);
}

function applyBudgetModelPolicy(model: string): string {
	// Explicit QGenie Gemini/Terra (or future QGenie models) are not allowed while Haiku
	// is the default cheap tier. DeepSeek and LUNA (long-text route) stay allowed. QGenie Sonnet 5.5 is deliberately not allowed for subagents:
	// the reviewer chain uses the Breeze route. Without these exceptions the
	// execution-time revalidation rewrites them back to Haiku. Keep manually requested
	// non-QGenie models unchanged; Opus gets a separate confirmation gate.
	const allowed =
		model === QGENIE_HAIKU_MODEL ||
		model === DEEPSEEK_MODEL ||
		model === ASTRA_MODEL ||
		model === LUNA_MODEL;
	return /^qgenie(?:-|\/)/i.test(model) && !allowed ? QGENIE_HAIKU_MODEL : model;
}

function routedItems(input: any): any[] {
	return [
		input,
		...(Array.isArray(input?.tasks) ? input.tasks : []),
		...(Array.isArray(input?.chain) ? input.chain : []),
	].filter((item) => item && typeof item === "object");
}

async function confirmOpusModels(
	input: any,
	ctx?: any,
	approvedItems = new WeakSet<object>(),
): Promise<void> {
	const items = routedItems(input);
	const opusItems = items.filter(
		(item) =>
			isOpusModel(item.model) &&
			item.forceModel !== true &&
			item.agent !== "deep-reviewer" &&
			!approvedItems.has(item),
	);
	if (opusItems.length === 0) return;

	const requested = Array.from(new Set(opusItems.map((item) => String(item.model)))).join(", ");
	let approved = false;
	try {
		approved = Boolean(
			ctx?.hasUI &&
				ctx.ui?.confirm &&
				(await ctx.ui.confirm(
					"Allow Breeze Opus route?",
					`Requested model(s): ${requested}\n\nOpus uses higher token budget. Allow this route?`,
				)),
		);
	} catch {
		approved = false;
	}
	if (approved) return;

	for (const item of opusItems) {
		item.routerFallbackFromModel ??= item.model;
		item.routerFallbackReason ??= "budget";
		item.model = ASTRA_MODEL;
		item.contextBudget = contextBudgetForModel(item.model);
		item.routerFallback = true;
	}
}

/** Keep planner on the current model unless the user explicitly chooses a higher route. */
async function askPlannerOpus(
	input: any,
	ctx?: any,
	approvedItems = new WeakSet<object>(),
): Promise<void> {
	const items = routedItems(input).filter(
		(item) =>
			item.agent === "planner" &&
			item.forceModel !== true &&
			(typeof item.model !== "string" || !item.model.trim()),
	);
	if (items.length === 0 || !ctx?.hasUI || !ctx.ui?.select) return;
	const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "current model";
	const choices = [`Use ${current}`, ...AGENT_CANDIDATES.planner];
	let selected: string | undefined;
	try {
		selected = await ctx.ui.select("Planner model", choices);
	} catch {
		return;
	}
	if (!selected || selected === choices[0]) return;
	for (const item of items) {
		item.model = selected;
		item.contextBudget = contextBudgetForModel(selected);
		if (selected === OPUS_MODEL) approvedItems.add(item);
		item.routerFallback = false;
		delete item.routerFallbackFromModel;
		delete item.routerFallbackReason;
	}
}

interface ModelSelection {
	model: string;
	fallback: boolean;
}

/** Cheapest healthy candidate in a list; all-cooling lists fail closed. */
function selectFromList(
	list: string[] | undefined,
	cooling: CooldownMap,
): ModelSelection | undefined {
	if (!list || list.length === 0) return undefined;
	for (let index = 0; index < list.length; index++) {
		if (!cooling.has(list[index])) return { model: list[index], fallback: index > 0 };
	}
	return undefined;
}

function pickFromList(list: string[] | undefined, cooling: CooldownMap): string | undefined {
	return selectFromList(list, cooling)?.model;
}

type BaseFallbackReason = "cooldown" | "budget" | "budget+cooldown";

export interface ModelRouteDecision {
	model?: string;
	/** The caller's explicit model was overridden (see routableClaudeModel); never forward it. */
	dropRequestedModel?: boolean;
	fallback: boolean;
	fallbackFromModel?: string;
	fallbackReason?: BaseFallbackReason | "explicit-claude" | `explicit-claude+${BaseFallbackReason}`;
	cooldownUntil?: number;
	blockedReason?: string;
}

// Every subagent_routed dispatch is routed, an explicit Claude `model` included
// (mirrors claude/subagent-model-router.py). Claude has no long-context price tier,
// and callers passing a Claude id by habit skipped the router's choice. Kept as the
// caller chose: Opus (its own confirmation gate), a 1M Claude id (the explicit 1M case
// in AGENTS.md), any non-Claude model (LUNA for long text, GPT, DeepSeek), and anything
// with forceModel. Applied only in decideRoute, i.e. to the caller's input: internal
// callers of routeModelForAgent (bg_delegate's planner inheriting the current model,
// execution-time revalidation of an approved planner pick) keep their model.
const ONE_M_MODEL = /(?:\[1m\]|:1m\b|-1m\b)/i;
export function routableClaudeModel(model: unknown, forceModel = false): model is string {
	return (
		!forceModel &&
		typeof model === "string" &&
		/claude/i.test(model) &&
		!isOpusModel(model) &&
		!ONE_M_MODEL.test(model)
	);
}

/** Resolve explicit or automatic model selection against current health. */
export function routeModelForAgent(
	agent: string | undefined,
	requestedModel: string | undefined,
	cooling: CooldownMap,
	forceModel = false,
): ModelRouteDecision {
	const original = requestedModel;
	const budgeted = requestedModel
		? forceModel
			? requestedModel
			: applyBudgetModelPolicy(requestedModel)
		: undefined;
	const budgetFallback = Boolean(original && budgeted && original !== budgeted);
	const requested = budgeted;
	const list = candidateListForAgent(agent);
	// Planner and custom agents inherit their configured/current model unless an
	// explicit model was requested. Only built-in routed roles have candidate lists.
	if (!requested && (agent === "planner" || !list?.length)) return { fallback: false };
	if (requested && forceModel) {
		return {
			model: requested,
			fallback: budgetFallback,
			fallbackFromModel: budgetFallback ? original : undefined,
			fallbackReason: budgetFallback ? "budget" : undefined,
		};
	}
	if (requested && !cooling.has(requested)) {
		return {
			model: requested,
			fallback: budgetFallback,
			fallbackFromModel: budgetFallback ? original : undefined,
			fallbackReason: budgetFallback ? "budget" : undefined,
		};
	}

	// Opus is an explicit/interactive choice, never an implicit fallback. Otherwise
	// rejecting Opus can loop back to it when the replacement model is cooling.
	const fallbackList =
		requested && agent === "planner" ? list?.filter((model) => !isOpusModel(model)) : list;
	const selection = selectFromList(fallbackList, cooling);
	if (selection) {
		const from = original ?? requested;
		const automaticFallback = !requested && selection.fallback;
		const primary = list?.[0];
		const budgetAndCooldown = Boolean(budgetFallback && requested && cooling.has(requested));
		return {
			model: selection.model,
			fallback: requested ? true : selection.fallback,
			fallbackFromModel: requested ? from : automaticFallback ? primary : undefined,
			fallbackReason: requested
				? budgetAndCooldown
					? "budget+cooldown"
					: "cooldown"
				: automaticFallback
					? "cooldown"
					: undefined,
			cooldownUntil: requested
				? cooling.get(requested)?.until
				: automaticFallback && primary
					? cooling.get(primary)?.until
					: undefined,
		};
	}
	const coolingDetails = fallbackList
		?.map(
			(model) =>
				`${model}${cooling.has(model) ? ` (${cooldownText(cooling.get(model) as CooldownEntry)})` : ""}`,
		)
		.join(", ");
	return {
		fallback: Boolean(requested || budgetFallback),
		fallbackFromModel: requested ?? original,
		fallbackReason: requested
			? budgetFallback
				? "budget+cooldown"
				: "cooldown"
			: budgetFallback
				? "budget"
				: undefined,
		cooldownUntil: requested ? cooling.get(requested)?.until : undefined,
		blockedReason: `No healthy model available for ${agent ?? "requested route"}${coolingDetails ? `; candidates: ${coolingDetails}` : ""}`,
	};
}

function taskTitle(task: unknown): string {
	if (typeof task !== "string") return "task";
	const title = stripRouteContract(task).split(/\r?\n/, 1)[0]?.trim() || "task";
	return title.length > 56 ? `${title.slice(0, 55)}…` : title;
}

function stripRouteContract(task: string): string {
	return task.split("\n\n--- Return contract (injected")[0];
}

type RoutedStatusItem = {
	agent: string;
	model?: string;
	task: string;
};

// Rows for a call land in the shared task-dock keyed `sub:<toolCallId>:<index>`,
// the same scheme subagent/index.ts uses — its own execute() owns the full
// per-item lifecycle (richer: real model/usage/state per item) and overwrites
// these placeholders as soon as it starts. This only seeds an initial row
// before execute() runs, and finalizes it as a safety net if execute() ever
// throws before reaching its own terminal updateRoutedStatus() call.
function startRoutedStatus(ctx: any, toolCallId: string, items: RoutedStatusItem[]): void {
	if (!ctx?.hasUI || items.length === 0) return;
	const startedAt = Date.now();
	items.forEach((item, index) => {
		upsertTask(ctx, `sub:${toolCallId}:${index}`, {
			source: "subagent",
			label: item.agent,
			model: item.model,
			state: "running",
			startedAt,
			detail: taskTitle(item.task),
		});
	});
}

// subagent/index.ts's own execute() already lands the final cost/tokens on
// each row via publishRoutedStatus() before this tool_result handler runs.
// But `updateRoutedStatus(results, "done"/"error")` there upserts by an
// index-based row per item (`sub:${toolCallId}:${index}`), while chain/single
// callers can also stop early (thrown error, cancel) and skip that final
// publish. Re-apply the same cost/tokens here from `event.details.results` as
// a safety net so finalizeGroup's blanket state overwrite never clobbers a
// row back to "cost n/a" when it does still have live results to read from.
function finishRoutedStatus(ctx: any, toolCallId: string, isError: boolean, details?: any): void {
	if (!ctx?.hasUI) return;
	const results = Array.isArray(details?.results) ? details.results : [];
	results.forEach((result: any, index: number) => {
		const usage = result?.usage;
		if (!usage) return;
		try {
			upsertTask(ctx, `sub:${toolCallId}:${index}`, {
				source: "subagent",
				tokens: { input: usage.input, output: usage.output },
				cost: Number.isFinite(usage.cost) ? usage.cost : undefined,
			});
		} catch {
			/* task-dock is optional */
		}
	});
	finalizeGroup(ctx, `sub:${toolCallId}`, isError ? "error" : "done");
}

export interface SubagentRouteDecision {
	agent?: string;
	agentRouted: boolean;
	routeEvidence?: RouteEvidence;
	task?: string;
	model?: string;
	contextBudget?: ContextBudget;
	fallback: boolean;
	fallbackFromModel?: string;
	fallbackReason?: string;
	cooldownUntil?: number;
	blockedReason?: string;
	dropRequestedModel?: boolean;
}

/** Decide a route without mutating the caller's tool input. */
export function decideRoute(item: any, cooling: CooldownMap): SubagentRouteDecision | undefined {
	if (!item || typeof item !== "object") return undefined;

	let agent = item.agent;
	const a = typeof agent === "string" ? agent.trim().toLowerCase() : "";
	let agentRouted = false;
	let routeEvidence: RouteEvidence | undefined;
	if (!a || a === "auto" || a === "default" || a === "router") {
		if (typeof item.task === "string" && item.task.trim()) {
			routeEvidence = classifyWithEvidence(item.task);
			const classified = routeEvidence.agent;
			const safeAgent =
				routeEvidence.certainty === "low" &&
				!routeEvidence.signals.mutate &&
				!routeEvidence.signals.review
					? "investigator"
					: candidateListForAgent(classified)
						? classified
						: "coder";
			if (safeAgent !== classified) {
				routeEvidence = {
					...routeEvidence,
					effectiveAgent: safeAgent,
					fallbackReason: "low-certainty",
				};
			} else {
				routeEvidence = { ...routeEvidence, effectiveAgent: safeAgent };
			}
			agent = safeAgent;
			agentRouted = true;
		}
	}

	// Long-text rule: a cheap-tier brief over LONG_TEXT_WORDS goes to LUNA when the caller
	// pinned no model. Measured before the return contract is appended below.
	const overridden = routableClaudeModel(item.model, item.forceModel === true)
		? item.model
		: undefined;
	const pinned = !overridden && typeof item.model === "string" ? item.model : undefined;
	const longCheap =
		item.forceModel !== true &&
		(pinned === undefined || !pinned.trim()) &&
		CHEAP_ROUTE_AGENTS.has(agent) &&
		typeof item.task === "string" &&
		briefWords(item.task) > LONG_TEXT_WORDS;
	const modelDecision = routeModelForAgent(
		typeof agent === "string" ? agent : undefined,
		longCheap ? LUNA_MODEL : pinned,
		cooling,
		item.forceModel === true,
	);
	if (overridden && modelDecision.model !== overridden) {
		modelDecision.fallback = true;
		modelDecision.fallbackFromModel = overridden;
		// routeModelForAgent was given no Claude pin here, so its reason is a base one.
		const base = modelDecision.fallbackReason as BaseFallbackReason | undefined;
		modelDecision.fallbackReason = base ? `explicit-claude+${base}` : "explicit-claude";
	}
	if (overridden) modelDecision.dropRequestedModel = true;
	const model = modelDecision.model;
	let task = typeof item.task === "string" ? item.task : undefined;
	if (task !== undefined) {
		const needsHandoff = task.includes("{previous}") || typeof item.phase === "string";
		if (agentRouted && !HAS_CONTRACT.test(task)) task += RETURN_CONTRACT;
		if (needsHandoff && !HAS_HANDOFF_CONTRACT.test(task)) task += HANDOFF_CONTRACT;
	}

	return {
		agent: typeof agent === "string" ? agent : undefined,
		agentRouted,
		routeEvidence,
		task,
		model,
		contextBudget: contextBudgetForModel(model),
		fallback: modelDecision.fallback,
		fallbackFromModel: modelDecision.fallbackFromModel,
		fallbackReason: modelDecision.fallbackReason,
		cooldownUntil: modelDecision.cooldownUntil,
		blockedReason: modelDecision.blockedReason,
		dropRequestedModel: modelDecision.dropRequestedModel,
	};
}

/** Apply a previously computed decision to the tool input. */
export function applyRouteDecision(item: any, decision: SubagentRouteDecision): void {
	if (!item || typeof item !== "object") return;
	// Router metadata is derived state. Never trust or retain caller-supplied/stale values.
	delete item.routerFallback;
	delete item.routerFallbackFromModel;
	delete item.routerFallbackReason;
	delete item.routerCooldownUntil;
	delete item.routerBlockedReason;

	if (decision.agentRouted && decision.agent) item.agent = decision.agent;
	if (decision.model) item.model = decision.model;
	else if (decision.blockedReason || decision.dropRequestedModel) delete item.model;
	item.contextBudget = decision.contextBudget;
	item.routerFallback = decision.fallback;
	if (decision.fallbackFromModel) item.routerFallbackFromModel = decision.fallbackFromModel;
	if (decision.fallbackReason) item.routerFallbackReason = decision.fallbackReason;
	if (decision.cooldownUntil) item.routerCooldownUntil = decision.cooldownUntil;
	if (decision.blockedReason) item.routerBlockedReason = decision.blockedReason;
	if (decision.task !== undefined) item.task = decision.task;
}

/** Route one {agent?, task?, model?} item in place. */
function routeItem(item: any, cooling: CooldownMap): SubagentRouteDecision | undefined {
	const decision = decideRoute(item, cooling);
	if (decision) applyRouteDecision(item, decision);
	return decision;
}

type DelegateRoute = { provider: string; model: string };

function currentQualifiedModel(ctx?: any): string | undefined {
	const provider =
		typeof ctx?.model?.provider === "string" ? ctx.model.provider : process.env.PI_PROVIDER;
	const model = typeof ctx?.model?.id === "string" ? ctx.model.id : process.env.PI_MODEL;
	return provider && model ? `${provider}/${model}` : undefined;
}

function splitQualifiedModel(model: string): DelegateRoute | undefined {
	const slash = model.indexOf("/");
	if (slash <= 0 || slash === model.length - 1) return undefined;
	return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}

/** Route context-seeded, inspect-only delegates through the same candidate lists. */
function routeBgDelegate(
	input: any,
	cooling: CooldownMap,
	ctx?: any,
): { route?: DelegateRoute; blockedReason?: string } {
	if (Object.hasOwn(input, "route")) return {};

	const prompt = typeof input.prompt === "string" ? input.prompt : "";
	const s = signals(taskText(prompt));
	const agent = s.review
		? s.breadth || s.files >= 3
			? "deep-reviewer"
			: "reviewer"
		: s.breadth || s.files >= 3 || s.words >= ARCH_WORDS
			? "planner"
			: "investigator";
	const requested = agent === "planner" ? currentQualifiedModel(ctx) : undefined;
	const decision = routeModelForAgent(agent, requested, cooling);
	if (decision.blockedReason) return { blockedReason: decision.blockedReason };
	if (!decision.model) return {};

	const route = splitQualifiedModel(decision.model);
	return route
		? { route }
		: { blockedReason: `Invalid automatic delegate route: ${decision.model}` };
}

// ---- acp_delegate (billion-context-pi) boundary ----------------------------
// acp_delegate's `agent` is one of 5 FIXED roles (reviewer/researcher/worker/
// planner/oracle), each with its own prompt, toolset, child lifecycle, session
// files, and model inheritance. This is a separate contract from
// subagent_routed's free-form agent/model router. ACP model routing remains
// untouched by default.
const DELEGATE_TOOL_NAME = "acp_delegate";

function delegateModelFor(role: string, task: string, cooling: CooldownMap): string | undefined {
	switch (role) {
		// Read-only correctness verdict: same floor as subagent_routed's own review
		// rung — never the cheap tier, cross-file/unbounded gets the deeper list.
		case "reviewer": {
			const s = signals(taskText(task));
			return pickFromList(
				AGENT_CANDIDATES[s.breadth || s.files >= 3 ? "deep-reviewer" : "reviewer"],
				cooling,
			);
		}
		// Read-only fact-finding: cheap by default (investigator), heavy only at
		// scale — mirrors classify()'s rung 4 for an explicit investigate ask.
		case "researcher": {
			const s = signals(taskText(task));
			return pickFromList(
				AGENT_CANDIDATES[
					s.breadth || s.files >= 3 || s.words >= ARCH_WORDS ? "planner" : "investigator"
				],
				cooling,
			);
		}
		// The only role with edit/write/bash — full classify() applies, floored at
		// `coder` (not `editor`) since acp_delegate's worker has no 1-2-file refusal
		// to bound a cheap-tier mistake the way our own `editor` agent does.
		case "worker": {
			const tier = classify(task);
			const floored = tier === "editor" || tier === "investigator" ? "coder" : tier;
			return pickFromList(AGENT_CANDIDATES[floored] ?? AGENT_CANDIDATES.coder, cooling);
		}
		// Read-only architecture/step planning: always the heavy planner list —
		// the role itself is the scale signal, no need to re-classify.
		case "planner":
			return pickFromList(AGENT_CANDIDATES.planner, cooling);
		// Read-only expert judgment call: no dedicated tier, so it gets the same
		// heaviest list as planner rather than silently falling through to
		// acp.json's own (often cheaper) role default.
		case "oracle":
			return pickFromList(AGENT_CANDIDATES.planner, cooling);
		default:
			return undefined;
	}
}

export default function (pi: ExtensionAPI) {
	// ctx (2nd arg) carries ctx.ui — present in the interactive TUI, a no-op in the
	// child's json/print mode, so routing status only ever paints the parent footer.
	pi.on("tool_call", async (event: any, ctx?: any) => {
		try {
			const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : "";
			const opusApproved = new WeakSet<object>();
			const takeover = cwd ? activeTakeoverForCwd(cwd) : undefined;
			if (
				takeover &&
				(event?.toolName === "bash" || event?.toolName === "write" || event?.toolName === "edit") &&
				event.toolName !== "subagent_submit_takeover"
			) {
				if (event.toolName === "bash")
					return {
						block: true,
						reason:
							"Controlled Lead takeover forbids shell writes; use scoped edit/write and submit acceptance.",
					};
				const candidate = event.input?.file_path ?? event.input?.path;
				if (typeof candidate !== "string" || !isTaskPathAllowed(takeover, candidate))
					return {
						block: true,
						reason: `Controlled Lead takeover allows only: ${takeover.control.allowedPaths.join(", ")}`,
					};
			}
			if (event?.toolName === "bg_delegate") {
				const input = event.input;
				if (!input || typeof input !== "object") return;
				const routed = routeBgDelegate(input, coolingModels(), ctx);
				if (routed.blockedReason) return { block: true, reason: routed.blockedReason };
				if (routed.route) input.route = routed.route;
				return;
			}
			if (event?.toolName === DELEGATE_TOOL_NAME) {
				// billion-context-pi owns acp_delegate's fixed roles, child process,
				// model inheritance, session files, cancellation, and notifications.
				// Do not let this router create a second model policy by silently
				// rewriting ACP input. A bad injected provider (for example Breeze
				// without a child-resolvable API key) makes the ACP child exit nonzero
				// and surfaces as `[acp_delegate FAILED ⚠️]`.
				//
				// Keep the old coupling only as an explicit opt-in for deployments that
				// validate every candidate provider in both parent and child contexts.
				const input = event.input;
				if (!input || typeof input !== "object") return;
				if (process.env.PI_ROUTE_ACP_DELEGATE === "1") {
					if (typeof input.model === "string") {
						input.model = applyBudgetModelPolicy(input.model);
					} else {
						const role = typeof input.agent === "string" ? input.agent.trim().toLowerCase() : "";
						const task = typeof input.task === "string" ? input.task : "";
						const model = delegateModelFor(role, task, coolingModels());
						if (model) input.model = model;
					}
					await confirmOpusModels(input, ctx, opusApproved);
				}
				return; // the fork's own bridge (billion-context-pi:delegate:v1) feeds task-dock.
			}
			if (!event || event.toolName !== "subagent_routed") return;
			const input = event.input;
			if (!input || typeof input !== "object") return;
			const cooling = coolingModels();
			const routeDecisions = new WeakMap<object, SubagentRouteDecision>();
			const routeOne = (item: any) => {
				const decision = routeItem(item, cooling);
				if (decision && item && typeof item === "object") routeDecisions.set(item, decision);
			};
			routeOne(input); // single mode
			if (Array.isArray(input.tasks)) for (const it of input.tasks) routeOne(it);
			if (Array.isArray(input.chain)) for (const it of input.chain) routeOne(it);

			if (ctx?.hasUI && ctx.ui?.confirm) await askPlannerOpus(input, ctx, opusApproved);
			await confirmOpusModels(input, ctx, opusApproved);

			// Keep route identity in the tool-call row, not in a separate statusline.
			try {
				const items = [
					input,
					...(Array.isArray(input.tasks) ? input.tasks : []),
					...(Array.isArray(input.chain) ? input.chain : []),
				].filter((it) => it && typeof it === "object" && (it.agent || it.model));
				if (items.length) {
					const routedItems = items.map((it: any) => ({
						agent: String(it.agent ?? "?"),
						model: typeof it.model === "string" ? it.model : undefined,
						contextBudget: it.contextBudget,
						routerFallbackFromModel:
							typeof it.routerFallbackFromModel === "string"
								? it.routerFallbackFromModel
								: undefined,
						routeEvidence: routeDecisions.get(it)?.routeEvidence,
						task: typeof it.task === "string" ? it.task : "task",
					}));
					routedCalls.set(event.toolCallId, routedItems);
					startRoutedStatus(ctx, event.toolCallId, routedItems);
					ctx?.ui?.requestRender?.();
				}
			} catch {
				/* task-dock is optional; never let a status write break delegation */
			}
		} catch {
			/* fail-open: never block delegation on a router error */
		}
	});

	// Finalize task-dock rows once this dispatch's result lands.
	pi.on("tool_result", (event: any, ctx?: any) => {
		try {
			if (event?.toolName !== "subagent_routed") return;
			// A background receipt is not a finished dispatch: its dock row stays running until the
			// background run completes and the subagent itself publishes the terminal state.
			if (event?.details?.background !== true) {
				finishRoutedStatus(
					ctx,
					event.toolCallId,
					Boolean(event?.isError || event?.result?.isError),
					event?.details,
				);
			}
			routedCalls.delete(event.toolCallId);
		} catch {
			/* status bar is optional */
		}
	});
}
