/** Meta-agent chat view: talks to pi-super's `pi --mode rpc` child over /ws/meta. */

import { linkify } from "./links.js";

export interface ChatItem {
	kind: "user" | "assistant" | "tool" | "speak" | "system" | "voice";
	/** voice items: what the call heard (user) or said (assistant) */
	role?: "user" | "assistant";
	id: number;
	text?: string;
	name?: string;
	args?: unknown;
	result?: string;
	error?: boolean;
	done?: boolean;
	speech?: "ack" | "status" | "final";
	/** an assistant reply to pi-super's own restart nudge, not to the user */
	internal?: boolean;
}

export interface MetaState {
	running: boolean;
	busy: boolean;
	model?: string;
}

/** Direct mode: the chat is with one pi in one tmux window instead of with super. */
export interface ChatTarget {
	window: string;
	/** project (and worktree) the pi works in, for saying who you are talking to */
	label: string;
	cwd: string;
}

export interface MetaApi {
	/** source is recorded in the server's prompt log, so a lost prompt says where it came from */
	send(text: string, source?: "chat" | "voice" | "forwarded"): void;
	abort(): void;
	newSession(): void;
	/** what the call heard/said, for the server's journal (best effort, not queued) */
	logVoice(role: "user" | "assistant", text: string): void;
	onSpeak?: (msg: { message: string; kind: string }) => void;
	onState?: (state: MetaState) => void;
	/** Meta agent asked the foreground pi-super client to show a tmux window. */
	onShowWindow?: (request: { window: string; view: "raw" | "reader" }) => void;
	/** the server's client build, sent on every (re)connect */
	onBuild?: (build: string) => void;
	/** apply the view's decide() again (it may depend on time or call state) */
	refresh(): void;
	/** talk to the pi in this window (undefined: back to super) */
	setTarget(window: string | undefined): void;
	/** who the server says this chat is with right now (undefined: super) */
	readonly target: ChatTarget | undefined;
	/** the server knows direct mode (an old process serving a new bundle does not) */
	readonly directSupported: boolean;
	onTarget?: (target: ChatTarget | undefined) => void;
	/** the server would not (or no longer will) let this chat talk to that window */
	onTargetFailed?: (window: string, error: string) => void;
}

/** How one item looks in a view that decides with the whole conversation in sight. */
export interface ItemView {
	show: boolean;
	/** extra classes */
	className?: string;
	/** a small caption above the bubble (CSS: data-label) */
	label?: string;
}

export interface MetaViewOptions {
	/**
	 * How each item looks, decided over the whole conversation (default: all shown as is).
	 * Whole, because whether something is worth showing can depend on its neighbours.
	 */
	decide?: (items: ChatItem[]) => Map<number, ItemView>;
	/** prefix of spoken items (default 🔊) */
	speakPrefix?: string;
	/** what a non-tool item says on screen (default: its text) */
	text?: (item: ChatItem) => string;
	/** start in direct mode with the pi in this window */
	target?: string;
}

export function createMeta(container: HTMLElement, view: MetaViewOptions = {}): MetaApi {
	const speakPrefix = view.speakPrefix ?? "🔊 ";
	const nodes = new Map<number, HTMLElement>();
	const items = new Map<number, ChatItem>();
	let ws: WebSocket | undefined;
	let backoff = 500;
	let lastActiveAt = 0;
	/** the window asked for — carried by every (re)connect, so the first init is already the right chat */
	let wanted = view.target;
	let target: ChatTarget | undefined;
	/**
	 * The conversation the server is sending right now (null: super), which lags `wanted`
	 * through a switch. Until they agree, whatever arrives belongs to the chat being left.
	 */
	let serverTarget: string | null | undefined;
	const current = (): boolean => serverTarget === (wanted ?? null);
	let directSupported = true;

	// Voice/chat input must survive a reconnect rather than vanish into a closed socket.
	const outbox: string[] = [];
	function post(msg: object): void {
		const data = JSON.stringify(msg);
		if (ws?.readyState === WebSocket.OPEN) ws.send(data);
		else if (outbox.length < 50) outbox.push(data);
	}

	/**
	 * A meta agent is global but its UI commands are not: with a phone and desktop both
	 * connected, only the one the user is touching should move. Presence is deliberately
	 * ephemeral (never queued through reconnect), and throttled so typing is not a stream of
	 * bookkeeping messages.
	 */
	function markActive(force = false): void {
		if (document.hidden || ws?.readyState !== WebSocket.OPEN) return;
		const now = Date.now();
		if (!force && now - lastActiveAt < 1000) return;
		lastActiveAt = now;
		ws.send(JSON.stringify({ t: "active" }));
	}

	const api: MetaApi = {
		send(text, source = "chat") {
			if (!text.trim()) return;
			// Addressed: a prompt still queued (or a voice hand-off still in flight) when the
			// chat switches must not land in the other conversation — into a pi's pane it
			// would be typed, and super's words are not that pi's business.
			post({ t: "prompt", text, source, target: wanted ?? null });
			// Sending is also a request to *watch*: if the log was scrolled up (or the keyboard
			// resize left it a few pixels off the bottom), the echo of what was just said lands
			// below the fold and the send reads as having gone nowhere.
			container.scrollTop = container.scrollHeight;
		},
		abort() {
			post({ t: "abort", target: wanted ?? null });
		},
		newSession() {
			post({ t: "newSession" });
		},
		logVoice(role, text) {
			if (ws?.readyState === WebSocket.OPEN && text.trim()) ws.send(JSON.stringify({ t: "voiceTranscript", role, text }));
		},
		refresh() {
			const stick = atBottom();
			applyView();
			if (stick) container.scrollTop = container.scrollHeight;
		},
		setTarget(window) {
			if (window === wanted || (window && !directSupported)) return;
			wanted = window;
			// not queued: a reconnect carries `wanted` in its URL anyway
			if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "target", window: window ?? null }));
		},
		get target() {
			return target;
		},
		get directSupported() {
			return directSupported;
		},
	};

	function applyView(): void {
		const views = view.decide?.([...items.values()]);
		for (const [id, node] of nodes) {
			const item = items.get(id);
			if (!item) continue;
			const v = views?.get(id);
			node.hidden = v ? !v.show : false;
			node.className = `chat ${item.kind}${item.role ? ` ${item.role}` : ""}${item.speech ? ` ${item.speech}` : ""}${v?.className ? ` ${v.className}` : ""}`;
			if (v?.label) node.dataset.label = v.label;
			else delete node.dataset.label;
		}
	}

	function atBottom(): boolean {
		return container.scrollTop + container.clientHeight >= container.scrollHeight - 60;
	}

	function render(item: ChatItem): void {
		// One's own message always pulls the view along, whether or not it was pinned: it is
		// the one item nobody expects to have to go looking for.
		const stick = atBottom() || (item.kind === "user" && !nodes.has(item.id));
		items.set(item.id, item);
		let node = nodes.get(item.id);
		if (!node) {
			node = document.createElement("div");
			nodes.set(item.id, node);
			container.append(node);
		}
		if (item.kind === "tool") {
			const args = item.args ? JSON.stringify(item.args) : "";
			node.textContent = `${item.error ? "✗" : item.result === undefined ? "…" : "✓"} ${item.name} ${
				args.length > 90 ? `${args.slice(0, 90)}…` : args
			}`;
			node.title = item.result ?? "";
			node.onclick = () => {
				if (item.result) node.textContent = `${item.name}\n${item.result}`;
			};
		} else if (item.kind === "speak") {
			linkify(node, `${speakPrefix}${item.text ?? ""}`);
		} else {
			linkify(node, view.text ? view.text(item) : (item.text ?? ""));
		}
		applyView();
		if (stick) container.scrollTop = container.scrollHeight;
	}

	function flushOutbox(): void {
		while (outbox.length > 0 && ws?.readyState === WebSocket.OPEN) {
			const data = outbox.shift() as string;
			if (!directSupported && typeof (JSON.parse(data) as { target?: unknown }).target === "string") continue;
			ws.send(data);
		}
	}

	function connect(): void {
		const proto = location.protocol === "https:" ? "wss:" : "ws:";
		const dialled = wanted;
		ws = new WebSocket(`${proto}//${location.host}/ws/meta${dialled ? `?target=${encodeURIComponent(dialled)}` : ""}`);
		serverTarget = undefined;
		ws.onopen = () => {
			backoff = 500;
			// switched while connecting: the URL asked for the old one. Before the outbox, which
			// the server then delivers to the right conversation (prompts are addressed anyway).
			if (wanted !== dialled) ws?.send(JSON.stringify({ t: "target", window: wanted ?? null }));
			// the outbox waits for init: only that says whether this server knows direct mode,
			// and one that does not would hand a prompt meant for a pi to super
			if (document.hidden) ws?.send(JSON.stringify({ t: "inactive" }));
			else markActive(true);
		};
		ws.onmessage = (ev) => {
			const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
			switch (msg.t) {
				case "init": {
					// A server too old to know direct mode answers every target with super, and would
					// hand a prompt meant for a pi to super: no direct mode until it is restarted.
					directSupported = "target" in msg;
					if (!directSupported) wanted = undefined;
					flushOutbox();
					const t = (msg.target as ChatTarget | null | undefined) ?? undefined;
					serverTarget = t?.window ?? null;
					// the chat being left, arriving late: the one asked for is on its way
					if (!current()) break;
					nodes.clear();
					items.clear();
					container.replaceChildren();
					for (const item of msg.transcript as ChatItem[]) render(item);
					target = t;
					api.onTarget?.(target);
					api.onState?.(msg.state as MetaState);
					if (typeof msg.build === "string" && msg.build) api.onBuild?.(msg.build);
					break;
				}
				case "pong":
					if (typeof msg.build === "string" && msg.build) api.onBuild?.(msg.build);
					break;
				case "item":
					if (current()) render(msg.item as ChatItem);
					break;
				case "state":
					if (current()) api.onState?.(msg.state as MetaState);
					break;
				case "speak":
					if (current()) api.onSpeak?.(msg as unknown as { message: string; kind: string });
					break;
				case "targetFailed":
					if (msg.window === wanted) wanted = undefined;
					api.onTargetFailed?.(String(msg.window ?? ""), String(msg.error ?? "refused"));
					break;
				case "clientControl":
					if (msg.action === "showWindow" && typeof msg.window === "string") {
						api.onShowWindow?.({ window: msg.window, view: msg.view === "reader" ? "reader" : "raw" });
					}
					break;
			}
		};
		ws.onclose = () => {
			ws = undefined;
			setTimeout(connect, backoff);
			backoff = Math.min(backoff * 2, 8000);
		};
		ws.onerror = () => ws?.close();
	}

	/** Ask which build the server has; only a page that set onBuild cares (and pays). */
	function ping(): void {
		if (api.onBuild && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "ping" }));
	}
	setInterval(ping, 5 * 60_000);

	document.addEventListener("visibilitychange", () => {
		if (document.hidden) {
			// A phone put in a pocket must stop being the target even if no other client has
			// been clicked since. This presence hint is intentionally not queued.
			if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "inactive" }));
		} else {
			markActive(true);
			ping();
		}
	});
	window.addEventListener("focus", () => markActive(true));
	window.addEventListener("pointerdown", () => markActive(), { passive: true });
	window.addEventListener("keydown", () => markActive(), { passive: true });

	connect();
	return api;
}
