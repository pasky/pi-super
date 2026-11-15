import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ChatAgent, type ChatItem, VOICE_MERGE_MS } from "./meta.js";

export interface MuaddibOptions {
	/** MUADDIB_HOME of the profile: its config.json must enable the ipc room */
	home: string;
	/** `muaddib` executable, or its dist/app/main.js */
	bin: string;
	/** where pi-super keeps the transcript it shows (muaddib keeps its own history) */
	stateDir: string;
	/** the arc is ipc:<server>#<channel> — one fixed conversation */
	server: string;
	channel: string;
	/** who is talking, as muaddib sees it */
	nick: string;
	/** first respawn delay after a crash; doubles up to five minutes */
	restartMs?: number;
	/** how long a child must stay up before a crash counts as a fresh one again */
	healthyMs?: number;
}

/** muaddib's ipc room protocol (muaddib src/rooms/ipc/monitor.ts) */
type Outbound =
	| { type: "ready"; mynick: string }
	| { type: "response"; id?: string; server: string; channel: string; text: string; interim?: boolean }
	| { type: "done"; id: string };

interface Request {
	id: string;
	text: string;
	at: number;
	/** handed to a child (and so lost if that child dies), as opposed to still queued */
	sent: boolean;
}

const TRANSCRIPT_KEEP = 200;
const TRANSCRIPT_MAX_BYTES = 512 * 1024;
const MAX_RESTART_MS = 300_000;
/** muaddib spends up to 20s on SIGTERM closing its sandbox VMs; a SIGKILL inside that can strand a VM disk */
const STOP_GRACE_MS = 25_000;
/** system notes that are about the user, not the process: they outlive a restart (simple.ts retells them) */
const KEPT_NOTE = /^unanswered since /;

/**
 * Simple mode's brain when it is muaddib (docs/simple.md): a `muaddib` child process with
 * the ipc room, one fixed arc, sandboxed execution and muaddib's own context management.
 *
 * It stands in for MetaAgent, so the server, the voice plane and the phone see the same
 * events: every muaddib reply is something super *said* (a `speak` item, spoken on a
 * live call), and `settled` fires once nothing is in flight. It also runs whether or not
 * anyone is on the phone: muaddib's arc events (a reminder at six) have to fire anyway.
 *
 * At most one child exists at a time, including while one is shutting down: two muaddibs
 * on one profile would both act on the same arc.
 */
export class MuaddibAgent extends EventEmitter implements ChatAgent {
	private child: ChildProcess | undefined;
	/** resolves once the child being stopped is gone; nothing spawns before that */
	private exiting: Promise<void> | undefined;
	private ready = false;
	/** every request not yet `done`, in order; unsent ones go to the next child */
	private readonly requests = new Map<string, Request>();
	private seq = 0;
	private nextId = 1;
	private stopping = false;
	private restartTimer: ReturnType<typeof setTimeout> | undefined;
	private healthyTimer: ReturnType<typeof setTimeout> | undefined;
	private restartMs: number;
	readonly transcript: ChatItem[] = [];
	private readonly transcriptFile: string;
	/** the file does not end in a newline (a torn last write): the next append must start one */
	private torn = false;
	/**
	 * The voice utterance still growing (see voice()): saved once it is complete, since the
	 * file is append-only and every fragment would otherwise come back as a line of its own.
	 */
	private openVoice: { item: ChatItem; at: number; timer: ReturnType<typeof setTimeout> } | undefined;

	constructor(private readonly opts: MuaddibOptions) {
		super();
		this.restartMs = opts.restartMs ?? 5000;
		mkdirSync(opts.stateDir, { recursive: true });
		this.transcriptFile = join(opts.stateDir, "muaddib-transcript.jsonl");
		this.load();
	}

	get running(): boolean {
		return this.child !== undefined;
	}

	get busy(): boolean {
		return this.requests.size > 0;
	}

	get state(): { running: boolean; busy: boolean; model?: string } {
		return { running: this.running, busy: this.busy, model: "muaddib" };
	}

	/** Always: muaddib must be up for its arc events, phone or no phone. */
	get hasPreviousSession(): boolean {
		return true;
	}

	get conversationTurns(): number {
		return this.transcript.filter((i) => i.kind === "user" || i.kind === "speak").length;
	}

	start(): void {
		this.stopping = false;
		if (this.child) return;
		// the previous child is still shutting down: come up when it is gone
		if (this.exiting) {
			void this.exiting.then(() => {
				if (!this.stopping) this.start();
			});
			return;
		}
		clearTimeout(this.restartTimer);
		this.restartTimer = undefined;
		const [cmd, args] = this.opts.bin.endsWith(".js")
			? [process.execPath, ["--disable-sigusr1", this.opts.bin]]
			: [this.opts.bin, []];
		// stdout is muaddib's log; the room is the IPC channel
		const child = spawn(cmd, args, {
			cwd: this.opts.home,
			env: { ...process.env, MUADDIB_HOME: this.opts.home },
			stdio: ["ignore", "pipe", "pipe", "ipc"],
		});
		this.child = child;
		this.ready = false;
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => this.emit("log", chunk));
		child.stderr?.on("data", (chunk: string) => this.emit("log", chunk));
		child.on("message", (msg) => {
			if (this.child === child) this.onMessage(msg as Outbound);
		});
		child.on("error", (err) => {
			// an IPC send to a dying child also lands here; only a failed spawn means "gone"
			if (this.child === child && child.pid === undefined) this.onExit(child, `failed to start: ${err.message}`);
			else this.emit("log", `muaddib: ${err.message}\n`);
		});
		child.on("exit", (code, signal) => this.onExit(child, `exited (${code ?? signal})`));
		this.push({ kind: "system", id: 0, text: "meta agent started (muaddib)" });
		this.emit("state", this.state);
	}

	private onExit(child: ChildProcess, why: string): void {
		if (this.child !== child) return; // stop() already accounted for it
		this.child = undefined;
		this.ready = false;
		clearTimeout(this.healthyTimer);
		this.loseSent();
		this.push({ kind: "system", id: 0, text: `meta agent ${why}` });
		this.emit("exit", {});
		this.emit("state", this.state);
		if (this.stopping) return;
		// A crash loop must not become a fork bomb, and an outage must not become permanent.
		const wait = this.restartMs;
		this.restartMs = Math.min(this.restartMs * 2, MAX_RESTART_MS);
		this.restartTimer = setTimeout(() => {
			this.restartTimer = undefined;
			this.start();
		}, wait);
		this.restartTimer.unref?.();
	}

	/**
	 * Requests a dead child had taken are not coming back, and some may already have done
	 * half their work (sent a message, written a file) — so they are put back in front of the
	 * user verbatim instead of being replayed, the same contract as server.ts's
	 * reportUnanswered(). Queued ones never reached anybody and simply go to the next child.
	 */
	private loseSent(): void {
		for (const [id, r] of this.requests) {
			if (!r.sent) continue;
			this.requests.delete(id);
			this.push({
				kind: "system",
				id: 0,
				text: `unanswered since ${new Date(r.at).toLocaleString()} (voice) — resend if it still matters:\n${r.text}`,
			});
		}
		if (this.requests.size === 0) this.emit("settled");
	}

	private onMessage(msg: Outbound): void {
		switch (msg.type) {
			case "ready":
				this.ready = true;
				// only a child that *stays* up earns a fresh backoff: one that dies right after
				// saying hello is still a crash loop
				clearTimeout(this.healthyTimer);
				this.healthyTimer = setTimeout(() => {
					this.restartMs = this.opts.restartMs ?? 5000;
				}, this.opts.healthyMs ?? 60_000);
				this.healthyTimer.unref?.();
				for (const r of this.requests.values()) if (!r.sent) this.send(r);
				break;
			case "response": {
				const text = String(msg.text ?? "").trim();
				if (!text) break;
				// progress chatter is a status, not the answer: the voice gets it as context
				// (gpt-live's commentary channel) rather than something to read out
				const speech = msg.interim ? "status" : "final";
				this.push({ kind: "speak", id: 0, text, speech });
				this.emit("speak", { message: text, kind: speech });
				break;
			}
			case "done":
				// A steered request is "done" the moment it joins the turn already running, whose
				// own done still follows: busy stays true until the last one.
				if (!this.requests.delete(String(msg.id))) break;
				if (this.requests.size === 0) this.emit("settled");
				this.emit("state", this.state);
				break;
		}
	}

	private send(r: Request): void {
		const child = this.child;
		if (!child || !this.ready) return;
		r.sent = true;
		const msg = { type: "message", id: r.id, server: this.opts.server, channel: this.opts.channel, nick: this.opts.nick, content: r.text };
		child.send(msg, (err) => {
			// the child is dying; its exit decides what happens to the request
			if (err) this.emit("log", `muaddib: send failed: ${err.message}\n`);
		});
	}

	prompt(message: string): void {
		this.push({ kind: "user", id: 0, text: message });
		const r: Request = { id: `p${++this.seq}`, text: message, at: Date.now(), sent: false };
		this.requests.set(r.id, r);
		this.emit("state", this.state);
		if (this.ready) this.send(r);
		// a crashed child is respawned on its own schedule; asking again must not skip the backoff
		else if (!this.child && !this.restartTimer) this.start();
	}

	voice(role: "user" | "assistant", text: string): void {
		const open = this.openVoice;
		if (
			role === "assistant" &&
			open &&
			open.item === this.transcript.at(-1) &&
			open.item.kind === "voice" &&
			open.item.role === "assistant" &&
			Date.now() - open.at < VOICE_MERGE_MS
		) {
			open.item.text += ` ${text}`;
			open.at = Date.now();
			clearTimeout(open.timer);
			open.timer = this.closeVoiceLater();
			this.emit("item", open.item);
			return;
		}
		this.push({ kind: "voice", id: 0, role, text });
	}

	private closeVoiceLater(): ReturnType<typeof setTimeout> {
		const timer = setTimeout(() => this.closeVoice(), VOICE_MERGE_MS);
		timer.unref?.();
		return timer;
	}

	private closeVoice(): void {
		const open = this.openVoice;
		if (!open) return;
		this.openVoice = undefined;
		clearTimeout(open.timer);
		this.persist(open.item);
	}

	/** muaddib has no turn to abort from outside; steering by a new message is the way. */
	abort(): void {}

	note(text: string): void {
		this.push({ kind: "system", id: 0, text });
	}

	/** What the phone shows starts over; muaddib's own memory of the arc is its business. */
	newSession(): void {
		if (this.openVoice) clearTimeout(this.openVoice.timer);
		this.openVoice = undefined;
		this.transcript.length = 0;
		this.rewrite([]);
	}

	stop(): Promise<void> {
		this.closeVoice();
		this.stopping = true;
		clearTimeout(this.restartTimer);
		this.restartTimer = undefined;
		clearTimeout(this.healthyTimer);
		const child = this.child;
		if (!child) return this.exiting ?? Promise.resolve();
		this.child = undefined;
		this.ready = false;
		this.loseSent();
		this.emit("state", this.state);
		this.exiting = new Promise<void>((resolve) => {
			const timer = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
			child.once("exit", () => {
				clearTimeout(timer);
				this.exiting = undefined;
				resolve();
			});
			if (child.exitCode !== null || child.signalCode !== null) child.emit("exit", child.exitCode, child.signalCode);
			else child.kill("SIGTERM");
		});
		return this.exiting;
	}

	private push(item: ChatItem): void {
		this.closeVoice();
		item.id = ++this.nextId;
		this.transcript.push(item);
		if (this.transcript.length > TRANSCRIPT_KEEP * 2) this.transcript.splice(0, this.transcript.length - TRANSCRIPT_KEEP);
		// Only the conversation outlives a restart; "started"/"exited" lines describe a process
		// that is gone. A voice utterance is saved once it stops growing.
		if (item.kind === "voice") this.openVoice = { item, at: Date.now(), timer: this.closeVoiceLater() };
		else if (item.kind !== "system" || KEPT_NOTE.test(item.text)) this.persist(item);
		this.emit("item", item);
	}

	private persist(item: ChatItem): void {
		try {
			const { id: _id, ...rest } = item;
			appendFileSync(this.transcriptFile, `${this.torn ? "\n" : ""}${JSON.stringify(rest)}\n`);
			this.torn = false;
			if (statSync(this.transcriptFile).size > TRANSCRIPT_MAX_BYTES) {
				this.rewrite(this.transcript.filter((i) => i.kind !== "system" || KEPT_NOTE.test(i.text)).slice(-TRANSCRIPT_KEEP));
			}
		} catch (err) {
			this.emit("log", `transcript not saved: ${(err as Error).message}\n`);
		}
	}

	/** Atomically: a crash halfway through must leave the old file, not half of a new one. */
	private rewrite(items: ChatItem[]): void {
		const tmp = `${this.transcriptFile}.tmp`;
		writeFileSync(tmp, items.map(({ id: _id, ...rest }) => `${JSON.stringify(rest)}\n`).join(""));
		renameSync(tmp, this.transcriptFile);
		this.torn = false;
	}

	private load(): void {
		if (!existsSync(this.transcriptFile)) return;
		const text = readFileSync(this.transcriptFile, "utf8");
		this.torn = text.length > 0 && !text.endsWith("\n");
		for (const line of text.split("\n").slice(-TRANSCRIPT_KEEP - 1)) {
			try {
				if (line.trim()) this.transcript.push({ ...(JSON.parse(line) as ChatItem), id: ++this.nextId });
			} catch {
				// one torn line must not cost the rest
			}
		}
	}
}
