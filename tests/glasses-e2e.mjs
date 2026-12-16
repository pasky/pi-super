#!/usr/bin/env node
/**
 * The glasses plugin (glasses/) end to end, minus the glasses.
 *
 *   node tests/glasses-e2e.mjs [--keep] ["spoken question"]
 *
 * The plugin is built with tests/lib/fake-even-sdk.js standing in for the Even app: it
 * delivers "glasses mic" PCM exactly as the app does (16 kHz s16le, 1600 B every 50 ms),
 * records what the plugin draws on the glasses, and presses the buttons. Everything else
 * is real: headless Chrome on its own origin (so CORS and the token-in-subprotocol socket
 * are exercised), a throwaway pi-super with `--auth passkey` and `--glasses`, gpt-live, and
 * super. piper speaks the question; the check is that the call heard it from the PCM,
 * super answered, and both showed up on the glasses.
 *
 * Requires: piper + a voice model, sox, google-chrome, tmux, a voice credential (gpt-live),
 * and glasses/node_modules (npm install in glasses/).
 */
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { WebSocket } from "ws";
import { killAndWait, onSignal, removeTempDir, tempDir } from "./lib/tmp.mjs";

const KEEP = process.argv.includes("--keep");
const QUESTION =
	process.argv.find((a) => !a.startsWith("-") && a.includes(" ")) ??
	"Hello super. How many tmux windows are open right now? Answer in one short sentence.";
const PIPER = process.env.PIPER_BIN ?? `${process.env.HOME}/.local/bin/piper`;
const PIPER_MODEL = process.env.PIPER_MODEL ?? "/tmp/piper-voices/en_US-lessac-medium.onnx";
const CHROME = process.env.CHROME_BIN ?? "google-chrome";
const PORT = 8798;
const PLUGIN_PORT = 8799;
const CDP_PORT = 9334;
const SOCKET = "glassestest";
const ROOT = new URL("..", import.meta.url).pathname;
const STATE_DIR = tempDir("pi-super-glasses-e2e-", { keep: KEEP });

const log = (...a) => console.log("·", ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });

const cleanups = [() => removeTempDir(STATE_DIR)];
async function cleanup() {
	for (const fn of cleanups.reverse()) {
		try {
			await fn();
		} catch {
			/* best effort */
		}
	}
}
onSignal(cleanup);

function renderQuestion() {
	if (!existsSync(PIPER) || !existsSync(PIPER_MODEL)) throw new Error(`piper or its model is missing (${PIPER}, ${PIPER_MODEL})`);
	const wav = join(STATE_DIR, "q.wav");
	const pcm = join(STATE_DIR, "q.pcm");
	const r = sh(PIPER, ["-m", PIPER_MODEL, "-f", wav], { input: QUESTION });
	if (!existsSync(wav)) throw new Error(`piper failed: ${r.stderr}`);
	// what the glasses deliver: 16 kHz mono s16le, raw
	const s = sh("sox", [wav, "-r", "16000", "-c", "1", "-b", "16", "-e", "signed-integer", "-t", "raw", pcm, "pad", "0.5", "0"]);
	if (!existsSync(pcm)) throw new Error(`sox failed: ${s.stderr}`);
	return readFileSync(pcm);
}

function startServer() {
	sh("tmux", ["-L", SOCKET, "kill-server"]);
	sh("tmux", ["-L", SOCKET, "new-session", "-d", "-s", "glasses"]);
	sh("tmux", ["-L", SOCKET, "new-window", "-d", "-t", "glasses", "-n", "notes"]);
	cleanups.push(() => sh("tmux", ["-L", SOCKET, "kill-server"]));
	const env = { ...process.env, PI_SUPER_STATE_DIR: STATE_DIR };
	const on = sh("node", ["dist/server/index.js", "--glasses"], { cwd: ROOT, env });
	const token = /Token: (\S+)/.exec(on.stdout)?.[1];
	if (!token) throw new Error(`--glasses printed no token:\n${on.stdout}${on.stderr}`);
	// the live setup: passkeys are the gate, the glasses token the only other way in
	const args = ["dist/server/index.js", "-L", SOCKET, "-s", "glasses", "--port", String(PORT), "--auth", "passkey"];
	if (process.env.META_MODEL) args.push("--meta-model", process.env.META_MODEL);
	const proc = spawn("node", args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	proc.stdout.on("data", (d) => (out += d));
	proc.stderr.on("data", (d) => (out += d));
	cleanups.push(() => killAndWait(proc));
	return { token, log: () => out };
}

function buildPlugin() {
	const out = join(STATE_DIR, "plugin");
	const r = sh("npx", ["vite", "build", "--outDir", out, "--emptyOutDir"], {
		cwd: join(ROOT, "glasses"),
		env: { ...process.env, PI_SUPER_FAKE_EVEN_SDK: join(ROOT, "tests/lib/fake-even-sdk.js") },
	});
	if (r.status !== 0) throw new Error(`plugin build failed:\n${r.stdout}${r.stderr}`);
	const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
	const http = createServer((req, res) => {
		const path = join(out, new URL(req.url, "http://x").pathname.replace(/\.\.+/g, "") || "/");
		const file = existsSync(path) && !path.endsWith("/") ? path : join(out, "index.html");
		res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
		createReadStream(file).pipe(res);
	});
	http.listen(PLUGIN_PORT, "127.0.0.1");
	cleanups.push(() => new Promise((r) => http.close(r)));
}

async function cdp(url) {
	const ws = new WebSocket(url, { maxPayload: 64 * 1024 * 1024 });
	await new Promise((res, rej) => {
		ws.once("open", res);
		ws.once("error", rej);
	});
	let id = 0;
	const pending = new Map();
	const listeners = [];
	ws.on("message", (data) => {
		const msg = JSON.parse(String(data));
		if (msg.id && pending.has(msg.id)) {
			const { resolve, reject } = pending.get(msg.id);
			pending.delete(msg.id);
			msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
		} else if (msg.method) for (const fn of listeners) fn(msg);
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
	return { send, evaluate, on: (fn) => listeners.push(fn) };
}

async function startChrome() {
	const proc = spawn(
		CHROME,
		[
			"--headless=new",
			`--remote-debugging-port=${CDP_PORT}`,
			`--user-data-dir=${join(STATE_DIR, "chrome")}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-gpu",
			"--no-sandbox",
			// the Even WebView played Web Audio with no gesture in the lock test
			"--autoplay-policy=no-user-gesture-required",
			"about:blank",
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	cleanups.push(() => killAndWait(proc));
	for (let i = 0; i < 60; i++) {
		await wait(250);
		try {
			const v = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
			log(`chrome: ${v.Browser}`);
			return;
		} catch {
			/* not up yet */
		}
	}
	throw new Error("chrome did not expose CDP");
}

async function main() {
	const pcm = renderQuestion();
	log(`question: ${(pcm.length / 32000).toFixed(1)} s of 16 kHz PCM`);
	const server = startServer();
	buildPlugin();
	await wait(2000);
	await startChrome();
	const page = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === "page");
	const c = await cdp(page.webSocketDebuggerUrl);
	const errors = [];
	c.on((m) => {
		if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails?.exception?.description ?? "exception");
		if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
	});
	await c.send("Runtime.enable");
	await c.send("Page.enable");
	await c.send("Page.addScriptToEvaluateOnNewDocument", {
		source: `window.__glassesPreset = { storage: { server: "http://127.0.0.1:${PORT}", token: ${JSON.stringify(server.token)} } };`,
	});
	await c.send("Page.navigate", { url: `http://127.0.0.1:${PLUGIN_PORT}/index.html` });

	const snap = () =>
		c.evaluate(`(() => { const g = window.__glasses || {}; return {
			screen: g.screen || [], calls: g.calls || [], micOpen: g.micOpen, sent: g.sent,
			diag: document.getElementById("diag")?.textContent ?? "" }; })()`);
	const until = async (what, pred, ms) => {
		const deadline = Date.now() + ms;
		while (Date.now() < deadline) {
			const s = await snap();
			if (pred(s)) {
				log(`✓ ${what}`);
				return s;
			}
			await wait(250);
		}
		const s = await snap();
		throw new Error(`timed out: ${what}\nlast screen:\n${s.screen.at(-1)}\ndiag:\n${s.diag}\nerrors: ${errors.join("\n")}\nserver:\n${server.log().slice(-3000)}`);
	};
	const screenHas = (s, re) => s.screen.some((t) => re.test(t));
	const checks = [];
	const check = (name, ok) => checks.push([name, ok]);

	let s = await until("the glasses show the idle screen and the socket is up", (s) => screenHas(s, /hold to call/) && /net: up/.test(s.diag), 15_000);
	check("page created", s.calls.some((x) => x[0] === "createStartUpPageContainer"));

	await c.evaluate(`window.__glasses.fire("LONG_PRESS_EVENT"); 1`);
	s = await until("long press: the call is live on the glasses mic", (s) => screenHas(s, /● LIVE/) && s.micOpen, 20_000);
	check("mic opened for the call", s.calls.some((x) => x[0] === "audioControl" && x[1] === true));
	// the question, once the call is up (before that the mic delivers silence)
	await c.evaluate(`window.__glasses.pcm = Uint8Array.from(atob(${JSON.stringify(pcm.toString("base64"))}), (c) => c.charCodeAt(0)); window.__glasses.replay(); 1`);
	s = await until("the call heard the question from the glasses PCM", (s) => screenHas(s, /you: .*(window|tmux|super)/i), 45_000);
	s = await until("super's answer reached the glasses", (s) => s.screen.some((t) => /\n(super: |> )\S/.test(t)), 90_000);
	await wait(1500);
	await c.evaluate(`window.__glasses.fire("CLICK_EVENT"); 1`);
	s = await until("tap: hushed", (s) => screenHas(s, /^● LIVE  hushed/), 5_000);
	await c.evaluate(`window.__glasses.stall(); 1`);
	s = await until("a mic that went quiet mid-call is reopened", (s) => /mic: [1-9]\d*\/s.* [1-9]\d* restarts/.test(s.diag), 10_000);
	await c.evaluate(`window.__glasses.fire("LONG_PRESS_EVENT"); 1`);
	s = await until("long press again: hung up, mic closed", (s) => /hold to call/.test(s.screen.at(-1) ?? "") && !s.micOpen, 10_000);
	await c.evaluate(`window.__glasses.fire("DOUBLE_CLICK_EVENT"); 1`);
	s = await until("double tap: exit asked for", (s) => s.calls.some((x) => x[0] === "shutDownPageContainer" && x[1] === 1), 5_000);

	const distinct = s.screen.filter((t, i) => t !== s.screen[i - 1]);
	console.log(`\n=== the glasses showed (${distinct.length} distinct screens; last 8) ===`);
	for (const t of distinct.slice(-8)) console.log(`---\n${t}`);
	console.log(`\n=== diag ===\n${s.diag}`);
	const longest = Math.max(...distinct.map((t) => Buffer.byteLength(t)));
	check("every screen within the text container limit", longest <= 999);
	check("no page errors", errors.length === 0);
	if (errors.length) console.log(`errors:\n${errors.join("\n")}`);
	const journal = server.log();
	check("server saw the plugin's origin", /glasses: .* chat socket \(origin http:\/\/127\.0\.0\.1:8799\)/.test(journal));
	console.log("\n=== result ===");
	let failed = 0;
	for (const [name, ok] of checks) {
		console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
		if (!ok) failed++;
	}
	if (!KEEP) await cleanup();
	else log(`kept: server :${PORT}, plugin :${PLUGIN_PORT}, chrome :${CDP_PORT}, state ${STATE_DIR}`);
	process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (err) => {
	console.error("glasses-e2e failed:", err.message);
	await cleanup();
	process.exit(1);
});
