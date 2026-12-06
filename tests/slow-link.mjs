#!/usr/bin/env node
/**
 * The terminal over a slow phone link: does it stay near the present, and does it end up
 * showing exactly what tmux shows?
 *
 * The workload is what a busy pi looks like through tmux: every frame wrapped in a
 * synchronized update (?2026), which tmux answers with a full redraw of the pane, so a
 * 10 fps spinner becomes a stream of whole screens. Several rows change per frame, with
 * random text, so compression alone cannot hide the problem. Then the app goes quiet,
 * and the browser's screen must converge on tmux's — the case a skipped-and-repainted
 * stream can get wrong (a repaint cut short is the same as no repaint at all).
 *
 * A second round, on a desktop-sized screen, uses frames whose single full redraw is
 * bigger than the server's skip budget: the repaint after a skip must still arrive whole.
 * (It cannot be done on the phone-sized screen: tmux itself gives up on a client that
 * lags by more than 8 bytes a cell, TTY_BLOCK_START, and repaints from scratch forever.)
 *
 * Real headless Chrome (Pixel metrics, CDP network throttling), real tmux, real server.
 *   node tests/slow-link.mjs [--keep]
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";
import { killAndWait, onSignal, removeTempDir, tempDir } from "./lib/tmp.mjs";

const KEEP = process.argv.includes("--keep");
const CHROME = process.env.CHROME_BIN ?? "google-chrome";
const PORT = 8795;
const CDP_PORT = 9335;
const SOCKET = "slowlink";
const DIR = tempDir("pi-super-slowlink-", { keep: KEEP });
const KBPS = 100;
const RTT = 250;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" });
const cleanups = [() => removeTempDir(DIR)];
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

let failures = 0;
const check = (ok, what) => {
	console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
	if (!ok) failures++;
};

// The app: a counter on row 1 (what the lag is read off), random rows below it, every
// frame a synchronized update. It idles while PAUSE exists, and while BIG exists it
// fills the screen with a colour change every four cells (a desktop-sized redraw is then
// ~60 KB, against a 32 KB skip budget).
const PAUSE = join(DIR, "pause");
const BIG = join(DIR, "big");
const COUNTER = join(DIR, "counter");
const app = join(DIR, "app.cjs");
writeFileSync(
	app,
	`const fs = require("node:fs");
const rnd = (n) => Array.from({ length: n }, () => "abcdefghijklmnopqrstuvwxyz ABCDEFGHIJ"[Math.floor(Math.random() * 37)]).join("");
const colour = () => Math.floor(Math.random() * 256);
let i = 0;
process.stdout.write("\\x1b[2J");
setInterval(() => {
	if (fs.existsSync(${JSON.stringify(PAUSE)})) return;
	const big = fs.existsSync(${JSON.stringify(BIG)});
	const cols = process.stdout.columns, rows = process.stdout.rows;
	let f = "\\x1b[?2026h\\x1b[1;1H\\x1b[0mframe " + String(i).padStart(7, "0") + "\\x1b[K";
	for (let y = 3; y < (big ? rows : 24); y++) {
		f += "\\x1b[" + y + ";1H";
		if (big) for (let x = 0; x < cols; x += 4) f += "\\x1b[38;5;" + colour() + "m" + rnd(4);
		else f += "\\x1b[38;2;" + colour() + ";90;90m" + rnd(cols);
	}
	process.stdout.write(f + "\\x1b[0m\\x1b[?2026l");
	fs.writeFileSync(${JSON.stringify(COUNTER)}, String(i++));
}, 100);`,
);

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
		const r = await send("Runtime.evaluate", { expression, returnByValue: true });
		if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? "error"}`);
		return r.result.value;
	};
	return { send, evaluate, close: () => ws.close() };
}

const screenOfPage = (c) => c.evaluate(`[...document.querySelectorAll(".xterm-rows > div")].map((d) => d.textContent.trimEnd()).join("\\n").trimEnd()`);
const screenOfTmux = () =>
	sh("tmux", ["-L", SOCKET, "capture-pane", "-p", "-t", "app"])
		.stdout.split("\n")
		.map((l) => l.trimEnd())
		.join("\n")
		.trimEnd();
const shownFrame = async (c) => Number((await screenOfPage(c)).match(/frame (\d+)/)?.[1] ?? -1);

/** Seconds behind the app, sampled once a second for `n` seconds. */
async function lags(c, n) {
	const out = [];
	for (let k = 0; k < n; k++) {
		await wait(1000);
		const shown = await shownFrame(c);
		out.push(shown < 0 ? Infinity : (Number(readFileSync(COUNTER, "utf8")) - shown) / 10);
	}
	return out;
}

async function converges(c, what, seconds) {
	appendFileSync(join(DIR, "server.log"), `--- ${Date.now() % 100000} quiet: ${what}\n`);
	writeFileSync(PAUSE, "");
	let same = false;
	for (let k = 0; k < seconds * 2 && !same; k++) {
		await wait(500);
		same = (await screenOfPage(c)) === screenOfTmux();
	}
	check(same, `${what}: once the app goes quiet, the phone shows exactly what tmux shows`);
	if (!same) {
		const [p, t] = [(await screenOfPage(c)).split("\n"), screenOfTmux().split("\n")];
		const diff = p.map((l, i) => [i, l, t[i]]).filter(([, a, b]) => a !== b);
		console.log(`·  ${diff.length} rows differ, e.g.`, JSON.stringify(diff.slice(0, 3)), `page rows ${p.length}, tmux rows ${t.length}`);
	}
	rmSync(PAUSE, { force: true });
}

async function main() {
	sh("tmux", ["-L", SOCKET, "kill-server"]);
	sh("tmux", ["-L", SOCKET, "new-session", "-d", "-s", "app", "-x", "80", "-y", "50", `node ${app}`]);
	cleanups.push(() => sh("tmux", ["-L", SOCKET, "kill-server"]));

	const server = spawn("node", ["dist/server/index.js", "-L", SOCKET, "-s", "app", "--port", String(PORT), "--no-meta", "--auth", "token"], {
		cwd: new URL("..", import.meta.url).pathname,
		env: { ...process.env, PI_SUPER_STATE_DIR: join(DIR, "state") },
		stdio: ["ignore", "pipe", "pipe"],
	});
	cleanups.push(() => killAndWait(server));
	// kept with --keep, for when a convergence check fails
	for (const s of [server.stdout, server.stderr]) s.on("data", (d) => appendFileSync(join(DIR, "server.log"), d));
	for (let i = 0; i < 40 && !existsSync(join(DIR, "state", "token")); i++) await wait(250);
	const token = readFileSync(join(DIR, "state", "token"), "utf8").trim();

	const chrome = spawn(
		CHROME,
		[
			"--headless=new",
			`--remote-debugging-port=${CDP_PORT}`,
			`--user-data-dir=${join(DIR, "chrome")}`,
			"--no-first-run",
			"--disable-component-update",
			"--no-sandbox",
			"--disable-gpu",
			"--window-size=412,915",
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
	const c = await cdp(target.webSocketDebuggerUrl);
	cleanups.push(() => c.close());
	await c.send("Emulation.setDeviceMetricsOverride", { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true, screenWidth: 412, screenHeight: 915 });
	await c.send("Network.enable");
	await c.send("Page.enable");
	await c.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/?token=${token}` });
	await wait(2500);
	await c.evaluate(`localStorage.setItem("view", "raw"); localStorage.setItem("sizeMode", "claim")`);
	await c.send("Network.emulateNetworkConditions", { offline: false, latency: RTT, downloadThroughput: (KBPS * 1000) / 8, uploadThroughput: (KBPS * 1000) / 8 });
	await c.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
	await wait(4000);

	const busy = await lags(c, 12);
	console.log(`·  lag at ${KBPS} kbit/s, ${RTT} ms RTT (s): ${busy.map((l) => l.toFixed(1)).join(" ")}`);
	// The old path queued without bound: 1.7 s growing to 4.9 s over 15 s on this workload.
	check(Math.max(...busy.slice(4)) < 2.5, "a busy pane stays within a couple of seconds of the present");
	check(busy.at(-1) < busy[3] + 1, "the lag does not keep growing");
	await converges(c, "busy pane", 10);

	await c.send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 950, deviceScaleFactor: 1, mobile: false, screenWidth: 1500, screenHeight: 950 });
	writeFileSync(BIG, "");
	await wait(8000);
	const size = sh("tmux", ["-L", SOCKET, "display", "-p", "-t", "app", "#{window_width}x#{window_height}"]).stdout.trim();
	console.log(`·  desktop-sized screen: ${size}`);
	// what is in flight drains first, then the repaint: each a few seconds at this speed
	await converges(c, "redraws bigger than the skip budget", 25);
	rmSync(BIG, { force: true });
}

try {
	await main();
} catch (err) {
	console.log(`FAIL  ${err.stack ?? err}`);
	failures++;
}
await cleanup();
console.log(failures ? `${failures} check(s) failed` : "all slow-link checks passed");
process.exit(failures ? 1 : 0);
