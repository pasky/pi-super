/**
 * What the glasses show: one status line, then the latest of the conversation — what the
 * call heard, what super said or spoke — as much as fits, newest at the bottom.
 *
 * Plain text only: the glasses have one firmware font, no emoji, and a text container that
 * scrolls by itself once it overflows (which would also eat the swipe gestures). So the text
 * is fitted to the screen here, with the firmware's own line breaking (`fits`).
 */
import type { ChatItem } from "../../src/client/meta.js";

export interface HudEntry {
	key: string;
	/** prefix: "you: ", "super: ", "> " (spoken by super) … */
	tag: string;
	text: string;
	/**
	 * caption: what the call heard (a turn starts); spoken: super's closing speak(), which its
	 * written reply to the same turn then makes redundant — the screen is ten lines.
	 */
	role?: "caption" | "spoken" | "reply";
}

/** Does this text fit the screen? Default: a character budget, for tests and a missing font. */
export type Fits = (text: string) => boolean;

export const charBudget =
	(max: number): Fits =>
	(text) =>
		text.length <= max;

/** how many entries are kept at all: what fits, plus the scrollback */
const KEEP = 60;

export class Hud {
	status = "";
	private entries: HudEntry[] = [];
	/**
	 * Scrollback: how many screen segments (see segments()) are hidden below the view;
	 * 0 = live, following the newest.
	 */
	private back = 0;
	/** segments on screen at the last render: one swipe moves a screenful */
	private shownCount = 1;
	/** the oldest segment was on screen at the last render: nothing further back */
	private atTop = false;

	private readonly fits: Fits;
	constructor(fits: Fits = charBudget(380)) {
		this.fits = fits;
	}

	/** Add an entry, or update it in place (a reply that is still streaming). */
	upsert(entry: HudEntry): void {
		const text = entry.text.replace(/\s+/g, " ").trim();
		const i = this.entries.findIndex((e) => e.key === entry.key);
		const before = this.back ? this.segments().length : 0;
		if (!text) {
			if (i >= 0) this.entries.splice(i, 1);
		} else if (i >= 0) this.entries[i] = { ...entry, text };
		else {
			if (entry.role === "reply") {
				const turn = this.entries.findLastIndex((e) => e.role === "caption") + 1;
				this.entries = [...this.entries.slice(0, turn), ...this.entries.slice(turn).filter((e) => e.role !== "spoken")];
			}
			this.entries.push({ ...entry, text });
			if (this.entries.length > KEEP) this.entries.shift();
		}
		// scrolled back, the view stays on what is being read while new text arrives below it
		if (this.back) this.back = Math.max(0, this.back + this.segments().length - before);
	}

	clear(): void {
		this.entries = [];
		this.back = 0;
	}

	/** Swipe back (up) / forward (down) through earlier messages; false at either end. */
	scroll(dir: "back" | "forward"): boolean {
		if (dir === "back" && this.atTop) return false;
		const max = Math.max(0, this.segments().length - 1);
		const step = Math.max(1, this.shownCount);
		const next = dir === "back" ? Math.min(max, this.back + step) : Math.max(0, this.back - step);
		if (next === this.back) return false;
		this.back = next;
		return true;
	}

	/** Back to the newest. */
	live(): void {
		this.back = 0;
	}

	get scrolledBack(): boolean {
		return this.back > 0;
	}

	/** One conversation item as an entry, or undefined if the glasses do not show its kind. */
	static fromItem(item: ChatItem): HudEntry | undefined {
		const text = item.text ?? "";
		switch (item.kind) {
			case "assistant":
				// "all quiet, nothing pending" after each server restart: not news
				if (item.internal) return undefined;
				return { key: `m${item.id}`, tag: "super: ", text, role: "reply" };
			case "speak":
				return { key: `m${item.id}`, tag: item.speech === "status" ? "~ " : "> ", text, ...(item.speech === "final" ? { role: "spoken" } : {}) };
			default:
				// user: the call's own caption already showed it; tool: the status line says it;
				// system: bookkeeping ("meta agent started") the screen has no room for
				return undefined;
		}
	}

	render(): string {
		const segs = this.segments();
		this.back = Math.min(this.back, Math.max(0, segs.length - 1));
		const head = this.header();
		const compose = (body: string[]) => [head, ...body].filter(Boolean).join("\n");
		const end = segs.length - this.back;
		// whole segments ending at `end`, newest first, while they fit
		const shown: string[] = [];
		for (let i = end - 1; i >= 0; i--) {
			const seg = segs[i] as string;
			if (shown.length > 0 && !this.fits(compose([seg, ...shown]))) break;
			shown.unshift(seg);
		}
		this.shownCount = shown.length;
		this.atTop = end - shown.length <= 0;
		return compose(shown);
	}

	/** the status line; scrolled back, it says so and how to get back */
	private header(): string {
		return this.back ? "↑ earlier · swipe ↓ / tap: latest" : this.status;
	}

	/**
	 * The conversation as screen-sized pieces: an entry that fits is one, a longer one is cut
	 * into pages (word-aligned, each fitting under a status line), so scrolling can reach
	 * every part of a long reply.
	 */
	private segments(): string[] {
		const out: string[] = [];
		for (const e of this.entries) out.push(...this.pages(`${e.tag}${e.text}`));
		return out;
	}

	/** pages() measures a lot (every render): the same line cuts the same way */
	private readonly pageCache = new Map<string, string[]>();

	private pages(line: string): string[] {
		// a page must fit under whichever head is showing: the status, or the scrolled-back one
		const scrolled = "↑ earlier · swipe ↓ / tap: latest";
		const head = this.status.length > scrolled.length ? this.status : scrolled;
		const key = `${head.length}\u0000${line}`;
		const hit = this.pageCache.get(key);
		if (hit) return hit;
		const result = this.cut(line, head);
		if (this.pageCache.size > 400) this.pageCache.clear();
		this.pageCache.set(key, result);
		return result;
	}

	private cut(line: string, head: string): string[] {
		const fitsAlone = (s: string) => this.fits(`${head}\n${s}`);
		if (fitsAlone(line)) return [line];
		const out: string[] = [];
		let rest = line;
		while (rest && !fitsAlone(rest)) {
			// longest prefix that fits, word-aligned where possible
			let lo = 1;
			let hi = rest.length;
			while (lo < hi) {
				const mid = (lo + hi + 1) >> 1;
				if (fitsAlone(`${rest.slice(0, mid)}…`)) lo = mid;
				else hi = mid - 1;
			}
			let cut = lo;
			const space = rest.lastIndexOf(" ", cut);
			if (space > cut - 15 && space > 0) cut = space;
			out.push(`${rest.slice(0, cut).trimEnd()}…`);
			rest = `…${rest.slice(cut).trimStart()}`;
		}
		if (rest) out.push(rest);
		return out;
	}
}
