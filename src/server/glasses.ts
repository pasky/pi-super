import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
		const tok = readFileSync(glassesTokenFile(stateDir), "utf8").trim();
		return tok.length >= 32 ? tok : undefined;
	} catch {
		return undefined;
	}
}

export function ensureGlassesToken(stateDir: string): string {
	const existing = readGlassesToken(stateDir);
	if (existing) return existing;
	const file = glassesTokenFile(stateDir);
	const tok = randomBytes(32).toString("hex");
	writeFileSync(file, `${tok}\n`, { mode: 0o600 });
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

/**
 * Turns one glasses utterance into one reply from super.
 *
 * The glasses cannot wait for real work, and nothing can be pushed to them later, so a
 * turn that outlives the reply window answers with super's latest progress, and its real
 * answer is handed over at the start of the next glasses reply ("Hey Even, anything new?").
 */
export class GlassesBridge {
	/** answers that arrived after their request had already been given up on */
	private readonly late: string[] = [];
	/** hands the request in flight over to a newer one (see ask) */
	private supersede: (() => void) | undefined;

	constructor(
		private readonly agent: ChatAgent,
		private readonly replyMs = GLASSES_REPLY_MS,
	) {}

	ask(text: string, send: (message: string) => void): Promise<string> {
		const agent = this.agent;
		// A new utterance steers into the turn still in flight, so that turn's answer is this
		// request's answer now; collecting it for the old one as well would say it twice.
		this.supersede?.();
		const since = agent.transcript.reduce((max, i) => Math.max(max, i.id), 0);
		let progress = "";
		// Read from the transcript, not from "item" events: streamed text is emitted
		// throttled, and the turn's last patch lands after "settled".
		const answer = (): string => {
			for (let i = agent.transcript.length - 1; i >= 0; i--) {
				const item = agent.transcript[i]!;
				if (item.id <= since) break;
				if (item.kind === "assistant" && item.text.trim()) return item.text.trim();
			}
			return "";
		};
		let timedOut = false;
		/** what the given-up request was answered with, so it is not handed over twice */
		let shown = "";
		return new Promise<string>((resolve) => {
			const onSpeak = (speak: { message?: string }) => {
				if (speak.message) progress = speak.message;
			};
			const detach = () => {
				agent.off("speak", onSpeak);
				agent.off("settled", finish);
				agent.off("exit", onExit);
				clearTimeout(timer);
				if (this.supersede === superseded) this.supersede = undefined;
			};
			const finish = () => {
				detach();
				const reply = answer() || progress;
				if (timedOut) {
					if (reply && reply !== shown) this.late.push(reply);
					return;
				}
				resolve(this.withLate(reply || "Done."));
			};
			const onExit = () => {
				detach();
				if (!timedOut) resolve(this.withLate("Super stopped before it could answer. Try again in a moment."));
			};
			const superseded = () => {
				detach();
				// the glasses have moved on (a new "Hey Even" interrupts a reply), but an HTTP
				// request must still be answered
				if (!timedOut) resolve(answer() || progress || "On it.");
			};
			this.supersede = superseded;
			const timer = setTimeout(() => {
				// keep listening: the answer still comes, just not to this request
				timedOut = true;
				shown = answer() || progress;
				resolve(this.withLate(`${shown || "On it."} (Still working — ask me what's new in a bit.)`));
			}, this.replyMs);
			agent.on("speak", onSpeak);
			agent.on("settled", finish);
			agent.on("exit", onExit);
			try {
				send(`${GLASSES_TAG} ${text}`);
			} catch (err) {
				detach();
				resolve(`Super is not available: ${String((err as Error).message)}`);
			}
		});
	}

	private withLate(reply: string): string {
		if (this.late.length === 0) return reply;
		const earlier = this.late.splice(0).join("\n\n");
		return `Earlier: ${earlier}\n\nNow: ${reply}`;
	}
}
