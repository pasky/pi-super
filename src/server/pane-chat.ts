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

	static fromText(text: string): SessionView {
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
		for (const e of path) view.apply(e);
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
				if (m.stopReason === "toolUse") {
					if (text) out.speak.push({ kind: "status", message: clip(text, MAX_SPOKEN) });
				} else if (m.stopReason === "error") {
					out.speak.push({ kind: "final", message: `The agent's model call failed: ${providerErrorText(String(m.errorMessage ?? "unknown"))}` });
				} else if (m.stopReason === "aborted") {
					out.speak.push({ kind: "final", message: "The agent was interrupted." });
				} else if (text) {
					out.speak.push({
						kind: "final",
						message: text.length > MAX_SPOKEN ? `${text.slice(0, MAX_SPOKEN)}… (the rest is in the chat)` : text,
					});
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
	/** pi owns the terminal: not suspended, not behind a subshell it spawned */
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
export function findPi(panePid: number): PiProcess | undefined {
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
				return {
					pid,
					cwd: readlinkSync(`/proc/${pid}/cwd`),
					env,
					foreground: f[0] !== "T" && f[2] === f[5],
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

	private cwdOf(file: string): string | null {
		let cwd = this.headers.get(file);
		if (cwd !== undefined) return cwd;
		try {
			const header = JSON.parse(readHead(file, 4096).split("\n", 1)[0] ?? "") as { type?: string; cwd?: string };
			cwd = header.type === "session" && header.cwd ? resolve(header.cwd) : null;
		} catch {
			cwd = null;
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
			if (challengers.length === 0) return this.current;
			let best = this.current;
			let bestScore = await score(this.current);
			for (const c of challengers) {
				const s = await score(c.file);
				if (s > bestScore) [best, bestScore] = [c.file, s];
			}
			this.current = best;
			return best;
		}

		// Cold: a pi that has talked since it started wrote its file since then, so those go
		// first; one that has only been resumed could be on any of them.
		this.seen = newest;
		const recent = ours.filter((f) => f.mtime >= startedAt - 5000);
		const pool = recent.length > 0 ? recent : ours.slice(0, MAX_COLD_CANDIDATES);
		if (pool.length <= 1) {
			this.current = pool[0]?.file;
			return this.current;
		}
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
].join("\n");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One direct conversation, for one client. Events: item, state, speak, reset (the session
 * changed under us: re-send the whole transcript), gone (the window no longer exists).
 */
export class PaneChat extends EventEmitter {
	private view = new SessionView();
	private readonly locator = new SessionLocator();
	private file: string | undefined;
	private offset = 0;
	private partial = "";
	private timer: ReturnType<typeof setInterval> | undefined;
	private ticking = false;
	private lastProbe = 0;
	private agentState = "";
	private paneCmd = "";
	private inMode = false;
	private pi: PiProcess | undefined;
	private piWasRunning = true;
	private lastState = "";
	private disposed = false;
	target: PaneTarget | undefined;

	constructor(
		private readonly tmux: Tmux,
		readonly window: string,
	) {
		super();
	}

	get transcript(): ChatItem[] {
		return this.view.items;
	}

	get running(): boolean {
		// Without /proc only tmux can say, and it can say less: a side-agent pane is "bash".
		return procAvailable() ? this.pi !== undefined : this.paneCmd === "pi" || this.agentState !== "";
	}

	get state(): { running: boolean; busy: boolean } {
		// the extension's word beats inference from the file, which lags a steer or a retry
		const busy = this.agentState ? this.agentState === "working" : this.view.busy;
		return { running: this.running, busy: this.running && busy };
	}

	/** Resolves once the transcript is loaded; rejects if the window holds no pi. */
	async start(): Promise<void> {
		await this.probe();
		if (!this.target) throw new Error(`no such window: ${this.window}`);
		if (!this.running) throw new Error("there is no pi running in that window");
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

	/** Where the pane is, what runs in it and which session file that is. */
	private async probe(): Promise<void> {
		this.lastProbe = Date.now();
		const out = await this.tmux.tryRun(["display-message", "-p", "-t", this.window, PROBE_FORMAT]);
		if (this.disposed) return;
		const f = out?.split("\n");
		if (!f || f.length < 7 || !f[0]) {
			if (this.target) this.emit("gone");
			this.target = undefined;
			return;
		}
		const [pane, panePid, cwd, agentState, published, paneCmd, inMode] = f as [string, string, string, string, string, string, string];
		this.agentState = agentState;
		this.paneCmd = paneCmd;
		this.inMode = inMode === "1";
		this.pi = procAvailable() ? findPi(Number(panePid)) : undefined;
		const piCwd = this.pi?.cwd ?? cwd;
		if (!this.target || this.target.pane !== pane || this.target.cwd !== piCwd) {
			const project = await projectOf(piCwd);
			this.target = {
				window: this.window,
				pane,
				cwd: piCwd,
				label: `${project.label}${project.worktree !== undefined ? ` ⎇${project.worktree}` : ""}`,
			};
		}
		if (this.running !== this.piWasRunning) {
			this.piWasRunning = this.running;
			const note = this.view.push({ kind: "system", text: this.running ? "pi is running again" : "pi is no longer running in this window" });
			this.emit("item", note);
		}
		// A pi that publishes its session file (tmux-agent-state does, as @agent_session) is
		// exact; otherwise the file is inferred, and only while a pi is there to infer it from.
		let file = published || undefined;
		if (!file && this.pi) {
			const pi = this.pi;
			file = await this.locator.locate(sessionDirFor(pi.cwd, pi.env), pi.cwd, pi.startedAt, () =>
				this.tmux.capture(pane, { lines: 200 }).catch(() => ""),
			);
		}
		if (this.disposed) return;
		if (file && file !== this.file) {
			const first = this.file === undefined;
			this.load(file);
			if (!first) this.emit("reset");
		}
	}

	private load(file: string): void {
		this.file = file;
		this.partial = "";
		let buf: Buffer;
		try {
			buf = readFileSync(file);
		} catch {
			// pi only creates the file once the conversation has an answer in it
			buf = Buffer.alloc(0);
		}
		const end = buf.lastIndexOf(0x0a) + 1;
		this.view = SessionView.fromText(buf.subarray(0, end).toString("utf8"));
		this.offset = end;
	}

	private tail(): void {
		const file = this.file;
		if (!file) return;
		let size: number;
		try {
			size = statSync(file).size;
		} catch {
			return; // not written yet
		}
		if (size < this.offset) {
			this.load(file);
			this.emit("reset");
			return;
		}
		if (size === this.offset) return;
		const fd = openSync(file, "r");
		let chunk: string;
		try {
			const buf = Buffer.alloc(size - this.offset);
			const n = readSync(fd, buf, 0, buf.length, this.offset);
			const end = buf.subarray(0, n).lastIndexOf(0x0a) + 1;
			chunk = this.partial + buf.subarray(0, end).toString("utf8");
			this.offset += end;
			this.partial = "";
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
				this.load(file);
				this.emit("reset");
				return;
			}
		}
		for (const item of out.items) this.emit("item", item);
		for (const s of out.speak) this.emit("speak", s);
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
		await this.probe();
		const target = this.target;
		if (!target) throw new Error("that window is gone");
		// Typing into whatever replaced pi — a shell, most likely — would *run* the prompt.
		if (!this.running) throw new Error("pi is not running in that window any more");
		if (this.pi && !this.pi.foreground) throw new Error("pi is not in the foreground of that window (suspended, or running a shell)");
		// copy-mode would swallow the paste as navigation keys
		if (this.inMode) await this.tmux.run(["copy-mode", "-q", "-t", target.pane]);
		await this.tmux.pasteText(target.pane, text, { bracketed: true });
		await sleep(150);
		await this.tmux.sendKeys(target.pane, ["Enter"]);
		if (this.state.busy) this.note(`queued for pi (it is still working): ${clip(text.replace(/\s+/g, " "), 80)}`);
	}

	/** Esc is pi's interrupt — only while it works: idle, a second Esc opens its session tree. */
	async abort(): Promise<void> {
		if (this.target && this.state.busy) await this.tmux.sendKeys(this.target.pane, ["Escape"]);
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
