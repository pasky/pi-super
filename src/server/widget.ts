import { basename } from "node:path";
import type { TmuxWindow } from "./tmux.js";

/**
 * The Even G2 Dashboard widget (glasses/shell/widget/, docs/glasses.md): which pi agents
 * are working and which are done and waiting for the user, at a glance.
 *
 * The state is the one every other picker shows (tmux-switch, the app's drawer): the
 * @agent_state window option that the tmux-agent-state pi extension publishes. `done`
 * there already means "finished its turn and nobody has looked at it since" — a
 * session-window-changed hook (tmux-agent-seen) turns it into `idle` once the window is
 * visited — and a pi that asked a question has finished its turn too. So:
 * - working: a turn is running;
 * - done: waiting for the user, however long ago it finished, newest first;
 * - idle: looked at since, or never started: only counted, it is not news.
 * A window without a published state is no pi (or one without the extension) and is left out.
 */

export interface WidgetAgent {
	name: string;
	/** what it says it is doing: its pane title, "" when that says nothing */
	what: string;
	/** unix seconds of the last state change, 0 if unknown */
	since: number;
}

export interface WidgetSummary {
	working: WidgetAgent[];
	done: WidgetAgent[];
	idle: number;
}

/** The response, one field per text container (layout.json). */
export interface WidgetData {
	card_top: string;
	card_bottom: string;
	exp_top: string;
	exp_bottom: string;
}

/** Pixel width of a single line in the glasses font. */
export type Measure = (text: string) => number;

// Glyphs that are in the glasses' font (checked with pretext's getAdvW; ✓ and ✔ are not).
const ICON = { working: "●", done: "★", idle: "○" } as const;

// Window names that say nothing: pi's own default, a side agent's launch shell.
const GENERIC = new Set(["", "pi", "node", "bash", "zsh", "sh", "fish", "dash"]);

/**
 * pi titles itself "π - <session summary> - <dir>", or "π - <dir>" before there is a
 * summary. Greedy, so the split is at the last " - " (summaries contain dashes too) — the
 * same reading as the app's drawer (paneTitle in src/client/main.ts).
 */
function piTitle(title: string): { what: string; dir: string } | undefined {
	const full = /^\u03c0 - (.*) - (.*)$/.exec(title);
	if (full) return { what: full[1]!.trim(), dir: full[2]!.trim() };
	const bare = /^\u03c0 - (.*)$/.exec(title);
	return bare ? { what: "", dir: bare[1]!.trim() } : undefined;
}

const SHELL_TITLE = /^[^\s:@]+@[^\s:@]+:\s/;

export function agentOf(w: TmuxWindow): WidgetAgent {
	const title = w.paneTitle.trim();
	const pi = piTitle(title);
	// a side agent's window is "agent-<branch>": the branch is the name
	let name = w.name.replace(/^agent-/, "");
	if (GENERIC.has(w.name) || w.name === w.paneCmd) name = pi?.dir || basename(w.paneCwd) || w.name;
	const what = pi ? pi.what : SHELL_TITLE.test(title) ? "" : title;
	return { name, what, since: w.agentSince };
}

/** Windows (deduplicated by the caller across grouped sessions) into the widget's three piles. */
export function summarize(windows: TmuxWindow[]): WidgetSummary {
	const out: WidgetSummary = { working: [], done: [], idle: 0 };
	for (const w of windows) {
		if (w.agentState === "working") out.working.push(agentOf(w));
		else if (w.agentState === "done") out.done.push(agentOf(w));
		else if (w.agentState) out.idle++;
	}
	const newestFirst = (a: WidgetAgent, b: WidgetAgent) => b.since - a.since;
	out.working.sort(newestFirst);
	out.done.sort(newestFirst);
	return out;
}

export function age(since: number, now: number): string {
	if (!since) return "";
	const s = Math.max(0, Math.floor(now - since));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m`;
	if (s < 86400) return `${Math.floor(s / 3600)}h`;
	return `${Math.floor(s / 86400)}d`;
}

/**
 * Without pretext's font metrics: an upper bound, wide enough for the widest Latin glyphs,
 * so a line is cut too early rather than wrapping and pushing the next one off the card.
 */
export const roughMeasure: Measure = (text) => {
	let px = 0;
	for (const ch of text) px += ch.codePointAt(0)! < 0x80 ? 13 : 20;
	return px;
};

/** The glasses font's real metrics, when the package is installed. */
export async function loadMeasure(): Promise<Measure> {
	try {
		const { getTextWidth } = await import("@evenrealities/pretext");
		return getTextWidth;
	} catch {
		return roughMeasure;
	}
}

const bytes = (s: string) => Buffer.byteLength(s, "utf8");

/** One line that neither wraps (px) nor eats more than its share of the container (bytes). */
export function fit(text: string, px: number, maxBytes: number, measure: Measure): string {
	const ok = (s: string) => measure(s) <= px && bytes(s) <= maxBytes;
	if (ok(text)) return text;
	const cps = [...text];
	let lo = 0;
	let hi = cps.length;
	const cut = (n: number) => `${cps.slice(0, n).join("").trimEnd()}…`;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (ok(cut(mid))) lo = mid;
		else hi = mid - 1;
	}
	return cut(lo);
}

/**
 * Both views are two stacked containers of LINES lines each: a text container takes at most
 * 512 UTF-8 bytes of refreshed content, too little for ten lines of the expanded view. The
 * per-line byte cap keeps every container under that whatever the titles' script.
 */
const LINES = 5;
const LINE_BYTES = 100;
/** inner widths (layout.json) less a margin, so a line measured a pixel short still fits */
const CARD_PX = 328;
const EXPANDED_PX = 552;

/**
 * An agent's line, or two when there is room: the first ends at a word, the second carries on
 * indented. What an agent is doing rarely fits one line of the card.
 */
function itemLines(icon: string, a: WidgetAgent, now: number, rows: number, px: number, measure: Measure): string[] {
	const when = age(a.since, now);
	// the name keeps at most half the line, so there is always some of the what
	const name = fit(a.name, px / 2, LINE_BYTES / 2, measure);
	const head = `${icon} ${name}${when ? ` ${when}` : ""}`;
	const text = a.what ? `${head}: ${a.what}` : head;
	const ok = (s: string) => measure(s) <= px && bytes(s) <= LINE_BYTES;
	if (rows < 2 || ok(text)) return [fit(text, px, LINE_BYTES, measure)];
	const words = text.split(" ");
	let n = 1;
	while (n < words.length && ok(words.slice(0, n + 1).join(" "))) n++;
	const first = words.slice(0, n).join(" ");
	// a single word wider than the line: no word break to be had
	if (!ok(first)) return [fit(text, px, LINE_BYTES, measure)];
	return [first, fit(`  ${words.slice(n).join(" ")}`, px, LINE_BYTES, measure)];
}

/**
 * How many done and working items fit in `slots` lines: done (waiting for the user) comes
 * first and gets at least half the room, working takes what is left, and either side's unused
 * room goes to the other.
 */
export function share(done: number, working: number, slots: number): { done: number; working: number } {
	let d = Math.min(done, Math.max(Math.ceil(slots / 2), slots - working));
	const w = Math.min(working, slots - d);
	d = Math.min(done, slots - w);
	return { done: d, working: w };
}

/** The items `share` picked, in `slots` lines: lines still free give them a second line, done first. */
function list(s: WidgetSummary, slots: number, now: number, px: number, measure: Measure): { lines: string[]; done: number; working: number } {
	const room = share(s.done.length, s.working.length, slots);
	let spare = slots - room.done - room.working;
	const lines: string[] = [];
	const add = (icon: string, a: WidgetAgent) => {
		const got = itemLines(icon, a, now, spare > 0 ? 2 : 1, px, measure);
		spare -= got.length - 1;
		lines.push(...got);
	};
	for (const a of s.done.slice(0, room.done)) add(ICON.done, a);
	for (const a of s.working.slice(0, room.working)) add(ICON.working, a);
	return { lines, ...room };
}

function halves(lines: string[]): [string, string] {
	return [lines.slice(0, LINES).join("\n"), lines.slice(LINES, 2 * LINES).join("\n")];
}

export function widgetData(s: WidgetSummary, now: number, measure: Measure = roughMeasure): WidgetData {
	const idle = s.idle ? `${ICON.idle} ${s.idle} idle` : "";

	// Card: the items, and a last line for the idle count and whatever did not fit.
	const onCard = list(s, 2 * LINES - 1, now, CARD_PX, measure);
	const card = onCard.lines;
	if (card.length === 0) card.push("Nothing working or waiting.");
	const more = [
		s.done.length > onCard.done ? `+${s.done.length - onCard.done}${ICON.done}` : "",
		s.working.length > onCard.working ? `+${s.working.length - onCard.working}${ICON.working}` : "",
	].filter(Boolean);
	const footer = [more.join(" "), idle].filter(Boolean).join("  ");
	if (footer) card.push(footer);

	// Expanded: the totals, then the same lists with room for more of what each is doing.
	const header = [`${ICON.done} ${s.done.length} waiting`, `${ICON.working} ${s.working.length} working`, ...(idle ? [idle] : [])].join(
		"   ",
	);
	const total = s.done.length + s.working.length;
	// the last line says how many more when not everything fits (the header has the totals)
	const inList = list(s, total > 2 * LINES - 1 ? 2 * LINES - 2 : 2 * LINES - 1, now, EXPANDED_PX, measure);
	const expanded = [header, ...inList.lines];
	const shown = inList.done + inList.working;
	if (total > shown) expanded.push(`… and ${total - shown} more`);

	const [card_top, card_bottom] = halves(card);
	const [exp_top, exp_bottom] = halves(expanded);
	return { card_top, card_bottom, exp_top, exp_bottom };
}
