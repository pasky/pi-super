/**
 * super's chat, headless: the part of src/client/meta.ts that voice.ts needs (MetaApi),
 * over /ws/glasses on the glasses token. No DOM, no direct mode — the server refuses it on
 * this token anyway.
 */
import type { ChatItem, MetaApi, MetaState } from "../../src/client/meta.js";

/** must match GLASSES_WS_PROTOCOL / GLASSES_WS_BEARER in src/server/glasses.ts */
const PROTOCOL = "pi-super-glasses";
const BEARER = "bearer.";
/** A socket that has said nothing for this long (a ping unanswered) is dead, whatever it claims. */
const PING_EVERY_MS = 20_000;
const DEAD_AFTER_MS = 30_000;

export interface GlassesMeta extends MetaApi {
	/** the whole conversation again, after every (re)connect */
	onInit?: (transcript: ChatItem[], state: MetaState) => void;
	onItem?: (item: ChatItem) => void;
	/** a voice call made elsewhere (the phone app): what it heard and said */
	onVoice?: (role: "user" | "assistant", text: string) => void;
	onConnection?: (up: boolean, detail?: string) => void;
	readonly connected: boolean;
	/** the plugin's diagnostics into the server journal: nobody reads a phone while driving */
	diag(state: Record<string, unknown>): void;
	close(): void;
}

export function wsUrl(server: string): string {
	const u = new URL("/ws/glasses", server);
	u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
	return u.href;
}

export function createMetaSocket(server: string, token: string): GlassesMeta {
	let ws: WebSocket | undefined;
	let backoff = 500;
	let closed = false;
	let lastHeard = 0;
	let retry: ReturnType<typeof setTimeout> | undefined;
	let pinger: ReturnType<typeof setInterval> | undefined;
	const outbox: string[] = [];

	function post(msg: object): void {
		const data = JSON.stringify(msg);
		if (ws?.readyState === WebSocket.OPEN) ws.send(data);
		else if (outbox.length < 50) outbox.push(data);
	}

	const api: GlassesMeta = {
		send(text, source = "chat") {
			if (text.trim()) post({ t: "prompt", text, source, target: null });
		},
		abort() {
			post({ t: "abort", target: null });
		},
		newSession() {
			/* not on the glasses token */
		},
		logVoice(role, text) {
			if (ws?.readyState === WebSocket.OPEN && text.trim()) ws.send(JSON.stringify({ t: "voiceTranscript", role, text }));
		},
		diag(state) {
			if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "diag", state }));
		},
		refresh() {},
		setTarget() {},
		target: undefined,
		directSupported: false,
		get connected() {
			return ws?.readyState === WebSocket.OPEN;
		},
		close() {
			closed = true;
			clearInterval(pinger);
			if (retry) clearTimeout(retry);
			ws?.close();
		},
	};

	function connect(): void {
		if (closed) return;
		let sock: WebSocket;
		try {
			sock = new WebSocket(wsUrl(server), [PROTOCOL, `${BEARER}${token}`]);
		} catch (err) {
			api.onConnection?.(false, String((err as Error).message));
			schedule();
			return;
		}
		ws = sock;
		sock.onopen = () => {
			backoff = 500;
			lastHeard = Date.now();
			api.onConnection?.(true);
		};
		sock.onmessage = (ev) => {
			lastHeard = Date.now();
			let msg: Record<string, unknown>;
			try {
				msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
			} catch {
				return;
			}
			switch (msg.t) {
				case "init":
					while (outbox.length > 0 && sock.readyState === WebSocket.OPEN) sock.send(outbox.shift() as string);
					api.onInit?.((msg.transcript as ChatItem[]) ?? [], msg.state as MetaState);
					api.onState?.(msg.state as MetaState);
					break;
				case "item":
					api.onItem?.(msg.item as ChatItem);
					break;
				case "state":
					api.onState?.(msg.state as MetaState);
					break;
				case "speak":
					api.onSpeak?.(msg as unknown as { message: string; kind: string });
					break;
				case "voice":
					api.onVoice?.(msg.role === "user" ? "user" : "assistant", String(msg.text ?? ""));
					break;
			}
		};
		sock.onclose = (ev) => {
			if (ws !== sock) return;
			ws = undefined;
			api.onConnection?.(false, ev.code === 1006 ? "unreachable or refused" : `closed ${ev.code}${ev.reason ? ` ${ev.reason}` : ""}`);
			schedule();
		};
		sock.onerror = () => sock.close();
	}

	function schedule(): void {
		if (closed) return;
		retry = setTimeout(connect, backoff);
		backoff = Math.min(backoff * 2, 8000);
	}

	// A phone that changed networks (or slept) can leave a socket that looks open and carries
	// nothing; only an unanswered ping tells.
	pinger = setInterval(() => {
		if (ws?.readyState !== WebSocket.OPEN) return;
		if (Date.now() - lastHeard > DEAD_AFTER_MS) {
			const dead = ws;
			ws = undefined;
			dead.onclose = null;
			dead.close();
			api.onConnection?.(false, "no answer");
			schedule();
			return;
		}
		ws.send(JSON.stringify({ t: "ping" }));
	}, PING_EVERY_MS);

	connect();
	return api;
}
