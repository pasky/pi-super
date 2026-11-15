#!/usr/bin/env node
/**
 * Simple mode end to end (docs/simple.md): a real `--simple` server on its own tmux server,
 * a fake pi as its meta agent, and the page in headless Chrome with phone metrics.
 *
 *   node tests/simple-mode.mjs [--keep]
 *
 * Checks the instance stays what it claims to be — a conversation and nothing else — and
 * writes /tmp/pi-super-shots/simple-*.png. Look at those: this is where the big-button
 * layout is verified.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { WebSocket } from "ws";
import { simpleId } from "../dist/server/config.js";
import { killAndWait, onSignal, removeTempDir, tempDir } from "./lib/tmp.mjs";

const KEEP = process.argv.includes("--keep");
const CHROME = process.env.CHROME_BIN ?? "google-chrome";
const PORT = 8795;
const CDP_PORT = 9335;
const SHOTS = "/tmp/pi-super-shots";
const DEVICE = { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true };

const STATE_DIR = tempDir("pi-super-simple-", { keep: KEEP });
// unique, because the tmux socket is named after it and must not meet a real instance's
const PROJECT = join(STATE_DIR, `grandma-${basename(STATE_DIR).slice(-6)}`);
mkdirSync(PROJECT);
// what the server derives on its own: proving it did is part of the test
const SOCKET = `super-${basename(PROJECT)}-${simpleId(PROJECT)}`;

const log = (...a) => console.log("·", ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [() => removeTempDir(STATE_DIR)];
const cleanup = async () => {
	for (const fn of cleanups.reverse()) {
		try {
			await fn();
		} catch {
			/* best effort */
		}
	}
};
onSignal(cleanup);

// A meta agent that answers every prompt like super would: a tool call, an ack, some
// written reply and the spoken answer. It also reports where and how it was started.
const fakePi = join(STATE_DIR, "fake-pi.mjs");
writeFileSync(
	fakePi,
	`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(STATE_DIR, "pi-started.json"))}, JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), project: process.env.PI_SUPER_PROJECT }));
process.stdin.setEncoding("utf8");
let buf = "";
let n = 0;
const say = (ev) => process.stdout.write(JSON.stringify(ev) + "\\n");
process.stdin.on("data", (chunk) => {
	buf += chunk;
	if (!buf.includes("\\n")) return;
	const internal = buf.includes('"[pi-super]');
	const prompt = buf.includes('"type":"prompt"');
	buf = "";
	if (!prompt) return; // new_session and friends: nothing to say
	n++;
	say({ type: "agent_start" });
	// the resume nudge: nothing to report
	if (internal) return say({ type: "agent_settled" });
	say({ type: "tool_execution_start", toolCallId: "a" + n, toolName: "speak", args: { message: "Of course, one moment.", kind: "ack" } });
	say({ type: "tool_execution_end", toolCallId: "a" + n, toolName: "speak", result: { content: [] } });
	say({ type: "tool_execution_start", toolCallId: "s" + n, toolName: "speak", args: { message: "Still writing it…", kind: "status" } });
	say({ type: "tool_execution_end", toolCallId: "s" + n, toolName: "speak", result: { content: [] } });
	say({ type: "tool_execution_start", toolCallId: "w" + n, toolName: "tmux_windows", args: {} });
	say({ type: "tool_execution_end", toolCallId: "w" + n, toolName: "tmux_windows", result: { content: [{ type: "text", text: "{}" }] } });
	say({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Opened window @3 and sent the task." } });
	say({ type: "tool_execution_start", toolCallId: "f" + n, toolName: "speak", args: { message: "The letter to Anna is ready. Shall I read it to you?", kind: "final" } });
	say({ type: "tool_execution_end", toolCallId: "f" + n, toolName: "speak", result: { content: [] } });
	say({ type: "agent_settled" });
});
setInterval(() => {}, 1000);
`,
);
// A conversation from before a restart: super's spoken words must come back with it, and a
// request the restart cut off must be put in front of her again.
mkdirSync(join(STATE_DIR, "meta-sessions"));
writeFileSync(
	join(STATE_DIR, "meta-sessions", "earlier.jsonl"),
	[
		{ type: "session", id: "earlier" },
		{ type: "message", message: { role: "user", content: [{ type: "text", text: "Remind me to water the plants." }] } },
		{
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Opened window @3." },
					{ type: "toolCall", id: "t1", name: "speak", arguments: { message: "I'll remind you at six.", kind: "final" } },
				],
			},
		},
	]
		.map((l) => JSON.stringify(l))
		.join("\n") + "\n",
);
writeFileSync(
	join(STATE_DIR, "prompts.jsonl"),
	`${JSON.stringify({ id: "lost-1", at: Date.now() - 60_000, source: "voice", text: "When is the doctor tomorrow?" })}\n`,
);

const shim = join(STATE_DIR, "pi");
writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi} "$@"\n`, { mode: 0o755 });

async function cdp(url) {
	const ws = new WebSocket(url, { maxPayload: 64 * 1024 * 1024 });
	await new Promise((res, rej) => {
		ws.once("open", res);
		ws.once("error", rej);
	});
	let id = 0;
	const pending = new Map();
	ws.on("message", (data) => {
		const msg = JSON.parse(String(data));
		if (msg.id && pending.has(msg.id)) {
			const { resolve, reject } = pending.get(msg.id);
			pending.delete(msg.id);
			msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
		}
	});
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			const n = ++id;
			pending.set(n, { resolve, reject });
			ws.send(JSON.stringify({ id: n, method, params }));
		});
	const evaluate = async (expression) => {
		const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
		if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? "error"}`);
		return r.result.value;
	};
	const shot = async (name) => {
		const { data } = await send("Page.captureScreenshot", { format: "png" });
		const path = join(SHOTS, `${name}.png`);
		writeFileSync(path, Buffer.from(data, "base64"));
		log(`shot: ${path}`);
	};
	return { send, evaluate, shot, close: () => ws.close() };
}

/** Does a WebSocket upgrade to `path` get through? Resolves to the HTTP status it got. */
function upgradeStatus(path, headers) {
	return new Promise((resolve) => {
		const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}`, {
			headers: { ...headers, origin: `http://127.0.0.1:${PORT}` },
		});
		ws.once("open", () => {
			ws.close();
			resolve(101);
		});
		ws.once("unexpected-response", (_req, res) => resolve(res.statusCode));
		ws.once("error", () => resolve(0));
	});
}

async function main() {
	mkdirSync(SHOTS, { recursive: true });
	spawnSync("tmux", ["-L", SOCKET, "kill-server"]);
	cleanups.push(() => spawnSync("tmux", ["-L", SOCKET, "kill-server"]));

	const server = spawn(
		"node",
		// in Czech, like the deployment it guards
		["dist/server/index.js", "--simple", PROJECT, "--port", String(PORT), "--state-dir", STATE_DIR, "--pi-bin", shim, "--lang", "cs"],
		{ cwd: new URL("..", import.meta.url).pathname, stdio: ["ignore", "pipe", "pipe"] },
	);
	let serverLog = "";
	server.stdout.on("data", (d) => (serverLog += d));
	server.stderr.on("data", (d) => (serverLog += d));
	cleanups.push(() => killAndWait(server));
	for (let i = 0; i < 40 && !serverLog.includes("listening"); i++) await wait(250);
	if (!serverLog.includes("listening")) throw new Error(`server did not start:\n${serverLog}`);
	const token = readFileSync(join(STATE_DIR, "token"), "utf8").trim();
	// The way in is a one-time pairing link, minted from the command line; the token is not.
	const pairLink = () => {
		const out = spawnSync(
			"node",
			["dist/server/index.js", "--simple", PROJECT, "--state-dir", STATE_DIR, "--pair", "test-phone", "--public-url", `http://127.0.0.1:${PORT}/`],
			{ cwd: new URL("..", import.meta.url).pathname, encoding: "utf8" },
		);
		return out.stdout.split("\n")[0];
	};
	const pairCode = () => {
		const out = spawnSync(
			"node",
			["dist/server/index.js", "--simple", PROJECT, "--state-dir", STATE_DIR, "--pair", "typed-phone"],
			{ cwd: new URL("..", import.meta.url).pathname, encoding: "utf8" },
		);
		return /type (\S+)$/m.exec(out.stdout)?.[1] ?? "";
	};
	const tokenStatus = (await fetch(`http://127.0.0.1:${PORT}/api/voice/config`, { headers: { authorization: `Bearer ${token}` } })).status;
	const tokenWs = await upgradeStatus("/ws/meta", { authorization: `Bearer ${token}` });
	// Opening a link spends nothing (link previews and scanners open it first); the page's
	// button POSTs the code.
	const link = pairLink();
	const code = new URL(link).pathname.slice(1);
	const opened = [(await fetch(link)).status, (await fetch(link)).status];
	const redeem = () =>
		fetch(`http://127.0.0.1:${PORT}/api/auth/pair`, {
			method: "POST",
			headers: { "content-type": "application/json", origin: `http://127.0.0.1:${PORT}` },
			body: JSON.stringify({ code }),
		});
	const paired = await redeem();
	const cookie = (paired.headers.get("set-cookie") ?? "").split(";")[0];
	const reused = (await redeem()).status;
	const auth = { cookie };
	const get = (path, init = {}) => fetch(`http://127.0.0.1:${PORT}${path}`, { ...init, headers: { ...auth, ...init.headers } });

	const tmuxSession = spawnSync("tmux", ["-L", SOCKET, "display-message", "-p", "-t", basename(PROJECT), "#{pane_current_path}"], {
		encoding: "utf8",
	});
	const page = await (await get("/")).text();
	const fallback = await (await get("/some/deep/link")).text();
	const fullPage = await (await get("/index.html")).text();
	const closed = {};
	for (const path of ["/api/state", "/api/capture?target=%251", "/api/file?path=/etc/hostname", "/api/voice/offer?mode=dictation"]) {
		closed[path] = (await get(path, path.includes("offer") ? { method: "POST", headers: { origin: `http://127.0.0.1:${PORT}` }, body: "v=0" } : {})).status;
	}
	closed["POST /api/upload"] = (await get("/api/upload", { method: "POST", headers: { origin: `http://127.0.0.1:${PORT}` }, body: "x" })).status;
	const voiceConfig = (await get("/api/voice/config")).status;
	const termWs = await upgradeStatus("/ws?cols=80&rows=24", auth);
	const metaWs = await upgradeStatus("/ws/meta", auth);

	const chrome = spawn(
		CHROME,
		[
			"--headless=new",
			`--remote-debugging-port=${CDP_PORT}`,
			`--user-data-dir=${join(STATE_DIR, "chrome")}`,
			"--no-first-run",
			"--disable-component-update",
			"--no-sandbox",
			"--disable-gpu",
			`--window-size=${DEVICE.width},${DEVICE.height}`,
			"about:blank",
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	cleanups.push(() => killAndWait(chrome));
	let target;
	for (let i = 0; i < 60 && !target; i++) {
		await wait(250);
		try {
			target = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === "page");
		} catch {
			/* not up yet */
		}
	}
	if (!target) throw new Error("chrome did not start");
	const c = await cdp(target.webSocketDebuggerUrl);
	cleanups.push(() => c.close());
	await c.send("Runtime.enable");
	await c.send("Page.enable");
	await c.send("Emulation.setDeviceMetricsOverride", { ...DEVICE, screenWidth: DEVICE.width, screenHeight: DEVICE.height });
	await c.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });

	// a phone nobody has paired gets told what to ask for, and nothing else
	await c.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/?token=${token}&debug=1` });
	await wait(2000);
	await c.shot("simple-00-unpaired");
	const unpaired = await c.evaluate(`({ lock: document.getElementById("lock")?.textContent ?? "", convo: document.querySelectorAll("#convo .chat:not([hidden])").length })`);
	// a typed code (lower case, no dash) connects a phone too; a wrong one says so
	await c.evaluate(`document.getElementById("pair-code").value = "WRNG-CODE"; document.getElementById("btn-pair").click(); 1`);
	await wait(800);
	const wrong = await c.evaluate(`document.querySelector("#lock .err")?.textContent ?? ""`);
	const typedCode = pairCode().replace("-", "").toLowerCase();
	await c.evaluate(`document.getElementById("pair-code").value = ${JSON.stringify("")} + "${typedCode}"; 1`);
	await c.shot("simple-00-typed");
	await c.evaluate(`document.getElementById("btn-pair").click(); 1`);
	await wait(2000);
	const typedIn = await c.evaluate(`({ lock: !!document.getElementById("lock"), app: !!window.piSuper })`);
	// sign this browser out again, so the link below is tried on an unpaired phone
	await c.send("Network.enable");
	await c.send("Network.clearBrowserCookies");
	await c.send("Page.navigate", { url: `${pairLink()}?debug=1` });
	await wait(2000);
	await c.shot("simple-00-connect");
	const connect = await c.evaluate(`({ lock: document.getElementById("lock")?.textContent ?? "", button: !!document.getElementById("btn-pair") })`);
	await c.evaluate(`document.getElementById("btn-pair").click(); 1`);
	await wait(2500);
	await c.shot("simple-01-resumed");
	const first = await c.evaluate(`(() => {
    const b = document.getElementById("btn-talk").getBoundingClientRect();
    return {
      bubbles: [...document.querySelectorAll("#convo .chat:not([hidden])")].map((n) => n.className + ": " + n.textContent),
      hint: !document.getElementById("hint").hidden,
      status: document.getElementById("status").textContent,
      talk: { w: b.width, h: b.height, bottom: b.bottom },
      // rendered size, not the attribute: CSS can (and once did) override [hidden]
      hush: document.getElementById("btn-hush").getBoundingClientRect().width === 0,
      chrome: ["tabs", "term", "reader", "input", "ribbon", "drawer"].filter((id) => document.getElementById(id)),
    };
  })()`);

	// what a voice delegation does: the request reaches super through the chat socket
	await c.evaluate(`window.piSuper.meta.send("Please write a letter to Anna for her birthday.", "voice"); 1`);
	await wait(1500);
	await c.shot("simple-02-conversation");
	const convo = await c.evaluate(`(() => ({
    bubbles: [...document.querySelectorAll("#convo .chat:not([hidden])")].map((n) => n.className + ": " + n.textContent),
    hint: !document.getElementById("hint").hidden,
    status: document.getElementById("status").textContent,
    // how far the newest words sit above the bottom of the conversation's box
    gap: (() => {
      const box = document.getElementById("convo");
      const last = [...box.querySelectorAll(".chat:not([hidden])")].at(-1);
      return box.getBoundingClientRect().bottom - parseFloat(getComputedStyle(box).paddingBottom) - last.getBoundingClientRect().bottom;
    })(),
    lang: document.documentElement.lang,
    picker: (() => {
      const pick = document.getElementById("voice-pick");
      const r = pick.getBoundingClientRect();
      const first = document.querySelector("#convo .chat:not([hidden])").getBoundingClientRect();
      return { shown: !pick.hidden && r.width > 0, options: document.getElementById("voice-select").options.length, corner: r.right > innerWidth - 20 && r.top < 40, clear: r.bottom <= first.top };
    })(),
  }))()`);
	log("conversation:", JSON.stringify(convo.bubbles));

	// longer than the screen: it opens at the newest words, and the oldest are still reachable
	for (let i = 0; i < 5; i++) await c.evaluate(`window.piSuper.meta.send("Another question number ${i}.", "voice"); 1`);
	await wait(1500);
	const long = await c.evaluate(`(() => {
    const box = document.getElementById("convo");
    const atBottom = box.scrollHeight - box.clientHeight - box.scrollTop < 5;
    box.scrollTop = 0;
    const first = box.firstElementChild.getBoundingClientRect().top >= box.getBoundingClientRect().top;
    box.scrollTop = box.scrollHeight;
    return { overflows: box.scrollHeight > box.clientHeight, atBottom, first };
  })()`);
	await c.shot("simple-02b-long");

	// A call, as the voice reports it (the same hook the real call drives): what she said and
	// what the voice said are the conversation; the brain's answer shows only where the voice
	// left something out. The fake brain always answers with the same ack + final.
	const said = (role, text) => c.evaluate(`window.piSuper.voice.onTranscript(${JSON.stringify(role)}, ${JSON.stringify(text)}); 1`);
	await said("user", "Kdo je prezident?");
	await c.evaluate(`window.piSuper.meta.send("Kdo je prezident?", "voice"); 1`);
	await wait(1200);
	await said("assistant", "Of course, one moment. The letter to Anna is ready. Shall I read it to you?");
	await wait(800);
	await said("user", "A ještě jeden?");
	await c.evaluate(`window.piSuper.meta.send("A ještě jeden?", "voice"); 1`);
	await wait(1200);
	await said("assistant", "It is ready.");
	await wait(1200);
	await c.shot("simple-02c-captions");
	const progress = await c.evaluate(`[...document.querySelectorAll("#convo .chat.progress")].map((n) => n.hidden)`);
	const captions = await c.evaluate(`[...document.querySelectorAll("#convo .chat:not([hidden])")].slice(-6).map((n) => n.className + (n.dataset.label ? " [" + n.dataset.label + "]" : "") + ": " + n.textContent)`);
	log("captions:", JSON.stringify(captions));

	// Headless Chrome has no microphone to give, so a tap ends in a failed dial: which is the
	// state worth seeing anyway — it must say so plainly and offer the retry on the same button.
	await c.evaluate(`document.getElementById("btn-talk").click(); 1`);
	await wait(3000);
	await c.shot("simple-03-tapped");
	const tapped = await c.evaluate(`({
    state: window.piSuper.voice.state,
    cls: document.getElementById("btn-talk").className,
    label: document.getElementById("talk-label").textContent,
    status: document.getElementById("status").textContent,
  })`);
	log("after tap:", JSON.stringify(tapped));
	await c.evaluate(`window.piSuper.voice.stop({ clearError: true }); 1`);

	// a fresh conversation (what /new does in the full app) greets her instead
	await c.evaluate(`window.piSuper.meta.newSession(); 1`);
	await wait(1000);
	await c.shot("simple-04-fresh");
	const fresh = await c.evaluate(`({ bubbles: document.querySelectorAll("#convo .chat:not([hidden])").length, hint: !document.getElementById("hint").hidden })`);

	const started = JSON.parse(readFileSync(join(STATE_DIR, "pi-started.json"), "utf8"));
	const promptArg = started.argv[started.argv.indexOf("--append-system-prompt") + 1] ?? "";

	const checks = [
		["the token opens nothing, over HTTP or WebSocket", tokenStatus === 401 && tokenWs === 401],
		["opening a pairing link spends nothing", opened.every((s) => s === 200) && /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code)],
		["the connect button signs a device in, once", paired.status === 200 && /^pi_super_sid_/.test(cookie) && reused === 403],
		["a phone opening its link is asked to connect", /Připojit tento telefon/.test(connect.lock) && connect.button],
		["an unpaired phone is told to open its link or type its code", /není připojený/.test(unpaired.lock) && unpaired.convo === 0],
		["a wrong code says so", /už byl použitý/.test(wrong)],
		["a typed code connects a phone", typedCode.length === 8 && !typedIn.lock && typedIn.app],
		["the instance started its own tmux server, in the project", tmuxSession.status === 0 && tmuxSession.stdout.trim() === PROJECT],
		["/ serves the simple page", /assets\/simple-[\w-]+\.js/.test(page) && !page.includes('id="term"')],
		["deep links fall back to the simple page", /assets\/simple-[\w-]+\.js/.test(fallback)],
		["the full app is not served", !fullPage.includes('id="term"')],
		["terminal, capture, files, upload and dictation are closed", Object.values(closed).every((s) => s === 404)],
		["voice config stays open", voiceConfig === 200],
		["no terminal socket", termWs === 404],
		["the meta socket works", metaWs === 101],
		["no terminal chrome on the page", first.chrome.length === 0],
		[
			"a restart keeps what was said, and retells what it cut off",
			JSON.stringify(first.bubbles) ===
				JSON.stringify([
					"chat user: Remind me to water the plants.",
					"chat speak final: I'll remind you at six.",
					"chat system: Tohle jsem nestihl dokončit, zeptej se mě prosím znovu:\n„When is the doctor tomorrow?“",
				]),
		],
		["a conversation has no hello over it", !first.hint],
		["the talk button is big and on screen", first.talk.w >= 150 && first.talk.h >= 150 && first.talk.bottom <= DEVICE.height],
		["quiet only appears on a call", first.hush],
		[
			"the conversation is the request and super's spoken words, nothing else",
			JSON.stringify(convo.bubbles.slice(3)) ===
				JSON.stringify([
					"chat user: Please write a letter to Anna for her birthday.",
					"chat speak ack: Of course, one moment.",
					"chat speak final: The letter to Anna is ready. Shall I read it to you?",
				]),
		],
		[
			"a tap dials, and the button says what it will do next",
			tapped.state !== "idle" &&
				tapped.cls === tapped.state &&
				(tapped.state === "error" ? tapped.label === "Znovu" && /Nepovedlo se/.test(tapped.status) : tapped.label === "Zavěsit"),
		],
		["an empty conversation says hello", fresh.bubbles === 0 && fresh.hint],
		["a progress note gives way to the answer", progress.length > 0 && progress.every((h) => h)],
		["the journal records what the call heard", serverLog.includes("voice: heard: Kdo je prezident?")],
		[
			"in a call the screen shows what was said, and the brain's words only where the voice left them out",
			JSON.stringify(captions) ===
				JSON.stringify([
					"chat voice user: Kdo je prezident?",
					"chat voice assistant: Of course, one moment. The letter to Anna is ready. Shall I read it to you?",
					"chat voice user: A ještě jeden?",
					"chat speak ack full [Celá odpověď]: Of course, one moment.",
					"chat speak final full [Celá odpověď]: The letter to Anna is ready. Shall I read it to you?",
					"chat voice assistant: It is ready.",
				]),
		],
		["the newest words sit right above the buttons", Math.abs(convo.gap) < 30],
		["a long conversation opens at the newest words, the oldest reachable", long.overflows && long.atBottom && long.first],
		// the box's own ChatGPT login decides whether there is a voice list at all
		["a voice picker sits in the corner, clear of the conversation", !convo.picker.shown || (convo.picker.options > 1 && convo.picker.corner && convo.picker.clear)],
		["the screen speaks the instance's language", convo.lang === "cs" && convo.status === "Klepni na zelené tlačítko a mluv."],
		["super runs in the project", started.cwd === PROJECT && started.project === PROJECT],
		["super gets the simple prompt", promptArg.endsWith("simple-meta-prompt.md")],
	];
	let failed = 0;
	for (const [name, ok] of checks) {
		console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
		if (!ok) failed++;
	}
	if (failed) log("details:", JSON.stringify({ closed, termWs, metaWs, first, started, tmux: tmuxSession.stdout + tmuxSession.stderr }));
	if (!KEEP) await cleanup();
	else log(`kept: ${pairLink()}`);
	process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (e) => {
	console.error("simple-mode failed:", e.message);
	await cleanup();
	process.exit(1);
});
