import { EventEmitter } from "node:events";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type ChatItem, providerErrorText } from "./meta.js";
import { projectOf } from "./projects.js";
import type { Tmux } from "./tmux.js";

/**
 * Direct mode: the chat (and the call) talks to one pi in one tmux window instead of to
 * super.
 *
 * That pi is the user's own TUI session and must stay exactly that — usable from the
 * desktop, in tmux, untouched. So nothing here owns it: we *read* its session file (the
 * one structured record of the conversation pi keeps anyway) and *type* into its pane,
 * exactly as a person at the keyboard would. No RPC, no extension required.
 */

/** cap on what one direct chat holds; the session file keeps the rest */
const MAX_ITEMS = 400;
/** what a voice call is handed of one reply — the screen has all of it */
const MAX_SPOKEN = 3000;
const TOOL_RESULT_PREVIEW = 400;
const TAIL_MS = 750;
/** re-locating the session (a /new, a /resume) is a heavier probe, so less often */
const PROBE_MS = 4000;

type Content = string | Array<{ type?: string; text?: string; name?: string; id?: string; arguments?: unknown }>;

export interface SessionEntry {
	type?: string;
	id?: string;
	parentId?: string | null;
	timestamp?: string;
	summary?: string;
	message?: {
		role?: string;
		content?: Content;
		stopReason?: string;
		errorMessage?: string;
		toolCallId?: string;
		isError?: boolean;
		command?: string;
		output?: string;
		exitCode?: number;
		display?: boolean;
		summary?: string;
	};
}

/** a ChatItem before it has an id (distributive: Omit on the union itself loses the variants) */
type NewItem = ChatItem extends infer T ? (T extends ChatItem ? Omit<T, "id"> : never) : never;

export interface Speak {
	message: string;
	kind: "status" | "final";
	/** when pi wrote it (epoch ms), if the entry says */
	at?: number;
}

function textOf(content: Content | undefined): string {
	if (typeof content === "string") return content.trim();
	return (content ?? [])
		.map((c) => (c.type === "text" ? (c.text ?? "") : c.type === "image" ? "🖼" : ""))
		.filter(Boolean)
		.join("\n")
		.trim();
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * The active branch of a pi session, as chat items.
 *
 * A session file is a tree (`/tree` branches in place), so "the conversation" is the path
 * from the current leaf back to the root — not the file read top to bottom, which would
 * interleave abandoned branches into it. pi appends at the leaf, so the last entry *is* the
 * leaf, and a new entry whose parent is not the leaf means the user moved in the tree.
 */
export class SessionView {
	readonly items: ChatItem[] = [];
	private nextId = 0;
	private readonly tools = new Map<string, ChatItem>();
	leaf: string | undefined;
	/** inferred from the last message: pi owes an assistant reply */
	busy = false;

	/** `out`, if given, collects what a live reader would have been told, in order. */
	static fromText(text: string, out?: { items: ChatItem[]; speak: Speak[] }): SessionView {
		const view = new SessionView();
		const entries: SessionEntry[] = [];
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			try {
				const e = JSON.parse(line) as SessionEntry;
				if (e.type !== "session") entries.push(e);
			} catch {
				// a torn line costs that line, not the conversation
			}
		}
		const byId = new Map<string, SessionEntry>();
		for (const e of entries) if (e.id) byId.set(e.id, e);
		let path: SessionEntry[];
		const last = entries.at(-1);
		if (!last?.id) path = entries; // v1 sessions were linear and had no ids
		else {
			path = [];
			const seen = new Set<string>();
			for (let e: SessionEntry | undefined = last; e?.id && !seen.has(e.id); e = e.parentId ? byId.get(e.parentId) : undefined) {
				seen.add(e.id);
				path.push(e);
			}
			path.reverse();
		}
		for (const e of path) view.apply(e, out);
		view.leaf = last?.id;
		return view;
	}

	/** A note of our own (not from the session file). */
	push(item: NewItem): ChatItem {
		const full = { ...item, id: ++this.nextId } as ChatItem;
		this.items.push(full);
		this.trim();
		return full;
	}

	/**
	 * Apply one entry. `out` (live entries only) collects what changed and what a call
	 * should hear. Returns false when the entry does not continue the current branch: the
	 * caller must rebuild from the file.
	 */
	append(entry: SessionEntry, out: { items: ChatItem[]; speak: Speak[] }): boolean {
		if (entry.type === "session") return true;
		if (entry.id && this.leaf !== undefined && entry.parentId !== this.leaf) return false;
		if (entry.id) this.leaf = entry.id;
		this.apply(entry, out);
		return true;
	}

	private apply(entry: SessionEntry, out?: { items: ChatItem[]; speak: Speak[] }): void {
		const add = (item: NewItem): ChatItem => {
			const full = this.push(item);
			out?.items.push(full);
			return full;
		};
		if (entry.type === "compaction") {
			add({ kind: "system", text: "context compacted" });
			return;
		}
		if (entry.type === "branch_summary") {
			add({ kind: "system", text: `moved to another branch: ${clip(entry.summary ?? "", 300)}` });
			return;
		}
		if (entry.type !== "message" || !entry.message) return;
		const m = entry.message;
		const at = entry.timestamp ? Date.parse(entry.timestamp) || undefined : undefined;
		switch (m.role) {
			case "user": {
				const text = textOf(m.content);
				if (text) add({ kind: "user", text });
				this.busy = true;
				return;
			}
			case "assistant": {
				const text = textOf(m.content);
				if (text) add({ kind: "assistant", text, done: true });
				for (const c of typeof m.content === "string" ? [] : (m.content ?? [])) {
					if (c.type !== "toolCall") continue;
					const item = add({ kind: "tool", name: String(c.name ?? "?"), args: c.arguments });
					if (c.id) this.tools.set(c.id, item);
				}
				this.busy = m.stopReason === "toolUse";
				if (m.stopReason === "error") add({ kind: "system", text: `model error: ${clip(String(m.errorMessage ?? "unknown"), 300)}` });
				if (m.stopReason === "aborted") add({ kind: "system", text: "interrupted" });
				if (!out) return;
				// Narration between tool calls is context for the voice, not something to read
				// out; the turn's last word is the answer.
				const say = (kind: Speak["kind"], message: string) => out.speak.push(at ? { kind, message, at } : { kind, message });
				if (m.stopReason === "toolUse") {
					if (text) say("status", clip(text, MAX_SPOKEN));
				} else if (m.stopReason === "error") {
					say("final", `The agent's model call failed: ${providerErrorText(String(m.errorMessage ?? "unknown"))}`);
				} else if (m.stopReason === "aborted") {
					say("final", "The agent was interrupted.");
				} else if (text) {
					say("final", text.length > MAX_SPOKEN ? `${text.slice(0, MAX_SPOKEN)}… (the rest is in the chat)` : text);
				}
				return;
			}
			case "toolResult": {
				const item = m.toolCallId ? this.tools.get(m.toolCallId) : undefined;
				if (m.toolCallId) this.tools.delete(m.toolCallId);
				// trimmed out of the chat already: re-sending it would re-add it at the bottom
				if (!item || item.kind !== "tool" || !this.items.includes(item)) return;
				item.result = clip(textOf(m.content), TOOL_RESULT_PREVIEW);
				item.error = m.isError === true;
				out?.items.push(item);
				return;
			}
			case "bashExecution":
				add({ kind: "tool", name: "!", args: { command: m.command }, result: clip(m.output ?? "", TOOL_RESULT_PREVIEW), error: (m.exitCode ?? 0) !== 0 });
				return;
			case "custom":
				if (m.display) {
					const text = textOf(m.content);
					if (text) add({ kind: "system", text: clip(text, 300) });
				}
				return;
		}
	}

	/** Tool chatter goes first, as in MetaAgent: the user's own words exist nowhere else on screen. */
	private trim(): void {
		let excess = this.items.length - MAX_ITEMS;
		for (let i = 0; i < this.items.length && excess > 0; ) {
			if (this.items[i]?.kind === "tool") {
				this.items.splice(i, 1);
				excess--;
			} else i++;
		}
		if (excess > 0) this.items.splice(0, excess);
	}
}

// ------------------------------------------------------------------ locating

export interface PiProcess {
	pid: number;
	cwd: string;
	env: Record<string, string>;
	/** pi owns the terminal: not suspended, not behind a subshell or an editor it spawned */
	foreground: boolean;
	/** epoch ms */
	startedAt: number;
}

/** /proc/<pid>/stat starttime is in clock ticks since boot; USER_HZ is 100 on every Linux we run on */
function bootTime(): number {
	const m = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
	return m ? Number(m[1]) * 1000 : 0;
}

function children(pid: number): number[] {
	try {
		const out: number[] = [];
		for (const tid of readdirSync(`/proc/${pid}/task`)) {
			for (const c of readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").trim().split(/\s+/)) if (c) out.push(Number(c));
		}
		return out;
	} catch {
		return [];
	}
}

/** Linux only: without /proc, undefined, and the caller falls back on what tmux knows. */
export function procAvailable(): boolean {
	return existsSync("/proc/self/stat");
}

/**
 * The pi process in a pane, found by walking the pane's process tree. Breadth-first, so a
 * pi that the pi runs from its bash tool does not shadow it. pi sets its process title,
 * so comm is "pi" whether it was started as `pi`, `node cli.js` or from a side-agent's
 * launch script (whose pane tmux names after the script's bash).
 */
export function findPi(panePid: number, paneTty?: string): PiProcess | undefined {
	let tty: number | undefined;
	try {
		tty = paneTty ? statSync(paneTty).rdev : undefined;
	} catch {
		// no such tty: nothing in this pane can own it
		return undefined;
	}
	const queue = [panePid];
	for (let i = 0; i < queue.length && i < 200; i++) {
		const pid = queue[i]!;
		try {
			if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "pi") {
				const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
				// fields after the parenthesised comm: state ppid pgrp session tty_nr tpgid
				const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				const env: Record<string, string> = {};
				for (const kv of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
					const eq = kv.indexOf("=");
					if (eq > 0) env[kv.slice(0, eq)] = kv.slice(eq + 1);
				}
				// A child in pi's own group *reading the terminal* has it instead of pi: the
				// external editor (Ctrl-G), which would get the paste. Only reading counts — pi's
				// grep/find run rg/fd in its group too, with stdin ignored, and steering pi during a
				// long search is exactly what should keep working.
				const sharing = children(pid).some((c) => {
					try {
						const cs = readFileSync(`/proc/${c}/stat`, "utf8");
						if (cs.slice(cs.lastIndexOf(")") + 2).split(" ")[2] !== f[2]) return false;
						const input = readlinkSync(`/proc/${c}/fd/0`);
						return paneTty ? input === paneTty : input.startsWith("/dev/pts/") || input.startsWith("/dev/tty");
					} catch {
						return false;
					}
				});
				return {
					pid,
					cwd: readlinkSync(`/proc/${pid}/cwd`),
					env,
					// its own group is the terminal's foreground group — and that terminal is this
					// pane's, not one it was handed elsewhere (a pi inside an ssh, say)
					foreground: f[0] !== "T" && f[2] === f[5] && (tty === undefined || Number(f[4]) === tty) && !sharing,
					// field 22 overall, 20th after the comm
					startedAt: bootTime() + (Number(f[19]) / 100) * 1000,
				};
			}
		} catch {
			// exited under us, or not ours to read
		}
		queue.push(...children(pid));
	}
	return undefined;
}

/**
 * Where a pi started in `cwd` keeps its sessions, mirroring pi's own precedence:
 * PI_CODING_AGENT_SESSION_DIR, then the `sessionDir` setting (project, then global;
 * relative to the cwd), then the per-cwd default under the agent dir. `--session-dir` on
 * the command line cannot be recovered (pi overwrites its argv with the process title).
 */
export function sessionDirFor(cwd: string, env: Record<string, string | undefined>, home = homedir()): string {
	const expand = (p: string): string => (p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : resolve(cwd, p));
	if (env.PI_CODING_AGENT_SESSION_DIR) return expand(env.PI_CODING_AGENT_SESSION_DIR);
	const agentDir = env.PI_CODING_AGENT_DIR ? expand(env.PI_CODING_AGENT_DIR) : join(home, ".pi", "agent");
	for (const settings of [join(cwd, ".pi", "settings.json"), join(agentDir, "settings.json")]) {
		try {
			const dir = (JSON.parse(readFileSync(settings, "utf8")) as { sessionDir?: unknown }).sessionDir;
			if (typeof dir === "string" && dir) return expand(dir);
		} catch {
			// no such settings, or not JSON: the next one decides
		}
	}
	return join(agentDir, "sessions", `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
}

function readHead(file: string, bytes: number): string {
	const fd = openSync(file, "r");
	try {
		const buf = Buffer.alloc(bytes);
		return buf.subarray(0, readSync(fd, buf, 0, bytes, 0)).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

function readTail(file: string, bytes: number): string {
	const fd = openSync(file, "r");
	try {
		const size = statSync(file).size;
		const start = Math.max(0, size - bytes);
		const buf = Buffer.alloc(size - start);
		const text = buf.subarray(0, readSync(fd, buf, 0, buf.length, start)).toString("utf8");
		// the first line is almost certainly cut in half
		return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
	} finally {
		closeSync(fd);
	}
}

const normalize = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The pane's text as lines worth matching: long enough to be specific, once each. */
export function screenLines(screen: string): string[] {
	return [...new Set(screen.split("\n").map(normalize))].filter((l) => l.length >= 20);
}

/**
 * How much of what is on the screen this session's recent entries account for. Counted
 * from the screen's side, line by line: a pi only shows the *tail* of a long reply, and it
 * re-wraps and renders markdown, so a line it drew is a run of the message's letters and
 * digits — but the message's beginning is usually long gone off the top.
 */
export function screenScore(sessionTail: string, lines: string[]): number {
	const corpus: string[] = [];
	for (const line of sessionTail.split("\n")) {
		try {
			const m = (JSON.parse(line) as SessionEntry).message;
			if (!m) continue;
			corpus.push(normalize(textOf(m.content)));
			if (m.command) corpus.push(normalize(m.command));
			if (m.output) corpus.push(normalize(m.output));
			if (typeof m.content !== "string")
				for (const c of m.content ?? []) if (c.type === "toolCall") corpus.push(normalize(JSON.stringify(c.arguments ?? "")));
		} catch {
			// partial line
		}
	}
	const text = corpus.join(" \n ");
	return lines.filter((l) => text.includes(l)).length;
}

/** what any pi's tail is scored on; a screenful of entries fits comfortably */
const TAIL_BYTES = 96 * 1024;
/** a cold start in a crowded session dir scores at most this many files */
const MAX_COLD_CANDIDATES = 200;
/** fresh files weighed per probe (a pi's subagents can write many at once) */
const MAX_CHALLENGERS = 20;
/** an idle session switch (/resume) is looked for this rarely, among this many files */
const RESCAN_MS = 30_000;
const MAX_RESCAN_CANDIDATES = 50;

/**
 * Which session file a pi that does not publish one (see PaneChat.probe) is writing.
 *
 * The file name says nothing about the process, and "the newest file of that cwd" is wrong
 * in exactly the cases that matter: a resumed week-old session, two pis in one directory,
 * and a pi whose subagents keep writing fresher sessions of their own right next to it. So
 * the screen decides — the session whose entries account for most of what the pane shows —
 * and the decision sticks: later only files written since are allowed to challenge it, and
 * only by matching strictly more.
 */
export class SessionLocator {
	/** file -> cwd from its header (headers never change) */
	private readonly headers = new Map<string, string | null>();
	private current: string | undefined;
	/** newest mtime already weighed against `current` */
	private seen = 0;
	/** the screen a rescan last looked at, and when: one rescan per changed screen, at most per RESCAN_MS */
	private lastRescan = "";
	private lastRescanAt = 0;

	private cwdOf(file: string): string | null {
		let cwd = this.headers.get(file);
		if (cwd !== undefined) return cwd;
		try {
			const header = JSON.parse(readHead(file, 4096).split("\n", 1)[0] ?? "") as { type?: string; cwd?: string };
			cwd = header.type === "session" && header.cwd ? resolve(header.cwd) : null;
		} catch {
			// half-written (pi creating it right now) or unreadable: ask again next time
			return null;
		}
		if (this.headers.size > 5000) this.headers.clear();
		this.headers.set(file, cwd);
		return cwd;
	}

	async locate(dir: string, cwd: string, startedAt: number, screen: () => Promise<string>): Promise<string | undefined> {
		let files: Array<{ file: string; mtime: number }>;
		try {
			files = [];
			for (const f of readdirSync(dir)) {
				if (!f.endsWith(".jsonl")) continue;
				const file = join(dir, f);
				try {
					files.push({ file, mtime: statSync(file).mtimeMs });
				} catch {
					// deleted between the listing and the stat
				}
			}
		} catch {
			return undefined;
		}
		files.sort((a, b) => b.mtime - a.mtime);
		const ours = files.filter((f) => this.cwdOf(f.file) === cwd);
		const newest = ours[0]?.mtime ?? 0;
		let lines: string[] | undefined;
		const score = async (file: string): Promise<number> => {
			lines ??= screenLines(await screen());
			try {
				return screenScore(readTail(file, TAIL_BYTES), lines);
			} catch {
				return -1;
			}
		};

		if (this.current && ours.some((f) => f.file === this.current)) {
			const challengers = ours.filter((f) => f.file !== this.current && f.mtime > this.seen);
			this.seen = Math.max(this.seen, newest);
			if (challengers.length === 0) {
				// A /resume writes nothing, so no file announces it: only the screen does. When the
				// held session no longer accounts for a screen that has changed, look again.
				// Bounded: it reads other files, and a screen that keeps changing (a progress
				// counter) must not turn every probe into a stall of the whole server.
				if (Date.now() - this.lastRescanAt < RESCAN_MS) return this.current;
				lines = screenLines(await screen());
				const key = lines.join("\n");
				if (lines.length < 3 || key === this.lastRescan) return this.current;
				const held = await score(this.current);
				// most of the screen is the held session: nothing to look for
				if (held * 2 >= lines.length) return this.current;
				this.lastRescan = key;
				this.lastRescanAt = Date.now();
				let best = this.current;
				let bestScore = held;
				for (const c of ours.slice(0, MAX_RESCAN_CANDIDATES)) {
					if (c.file === this.current) continue;
					const s = await score(c.file);
					if (s > bestScore && s >= held + 2) [best, bestScore] = [c.file, s];
				}
				this.current = best;
				return this.current;
			}
			// Strictly better by a margin: two sessions that each happen to match a stray line
			// would otherwise take turns, and every turn re-sends the whole chat.
			const held = await score(this.current);
			let best = this.current;
			let bestScore = held;
			for (const c of challengers.slice(0, MAX_CHALLENGERS)) {
				const s = await score(c.file);
				if (s > bestScore && (s >= held + 2 || held === 0)) [best, bestScore] = [c.file, s];
			}
			this.current = best;
			return best;
		}

		// Cold: a pi that has talked since it started wrote its file since then, so those go
		// first; one that has only been resumed could be on any of them.
		this.seen = newest;
		if (ours.length <= 1) {
			this.current = ours[0]?.file;
			return this.current;
		}
		const recent = ours.filter((f) => f.mtime >= startedAt - 5000).slice(0, MAX_CHALLENGERS);
		const pool = recent.length > 0 ? recent : ours.slice(0, MAX_COLD_CANDIDATES);
		let best = pool[0]!.file;
		let bestScore = await score(best);
		for (const c of pool.slice(1)) {
			const s = await score(c.file);
			if (s > bestScore) [best, bestScore] = [c.file, s];
		}
		// Nothing on screen matched among the fresh ones (a cleared screen, a /new that has
		// not been answered yet): a resumed session may still be the one on display.
		if (bestScore <= 0 && recent.length > 0) {
			for (const c of ours.slice(0, MAX_COLD_CANDIDATES)) {
				if (pool.includes(c)) continue;
				const s = await score(c.file);
				if (s > bestScore) [best, bestScore] = [c.file, s];
			}
		}
		this.current = best;
		return best;
	}
}

// ------------------------------------------------------------------ the chat

export interface PaneTarget {
	window: string;
	pane: string;
	cwd: string;
	/** what to call it on screen and on a call: the project, plus the worktree */
	label: string;
}

const PROBE_FORMAT = [
	"#{pane_id}",
	"#{pane_pid}",
	"#{pane_current_path}",
	"#{@agent_state}",
	"#{@agent_session}",
	"#{pane_current_command}",
	"#{pane_in_mode}",
	"#{pane_tty}",
].join("\n");

/** a session file is read from its end, so one huge session cannot stall the server */
const LOAD_BYTES = 8 * 1024 * 1024;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One submission per pane at a time, whoever sends it: paste and Enter are two tmux calls,
 * and two prompts interleaved between them would be one garbled prompt (or one sent early).
 */
const paneLocks = new Map<string, Promise<void>>();
async function withPaneLock<T>(pane: string, fn: () => Promise<T>): Promise<T> {
	const before = paneLocks.get(pane) ?? Promise.resolve();
	let release!: () => void;
	const mine = new Promise<void>((r) => (release = r));
	const chained = before.then(() => mine);
	paneLocks.set(pane, chained);
	await before;
	try {
		return await fn();
	} finally {
		release();
		if (paneLocks.get(pane) === chained) paneLocks.delete(pane);
	}
}

/**
 * One direct conversation, for one client. Events: item, state, speak, reset (the session
 * changed under us: re-send the whole transcript), gone (the pane no longer exists).
 *
 * Addressed by window, pinned to a pane: the window's pi is whatever pane was active when
 * the chat opened, and switching the active split later must not redirect the typing.
 */
export class PaneChat extends EventEmitter {
	private view = new SessionView();
	private locator = new SessionLocator();
	private file: string | undefined;
	private ino = 0;
	private offset = 0;
	private timer: ReturnType<typeof setInterval> | undefined;
	private ticking = false;
	private lastProbe = 0;
	private agentState = "";
	private paneCmd = "";
	private inMode = false;
	private paneTty = "";
	private pi: PiProcess | undefined;
	private piWasRunning = true;
	private lastState = "";
	private started = false;
	private disposed = false;
	target: PaneTarget | undefined;

	/**
	 * `window` is the address the client uses: a pane id (%N, what the app sends, so that a
	 * reconnect or a voice call means this very pane) or a window id (@N, its active pane).
	 */
	constructor(
		private readonly tmux: Tmux,
		readonly window: string,
	) {
		super();
	}

	get transcript(): ChatItem[] {
		return this.view.items;
	}

	private startedAt = 0;

	get running(): boolean {
		// Without /proc only tmux can say, and only the pane's command is evidence enough to
		// type at: a window's @agent_state can outlive its pi, and the shell left behind would
		// run whatever we typed.
		return procAvailable() ? this.pi !== undefined : this.paneCmd === "pi";
	}

	get state(): { running: boolean; busy: boolean } {
		// the extension's word beats inference from the file, which lags a steer or a retry
		const busy = this.agentState ? this.agentState === "working" : this.view.busy;
		return { running: this.running, busy: this.running && busy };
	}

	/** Resolves once the transcript is loaded; rejects if the window holds no pi. */
	async start(): Promise<void> {
		await this.probe();
		if (this.disposed) throw new Error("closed");
		if (!this.target) throw new Error(`no such window: ${this.window}`);
		if (!this.running) throw new Error("there is no pi running in that window");
		this.started = true;
		this.startedAt = Date.now();
		this.lastState = JSON.stringify(this.state);
		this.timer = setInterval(() => void this.tick(), TAIL_MS);
		this.timer.unref?.();
	}

	dispose(): void {
		this.disposed = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.removeAllListeners();
	}

	private async tick(): Promise<void> {
		if (this.ticking || this.disposed) return;
		this.ticking = true;
		try {
			if (Date.now() - this.lastProbe > PROBE_MS) await this.probe();
			if (this.disposed) return;
			this.tail();
			const state = JSON.stringify(this.state);
			if (state !== this.lastState) {
				this.lastState = state;
				this.emit("state", this.state);
			}
		} catch (err) {
			this.emit("log", `pane chat ${this.window}: ${String((err as Error).message)}\n`);
		} finally {
			this.ticking = false;
		}
	}

	/** Look at the pane now rather than at the last poll (before briefing a call, say). */
	refresh(): Promise<void> {
		return this.probe();
	}

	/** Where the pane is, what runs in it and which session file that is. */
	private async probe(): Promise<void> {
		this.lastProbe = Date.now();
		const out = await this.tmux.tryRun(["display-message", "-p", "-t", this.target?.pane ?? this.window, PROBE_FORMAT]);
		if (this.disposed) return;
		const f = out?.split("\n");
		if (!f || f.length < 8 || !f[0]) {
			if (this.target) this.emit("gone");
			this.target = undefined;
			this.pi = undefined;
			return;
		}
		const [pane, panePid, cwd, agentState, published, paneCmd, inMode, paneTty] = f as [string, string, string, string, string, string, string, string];
		this.agentState = agentState;
		this.paneCmd = paneCmd;
		this.inMode = inMode === "1";
		this.paneTty = paneTty;
		const prevPid = this.pi?.pid;
		this.pi = procAvailable() ? findPi(Number(panePid), paneTty) : undefined;
		const piCwd = this.pi?.cwd ?? cwd;
		if (!this.target || this.target.cwd !== piCwd) {
			const project = await projectOf(piCwd);
			if (this.disposed) return;
			this.target = {
				window: this.window,
				pane,
				cwd: piCwd,
				label: `${project.label}${project.worktree !== undefined ? ` ⎇${project.worktree}` : ""}`,
			};
		}
		if (this.running !== this.piWasRunning) {
			this.piWasRunning = this.running;
			this.note(this.running ? "pi is running again" : "pi is no longer running in this window");
		} else if (prevPid !== undefined && this.pi && this.pi.pid !== prevPid) {
			// a different pi: what the old one was writing says nothing about this one
			this.note("a new pi is running in this window");
			this.locator = new SessionLocator();
		}
		// A pi that publishes its session file (@agent_session, see README) is exact;
		// otherwise the file is inferred, and only while a pi is there to infer it from.
		let file = published || undefined;
		if (!file && this.pi) {
			const pi = this.pi;
			file = await this.locator.locate(sessionDirFor(pi.cwd, pi.env), pi.cwd, pi.startedAt, () =>
				// the visible screen only: scrollback keeps whatever was there before a /resume
				this.tmux.capture(pane).catch(() => ""),
			);
		}
		if (this.disposed) return;
		if (file && file !== this.file) {
			const out = { items: [] as ChatItem[], speak: [] as Speak[] };
			this.load(file, out);
			// including the first file found after start(): a new session is only written once
			// it has an answer, and that answer would otherwise never reach the screen
			if (this.started) {
				this.emit("reset");
				// …nor the call — if it was said while we watched: a /resume of an old session
				// loads answers that were heard long ago
				const final = out.speak.filter((x) => x.kind === "final").at(-1);
				if (final && (final.at ?? 0) >= this.startedAt - 5000) this.emit("speak", { kind: final.kind, message: final.message });
			}
		}
	}

	private load(file: string, out?: { items: ChatItem[]; speak: Speak[] }): void {
		this.file = file;
		let text = "";
		let end = 0;
		try {
			const fd = openSync(file, "r");
			try {
				const st = statSync(file);
				this.ino = st.ino;
				const start = Math.max(0, st.size - LOAD_BYTES);
				const buf = Buffer.alloc(st.size - start);
				const n = readSync(fd, buf, 0, buf.length, start);
				const last = buf.subarray(0, n).lastIndexOf(0x0a) + 1;
				// read from the middle: the first line is a fragment, and the branch walk simply
				// stops where the window does
				const first = start > 0 ? buf.indexOf(0x0a) + 1 : 0;
				text = buf.subarray(first, Math.max(first, last)).toString("utf8");
				end = start + last;
			} finally {
				closeSync(fd);
			}
		} catch {
			// pi only creates the file once the conversation has an answer in it
			this.ino = 0;
		}
		this.view = SessionView.fromText(text, out);
		this.offset = end;
	}

	private reload(): void {
		if (!this.file) return;
		this.load(this.file);
		this.emit("reset");
	}

	private tail(): void {
		const file = this.file;
		if (!file) return;
		let st: { size: number; ino: number };
		try {
			st = statSync(file);
		} catch {
			return; // not written yet
		}
		// replaced (a rewrite is a new inode) or cut short: what we hold describes another file
		if ((this.ino && st.ino !== this.ino) || st.size < this.offset) return this.reload();
		if (st.size === this.offset) return;
		if (!this.ino) this.ino = st.ino;
		if (st.size - this.offset > LOAD_BYTES) return this.reload();
		const fd = openSync(file, "r");
		let chunk: string;
		try {
			const buf = Buffer.alloc(st.size - this.offset);
			const n = readSync(fd, buf, 0, buf.length, this.offset);
			// up to the last complete line; a line being written is read whole next time
			const end = buf.subarray(0, n).lastIndexOf(0x0a) + 1;
			chunk = buf.subarray(0, end).toString("utf8");
			this.offset += end;
		} finally {
			closeSync(fd);
		}
		const out = { items: [] as ChatItem[], speak: [] as Speak[] };
		for (const line of chunk.split("\n")) {
			if (!line.trim()) continue;
			let entry: SessionEntry;
			try {
				entry = JSON.parse(line) as SessionEntry;
			} catch {
				continue;
			}
			if (!this.view.append(entry, out)) {
				// the user moved in the tree: the conversation on screen is a different one now
				return this.reload();
			}
		}
		for (const item of out.items) this.emit("item", item);
		for (const s of out.speak) this.emit("speak", { kind: s.kind, message: s.message });
	}

	/** Put a note in this chat only. */
	note(text: string): void {
		this.emit("item", this.view.push({ kind: "system", text }));
	}

	/**
	 * Type the prompt into the pi's editor and submit it — the same thing the user would
	 * do at the desk. While pi is working, Enter queues it as steering, which is what a
	 * follow-up said mid-turn means anyway.
	 */
	async prompt(text: string): Promise<void> {
		const pane = this.target?.pane;
		if (!pane) throw new Error("that window is gone");
		await withPaneLock(pane, async () => {
			if (this.disposed) throw new Error("this chat was closed");
			await this.probe();
			this.assertTypable();
			// copy-mode would swallow the paste as navigation keys
			if (this.inMode) await this.tmux.run(["copy-mode", "-q", "-t", pane]);
			await this.tmux.pasteText(pane, text, { bracketed: true });
			await sleep(150);
			// Again, right before the one key that would make a shell *run* the text: pi may have
			// exited in between. A paste that lands at a prompt just sits on the line.
			if (procAvailable()) this.pi = this.pi ? findPi(this.pi.pid, this.paneTty) : undefined;
			else this.paneCmd = (await this.tmux.tryRun(["display-message", "-p", "-t", pane, "#{pane_current_command}"]))?.trim() ?? "";
			this.assertTypable();
			await this.tmux.sendKeys(pane, ["Enter"]);
		});
		if (this.state.busy) this.note(`queued for pi (it is still working): ${clip(text.replace(/\s+/g, " "), 80)}`);
	}

	private assertTypable(): void {
		if (!this.target) throw new Error("that window is gone");
		// Typing into whatever replaced pi — a shell, most likely — would *run* the prompt.
		if (!this.running) throw new Error("pi is not running in that window any more");
		if (this.pi && !this.pi.foreground) throw new Error("pi does not have that terminal right now (suspended, in its editor, or running a shell)");
	}

	/** Esc is pi's interrupt — only while it works: idle, a second Esc opens its session tree. */
	async abort(): Promise<void> {
		const pane = this.target?.pane;
		if (!pane) return;
		await withPaneLock(pane, async () => {
			await this.probe();
			if (this.running && this.pi?.foreground !== false && this.state.busy) await this.tmux.sendKeys(pane, ["Escape"]);
		});
	}

	/** The tail of the conversation, for a voice call that has to join it mid-way. */
	recent(maxChars = 1500): Array<{ role: "user" | "assistant"; text: string }> {
		const out: Array<{ role: "user" | "assistant"; text: string }> = [];
		for (let i = this.view.items.length - 1; i >= 0 && out.length < 4; i--) {
			const item = this.view.items[i]!;
			if (item.kind === "user" || item.kind === "assistant") out.unshift({ role: item.kind, text: clip(item.text, maxChars) });
		}
		return out;
	}
}
