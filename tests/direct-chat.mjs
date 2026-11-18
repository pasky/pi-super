#!/usr/bin/env node
/**
 * Direct mode end to end: a real server on a throwaway tmux, a fake pi TUI in a window
 * (process title "pi", bracketed paste, a session file), and the chat socket switched to it.
 *
 *   node tests/direct-chat.mjs [--keep]
 *
 * Proves the whole loop without a model: the server finds the pi and its session file on
 * its own (no extension), a prompt is typed into the pane and its answer comes back as chat
 * items and as the call's "final", a prompt meant for another conversation is never typed,
 * a published @agent_session wins, and a pi that is gone is never typed at.
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { WebSocket } from "ws";
import { killAndWait, onSignal, removeTempDir, tempDir } from "./lib/tmp.mjs";

const KEEP = process.argv.includes("--keep");
const PORT = 8797;
const STATE_DIR = tempDir("pi-super-direct-", { keep: KEEP });
const SOCKET = `pi-super-direct-${basename(STATE_DIR).slice(-6)}`;
const PROJECT = join(STATE_DIR, "proj");
const SESSIONS = join(STATE_DIR, "sessions");
mkdirSync(PROJECT);
mkdirSync(SESSIONS);

const log = (...a) => console.log("·", ...a);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const tmux = (...args) => {
	const out = spawnSync("tmux", ["-L", SOCKET, ...args], { encoding: "utf8" });
	if (out.status !== 0) throw new Error(`tmux ${args.join(" ")}: ${out.stderr}`);
	return out.stdout.trim();
};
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

let failed = 0;
const check = (ok, what) => {
	console.log(`${ok ? "PASS" : "FAIL"} ${what}`);
	if (!ok) failed++;
};

// A pi TUI as far as pi-super can tell: titled "pi", bracketed paste on, writing its
// conversation to a session file in PI_CODING_AGENT_SESSION_DIR.
const fakePi = join(STATE_DIR, "fake-pi.mjs");
writeFileSync(
	fakePi,
	`import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
process.title = "pi";
let file = process.env.PI_CODING_AGENT_SESSION_DIR + "/2026-01-01T00-00-00-000Z_fake.jsonl";
let last = "u0";
const entry = (id, message) => { appendFileSync(file, JSON.stringify({ type: "message", id, parentId: last, timestamp: new Date().toISOString(), message }) + "\\n"); last = id; };
writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: "fake", cwd: process.cwd() }) + "\\n" + JSON.stringify({ type: "message", id: "u0", parentId: null, message: { role: "user", content: "what were we doing" } }) + "\\n");
entry("a0", { role: "assistant", content: [{ type: "text", text: "Refactoring the parser." }], stopReason: "stop" });
process.stdout.write("\\x1b[?2004hfake pi ready\\r\\n");
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
let n = 0, buf = "", paste = false, text = "";
process.stdin.on("data", (chunk) => {
	buf += chunk;
	for (;;) {
		if (buf.startsWith("\\x1b[200~")) { paste = true; buf = buf.slice(6); continue; }
		if (buf.startsWith("\\x1b[201~")) { paste = false; buf = buf.slice(6); continue; }
		if (!buf) break;
		const ch = buf[0]; buf = buf.slice(1);
		if (paste) { text += ch; continue; }
		if (ch === "\\x03") process.exit(0);
		// Ctrl-G: the external editor, which shares pi's terminal (and process group)
		if (ch === "\\x07") { spawn("sleep", ["4"], { stdio: "inherit" }); continue; }
		// Ctrl-F: a search tool (pi's rg/fd) — same group, but not reading the terminal
		if (ch === "\\x06") { spawn("sleep", ["4"], { stdio: ["ignore", "pipe", "pipe"] }); continue; }
		if (ch === "\\x1b") { entry("x" + ++n, { role: "assistant", content: [], stopReason: "aborted" }); continue; }
		if (ch === "\\r" && text === "/new") {
			// a new session: pi writes its file only once it has an answer, all at once
			text = "";
			file = process.env.PI_CODING_AGENT_SESSION_DIR + "/2026-01-02T00-00-00-000Z_new.jsonl";
			const answer = "A completely fresh session answering about the frobnicator configuration";
			writeFileSync(file, [
				JSON.stringify({ type: "session", version: 3, id: "new", timestamp: new Date().toISOString(), cwd: process.cwd() }),
				JSON.stringify({ type: "message", id: "n1", parentId: null, message: { role: "user", content: "tell me about the frobnicator configuration" } }),
				JSON.stringify({ type: "message", id: "n2", parentId: "n1", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: answer }], stopReason: "stop" } }),
			].join("\\n") + "\\n");
			last = "n2";
			process.stdout.write("\\x1b[2J\\x1b[H> tell me about the frobnicator configuration\\r\\n" + answer + "\\r\\nsecond line of the fresh frobnicator answer\\r\\nthird line of the fresh frobnicator answer\\r\\n");
			continue;
		}
		if (ch === "\\r" && text) {
			const said = text; text = "";
			process.stdout.write("> " + said + "\\r\\n");
			entry("u" + ++n, { role: "user", content: said });
			setTimeout(() => {
				entry("t" + n, { role: "assistant", content: [{ type: "text", text: "Let me look." }, { type: "toolCall", id: "c" + n, name: "bash", arguments: { command: "ls" } }], stopReason: "toolUse" });
				entry("r" + n, { role: "toolResult", toolCallId: "c" + n, toolName: "bash", content: [{ type: "text", text: "a.txt" }], isError: false });
				entry("a" + n, { role: "assistant", content: [{ type: "text", text: "echo: " + said }], stopReason: "stop" });
				process.stdout.write("echo: " + said + "\\r\\n");
			}, 300);
		}
	}
});
`,
);

function socket(path, token) {
	const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}`, { headers: { authorization: `Bearer ${token}` } });
	const msgs = [];
	const waiters = [];
	ws.on("message", (data) => {
		const msg = JSON.parse(String(data));
		msgs.push(msg);
		for (const w of [...waiters]) if (w.pred(msg)) w.resolve(msg);
	});
	return {
		ws,
		msgs,
		opened: new Promise((r, j) => {
			ws.once("open", r);
			ws.once("error", j);
		}),
		send: (m) => ws.send(JSON.stringify(m)),
		/** the first message (already received or yet to come) after `from` matching pred */
		next(pred, from = 0, ms = 8000) {
			const hit = msgs.slice(from).find(pred);
			if (hit) return Promise.resolve(hit);
			return new Promise((resolve, reject) => {
				const w = { pred, resolve: (m) => (clearTimeout(t), waiters.splice(waiters.indexOf(w), 1), resolve(m)) };
				const t = setTimeout(() => {
					waiters.splice(waiters.indexOf(w), 1);
					reject(new Error(`timed out waiting (${pred})`));
				}, ms);
				waiters.push(w);
			});
		},
	};
}

const isItem = (kind, text) => (m) => m.t === "item" && m.item.kind === kind && (text === undefined || (m.item.text ?? "").includes(text));

async function main() {
	spawnSync("tmux", ["-L", SOCKET, "kill-server"]);
	cleanups.push(() => spawnSync("tmux", ["-L", SOCKET, "kill-server"]));
	tmux("new-session", "-d", "-s", "main", "-x", "120", "-y", "40", "-c", PROJECT);
	const shell = tmux("display-message", "-p", "-t", "main:0", "#{window_id}");
	const piWin = tmux(
		"new-window", "-P", "-F", "#{window_id}", "-t", "main:", "-c", PROJECT,
		"-e", `PI_CODING_AGENT_SESSION_DIR=${SESSIONS}`,
		`${process.execPath} ${fakePi}`,
	);
	await wait(800);
	log("pi window", piWin, "shell window", shell);

	const server = spawn(
		process.execPath,
		["dist/server/index.js", "-L", SOCKET, "--port", String(PORT), "--state-dir", STATE_DIR, "--auth", "token", "--pi-bin", "/bin/false"],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	let serverLog = "";
	server.stdout.on("data", (d) => (serverLog += d));
	server.stderr.on("data", (d) => (serverLog += d));
	cleanups.push(() => killAndWait(server));
	for (let i = 0; i < 50 && !serverLog.includes("token="); i++) await wait(100);
	const token = readFileSync(join(STATE_DIR, "token"), "utf8").trim();

	const c = socket(`/ws/meta?target=${encodeURIComponent(piWin)}`, token);
	await c.opened;
	const init = await c.next((m) => m.t === "init");
	check(init.target?.window === piWin && init.target.cwd === PROJECT, `the first init is already the pi's chat (${JSON.stringify(init.target)})`);
	check(
		init.transcript.map((i) => i.text).join("|") === "what were we doing|Refactoring the parser.",
		`its session file was found without any extension (${init.transcript.map((i) => i.text).join("|")})`,
	);

	let from = c.msgs.length;
	c.send({ t: "prompt", text: "hello there", source: "chat", target: piWin });
	await c.next(isItem("user", "hello there"), from);
	const tool = await c.next((m) => m.t === "item" && m.item.kind === "tool" && m.item.result === "a.txt", from);
	check(tool.item.name === "bash", "the tool call shows, with its result folded in");
	await c.next(isItem("assistant", "echo: hello there"), from);
	const final = await c.next((m) => m.t === "speak" && m.kind === "final", from);
	check(final.message === "echo: hello there", `the turn's answer goes to the call as final (${final.message})`);
	const status = c.msgs.slice(from).find((m) => m.t === "speak" && m.kind === "status");
	check(status?.message === "Let me look.", "narration between tool calls goes as status");
	check(tmux("capture-pane", "-p", "-t", piWin).includes("> hello there"), "it was typed into the pane, as a person would");

	// two prompts back to back: paste and Enter are separate tmux calls, so without the pane
	// lock they could interleave into one garbled prompt
	from = c.msgs.length;
	c.send({ t: "prompt", text: "first of two", source: "chat", target: piWin });
	c.send({ t: "prompt", text: "second of two", source: "chat", target: piWin });
	await c.next(isItem("assistant", "echo: second of two"), from);
	const users = c.msgs.slice(from).filter(isItem("user")).map((m) => m.item.text);
	check(users.join("|") === "first of two|second of two", `back-to-back prompts arrive whole and in order (${users.join("|")})`);

	from = c.msgs.length;
	c.send({ t: "prompt", text: "for super only", source: "chat", target: null });
	const dropped = await c.next(isItem("system", "not sent"), from);
	check(dropped.item.text.includes("meant for super"), "a prompt addressed to super is never typed into the pi");
	await wait(500);
	check(!tmux("capture-pane", "-p", "-t", piWin).includes("for super only"), "…and the pane did not get it");

	// pi's own search tools share its process group but not its input: steering still works
	tmux("send-keys", "-t", piWin, "C-f");
	await wait(300);
	from = c.msgs.length;
	c.send({ t: "prompt", text: "while it searches", source: "chat", target: piWin });
	await c.next(isItem("assistant", "echo: while it searches"), from);
	check(true, "a tool child in pi's group that does not read the terminal does not block typing");

	// the external editor holds the terminal: a paste would land in it, not in pi
	tmux("send-keys", "-t", piWin, "C-g");
	await wait(300);
	from = c.msgs.length;
	c.send({ t: "prompt", text: "into the editor", source: "chat", target: piWin });
	const editorNote = await c.next(isItem("system", "not sent"), from);
	check(/does not have that terminal/.test(editorNote.item.text), `nothing is typed while pi's editor has the terminal (${editorNote.item.text})`);
	await wait(4000);

	// /new: the new session's file appears, answer and all, while we watch
	from = c.msgs.length;
	c.send({ t: "prompt", text: "/new", source: "chat", target: piWin });
	const reset = await c.next((m) => m.t === "init" && m.transcript.some((i) => (i.text ?? "").includes("frobnicator")), from, 12_000);
	check(reset.transcript.length === 2, "a /new is followed to the new session file");
	const fresh = await c.next((m) => m.t === "speak" && m.kind === "final" && m.message.includes("fresh session"), from);
	check(!!fresh, "…and its first answer reaches the call too");

	from = c.msgs.length;
	c.send({ t: "prompt", text: "spoken words", source: "voice", target: piWin });
	await c.next(isItem("user", "[voice] spoken words"), from);
	check(true, "a voice hand-off is marked as such for the pi");

	from = c.msgs.length;
	c.send({ t: "target", window: shell });
	const refused = await c.next((m) => m.t === "targetFailed", from);
	const back = await c.next((m) => m.t === "init", from);
	check(/no pi/.test(refused.error) && back.target === null, `a window without a pi is refused, back to super (${refused.error})`);

	// A published session file beats the inference.
	const other = join(SESSIONS, "published.jsonl");
	writeFileSync(other, `${JSON.stringify({ type: "session", version: 3, id: "p", cwd: PROJECT })}\n${JSON.stringify({ type: "message", id: "q", parentId: null, message: { role: "user", content: "the published one" } })}\n`);
	tmux("set-option", "-w", "-t", piWin, "@agent_session", other);
	from = c.msgs.length;
	c.send({ t: "target", window: piWin });
	const pub = await c.next((m) => m.t === "init" && m.target, from);
	check(pub.transcript.length === 1 && pub.transcript[0].text === "the published one", "@agent_session names the file exactly");
	tmux("set-option", "-wu", "-t", piWin, "@agent_session");

	// pi exits, its shell-less window dies with it; a second pi window that exits to a shell
	// must never be typed at.
	const piInShell = tmux("new-window", "-P", "-F", "#{window_id}", "-t", "main:", "-c", PROJECT, "-e", `PI_CODING_AGENT_SESSION_DIR=${SESSIONS}`);
	await wait(300);
	tmux("send-keys", "-t", piInShell, `${process.execPath} ${fakePi}`, "Enter");
	await wait(1000);
	// a prompt sent right behind a switch reaches the conversation it was typed in
	from = c.msgs.length;
	c.send({ t: "target", window: piInShell });
	c.send({ t: "prompt", text: "right after the switch", source: "chat", target: piInShell });
	await c.next((m) => m.t === "init" && m.target?.window === piInShell, from);
	await c.next(isItem("assistant", "echo: right after the switch"), from);
	check(!tmux("capture-pane", "-p", "-t", piWin).includes("right after the switch"), "a prompt right behind a switch lands in the new pi, not the old");

	// a split opened next to the pi must not redirect the typing
	const piPane = tmux("display-message", "-p", "-t", piInShell, "#{pane_id}");
	tmux("split-window", "-t", piInShell, "-c", PROJECT);
	await wait(500);
	from = c.msgs.length;
	c.send({ t: "prompt", text: "still to the pi", source: "chat", target: piInShell });
	await c.next(isItem("assistant", "echo: still to the pi"), from);
	check(true, "the chat stays pinned to the pi's pane when another split becomes active");
	tmux("send-keys", "-t", piPane, "C-c");
	await wait(500);
	from = c.msgs.length;
	c.send({ t: "prompt", text: "echo PWNED", source: "chat", target: piInShell });
	const notSent = await c.next(isItem("system", "not sent"), from);
	check(/not running/.test(notSent.item.text), `a pi that exited to its shell is not typed at (${notSent.item.text})`);
	await wait(500);
	check(!tmux("capture-pane", "-p", "-t", piPane).includes("PWNED"), "…and the shell never saw it");

	from = c.msgs.length;
	tmux("kill-window", "-t", piInShell);
	const gone = await c.next((m) => m.t === "targetFailed", from, 10_000);
	const superAgain = await c.next((m) => m.t === "init" && m.target === null, from);
	check(gone.error.includes("gone") && superAgain, "a window that disappears hands the chat back to super");

	c.ws.close();
	if (failed && !KEEP) console.log(serverLog.split("\n").slice(-30).join("\n"));
}

main()
	.catch((err) => {
		console.error("FAIL", err.message);
		failed++;
	})
	.finally(async () => {
		await cleanup();
		console.log(failed ? `${failed} check(s) failed` : "all direct-chat checks passed");
		process.exit(failed ? 1 : 0);
	});
