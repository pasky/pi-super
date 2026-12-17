#!/usr/bin/env node
/**
 * Phone-shaped smoke test: drives the UI in headless Chrome with Pixel metrics, touch
 * emulation and a mobile user agent, and writes screenshots to /tmp/pi-super-shots/.
 *
 *   node tests/mobile-shots.mjs [--keep]
 *
 * Chrome is the same engine Android ships, so layout, viewport, touch hit-testing and
 * xterm rendering are faithful. What this can NOT tell us: Gboard/IME behaviour,
 * Bluetooth audio routing, and background lifecycle.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";
import { killAndWait, onSignal, removeTempDir, tempDir } from "./lib/tmp.mjs";

const KEEP = process.argv.includes("--keep");
const CHROME = process.env.CHROME_BIN ?? "google-chrome";
const PORT = 8796;
const CDP_PORT = 9334;
const SOCKET = "mobiletest";
const STATE_DIR = tempDir("pi-super-mobile-", { keep: KEEP });
const SHOTS = "/tmp/pi-super-shots";

// Pixel 7-ish: what most of these phones look like to CSS.
const DEVICE = { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true };
const UA =
	"Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";

const log = (...a) => console.log("·", ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", ...opts });
// reverse order: the state dir goes last, once chrome and the server have exited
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
	/** A one-finger drag, as CDP touch events (which is what produces real pointer events). */
	const drag = async (from, to, steps = 12) => {
		const point = (x, y) => [{ x: Math.round(x), y: Math.round(y), radiusX: 8, radiusY: 8, force: 1 }];
		await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(from.x, from.y) });
		for (let i = 1; i <= steps; i++) {
			await send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: point(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps),
			});
			await wait(16);
		}
		await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	};
	/** A tap, as the real thing: touchstart/end at one point. */
	const tap = async (x, y) => {
		const p = [{ x: Math.round(x), y: Math.round(y), radiusX: 8, radiusY: 8, force: 1 }];
		await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: p });
		await wait(60);
		await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	};
	return { send, evaluate, shot, drag, tap };
}

async function main() {
	mkdirSync(SHOTS, { recursive: true });

	// a tmux with something worth looking at
	sh("tmux", ["-L", SOCKET, "kill-server"]);
	sh("tmux", ["-L", SOCKET, "new-session", "-d", "-s", "phone", "-x", "213", "-y", "50"]);
	for (const [name, cmd] of [
		["grand-endeavors", "git -C . log --oneline -40 2>/dev/null | cat; ls -la; bash"],
		["notes", "bash"],
		["build", "seq 1 200 | sed 's/^/line /' ; bash"],
		// an agent-style pane title, which is what the window list is meant to surface
		// (a bash prompt would immediately overwrite it with "user@host: cwd")
		["agent", "printf '\\033]2;\u03c0 - reviewing the mobile layout, drawer titles next - pi-super\\033\\\\'; sleep 600"],
	]) {
		sh("tmux", ["-L", SOCKET, "new-window", "-d", "-t", "phone", "-n", name, cmd]);
	}
	// a second project group for the drawer, and the window options the pi
	// tmux-agent-state extension publishes, so the list has every state to show
	sh("tmux", ["-L", SOCKET, "new-window", "-d", "-t", "phone", "-n", "scratch", "-c", STATE_DIR, "bash"]);
	// a pi to talk to directly: titled "pi", its conversation in a session file
	const piSessions = join(STATE_DIR, "pi-sessions");
	mkdirSync(piSessions);
	const fakePi = join(STATE_DIR, "fake-pi.cjs");
	const piEntries = [
		{ role: "user", content: "why does the drag snap back on the second road?" },
		{ role: "assistant", content: [{ type: "text", text: "Checking the hit test." }, { type: "toolCall", id: "t1", name: "bash", arguments: { command: "rg -n hitTest src/" } }], stopReason: "toolUse" },
		{ role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "src/drag.ts:88: hitTest(bounds)" }] },
		{ role: "assistant", content: [{ type: "text", text: "**Found it.** `hitTest` uses the bounds cached at drag start, so once the first road reroutes, the second one is tested against stale geometry.\n\n1. recompute bounds on every move\n2. or invalidate on reroute\n\nI'd go with 2 — want me to?" }], stopReason: "stop" },
	];
	writeFileSync(
		fakePi,
		`process.title = "pi";
require("node:fs").writeFileSync(process.env.PI_CODING_AGENT_SESSION_DIR + "/s.jsonl", ${JSON.stringify(
			[JSON.stringify({ type: "session", version: 3, id: "s", cwd: STATE_DIR }), ...piEntries.map((m, i) => JSON.stringify({ type: "message", id: `e${i}`, parentId: i ? `e${i - 1}` : null, message: m }))].join("\n") + "\n",
		)});
setInterval(() => {}, 1000);`,
	);
	sh("tmux", ["-L", SOCKET, "new-window", "-d", "-t", "phone", "-n", "deep", "-c", STATE_DIR, "-e", `PI_CODING_AGENT_SESSION_DIR=${piSessions}`, `node ${fakePi}`]);
	const now = Math.floor(Date.now() / 1000);
	for (const [win, st, ago] of [
		["agent", "working", 95],
		// never visited by the run: a visit turns "done" into "idle" if the user's
		// ~/.tmux.conf carries the tmux-agent-seen hook (this tmux loads it too)
		["build", "done", 720],
		["scratch", "idle", 7200],
	]) {
		const t = `phone:${win}`;
		sh("tmux", ["-L", SOCKET, "set-option", "-w", "-t", t, "@agent_state", st, ";", "set-option", "-w", "-t", t, "@agent_since", String(now - ago)]);
	}
	cleanups.push(() => sh("tmux", ["-L", SOCKET, "kill-server"]));

	const server = spawn("node", ["dist/server/index.js", "-L", SOCKET, "-s", "phone", "--port", String(PORT)], {
		cwd: new URL("..", import.meta.url).pathname,
		env: { ...process.env, PI_SUPER_STATE_DIR: STATE_DIR },
		stdio: ["ignore", "pipe", "pipe"],
	});
	cleanups.push(() => killAndWait(server));
	await wait(2000);
	const token = readFileSync(join(STATE_DIR, "token"), "utf8").trim();

	const chrome = spawn(
		CHROME,
		[
			"--headless=new",
			`--remote-debugging-port=${CDP_PORT}`,
			`--user-data-dir=${join(STATE_DIR, "chrome")}`,
			"--no-first-run",
			// no per-profile component/model downloads: the profile is thrown away anyway
			"--disable-component-update",
			"--disable-features=OptimizationGuideModelDownloading,OptimizationHintsFetching,OptimizationTargetPrediction",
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
	await c.send("Runtime.enable");
	await c.send("Page.enable");
	await c.send("Emulation.setDeviceMetricsOverride", { ...DEVICE, screenWidth: DEVICE.width, screenHeight: DEVICE.height });
	await c.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
	await c.send("Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" });
	await c.send("Emulation.setUserAgentOverride", { userAgent: UA, platform: "Linux armv8l" });

	await c.send("Page.navigate", { url: `http://127.0.0.1:${PORT}/?token=${token}&debug=1` });
	await wait(4000);
	// the phone default is reader; drive the views explicitly instead of toggling blind
	const setView = async (want) => {
		for (let i = 0; i < 3; i++) {
			const v = await c.evaluate(`window.piSuper && window.piSuper.state.view`);
			if (v === want) return;
			await c.evaluate(`document.getElementById("btn-view").click(); 1`);
			await wait(1200);
		}
	};
	await c.shot("01-default-view");

	// window tabs: switch to the wide git-log window
	const windows = await c.evaluate(`[...document.querySelectorAll("#tabs .tab")].map(b => b.textContent)`);
	log("tabs:", JSON.stringify(windows));
	await c.evaluate(`[...document.querySelectorAll("#tabs .tab")].find(b => /grand/.test(b.textContent)).click(); 1`);
	await wait(2500);
	await setView("raw");
	await wait(1500);
	await c.shot("02-terminal-wide-window");

	// swipe left/right across the terminal to walk the window list
	const activeName = () =>
		c.evaluate(`(window.piSuper.state.windows.find(w => w.active) || {}).name || "(none)"`);
	const beforeSwipe = await activeName();
	await c.drag({ x: 300, y: 400 }, { x: 90, y: 410 });
	await wait(1200);
	const afterSwipe = await activeName();
	await c.drag({ x: 90, y: 400 }, { x: 300, y: 410 });
	await wait(1200);
	const backSwipe = await activeName();
	log("swipe:", `${beforeSwipe} -> ${afterSwipe} -> ${backSwipe}`);

	// vertical swipes must reach the pty as PageUp/PageDown
	await c.evaluate(`window.__keys = []; window.__rawKeys = []; (() => {
    const ws = window.piSuper.state.ws;
    const send = ws.send.bind(ws), dec = new TextDecoder();
    ws.send = (d) => {
      if (d instanceof Uint8Array) window.__rawKeys.push(dec.decode(d));
      else try { const m = JSON.parse(d); if (m.t === "keys") window.__keys.push(m.keys.join("")); } catch {}
      return send(d);
    };
  })(); 1`);
	await c.drag({ x: 200, y: 600 }, { x: 205, y: 300 });
	await wait(500);
	await c.drag({ x: 200, y: 300 }, { x: 205, y: 600 });
	await wait(500);
	const pagedKeys = await c.evaluate(`window.__keys.join(",")`);
	log("vertical swipe keys:", pagedKeys);

	// A ribbon key must reach the pty without taking focus off the composer: on a phone that
	// would drop the on-screen keyboard mid-prompt. Focus normally moves on mousedown, so
	// the harness reproduces that fallback explicitly.
	const ribbon = await c.evaluate(`(() => {
    const i = document.getElementById("input");
    i.focus();
    const btn = document.querySelector('#ribbon [data-key="C-t"]');
    const md = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    btn.dispatchEvent(md);
    if (!md.defaultPrevented) btn.focus();
    btn.click();
    return { sent: window.__keys[window.__keys.length - 1], focused: document.activeElement.id };
  })()`);
	log("ribbon key:", JSON.stringify(ribbon));

	// Real Android input events are composed even when they are not part of an active IME
	// composition. Reproduce that distinction, an accepted whole-word correction and later
	// letters; the wire must never contain the keyboard's whole accumulated textarea.
	const rawIme = await c.evaluate(`(async () => {
    const input = window.piSuper.term.textarea;
    window.__rawKeys.length = 0;
    input.value = "";
    const edit = (inputType, data, value) => {
      input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, keyCode: 229, which: 229 }));
      input.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, composed: true, cancelable: true, inputType, data }));
      input.value = value;
      input.setSelectionRange(value.length, value.length);
      input.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType, data }));
      input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, keyCode: 229, which: 229 }));
    };
    for (const char of "teh") edit("insertText", char, input.value + char);
    edit("insertReplacementText", "the", "the");
    for (const char of " nice") edit("insertText", char, input.value + char);
    const transmitted = window.__rawKeys.join("");

    const midEditStart = window.__rawKeys.length;
    edit("insertReplacementText", "the rice", "the rice");
    const midEdit = window.__rawKeys.slice(midEditStart).join("");

    const pasteStart = window.__rawKeys.length;
    const transfer = new DataTransfer();
    transfer.setData("text/plain", "clip");
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, composed: true, clipboardData: transfer }));
    input.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, composed: true, cancelable: true, inputType: "insertFromPaste", data: "clip" }));
    input.value = "clip";
    input.setSelectionRange(4, 4);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertFromPaste", data: "clip" }));
    const paste = window.__rawKeys.slice(pasteStart).join("");

    const compositionStart = window.__rawKeys.length;
    input.value = "";
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, composed: true, data: "" }));
    input.dispatchEvent(new InputEvent("beforeinput", { bubbles: true, composed: true, inputType: "insertCompositionText", data: "あ", isComposing: true }));
    input.value = "あ";
    input.setSelectionRange(1, 1);
    input.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, composed: true, data: "あ" }));
    input.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertCompositionText", data: "あ", isComposing: true }));
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, composed: true, data: "あ" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    return {
      autocomplete: input.autocomplete,
      helperValue: input.value,
      transmitted,
      midEdit,
      paste,
      composition: window.__rawKeys.slice(compositionStart).join(""),
    };
  })()`);
	log("raw terminal IME:", JSON.stringify(rawIme));

	// A half-typed prompt belongs to the window it was aimed at, not to whichever window
	// happens to be up when it is finally sent.
	const drafts = await c.evaluate(`(() => {
    const S = window.piSuper, i = document.getElementById("input");
    const a = S.state.windows.find(w => w.active), b = S.state.windows.find(w => !w.active);
    const type = (t) => { i.value = t; i.dispatchEvent(new Event("input")); };
    type("for A");
    S.selectWindow(b.id);
    const onB = i.value;
    type("for B");
    S.selectWindow(a.id);
    const backOnA = i.value;
    S.setView("meta");
    const onMeta = i.value;
    S.setView("raw");
    type("");
    return { onB, backOnA, onMeta };
  })()`);
	log("drafts:", JSON.stringify(drafts));
	await wait(800);

	await setView("reader");
	await wait(2000);
	await c.shot("03-reader");

	// tapping a path in the capture opens the file (the phone has no second window)
	const peekTxt = join(STATE_DIR, "peek-me.txt");
	const peekPng = join(STATE_DIR, "peek-me.png");
	writeFileSync(peekTxt, "alpha\nbeta\ngamma\n");
	// smallest possible real PNG: 1x1, so the check is "did the browser decode it"
	writeFileSync(
		peekPng,
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
			"base64",
		),
	);
	sh("tmux", ["-L", SOCKET, "send-keys", "-t", "phone:notes", `clear; echo wrote ${peekTxt}:2 and ${peekPng}`, "Enter"]);
	await c.evaluate(`[...document.querySelectorAll("#tabs .tab")].find(b => /notes/.test(b.textContent)).click(); 1`);
	await wait(3000);
	// where on screen the *output* line prints the path (the echoed command line has it too)
	const spotOf = (needle) => c.evaluate(`(() => {
    // URLs are links, so the capture is several text nodes: search them one by one
    const w = document.createTreeWalker(document.getElementById("reader-text"), NodeFilter.SHOW_TEXT);
    let node, at = -1;
    for (let n; (n = w.nextNode()); ) {
      const i = n.data.lastIndexOf(${JSON.stringify(needle)});
      if (i >= 0) { node = n; at = i; }
    }
    if (at < 0) return null;
    const r = document.createRange();
    r.setStart(node, at); r.setEnd(node, at + 4);
    const b = r.getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  })()`);
	const txtSpot = await spotOf(peekTxt);
	if (!txtSpot) throw new Error("the capture never showed the path we printed");
	await c.tap(txtSpot.x, txtSpot.y);
	await wait(1200);
	const peeked = await c.evaluate(`(() => {
    const p = document.getElementById("peek");
    return {
      open: !p.hidden,
      path: document.getElementById("peek-path").textContent.replace(/[\u2066\u2069]/g, ""),
      lines: [...document.querySelectorAll("#peek-body .peek-code div")].map(d => d.textContent).join("|"),
      hit: (document.querySelector("#peek-body .peek-code div.hit") || {}).textContent,
    };
  })()`);
	log("peek text:", JSON.stringify(peeked));
	await c.shot("03b-peek-text");
	await c.evaluate(`document.getElementById("peek-close").click(); 1`);

	const pngSpot = await spotOf(peekPng);
	if (!pngSpot) throw new Error("the capture never showed the image path we printed");
	await c.tap(pngSpot.x, pngSpot.y);
	await wait(1500);
	const peekedImg = await c.evaluate(`(() => {
    const img = document.querySelector("#peek-body img");
    return { open: !document.getElementById("peek").hidden, decoded: !!img && img.naturalWidth > 0 };
  })()`);
	log("peek image:", JSON.stringify(peekedImg));
	await c.shot("03c-peek-image");
	// a tap on prose must stay inert — no popup over the terminal you were reading
	await c.evaluate(`document.getElementById("peek-close").click(); 1`);
	const proseSpot = await spotOf("wrote");
	if (proseSpot) await c.tap(proseSpot.x, proseSpot.y);
	await wait(800);
	const afterProse = await c.evaluate(`!document.getElementById("peek").hidden`);
	log("peek on prose stays closed:", !afterProse);

	// URLs in the capture are real links, without the sentence's full stop
	sh("tmux", ["-L", SOCKET, "send-keys", "-t", "phone:notes", "clear; echo 'see https://example.com/w/A_(b)?x=1. and (https://example.org/z)'", "Enter"]);
	await wait(3000);
	const links = await c.evaluate(`[...document.querySelectorAll("#reader-text a")].map(a => a.getAttribute("href") + " " + a.target)`);
	log("reader links:", JSON.stringify(links));
	// a selection survives the capture refresh, even though the pane changed under it
	const selectedBefore = await c.evaluate(`(() => {
    const a = document.querySelector("#reader-text a");
    getSelection().selectAllChildren(a);
    return getSelection().toString();
  })()`);
	sh("tmux", ["-L", SOCKET, "send-keys", "-t", "phone:notes", "echo after-selection", "Enter"]);
	await wait(3500);
	const selection = await c.evaluate(`(() => {
    const kept = getSelection().toString();
    const held = !document.getElementById("reader-text").textContent.includes("\\nafter-selection");
    getSelection().removeAllRanges();
    return { kept, held };
  })()`);
	await wait(3500);
	selection.caughtUp = await c.evaluate(`document.getElementById("reader-text").textContent.includes("\\nafter-selection")`);
	log("reader selection:", JSON.stringify({ selectedBefore, ...selection }));

	// a directory is a listing, and every row of it is another tap
	await c.evaluate(`window.piSuper.peek.open({ path: ${JSON.stringify(STATE_DIR)} }); 1`);
	await wait(1200);
	const dirRows = await c.evaluate(`[...document.querySelectorAll("#peek-body .peek-row .nm")].map(e => e.textContent)`);
	await c.shot("03f-peek-dir");
	// tapping a row opens that file, without ever going near the terminal again
	const rowSpot = await c.evaluate(`(() => {
    const row = [...document.querySelectorAll("#peek-body .peek-row")].find(r => r.textContent.startsWith("peek-me.png"));
    if (!row) return null;
    const b = row.getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  })()`);
	if (!rowSpot) throw new Error("the listing did not show the file we put there");
	await c.tap(rowSpot.x, rowSpot.y);
	await wait(1200);
	const fromRow = await c.evaluate(`(() => {
    const img = document.querySelector("#peek-body img");
    return { decoded: !!img && img.naturalWidth > 0, path: document.getElementById("peek-path").textContent.replace(/[\\u2066\\u2069]/g, "") };
  })()`);
	log("peek dir:", JSON.stringify({ rows: dirRows.slice(0, 6), fromRow }));
	await c.evaluate(`document.getElementById("peek-close").click(); 1`);

	// code gets the four colours; open it directly, the tap itself is covered above
	const sample = join(STATE_DIR, "sample.ts");
	writeFileSync(
		sample,
		[
			"/* a block comment",
			"   that runs across lines */",
			'import { Terminal } from "@xterm/xterm";',
			"",
			"// how many lines of scrollback a phone can afford",
			"const scrollback = 5000;",
			"",
			"export function open(path: string): boolean {",
			'\tif (path === "") return false;',
			"\treturn new Terminal({ scrollback }) !== null;",
			"}",
			"",
		].join("\n"),
	);
	await c.evaluate(`window.piSuper.peek.open({ path: ${JSON.stringify(sample)}, line: 6 }); 1`);
	await wait(1500);
	const hl = await c.evaluate(`(() => {
    const q = (s) => document.querySelectorAll("#peek-body .peek-code " + s).length;
    const l = [...document.querySelectorAll("#peek-body .peek-code div")];
    return { k: q(".k"), s: q(".s"), c: q(".c"), n: q(".n"), blockLine2: !!(l[1] && l[1].querySelector(".c")) };
  })()`);
	log("peek highlighting:", JSON.stringify(hl));
	await c.shot("03e-peek-highlight");
	await c.evaluate(`document.getElementById("peek-close").click(); 1`);

	// prose inside code: an apostrophe glued to a word is not a quote, or every docstring
	// and comment in the file gets painted as one long string
	const py = join(STATE_DIR, "sample.py");
	// the apostrophes must be on a *continuation* line: where a quote opens the docstring,
	// painting the rest as a string is right, and the naive rule only shows up further down
	writeFileSync(
		py,
		["def f(x):", '    """Return the thing.', "", "    It doesn't validate; that's the caller's job.", '    """', "    return x + 1.5e3", ""].join("\n"),
	);
	await c.evaluate(`window.piSuper.peek.open({ path: ${JSON.stringify(py)} }); 1`);
	await wait(1200);
	const prose = await c.evaluate(`(() => {
    const l = [...document.querySelectorAll("#peek-body .peek-code div")];
    const strings = [...l[3].querySelectorAll(".s")].map(e => e.textContent);
    return { runaway: strings.some(t => /validate|caller/.test(t)), number: !!l[5].querySelector(".n") };
  })()`);
	log("peek prose-in-code:", JSON.stringify(prose));
	await c.evaluate(`document.getElementById("peek-close").click(); 1`);

	// markdown is prose, and gets rules of its own — the code ones would call every
	// apostrophe a string; a fenced block inside it is still coloured as the code it is
	const readme = join(STATE_DIR, "sample.md");
	writeFileSync(
		readme,
		[
			"# pi-super",
			"",
			"It doesn't replace your tmux, and **never** will — see [the design](DESIGN.md).",
			"",
			"* `npm test` — unit tests, no tmux needed",
			"* run it under `timeout`",
			"",
			"```sh",
			"npm run build && systemctl --user restart pi-super",
			"```",
			"",
			"> a stale server serves the new client and ignores it",
			"",
		].join("\n"),
	);
	await c.evaluate(`window.piSuper.peek.open({ path: ${JSON.stringify(readme)} }); 1`);
	await wait(1500);
	const md = await c.evaluate(`(() => {
    const l = [...document.querySelectorAll("#peek-body .peek-code div")];
    const cls = (i, s) => !!(l[i] && l[i].querySelector(s));
    return {
      heading: cls(0, ".h"),
      // the apostrophe in "doesn't" must not open a string, but the bold and link must show
      prose: !cls(2, ".s") && cls(2, ".b") && cls(2, ".l"),
      bullet: cls(4, ".k") && cls(4, ".s"),
      fenced: cls(8, ".k"),
      quote: cls(11, ".c"),
    };
  })()`);
	log("peek markdown:", JSON.stringify(md));
	await c.shot("03g-peek-markdown");
	await c.evaluate(`document.getElementById("peek-close").click(); 1`);

	// The same tap in the raw view, where there is no DOM text under the finger at all.
	// A bare filename also proves the round trip through the pane's own cwd.
	sh("tmux", ["-L", SOCKET, "send-keys", "-t", "phone:notes", `cd ${STATE_DIR}; clear; echo peek-me.png`, "Enter"]);
	await setView("raw");
	await wait(2500);
	// find the cell the filename occupies on the grid, then convert that back to pixels
	const rawSpot = await c.evaluate(`(() => {
    const screen = document.querySelector("#term .xterm-screen");
    const rows = [...document.querySelectorAll("#term .xterm-rows > div")];
    const row = rows.findIndex(r => /^peek-me\\.png\\s*$/.test(r.textContent));
    if (row < 0) return null;
    const b = screen.getBoundingClientRect();
    const cols = window.piSuper.term.cols;
    return { x: b.x + (b.width / cols) * 4.5, y: b.y + (b.height / rows.length) * (row + 0.5) };
  })()`);
	if (!rawSpot) throw new Error("the raw terminal never showed the filename we printed");
	await c.tap(rawSpot.x, rawSpot.y);
	await wait(1500);
	const rawPeek = await c.evaluate(`(() => {
    const img = document.querySelector("#peek-body img");
    return {
      open: !document.getElementById("peek").hidden,
      path: document.getElementById("peek-path").textContent.replace(/[\\u2066\\u2069]/g, ""),
      decoded: !!img && img.naturalWidth > 0,
    };
  })()`);
	log("peek from the raw terminal:", JSON.stringify(rawPeek));
	await c.shot("03d-peek-from-raw");
	await c.evaluate(`document.getElementById("peek-close").click(); 1`);

	// a TUI that tracks the mouse owns the tap: it has already been sent one, and a popup
	// on top of whatever it did with it is nobody's intent
	const mouseMode = await c.evaluate(`(() => {
    const t = window.piSuper.term;
    // what an app asserts with DECSET 1000; xterm exposes it as term.modes
    t.write("\\x1b[?1000h");
    return new Promise(r => setTimeout(() => r(t.modes.mouseTrackingMode), 300));
  })()`);
	await c.tap(rawSpot.x, rawSpot.y);
	await wait(900);
	const mouseTapped = await c.evaluate(`!document.getElementById("peek").hidden`);
	await c.evaluate(`window.piSuper.term.write("\\x1b[?1000l"); 1`);
	log("mouse-mode tap:", JSON.stringify({ mode: mouseMode, opened: mouseTapped }));

	// and a URL on the raw grid opens, through the same anchor click a link would make
	sh("tmux", ["-L", SOCKET, "send-keys", "-t", "phone:notes", "clear; echo 'go https://example.com/raw.'", "Enter"]);
	await wait(2500);
	const urlSpot = await c.evaluate(`(() => {
    const screen = document.querySelector("#term .xterm-screen");
    const rows = [...document.querySelectorAll("#term .xterm-rows > div")];
    const row = rows.findIndex(r => /^go https/.test(r.textContent));
    if (row < 0) return null;
    const b = screen.getBoundingClientRect();
    const cols = window.piSuper.term.cols;
    window.__opened = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { window.__opened.push(this.href); };
    window.__restoreClick = () => { HTMLAnchorElement.prototype.click = click; };
    return { x: b.x + (b.width / cols) * 10.5, y: b.y + (b.height / rows.length) * (row + 0.5) };
  })()`);
	if (!urlSpot) throw new Error("the raw terminal never showed the URL we printed");
	await c.tap(urlSpot.x, urlSpot.y);
	await wait(600);
	const rawOpened = await c.evaluate(`(() => { window.__restoreClick(); return window.__opened; })()`);
	log("raw URL tap opened:", JSON.stringify(rawOpened));
	await setView("reader");

	// drawer
	await c.evaluate(`document.getElementById("btn-menu").click(); 1`);
	await wait(800);
	await c.shot("04-drawer");

	const drawer = await c.evaluate(`(() => {
    const list = document.getElementById("window-list");
    return {
      groups: [...list.querySelectorAll(".wgroup .label")].map((e) => e.textContent),
      badges: [...list.querySelectorAll(".wrow .badge")].map((e) => e.className.replace("badge ", "")),
      tabMarks: document.querySelectorAll("#tabs .tab.agent-working, #tabs .tab.agent-done").length,
    };
  })()`);
	log("drawer groups:", JSON.stringify(drawer));

	// drag the last window of window 0's project to the top of that group by its grip, and
	// let tmux renumber (the drawer is grouped, so "top of the group" is what a user can do).
	// The drop asks first; answer yes, and keep the question to check it was asked.
	await c.evaluate(`window.confirm = (q) => ((window.__asked = q), true); 1`);
	const gripBox = await c.evaluate(`(() => {
    const top = document.querySelector('#window-list .wrow[data-window="' + window.piSuper.state.windows[0].id + '"]');
    const rows = [top];
    for (let n = top.nextElementSibling; n && n.classList.contains("wrow"); n = n.nextElementSibling) rows.push(n);
    const last = rows[rows.length - 1];
    const g = last.querySelector(".grip").getBoundingClientRect();
    const first = rows[0].getBoundingClientRect();
    return { x: g.x + g.width / 2, y: g.y + g.height / 2, topY: first.y + 4, name: last.textContent.slice(0, 24) };
  })()`);
	await c.drag({ x: gripBox.x, y: gripBox.y }, { x: gripBox.x, y: gripBox.topY }, 20);
	await wait(1500);
	const order = await c.evaluate(`window.piSuper.state.windows.map(w => w.index + ":" + w.name).join(" ")`);
	// the desktop (base session) must see the very numbers the phone does
	const desktop = sh("tmux", ["-L", SOCKET, "list-windows", "-t", "=phone", "-F", "#{window_index}:#{window_name}"]).stdout.trim().split("\n").join(" ");
	const reorder = { dragged: gripBox.name, order, desktop, asked: await c.evaluate(`window.__asked ?? null`) };
	log("drag-reorder:", JSON.stringify(reorder));
	await c.shot("04b-drawer-reordered");

	// meta chat with the keyboard-ish state: focus the composer and type
	// btn-call opens the chat (and would dial); the shot only needs the view, so no click
	await c.evaluate(`document.getElementById("btn-close-drawer").click(); window.piSuper.setView("meta"); 1`);
	await wait(600);
	await c.evaluate(`
    const i = document.getElementById("input");
    i.value = "what's running in the build window?";
    i.dispatchEvent(new Event("input"));
    i.focus(); 1`);
	await wait(500);
	await c.shot("05-meta-composer");

	// idle chat view: no call, but the bar stays to carry /new
	const idleBar = await c.evaluate(`(() => {
    const vis = (id) => { const e = document.getElementById(id); return !!(e.offsetWidth || e.offsetHeight); };
    return { barVisible: vis("call"), newVisible: vis("btn-new-session"), hangupVisible: vis("btn-hangup") };
  })()`);
	log("idle call bar:", JSON.stringify(idleBar));
	await c.shot("05b-idle-new-button");

	// call bar in its tallest state: it must push the chat log up, never float over its tail
	const callLayout = await c.evaluate(`(() => {
    const call = document.getElementById("call");
    const warn = document.getElementById("call-warn");
    call.hidden = false;
    call.classList.remove("idle");
    for (const id of ["btn-mute", "btn-hush", "btn-hangup"]) document.getElementById(id).hidden = false;
    document.getElementById("call-state").textContent = "connected \u2014 talk to super";
    warn.hidden = false;
    warn.textContent = "\u26a0 degraded: browser speech \u2014 half duplex, no barge-in";
    const meta = document.getElementById("meta").getBoundingClientRect();
    const bar = call.getBoundingClientRect();
    return { metaBottom: Math.round(meta.bottom), callTop: Math.round(bar.top), callH: Math.round(bar.height) };
  })()`);
	await wait(400);
	await c.shot("05c-call-bar");
	log("call layout:", JSON.stringify(callLayout));

	// direct mode: 💬 on a pi's row in the drawer turns the chat into that pi's conversation
	await c.evaluate(`document.getElementById("btn-menu").click(); 1`);
	await wait(800);
	const talkRows = await c.evaluate(`[...document.querySelectorAll("#window-list .wrow")].filter((r) => r.querySelector(".talk")).map((r) => r.querySelector(".name").textContent)`);
	await c.evaluate(`(() => {
    const id = window.piSuper.state.windows.find((w) => w.name === "deep").id;
    document.querySelector('#window-list .wrow[data-window="' + id + '"] .talk').click();
    return 1; })()`);
	await wait(2500);
	const vis = `(id) => { const e = document.getElementById(id); return !!(e.offsetWidth || e.offsetHeight); }`;
	const direct = await c.evaluate(`(() => {
    const vis = ${vis};
    return {
      view: window.piSuper.state.view,
      target: window.piSuper.meta.target ? window.piSuper.meta.target.label : null,
      state: document.getElementById("call-state").textContent,
      superBtn: vis("btn-super"), newBtn: vis("btn-new-session"), dialBtn: vis("btn-dial"),
      placeholder: document.getElementById("input").placeholder,
      chat: [...document.querySelectorAll("#meta .chat")].map((e) => e.className.replace("chat ", "") + ":" + e.textContent.slice(0, 30)),
    };
  })()`);
	log("direct mode:", JSON.stringify(direct));
	await c.shot("05d-direct-chat");
	await c.evaluate(`document.getElementById("btn-super").click(); 1`);
	await wait(1500);
	const backToSuper = await c.evaluate(`(() => { const vis = ${vis}; return { target: window.piSuper.meta.target || null, superBtn: vis("btn-super"), placeholder: document.getElementById("input").placeholder, chat: document.querySelector("#meta").textContent.includes("Found it") }; })()`);
	log("back to super:", JSON.stringify(backToSuper));

	// simulate the soft keyboard eating 45% of the viewport, like Gboard does
	await c.send("Emulation.setDeviceMetricsOverride", {
		...DEVICE,
		height: Math.round(DEVICE.height * 0.55),
		screenWidth: DEVICE.width,
		screenHeight: DEVICE.height,
	});
	await wait(1200);
	await c.shot("06-keyboard-open");
	await c.send("Emulation.setDeviceMetricsOverride", { ...DEVICE, screenWidth: DEVICE.width, screenHeight: DEVICE.height });

	// measurements that matter on a phone
	const metrics = await c.evaluate(`(() => {
    const r = (el) => { const b = el.getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height), top: Math.round(b.top) }; };
    const term = document.querySelector("#term .xterm");
    const screen = document.querySelector("#term .xterm-screen");
    const smallest = [...document.querySelectorAll("button")].map(b => { const x = b.getBoundingClientRect(); return { t: b.textContent.trim().slice(0,8), w: Math.round(x.width), h: Math.round(x.height) }; }).filter(b => b.w > 0).sort((a,b) => (a.w*a.h) - (b.w*b.h)).slice(0, 4);
    return {
      viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
      bar: r(document.getElementById("bar")),
      main: r(document.querySelector("main")),
      footer: r(document.querySelector("footer")),
      sizeMode: window.piSuper.state.sizeMode,
      termScale: term ? term.style.transform : "(none)",
      termNaturalWidth: screen ? Math.round(screen.offsetWidth) : 0,
      horizontalOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      smallestTouchTargets: smallest,
    };
  })()`);
	const viewChecks = await c.evaluate(`(() => {
    const vis = (id) => { const e = document.getElementById(id); return !!(e.offsetWidth || e.offsetHeight); };
    return { view: window.piSuper.state.view, ribbonVisible: vis("ribbon"), insertVisible: vis("btn-insert"), abortVisible: vis("btn-abort") };
  })()`);
	console.log("\nmeta view:", JSON.stringify(viewChecks));

	// Green marks what is on screen, and it moves: the tab strip owns it in the terminal,
	// super's button owns it in the chat. Sampled in both views, since the bug this guards
	// against is precisely "the two views look identical".
	const bar = await c.evaluate(`(() => {
    const S = window.piSuper;
    const read = () => ({ tab: getComputedStyle(document.querySelector("#tabs .tab.active")).borderTopColor,
                          call: getComputedStyle(document.getElementById("btn-call")).borderTopColor });
    S.setView("meta"); const meta = read();
    S.setView("raw"); const term = read();
    S.setView("meta");
    return { meta, term };
  })()`);
	console.log("top bar colours:", JSON.stringify(bar));

	// Tapping a window tab is asking to look at that window. Staying in the chat made the
	// tap look like the tap had done nothing at all, since the chat shows no window.
	const tabFromChat = await c.evaluate(`(() => {
    const S = window.piSuper;
    S.setView("meta");
    const tabs = [...document.querySelectorAll("#tabs .tab")];
    const other = tabs.find((t) => !t.classList.contains("active"));
    other.click();
    return { view: S.state.view, tab: other.textContent, active: document.querySelector("#tabs .tab.active").textContent };
  })()`);
	console.log("tab tapped from the chat:", JSON.stringify(tabFromChat));

	// client_show arrives over the meta socket and uses this callback. Drive the callback
	// directly here: protocol extraction/routing is covered server-side, while this proves
	// the active browser actually selects the requested window and leaves chat.
	const metaShow = await c.evaluate(`(() => {
    const S = window.piSuper;
    S.setView("meta");
    const other = S.state.windows.find((w) => !w.active);
    S.meta.onShowWindow({ window: other.id, view: "raw" });
    return { requested: other.id, active: S.state.windows.find((w) => w.active)?.id, view: S.state.view };
  })()`);
	console.log("meta client_show:", JSON.stringify(metaShow));

	// Exercise the race client_show actually has: tmux knows the new window before the
	// browser's one-second list poll does. Reader mode must wait for its pane metadata, and
	// a deliberate user view change in that gap must cancel the pending switch.
	const readerWindow = sh("tmux", ["-L", SOCKET, "new-window", "-d", "-P", "-F", "#{window_id}", "-t", "phone", "bash"]).stdout.trim();
	await wait(1200);
	const metaReaderShow = await c.evaluate(`(() => {
    const S = window.piSuper;
    const info = S.state.windows.find((w) => w.id === ${JSON.stringify(readerWindow)});
    if (!info) return { missing: true };
    S.state.windows = S.state.windows.filter((w) => w.id !== info.id);
    S.setView("meta");
    S.meta.onShowWindow({ window: info.id, view: "reader" });
    const deferred = S.state.view === "raw" && S.state.clientShowPending?.window === info.id;
    S.setView("meta");
    const canceled = S.state.clientShowPending === undefined;
    S.meta.onShowWindow({ window: info.id, view: "reader" });
    S.state.ws.onmessage({ data: JSON.stringify({ t: "windows", windows: [...S.state.windows, info] }) });
    const active = S.state.windows.find((w) => w.active)?.id, view = S.state.view;
    S.setView("meta");
    const staleTarget = S.state.windows.find((w) => w.id !== info.id);
    S.state.clientShowPending = { window: staleTarget.id, view: "reader", expiresAt: Date.now() - 1 };
    S.state.ws.onmessage({ data: JSON.stringify({ t: "windows", windows: S.state.windows }) });
    const expired = S.state.clientShowPending === undefined && S.state.view === "meta";
    const expiryExplained = document.getElementById("status").textContent.includes("new window did not appear");
    return { missing: false, deferred, canceled, active, view, expired, expiryExplained };
  })()`);
	console.log("meta deferred reader client_show:", JSON.stringify(metaReaderShow));
	sh("tmux", ["-L", SOCKET, "kill-window", "-t", readerWindow]);

	const GREEN = "rgb(126, 231, 135)";
	const BLUE = "rgb(79, 127, 208)";

	console.log("\n=== phone metrics ===");
	console.log(JSON.stringify(metrics, null, 1));

	console.log("\n=== checks ===");
	const checks = [
		["no horizontal page overflow", metrics.horizontalOverflow <= 0],
		// claim mode owns the tmux geometry, so the grid is already phone-sized and must NOT
		// be transformed; only in ignore mode (a desktop-wide grid) do we scale it down.
		[
			"terminal fits the width (scaled in ignore mode, native in claim mode)",
			metrics.sizeMode === "claim"
				? !metrics.termScale.includes("scale") && metrics.termNaturalWidth <= metrics.viewport.w + 1
				: metrics.termScale.includes("scale"),
		],
		["touch targets >= 32px tall", metrics.smallestTouchTargets.every((b) => b.h >= 32)],
		["call bar does not overlay the chat log", callLayout.callH > 0 && callLayout.metaBottom <= callLayout.callTop + 1],
		["/new reachable in the chat view with no call up", idleBar.barVisible && idleBar.newVisible && !idleBar.hangupVisible],
		["💬 is offered on pi windows only", talkRows.length >= 2 && talkRows.some((n) => n.includes("deep")) && !talkRows.some((n) => n.includes("notes"))],
		[
			"💬 opens that pi's conversation, with tools folded and a way back",
			direct.view === "meta" &&
				direct.target !== null &&
				direct.state.includes(direct.target) &&
				direct.superBtn &&
				!direct.newBtn &&
				direct.dialBtn &&
				direct.placeholder.startsWith("tell ") &&
				direct.chat.length === 4 &&
				direct.chat[2].startsWith("tool:✓ bash"),
		],
		["↩ super returns the chat to super", backToSuper.target === null && !backToSuper.superBtn && backToSuper.placeholder === "ask super…" && !backToSuper.chat],
		["swipe walks windows and comes back", afterSwipe !== beforeSwipe && backSwipe === beforeSwipe],
		["swipe up/down pages the terminal", pagedKeys === "PageDown,PageUp"],
		["dragging a window to the top renumbers it to 0", reorder.order.startsWith("0:agent")],
		["a drag-reorder asks before moving", /^Move window \d+: agent.* before 0: /.test(reorder.asked ?? "")],
		["desktop and phone agree on window numbers after a reorder", reorder.desktop === reorder.order],
		["drawer groups windows by project", drawer.groups.length === 2],
		["drawer shows agent states", ["agent-working", "agent-done", "agent-idle"].every((b) => drawer.badges.includes(b))],
		["tabs mark working/done agents", drawer.tabMarks === 2],
		["footer visible above the fold", metrics.footer.top + metrics.footer.h <= metrics.viewport.h + 1],
		["tapping a window tab in the chat view leaves the chat for that window", tabFromChat.view !== "meta" && tabFromChat.active === tabFromChat.tab],
		["terminal ribbon hidden in chat view", viewChecks.view !== "meta" || !viewChecks.ribbonVisible],
		["abort button shown in chat view", viewChecks.view !== "meta" || viewChecks.abortVisible],
		// green is the active tmux window and nothing else, in every view; super's button
		// answers in blue, so the two signals can never be mistaken for each other
		["terminal view: the window tab is green", bar.term.tab === GREEN],
		["terminal view: super's button is not green", bar.term.call !== GREEN],
		["chat view: super's button is green", bar.meta.call === GREEN],
		["chat view: the window tab drops to blue", bar.meta.tab === BLUE],
		["the two views never look the same", bar.term.tab !== bar.meta.tab && bar.term.call !== bar.meta.call],
		["ribbon key reaches the pty without stealing focus", ribbon.sent === "C-t" && ribbon.focused === "input"],
		[
			"raw terminal applies Android autocorrect without replaying the keyboard buffer",
			rawIme.autocomplete === "off" &&
				rawIme.helperValue === "あ" &&
				rawIme.transmitted === "teh\x7f\x7fhe nice" &&
				["\x1b[D\x1b[D\x1b[D\x7fr\x1b[C\x1b[C\x1b[C", "\x1bOD\x1bOD\x1bOD\x7fr\x1bOC\x1bOC\x1bOC"].includes(rawIme.midEdit) &&
				["clip", "\x1b[200~clip\x1b[201~"].includes(rawIme.paste) &&
				rawIme.composition === "あ",
		],
		[
			"meta can show a window on the active client",
			metaShow.active === metaShow.requested && metaShow.view === "raw",
		],
		[
			"reader client_show waits for a new window, expires, and yields to user navigation",
			!metaReaderShow.missing &&
				metaReaderShow.deferred &&
				metaReaderShow.canceled &&
				metaReaderShow.active === readerWindow &&
				metaReaderShow.view === "reader" &&
				metaReaderShow.expired &&
				metaReaderShow.expiryExplained,
		],
		["drafts are per window and per view", drafts.onB === "" && drafts.backOnA === "for A" && drafts.onMeta === ""],
		["tapping a path opens the file", peeked.open && peeked.path.startsWith(peekTxt) && peeked.lines === "alpha|beta|gamma"],
		["a :line suffix lands on that line", peeked.hit === "beta"],
		["tapping an image path shows the image", peekedImg.open && peekedImg.decoded],
		["tapping prose opens nothing", !afterProse],
		[
			"URLs in the reader are links, minus trailing punctuation",
			links.includes("https://example.com/w/A_(b)?x=1 _blank") && links.includes("https://example.org/z _blank"),
		],
		[
			"a reader selection survives refreshes, which catch up once it is gone",
			selectedBefore !== "" && selection.kept === selectedBefore && selection.held && selection.caughtUp,
		],
		["tapping a URL in the raw terminal opens it", rawOpened.length === 1 && rawOpened[0] === "https://example.com/raw"],
		["tapping a path in the raw terminal opens it too", rawPeek.open && rawPeek.decoded && rawPeek.path.endsWith("peek-me.png")],
		["code is highlighted, block comments across lines", hl.k > 0 && hl.s > 0 && hl.c > 0 && hl.n > 0 && hl.blockLine2],
		["markdown gets prose rules, and code rules inside its fences", md.heading && md.prose && md.bullet && md.fenced && md.quote],
		["an apostrophe in prose does not open a string", !prose.runaway && prose.number],
		["a mouse-tracking TUI keeps its taps", mouseMode === "vt200" && !mouseTapped],
		[
			"a directory lists itself and its rows open files",
			dirRows.includes("..") && dirRows.includes("peek-me.png") && fromRow.decoded && fromRow.path.endsWith("peek-me.png"),
		],
	];
	let failed = 0;
	for (const [name, ok] of checks) {
		console.log(`${ok ? "PASS" : "FAIL"}  ${name}`);
		if (!ok) failed++;
	}
	if (!KEEP) await cleanup();
	else log(`kept: http://127.0.0.1:${PORT}/?token=${token} , cdp ${CDP_PORT}`);
	process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (e) => {
	console.error("mobile-shots failed:", e.message);
	await cleanup();
	process.exit(1);
});
