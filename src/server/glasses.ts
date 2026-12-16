import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatAgent } from "./meta.js";

/**
 * Even G2 glasses talk to super through Even AI's "Custom Agent" (docs/glasses.md): the
 * Even app transcribes "Hey Even, …" and POSTs the text to an OpenAI-style
 * /v1/chat/completions, one blocking request per utterance, no history, no streaming,
 * and the glasses give up on a reply after about 30 seconds.
 */

/** Marks a turn as heard through the glasses, for the prompt (meta-prompt.md, "Glasses"). */
export const GLASSES_TAG = "[glasses]";

/**
 * The Even Hub plugin (glasses/) opens super's chat socket at /ws/glasses. A browser cannot
 * set headers on a WebSocket, so the token rides in the subprotocol list as
 * `${GLASSES_WS_BEARER}<token>` next to GLASSES_WS_PROTOCOL, which is the one echoed back.
 */
export const GLASSES_WS_PROTOCOL = "pi-super-glasses";
export const GLASSES_WS_BEARER = "bearer.";

/** Under the ~30 s the glasses wait, with room for the network and Even's own handling. */
export const GLASSES_REPLY_MS = 24_000;

/**
 * Its own credential, not the app token: it lives in a third-party app's settings, and it
 * must keep working once passkeys are the gate — which also means it is as strong as the
 * app (super can do anything), so it exists only while the user wants it to.
 */
export function glassesTokenFile(stateDir: string): string {
	return join(stateDir, "glasses-token");
}

export function readGlassesToken(stateDir: string): string | undefined {
	try {
		const file = glassesTokenFile(stateDir);
		// a token others could read (or a symlink to one) is not a secret any more
		const st = lstatSync(file);
		if (!st.isFile() || (st.mode & 0o077) !== 0) return undefined;
		const tok = readFileSync(file, "utf8").trim();
		return tok.length >= 32 ? tok : undefined;
	} catch {
		return undefined;
	}
}

export function ensureGlassesToken(stateDir: string): string {
	const existing = readGlassesToken(stateDir);
	if (existing) return existing;
	const file = glassesTokenFile(stateDir);
	// whatever is there was refused by readGlassesToken: replace it, never write through it
	rmSync(file, { force: true });
	const tok = randomBytes(32).toString("hex");
	writeFileSync(file, `${tok}\n`, { mode: 0o600, flag: "wx" });
	chmodSync(file, 0o600);
	return tok;
}

export function removeGlassesToken(stateDir: string): boolean {
	const file = glassesTokenFile(stateDir);
	if (!existsSync(file)) return false;
	rmSync(file);
	return true;
}

/** The user's words in an OpenAI chat request: the last user message, text parts joined. */
export function lastUserText(body: unknown): string {
	const messages = (body as { messages?: unknown })?.messages;
	if (!Array.isArray(messages)) return "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i] as { role?: unknown; content?: unknown };
		if (m?.role !== "user") continue;
		if (typeof m.content === "string") return m.content.trim();
		if (Array.isArray(m.content)) {
			return m.content
				.map((p: { type?: unknown; text?: unknown }) => (p?.type === "text" && typeof p.text === "string" ? p.text : ""))
				.join(" ")
				.trim();
		}
		return "";
	}
	return "";
}

export function completion(content: string): Record<string, unknown> {
	return {
		id: `chatcmpl-${randomBytes(9).toString("base64url")}`,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: "super",
		choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
	};
}

/** Where a request starts reading the agent's text: a streamed reply grows in place. */
interface Mark {
	/** items after this id are all new */
	id: number;
	/** the assistant item still streaming at the time, and how much of it was already there */
	open?: { id: number; length: number };
}

/**
 * Turns one glasses utterance into one reply from super.
 *
 * The glasses cannot wait for real work, and nothing can be pushed to them later, so a
 * turn that outlives the reply window answers with what super has written so far, and the
 * rest is handed over at the start of the next glasses reply ("Hey Even, anything new?").
 */
export class GlassesBridge {
	/** text that arrived after its request had already been answered */
	private late: string[] = [];
	/** hands the request in flight over to a newer one (see ask) */
	private supersede: (() => void) | undefined;
	/** stops a given-up request from collecting forever if its turn never settles */
	private static readonly LATE_MAX_MS = 30 * 60_000;

	constructor(
		private readonly agent: ChatAgent,
		private readonly replyMs = GLASSES_REPLY_MS,
	) {
		// a fresh conversation owes the glasses nothing from the old one
		agent.on("reset", () => {
			this.supersede?.();
			this.late = [];
		});
	}

	/** The end of everything written so far. */
	private mark(): Mark {
		const items = this.agent.transcript;
		const id = items.reduce((max, i) => Math.max(max, i.id), 0);
		const last = items.at(-1);
		return last?.kind === "assistant" && !last.done ? { id, open: { id: last.id, length: last.text.length } } : { id };
	}

	/**
	 * Assistant text written since a mark. MetaAgent keeps one assistant item per turn and
	 * appends to it until the turn settles, so a mark taken mid-turn is an offset into it.
	 */
	private textSince(mark: Mark): string {
		const parts: string[] = [];
		for (const item of this.agent.transcript) {
			if (item.kind !== "assistant") continue;
			if (mark.open && item.id === mark.open.id) parts.push(item.text.slice(mark.open.length));
			else if (item.id > mark.id) parts.push(item.text);
		}
		return parts.join("\n").trim();
	}

	ask(text: string, send: (message: string) => void): Promise<string> {
		const agent = this.agent;
		// A new utterance steers into the turn still in flight, so the rest of that turn is
		// this request's answer now; collecting it for the old one as well would say it twice.
		this.supersede?.();
		let from = this.mark();
		let progress = "";
		/** a turn that died: MetaAgent speaks why right after "settled" */
		let failure = "";
		let answered = false;
		let settledEmpty: ReturnType<typeof setTimeout> | undefined;
		return new Promise<string>((resolve) => {
			const reply = (): string => failure || this.textSince(from) || progress;
			const answer = (message: string) => {
				answered = true;
				resolve(this.withLate(message));
			};
			const onSpeak = (speak: { message?: string; kind?: string }) => {
				if (!speak.message) return;
				if (settling) failure = speak.message;
				else progress = speak.message;
			};
			// a new turn after an empty settle: ours was queued behind the one that just ended
			const onState = (state: { busy?: boolean }) => {
				if (state.busy && settledEmpty) {
					clearTimeout(settledEmpty);
					settledEmpty = undefined;
				}
			};
			let settling = false;
			const detach = () => {
				agent.off("speak", onSpeak);
				agent.off("state", onState);
				agent.off("settled", onSettled);
				agent.off("exit", onExit);
				clearTimeout(timer);
				clearTimeout(lateCap);
				clearTimeout(settledEmpty);
				if (this.supersede === superseded) this.supersede = undefined;
			};
			const finish = () => {
				const message = reply();
				detach();
				if (!answered) answer(message || "Done.");
				else if (message) this.late.push(message);
			};
			const onSettled = () => {
				// the failure speech and the turn's last patch both follow "settled" synchronously
				settling = true;
				setImmediate(() => {
					settling = false;
					if (reply()) return finish();
					// Nothing written: either a turn with nothing to say, or the end of an older turn
					// that our prompt only got queued behind. Give the next one a moment to start.
					clearTimeout(settledEmpty);
					settledEmpty = setTimeout(finish, 1500);
				});
			};
			const onExit = () => {
				detach();
				if (!answered) answer("Super stopped before it could answer. Try again in a moment.");
			};
			const superseded = () => {
				const message = reply();
				detach();
				// the glasses have moved on (a new "Hey Even" interrupts a reply), but an HTTP
				// request must still be answered
				if (!answered) answer(message || "On it.");
				// what came in since a given-up request's reply is still news for the next one
				else if (message) this.late.push(message);
			};
			this.supersede = superseded;
			const timer = setTimeout(() => {
				// keep listening: the answer still comes, just not to this request
				answer(`${reply() || "On it."} (Still working — ask me what's new in a bit.)`);
				from = this.mark();
				progress = "";
			}, this.replyMs);
			const lateCap = setTimeout(detach, GlassesBridge.LATE_MAX_MS);
			lateCap.unref?.();
			agent.on("speak", onSpeak);
			agent.on("state", onState);
			agent.on("settled", onSettled);
			agent.on("exit", onExit);
			try {
				send(`${GLASSES_TAG} ${text}`);
			} catch (err) {
				detach();
				answer(`Super is not available: ${String((err as Error).message)}`);
			}
		});
	}

	/** Answer the request in flight, if any (server shutdown). */
	cancel(): void {
		this.supersede?.();
	}

	private withLate(reply: string): string {
		if (this.late.length === 0) return reply;
		const earlier = this.late.splice(0).join("\n\n");
		return `Earlier: ${earlier}\n\nNow: ${reply}`;
	}
}
