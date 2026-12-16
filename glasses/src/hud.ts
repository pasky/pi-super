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

/** how many entries are kept at all; far more than ever fit */
const KEEP = 12;

export class Hud {
	status = "";
	private entries: HudEntry[] = [];

	private readonly fits: Fits;
	constructor(fits: Fits = charBudget(380)) {
		this.fits = fits;
	}

	/** Add an entry, or update it in place (a reply that is still streaming). */
	upsert(entry: HudEntry): void {
		const text = entry.text.replace(/\s+/g, " ").trim();
		const i = this.entries.findIndex((e) => e.key === entry.key);
		if (!text) {
			if (i >= 0) this.entries.splice(i, 1);
			return;
		}
		if (i >= 0) this.entries[i] = { ...entry, text };
		else {
			if (entry.role === "reply") {
				const turn = this.entries.findLastIndex((e) => e.role === "caption") + 1;
				this.entries = [...this.entries.slice(0, turn), ...this.entries.slice(turn).filter((e) => e.role !== "spoken")];
			}
			this.entries.push({ ...entry, text });
			if (this.entries.length > KEEP) this.entries.shift();
		}
	}

	clear(): void {
		this.entries = [];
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
		const lines = this.entries.map((e) => `${e.tag}${e.text}`);
		const head = this.status;
		const compose = (body: string[]) => [head, ...body].filter(Boolean).join("\n");
		// whole entries, newest first, while they fit
		const shown: string[] = [];
		for (let i = lines.length - 1; i >= 0; i--) {
			const line = lines[i] as string;
			if (!this.fits(compose([line, ...shown]))) {
				// nothing shown yet: the newest entry alone is too long, so show its end — while a
				// reply streams, the end is the news
				if (shown.length === 0) shown.unshift(this.tail(line, head));
				break;
			}
			shown.unshift(line);
		}
		return compose(shown);
	}

	/** The longest end of `line` that fits under the head, word-aligned where possible. */
	private tail(line: string, head: string): string {
		const fitsWith = (s: string) => this.fits([head, s].filter(Boolean).join("\n"));
		let lo = 0;
		let hi = line.length;
		// smallest cut that fits
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (fitsWith(`…${line.slice(mid)}`)) hi = mid;
			else lo = mid + 1;
		}
		let cut = lo;
		const space = line.indexOf(" ", cut);
		if (space >= 0 && space - cut < 15) cut = space + 1;
		return cut === 0 ? line : `…${line.slice(cut)}`;
	}
}
