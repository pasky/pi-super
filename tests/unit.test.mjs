import assert from "node:assert/strict";
import { after, test } from "node:test";
import { removeTempDirs, tempDir } from "./lib/tmp.mjs";
import { isAuthed, originAllowed, parseCookies, requestToken, tokenEquals } from "../dist/server/auth.js";
import { parseArgs } from "../dist/server/config.js";
import { buildVocabulary, dictationInstructions } from "../dist/server/dictation.js";
import { chooseActiveMetaClient, voiceInstructions } from "../dist/server/server.js";
import { piKeyToTmux, scrollBottomKey } from "../dist/server/pi-keybindings.js";
import { Tmux, appOwnsPageKeys } from "../dist/server/tmux.js";
import { storeUpload } from "../dist/server/uploads.js";
import { foldWorktree, prettyPath, projectOf } from "../dist/server/projects.js";
import { subagentExtensions } from "../dist/server/meta.js";
import { SessionLocator, SessionView, screenLines, screenScore, sessionDirFor } from "../dist/server/pane-chat.js";
import { directVoiceInstructions } from "../dist/server/server.js";
import { compressedFile, negotiate } from "../dist/server/compress.js";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

after(removeTempDirs);

// --- meta agent extensions ------------------------------------------------

test("meta agent loads amplike's subagent.extensions, resolved like amplike does", () => {
	const dir = tempDir("pi-super-agentdir-");
	assert.deepEqual(subagentExtensions(dir), [], "no amplike.json: nothing extra");
	writeFileSync(join(dir, "amplike.json"), JSON.stringify({ subagent: { extensions: ["extensions/p.ts", "~/x.ts", "/abs/y.ts", " ", 3] } }));
	assert.deepEqual(subagentExtensions(dir), [join(dir, "extensions/p.ts"), join(homedir(), "x.ts"), "/abs/y.ts"]);
	writeFileSync(join(dir, "amplike.json"), "{ not json");
	assert.deepEqual(subagentExtensions(dir), []);
});

// --- tmux output framing ---------------------------------------------------
// tmux >= 3.4 escapes control characters in non-tty output, so fields are framed
// by newlines and parsed positionally.

function parseRows(out, fields) {
	// mirror of the private Tmux.rows() framing rule
	const lines = out.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	const records = [];
	for (let i = 0; i + fields <= lines.length; i += fields) records.push(lines.slice(i, i + fields));
	return records;
}

test("newline framing keeps empty trailing fields", () => {
	assert.deepEqual(parseRows("$0\n0\n\n$1\nwork\ngrp\n", 3), [
		["$0", "0", ""],
		["$1", "work", "grp"],
	]);
	assert.deepEqual(parseRows("", 3), []);
	assert.deepEqual(parseRows("a\nb\n", 2), [["a", "b"]]);
	assert.equal(typeof new Tmux([]).listSessions, "function");
});

test("meta client control targets foreground activity without guessing among clients", () => {
	const first = { readyState: 1, name: "first" };
	const second = { readyState: 1, name: "second" };
	const closed = { readyState: 3, name: "closed" };
	assert.equal(chooseActiveMetaClient([first, second], second), second, "reported foreground client wins");
	assert.equal(chooseActiveMetaClient([first, closed], closed), first, "one open client is an unambiguous fallback");
	assert.equal(chooseActiveMetaClient([first, second]), undefined, "do not move either of two clients without presence");
	assert.equal(chooseActiveMetaClient([first], first, new Set([first])), undefined, "a hidden client is not eligible even alone");
	assert.equal(
		chooseActiveMetaClient([first, second], first, new Set([first])),
		second,
		"the sole visible client wins when the formerly active one is hidden",
	);
	assert.equal(chooseActiveMetaClient([closed]), undefined, "closed clients are never targets");
});

test("a new window with blank cwd opens in home, not the server checkout", async () => {
	const calls = [];
	class RecordingTmux extends Tmux {
		async run(args) {
			calls.push(args);
			return "@42\n";
		}
	}
	const tmux = new RecordingTmux([]);
	assert.equal(await tmux.newWindow("work"), "@42");
	assert.deepEqual(calls[0].slice(-2), ["-c", homedir()]);

	await tmux.newWindow("work", { cwd: "" });
	assert.deepEqual(calls[1].slice(-2), ["-c", homedir()]);

	await tmux.newWindow("work", { cwd: "/tmp/intended" });
	assert.deepEqual(calls[2].slice(-2), ["-c", "/tmp/intended"]);
});

// --- PgUp routing ----------------------------------------------------------

test("PgUp reaches a full-screen app even when tmux ignores the alternate screen", () => {
	// fields of PANE_KEY_FORMAT: alt, in_mode, cursor, wrap, keypad_cursor, keypad, mouse, command
	const pane = (f) => f.join("\n") + "\n";
	// measured with `set -g alternate-screen off`, where alternate_on is stuck at 0
	assert.equal(appOwnsPageKeys(pane(["0", "0", "0", "0", "0", "0", "0", "pi"])), true, "pi");
	assert.equal(appOwnsPageKeys(pane(["0", "0", "1", "1", "1", "1", "0", "vim"])), true, "vim");
	assert.equal(appOwnsPageKeys(pane(["0", "0", "1", "1", "1", "1", "0", "less"])), true, "less");
	assert.equal(appOwnsPageKeys(pane(["0", "0", "0", "1", "1", "1", "0", "top"])), true, "top");
	// and the scrolling cases still get copy-mode
	assert.equal(appOwnsPageKeys(pane(["0", "0", "1", "1", "0", "0", "0", "-bash"])), false, "login shell");
	assert.equal(appOwnsPageKeys(pane(["0", "0", "1", "1", "0", "0", "0", "npm"])), false, "build output");
	// a shell left with just a hidden cursor by a crashed TUI must not lose its scrollback
	assert.equal(appOwnsPageKeys(pane(["0", "0", "0", "1", "0", "0", "0", "bash"])), false, "wedged shell");
	// a side-agent pane runs pi under a launch.sh wrapper, so tmux names the pane `bash`
	assert.equal(appOwnsPageKeys(pane(["0", "0", "0", "0", "0", "0", "0", "bash"])), true, "pi under a wrapper");
	// the plain alternate-screen answer still wins, and copy-mode keeps paging
	assert.equal(appOwnsPageKeys(pane(["1", "0", "1", "1", "0", "0", "0", "vim"])), true, "alternate screen");
	assert.equal(appOwnsPageKeys(pane(["0", "1", "1", "1", "0", "0", "0", "bash"])), true, "already in copy mode");
});

// --- scroll-to-bottom key from pi's own keybindings ------------------------

test("pi keybinding ids translate to tmux key names", () => {
	assert.equal(piKeyToTmux("end"), "End");
	assert.equal(piKeyToTmux("ctrl+end"), "C-End");
	assert.equal(piKeyToTmux("ctrl+shift+down"), "C-S-Down");
	assert.equal(piKeyToTmux("alt+g"), "M-g");
	assert.equal(piKeyToTmux("f12"), "F12");
	assert.equal(piKeyToTmux("pageDown"), "PageDown");
	// pi's key grammar has aliases and symbol keys
	assert.equal(piKeyToTmux("esc"), "Escape");
	assert.equal(piKeyToTmux("return"), "Enter");
	assert.equal(piKeyToTmux("ctrl+]"), "C-]");
	// chords pi understands but tmux cannot express must not be sent mangled
	assert.equal(piKeyToTmux("super+end"), undefined);
	assert.equal(piKeyToTmux("cmd+end"), undefined);
	// a lone ";" argument is a command separator to tmux, not a key
	assert.equal(piKeyToTmux(";"), undefined);
});

test("scrollBottomKey follows the local pi config and falls back to stock End", () => {
	const dir = tempDir("pi-super-keys-");
	assert.equal(scrollBottomKey(dir), "End", "no config file");
	writeFileSync(join(dir, "keybindings.json"), JSON.stringify({ "tui.altScreen.bottom": ["ctrl+end"] }));
	assert.equal(scrollBottomKey(dir), "C-End", "rebound");
	writeFileSync(join(dir, "keybindings.json"), JSON.stringify({ "app.clipboard.pasteImage": [] }));
	assert.equal(scrollBottomKey(dir), "End", "config without this binding");
	writeFileSync(join(dir, "keybindings.json"), "{ not json");
	assert.equal(scrollBottomKey(dir), "End", "broken config");
	writeFileSync(join(dir, "keybindings.json"), JSON.stringify({ "tui.altScreen.bottom": ["super+end", "ctrl+end"] }));
	assert.equal(scrollBottomKey(dir), "C-End", "untranslatable binding skipped");
	// explicitly unbound is a decision, not an omission: no key may be synthesized
	writeFileSync(join(dir, "keybindings.json"), JSON.stringify({ "tui.altScreen.bottom": [] }));
	assert.equal(scrollBottomKey(dir), undefined, "explicitly unbound");
	writeFileSync(join(dir, "keybindings.json"), JSON.stringify({ "tui.altScreen.bottom": ["super+end"] }));
	assert.equal(scrollBottomKey(dir), undefined, "only untranslatable bindings");
	rmSync(dir, { recursive: true, force: true });
});

test("\u21ca routes by pane kind: copy mode, pi, other fullscreen, shell", async () => {
	// fields of PANE_KEY_FORMAT: alt, in_mode, cursor, wrap, keypad_cursor, keypad, mouse, command
	const route = async (fields, piKey) => {
		const t = new Tmux([]);
		const calls = [];
		t.run = async (args) => {
			if (args[0] === "display-message") return fields.join("\n");
			calls.push(args.join(" "));
			return "";
		};
		await t.smartScrollBottom("t:", piKey);
		return calls;
	};
	assert.deepEqual(await route(["0", "1", "1", "1", "0", "0", "0", "bash"], "C-End"), ["copy-mode -q -t t:"], "copy mode");
	assert.deepEqual(await route(["0", "0", "0", "0", "0", "0", "0", "node"], "C-End"), ["send-keys -t t: C-End"], "pi");
	assert.deepEqual(await route(["0", "0", "0", "0", "0", "0", "0", "node"], undefined), [], "pi, binding removed");
	// the same key goes to every fullscreen app — ctrl+end is right in vim/irssi too
	assert.deepEqual(await route(["0", "0", "1", "1", "1", "1", "0", "vim"], "C-End"), ["send-keys -t t: C-End"], "vim");
	assert.deepEqual(await route(["0", "0", "1", "1", "0", "0", "0", "bash"], "C-End"), [], "shell prompt is a no-op");
});

// --- prompt log ------------------------------------------------------------

test("a prompt survives the agent that never answered it", async () => {
	const { PromptLog } = await import("../dist/server/prompts.js");
	const dir = tempDir("pi-super-prompts-");
	const log = new PromptLog(dir);
	const answered = log.record("what is the build status", "chat");
	const lost = log.record("a long batch of feedback", "voice");
	log.answered([answered]);

	// the log is the point: a fresh reader (i.e. the restarted process) sees the same thing
	const pending = new PromptLog(dir).unanswered();
	assert.deepEqual(
		pending.map((p) => [p.id, p.source, p.text]),
		[[lost, "voice", "a long batch of feedback"]],
	);
	assert.ok(readFileSync(join(dir, "prompts.jsonl"), "utf8").includes("a long batch of feedback"));

	// once reported it must not come back on every later restart
	log.answered([lost]);
	assert.deepEqual(new PromptLog(dir).unanswered(), []);
});

test("the prompt log survives a torn line and forgets ancient prompts", async () => {
	const { PromptLog } = await import("../dist/server/prompts.js");
	const dir = tempDir("pi-super-prompts-");
	const file = join(dir, "prompts.jsonl");
	const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
	writeFileSync(
		file,
		`${JSON.stringify({ id: "ancient", at: old, source: "chat", text: "last week" })}\n{"id":"torn","te`,
	);
	const log = new PromptLog(dir);
	const live = log.record("still owed", "chat");
	assert.deepEqual(
		log.unanswered().map((p) => p.id),
		[live],
	);
});

// --- auth ------------------------------------------------------------------

test("parseCookies survives malformed percent-encoding", () => {
	// this runs before authentication: a throw here would be a free remote DoS
	assert.deepEqual(parseCookies("pi_super=%"), { pi_super: "%" });
	assert.deepEqual(parseCookies("a=1; b=%20x"), { a: "1", b: " x" });
	assert.deepEqual(parseCookies(undefined), {});
});

test("explicit credentials beat a stale cookie", () => {
	const url = new URL("http://h/?token=fresh");
	const req = { headers: { cookie: "pi_super=stale" } };
	assert.equal(requestToken(req, url), "fresh");
	assert.equal(requestToken({ headers: { authorization: "Bearer bear" } }, new URL("http://h/")), "bear");
	assert.equal(requestToken(req, new URL("http://h/")), "stale");
	assert.equal(isAuthed(req, url, "fresh"), true);
	assert.equal(isAuthed(req, new URL("http://h/"), "fresh"), false);
});

test("tokenEquals is length-safe", () => {
	assert.equal(tokenEquals("abc", "abc"), true);
	assert.equal(tokenEquals("abc", "abcd"), false);
	assert.equal(tokenEquals("", ""), true);
});

test("origin must match host, and scheme must not downgrade", () => {
	const plain = { headers: { host: "box:8722" }, socket: {} };
	assert.equal(originAllowed({ ...plain, headers: { ...plain.headers, origin: "http://box:8722" } }, undefined), true);
	assert.equal(originAllowed({ ...plain, headers: { ...plain.headers, origin: "http://evil:8722" } }, undefined), false);
	assert.equal(originAllowed(plain, undefined), true); // no Origin: native client
	const tls = { headers: { host: "box", origin: "http://box" }, socket: { encrypted: true } };
	assert.equal(originAllowed(tls, undefined), false);
	assert.equal(originAllowed({ ...tls, headers: { ...tls.headers, origin: "https://box" } }, undefined), true);
});

// --- uploads ---------------------------------------------------------------

test("uploads are sniffed, renamed and mode 0600", () => {
	const dir = tempDir("pi-super-test-");
	const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
	const path = storeUpload(dir, png, "../../etc/passwd", "text/plain");
	assert.ok(path.startsWith(join(dir, "uploads")), `${path} escaped the upload dir`);
	assert.ok(path.endsWith(".png"), "magic bytes win over a lying content-type");
	assert.ok(!path.includes("passwd"), "client-supplied name must not reach the filesystem");
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.equal(readFileSync(path).length, png.length);
});

// --- config ----------------------------------------------------------------

// A realtime session cannot be resumed, so a reload leaves the voice with no memory while
// super still has all of it. The instructions are the only place that can be said.
test("a call joining a conversation in progress is told to ask super for the catch-up", () => {
	const metaDir = join(import.meta.dirname, "..", "src", "meta");
	const fresh = voiceInstructions(metaDir, 0);
	assert.equal(fresh, readFileSync(join(metaDir, "voice-prompt.md"), "utf8"), "a first call gets the prompt as written");

	const joined = voiceInstructions(metaDir, 7);
	assert.ok(joined.startsWith(fresh), "the catch-up is appended, never a replacement");
	assert.match(joined, /7 exchanges/);
	assert.match(joined, /catch-up/);
	assert.match(joined, /Never\nask the user to tell you what you missed/);

	// an instance with a language has the voice greet in it before the user has said a word
	const czech = voiceInstructions(metaDir, 0, "simple-voice-prompt.md", "cs");
	assert.ok(czech.startsWith("# Language: Czech, always"), "first, where it cannot be outweighed");
	assert.match(czech, /You speak only Czech/);
	assert.doesNotMatch(fresh, /# Language:/);

	// a missing prompt file must still yield usable instructions, not a crash
	assert.match(voiceInstructions(join(tmpdir(), "pi-super-no-such-dir"), 3), /catch-up/);
});

test("parseArgs maps flags and rejects nonsense", () => {
	const cfg = parseArgs(["-p", "9000", "-s", "work", "-L", "sock", "--status-line", "--no-meta"]);
	assert.equal(cfg.port, 9000);
	assert.equal(cfg.baseSession, "work");
	assert.deepEqual(cfg.socketArgs, ["-L", "sock"]);
	assert.equal(cfg.statusLine, true);
	assert.equal(cfg.metaEnabled, false);
	assert.equal(cfg.metaInheritExtensions, false);
	assert.throws(() => parseArgs(["--port", "0"]), /invalid --port/);
	assert.throws(() => parseArgs(["--nope"]), /unknown option/);
	assert.throws(() => parseArgs(["--port"]), /requires a value/);
});

test("a simple instance shares nothing with the full one unless told to", () => {
	const env = { port: process.env.PI_SUPER_PORT, state: process.env.PI_SUPER_STATE_DIR, session: process.env.PI_SUPER_SESSION };
	delete process.env.PI_SUPER_PORT;
	delete process.env.PI_SUPER_STATE_DIR;
	delete process.env.PI_SUPER_SESSION;
	try {
		const full = parseArgs([]);
		const simple = parseArgs(["--simple", "/home/x/My Grandma.v2"]);
		assert.equal(simple.simpleProject, "/home/x/My Grandma.v2");
		assert.notEqual(simple.port, full.port);
		// its token and passkeys are its own: the full instance's token is a shell
		assert.ok(simple.stateDir.startsWith(`${full.stateDir}/simple/`), simple.stateDir);
		assert.notEqual(simple.stateDir, full.stateDir);
		// its super must not see (or type into) the full instance's tmux
		assert.equal(simple.socketArgs[0], "-L");
		assert.match(simple.socketArgs[1], /^super-My_Grandma_v2-[0-9a-f]{8}$/);
		assert.equal(simple.baseSession, "My_Grandma_v2");
		// nor share a credential or a conversation with another project of the same name
		const twin = parseArgs(["--simple", "/home/y/My Grandma.v2"]);
		assert.notEqual(twin.stateDir, simple.stateDir);
		assert.notDeepEqual(twin.socketArgs, simple.socketArgs);

		// muaddib's home names the instance just like a project dir would
		const mu = parseArgs(["--muaddib", "/home/x/.muaddib-profiles/grandma"]);
		assert.equal(mu.muaddibHome, "/home/x/.muaddib-profiles/grandma");
		assert.equal(mu.simpleProject, mu.muaddibHome);
		assert.equal(mu.port, simple.port);
		assert.throws(() => parseArgs(["--simple", "/p", "--muaddib", "/m"]), /alternatives/);
		// a moved home keeps its identity when pinned: same cookies, state dir and tmux server
		const moved = parseArgs(["--muaddib", "/var/lib/muaddib/grandma", "--simple-id", mu.simpleId]);
		assert.match(mu.simpleId, /^[0-9a-f]{8}$/);
		assert.deepEqual([moved.simpleId, moved.stateDir, moved.socketArgs], [mu.simpleId, mu.stateDir, mu.socketArgs]);
		assert.throws(() => parseArgs(["--muaddib", "/m", "--simple-id", "a/b"]), /invalid --simple-id/);
		assert.throws(() => parseArgs(["--simple-id", "abc"]), /needs --simple or --muaddib/);

		const pinned = parseArgs(["--simple", "/p", "-p", "9001", "--state-dir", "/s", "-S", "/sock", "-s", "work"]);
		assert.deepEqual([pinned.port, pinned.stateDir, pinned.socketArgs, pinned.baseSession], [9001, "/s", ["-S", "/sock"], "work"]);
	} finally {
		for (const [k, v] of [["PI_SUPER_PORT", env.port], ["PI_SUPER_STATE_DIR", env.state], ["PI_SUPER_SESSION", env.session]]) {
			if (v !== undefined) process.env[k] = v;
		}
	}
});

test("muaddib answers through the ipc room, and its words survive a restart", async () => {
	const dir = tempDir("pi-super-muaddib-");
	const fake = join(dir, "fake-muaddib.js");
	// muaddib's ipc room, as far as pi-super can tell (muaddib src/rooms/ipc/monitor.ts)
	writeFileSync(
		fake,
		`import { appendFileSync, writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(dir, "home.txt"))}, process.env.MUADDIB_HOME);
appendFileSync(${JSON.stringify(join(dir, "starts.txt"))}, "x");
process.send({ type: "ready", mynick: "super" });
process.on("message", (m) => {
	if (m.content === "crash") process.exit(3);
	process.send({ type: "response", id: m.id, server: m.server, channel: m.channel, text: "Dear Anna,\\n\\n" + "x".repeat(3000) + "\\n\\n" + m.nick + "@" + m.server + "#" + m.channel });
	process.send({ type: "done", id: m.id });
});
process.on("disconnect", () => process.exit(0));
`,
	);
	writeFileSync(join(dir, "package.json"), '{"type":"module"}');
	const { MuaddibAgent } = await import("../dist/server/muaddib.js");
	const opts = { home: dir, bin: fake, stateDir: join(dir, "state"), server: "pi-super", channel: "grandma", nick: "grandma", restartMs: 50 };
	const agent = new MuaddibAgent(opts);
	const spoken = [];
	agent.on("speak", (s) => spoken.push(s));
	const settled = () => new Promise((resolve) => agent.once("settled", resolve));
	const starts = () => (existsSync(join(dir, "starts.txt")) ? readFileSync(join(dir, "starts.txt"), "utf8").length : 0);

	// asked before the child is even up: it waits for ready instead of vanishing
	let done = settled();
	agent.prompt("write a letter to Anna");
	assert.equal(agent.state.busy, true);
	await done;
	assert.equal(agent.state.busy, false);
	assert.equal(readFileSync(join(dir, "home.txt"), "utf8"), dir);
	assert.equal(spoken.length, 1);
	assert.equal(spoken[0].kind, "final");
	// whole: no IRC-style splitting or flattening on the way
	assert.ok(spoken[0].message.startsWith("Dear Anna,\n\nxxx") && spoken[0].message.length > 3000);
	assert.ok(spoken[0].message.endsWith("grandma@pi-super#grandma"));

	// a request the crash took down is put back in front of her (not replayed, not
	// silently "answered"), and the child comes back by itself
	done = settled();
	agent.prompt("crash");
	await done;
	assert.equal(agent.state.busy, false);
	assert.ok(agent.transcript.some((i) => i.kind === "system" && /^meta agent exited/.test(i.text)));
	assert.ok(agent.transcript.some((i) => i.kind === "system" && /^unanswered since .*\ncrash$/.test(i.text)));
	for (let i = 0; i < 100 && starts() < 2; i++) await new Promise((r) => setTimeout(r, 20));
	assert.equal(starts(), 2, "respawned without being asked");
	done = settled();
	agent.prompt("still there?");
	await done;
	assert.equal(spoken.length, 2);

	// one child at a time: asking during a stop does not race a second one into life
	const stopping = agent.stop();
	agent.prompt("after the stop");
	assert.equal(starts(), 2);
	await stopping;
	done = settled();
	await done;
	assert.equal(starts(), 3);
	assert.equal(spoken.length, 3);
	await agent.stop();

	// a torn last line must not swallow the next entry
	appendFileSync(join(dir, "state", "muaddib-transcript.jsonl"), '{"kind":"spe');
	const again = new MuaddibAgent(opts);
	again.note("unanswered since yesterday (voice) — resend if it still matters:\nhello");
	const third = new MuaddibAgent(opts);
	assert.deepEqual(
		third.transcript.map((i) => [i.kind, i.text.slice(0, 12)]),
		[
			["user", "write a lett"],
			["speak", "Dear Anna,\n\n"],
			["user", "crash"],
			["system", "unanswered s"],
			["user", "still there?"],
			["speak", "Dear Anna,\n\n"],
			["user", "after the st"],
			["speak", "Dear Anna,\n\n"],
			["system", "unanswered s"],
		],
		"the conversation and what it lost come back, not the process chatter",
	);
});

test("a call's words are kept as said: fragments of one utterance merge, and survive a restart once", async () => {
	const dir = tempDir("pi-super-voice-items-");
	const { MuaddibAgent } = await import("../dist/server/muaddib.js");
	// never started: what is recorded here needs no muaddib
	const opts = { home: dir, bin: join(dir, "none.js"), stateDir: join(dir, "state"), server: "s", channel: "c", nick: "n" };
	const agent = new MuaddibAgent(opts);
	const seen = [];
	agent.on("item", (i) => seen.push(`${i.id}:${i.text}`));
	agent.voice("user", "Kolik je hodin?");
	agent.voice("assistant", "Moment.");
	agent.voice("assistant", "Jsou dvě hodiny.");
	agent.voice("user", "Děkuju.");
	assert.deepEqual(
		agent.transcript.map((i) => [i.kind, i.role, i.text]),
		[
			["voice", "user", "Kolik je hodin?"],
			["voice", "assistant", "Moment. Jsou dvě hodiny."],
			["voice", "user", "Děkuju."],
		],
	);
	// the growing bubble is updated in place, not added again
	assert.equal(new Set(seen.map((s) => s.split(":")[0])).size, 3);
	await agent.stop();
	const again = new MuaddibAgent(opts);
	assert.deepEqual(
		again.transcript.map((i) => [i.kind, i.role, i.text]),
		agent.transcript.map((i) => [i.kind, i.role, i.text]),
		"saved once each, merged",
	);
});

test("muaddib hears what the voice told her: behind her turn, without echoes of its own answers", async () => {
	const dir = tempDir("pi-super-muaddib-said-");
	const fake = join(dir, "fake-muaddib.js");
	const got = join(dir, "got.jsonl");
	writeFileSync(
		fake,
		`import { appendFileSync } from "node:fs";
process.send({ type: "ready", mynick: "super" });
process.on("message", (m) => {
	appendFileSync(${JSON.stringify(got)}, JSON.stringify(m) + "\\n");
	if (!m.passive) process.send({ type: "response", id: m.id, server: m.server, channel: m.channel, text: "Ano, prezidentem je Petr Pavel, od března 2023." });
	process.send({ type: "done", id: m.id });
});
process.on("disconnect", () => process.exit(0));
`,
	);
	writeFileSync(join(dir, "package.json"), '{"type":"module"}');
	const { MuaddibAgent } = await import("../dist/server/muaddib.js");
	const agent = new MuaddibAgent({ home: dir, bin: fake, stateDir: join(dir, "state"), server: "s", channel: "c", nick: "grandma" });
	const received = () => (existsSync(got) ? readFileSync(got, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
	const until = async (n) => {
		for (let i = 0; i < 200 && received().length < n; i++) await new Promise((r) => setTimeout(r, 20));
	};
	agent.start();
	for (let i = 0; i < 100 && !agent.ready; i++) await new Promise((r) => setTimeout(r, 20));

	// the voice answers a turn of hers before it is forwarded: the answer waits for the turn
	const settled = new Promise((resolve) => agent.once("settled", resolve));
	agent.voice("user", "Kdo je prezident?");
	agent.voice("assistant", "Prezidentem je Petr Pavel.");
	agent.voice("assistant", "Moment.");
	agent.prompt("Kdo je prezident?");
	await settled;
	// reading muaddib's answer out is not news to muaddib; its own offer is
	agent.voice("assistant", "Ano, prezidentem je Petr Pavel od března 2023.");
	agent.voice("assistant", "Chceš vědět, kdo byl před ním?");
	await until(3);
	await new Promise((r) => setTimeout(r, 100));
	assert.deepEqual(
		received().map((m) => [m.nick, m.content, m.passive ?? false]),
		[
			["grandma", "Kdo je prezident?", false],
			["voice", "Prezidentem je Petr Pavel.", true],
			["voice", "Chceš vědět, kdo byl před ním?", true],
		],
	);
	assert.equal(agent.state.busy, false, "a passive line is not a request");
	await agent.stop();
});

// --- meta agent watchdog ---------------------------------------------------

test("client_show tool completion requests a validated foreground-client switch", async () => {
	const dir = tempDir("pi-super-client-show-");
	const fakePi = join(dir, "fake-pi.mjs");
	writeFileSync(
		fakePi,
		`process.stdin.setEncoding("utf8");
let buf = "";
const say = (ev) => process.stdout.write(JSON.stringify(ev) + "\\n");
process.stdin.on("data", (chunk) => {
	buf += chunk;
	if (!buf.includes("\\n")) return;
	say({ type: "agent_start" });
	say({ type: "tool_execution_start", toolCallId: "show1", toolName: "client_show", args: { window: "@42", view: "reader" } });
	say({ type: "tool_execution_end", toolCallId: "show1", toolName: "client_show", result: { content: [] } });
	say({ type: "agent_settled" });
	buf = "";
});
setInterval(() => {}, 1000);
`,
	);
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi}\n`, { mode: 0o755 });
	const { MetaAgent } = await import("../dist/server/meta.js");
	const meta = new MetaAgent({
		metaDir: join(import.meta.dirname, "..", "src", "meta"),
		socketArgs: [],
		piBin: shim,
		sessionDir: join(dir, "sessions"),
	});
	const control = new Promise((resolve) => meta.once("clientControl", resolve));
	meta.prompt("show me the new project");
	assert.deepEqual(await control, { action: "showWindow", window: "@42", view: "reader" });
	await meta.stop();
});

test("a turn that dies on a provider error is spoken, one that recovers is not", async () => {
	const dir = tempDir("pi-super-turn-error-");
	const fakePi = join(dir, "fake-pi.mjs");
	// first prompt: the real 400 shape; second: the same error, then a successful retry
	writeFileSync(
		fakePi,
		`process.stdin.setEncoding("utf8");
let buf = "";
let n = 0;
const say = (ev) => process.stdout.write(JSON.stringify(ev) + "\\n");
const err = { role: "assistant", content: [], stopReason: "error", errorMessage: '400 {"type":"error","error":{"type":"invalid_request_error","message":"Third-party apps now draw from your extra usage."}}' };
process.stdin.on("data", (chunk) => {
	buf += chunk;
	if (!buf.includes("\\n")) return;
	buf = "";
	say({ type: "agent_start" });
	say({ type: "message_end", message: { role: "user", content: [] } });
	say({ type: "message_end", message: err });
	if (++n === 2) say({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop" } });
	say({ type: "agent_settled" });
});
setInterval(() => {}, 1000);
`,
	);
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi}\n`, { mode: 0o755 });
	const { MetaAgent } = await import("../dist/server/meta.js");
	const meta = new MetaAgent({
		metaDir: join(import.meta.dirname, "..", "src", "meta"),
		socketArgs: [],
		piBin: shim,
		sessionDir: join(dir, "sessions"),
	});
	const spoken = [];
	const systems = [];
	meta.on("speak", (s) => spoken.push(s));
	meta.on("item", (item) => item.kind === "system" && systems.push(item.text));
	const settled = () => new Promise((resolve) => meta.once("settled", resolve));

	let done = settled();
	meta.prompt("how many windows?");
	await done;
	assert.deepEqual(spoken, [{ message: "I couldn't finish that, my model call failed: Third-party apps now draw from your extra usage.", kind: "final" }]);
	assert.ok(systems.some((t) => t.startsWith("turn failed: 400 ")), systems.join(" | "));

	done = settled();
	meta.prompt("and now?");
	await done;
	assert.equal(spoken.length, 1, "a recovered error stays quiet");
	await meta.stop();
});

test("a turn that goes silent is restarted and re-asked", async () => {
	const dir = tempDir("pi-super-meta-");
	const log = join(dir, "prompts.log");
	// A pi that accepts a prompt, claims to start work, and then never says anything
	// again — exactly the wedged provider stream seen in the field.
	const fakePi = join(dir, "fake-pi.mjs");
	writeFileSync(
		fakePi,
		`import { appendFileSync } from "node:fs";
process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (c) => {
	buf += c;
	let i;
	while ((i = buf.indexOf("\\n")) >= 0) {
		const line = buf.slice(0, i);
		buf = buf.slice(i + 1);
		if (!line.trim()) continue;
		const cmd = JSON.parse(line);
		if (cmd.type !== "prompt") continue;
		appendFileSync(${JSON.stringify(log)}, cmd.message + "\\n");
		process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
		// ...and then silence, forever
	}
});
setInterval(() => {}, 1000);
`,
	);
	// a shell shim so the fake takes pi's real argv (which it ignores) without a new option
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi}\n`, { mode: 0o755 });
	const { MetaAgent } = await import("../dist/server/meta.js");
	const meta = new MetaAgent({
		metaDir: join(import.meta.dirname, "..", "src", "meta"),
		socketArgs: [],
		piBin: shim,
		sessionDir: join(dir, "sessions"),
		stallMs: 300,
		watchdogMs: 50,
	});
	const systems = [];
	const spoken = [];
	meta.on("item", (item) => item.kind === "system" && systems.push(item.text));
	meta.on("speak", (s) => spoken.push(s.message));
	meta.prompt("what's running in the build window?");
	const deadline = Date.now() + 8000;
	while (Date.now() < deadline && !systems.some((t) => /restarting/.test(t))) await new Promise((r) => setTimeout(r, 50));
	await new Promise((r) => setTimeout(r, 300));
	await meta.stop();

	assert.ok(systems.some((t) => /silent for .* mid-turn — restarting/.test(t)), systems.join(" | "));
	assert.ok(spoken.some((m) => /stuck/.test(m)), "the user is told out loud, not left in silence");
	const asked = readFileSync(log, "utf8").trim().split("\n");
	assert.equal(asked.length, 2, "the stalled question is picked up again after the restart");
	// not a replay: a re-sent raw prompt would re-run whatever the killed turn already did
	assert.notEqual(asked[0], asked[1]);
	assert.match(asked[1], /do NOT repeat anything that already happened/);
	assert.ok(asked[1].includes(asked[0]), "the recovery prompt still carries the original request");
});

test("a tool-heavy turn does not push the user's own messages out of the chat", async () => {
	const dir = tempDir("pi-super-meta-");
	// a pi that answers every prompt with a flood of tool calls, as a real research turn does
	const fakePi = join(dir, "fake-pi.mjs");
	writeFileSync(
		fakePi,
		`process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (c) => {
	buf += c;
	let i;
	while ((i = buf.indexOf("\\n")) >= 0) {
		const line = buf.slice(0, i);
		buf = buf.slice(i + 1);
		if (!line.trim()) continue;
		if (JSON.parse(line).type !== "prompt") continue;
		process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
		for (let n = 0; n < 700; n++) {
			process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolCallId: "t" + n, toolName: "tmux_capture", args: {} }) + "\\n");
			process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolCallId: "t" + n, toolName: "tmux_capture", result: { content: [] } }) + "\\n");
		}
		process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
	}
});
setInterval(() => {}, 1000);
`,
	);
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi}\n`, { mode: 0o755 });
	const { MetaAgent } = await import("../dist/server/meta.js");
	const meta = new MetaAgent({
		metaDir: join(import.meta.dirname, "..", "src", "meta"),
		socketArgs: [],
		piBin: shim,
		sessionDir: join(dir, "sessions"),
	});
	const settled = new Promise((r) => meta.once("settled", r));
	meta.prompt("here is a batch of feedback I just dictated");
	await settled;
	await meta.stop();

	const user = meta.transcript.filter((i) => i.kind === "user");
	assert.deepEqual(
		user.map((i) => i.text),
		["here is a batch of feedback I just dictated"],
		"the user's message must outlive the tool spam that buried it",
	);
	assert.ok(meta.transcript.length <= 500, `transcript still bounded (${meta.transcript.length})`);
});

test("compaction is announced and survives the watchdog", async () => {
	const dir = tempDir("pi-super-compact-");
	// Compaction is one long blocking summarization call: start event, then nothing on the
	// wire for as long as it takes. That silence must not be mistaken for a wedged stream.
	const fakePi = join(dir, "fake-pi.mjs");
	writeFileSync(
		fakePi,
		`process.stdin.setEncoding("utf8");
let buf = "";
const say = (ev) => process.stdout.write(JSON.stringify(ev) + "\\n");
process.stdin.on("data", (c) => {
	buf += c;
	let i;
	while ((i = buf.indexOf("\\n")) >= 0) {
		const line = buf.slice(0, i);
		buf = buf.slice(i + 1);
		if (!line.trim()) continue;
		if (JSON.parse(line).type !== "prompt") continue;
		say({ type: "agent_start" });
		say({ type: "compaction_start", reason: "threshold" });
		// far longer than stallMs, with not a byte in between
		setTimeout(() => {
			say({ type: "compaction_end", reason: "threshold", aborted: false, result: { tokensBefore: 150000, estimatedTokensAfter: 32000 } });
			say({ type: "agent_settled" });
		}, 900);
	}
});
setInterval(() => {}, 1000);
`,
	);
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi}\n`, { mode: 0o755 });
	const { MetaAgent } = await import("../dist/server/meta.js");
	const meta = new MetaAgent({
		metaDir: join(import.meta.dirname, "..", "src", "meta"),
		socketArgs: [],
		piBin: shim,
		sessionDir: join(dir, "sessions"),
		stallMs: 200,
		compactionStallMs: 5000,
		watchdogMs: 50,
	});
	const systems = [];
	meta.on("item", (item) => item.kind === "system" && systems.push(item.text));
	meta.prompt("summarize the day");
	const deadline = Date.now() + 6000;
	while (Date.now() < deadline && !systems.some((t) => /compacted/.test(t))) await new Promise((r) => setTimeout(r, 50));
	await meta.stop();

	assert.ok(systems.some((t) => /compacting context \(threshold\)/.test(t)), systems.join(" | "));
	assert.ok(systems.some((t) => /context compacted: 150k → 32k tokens/.test(t)), systems.join(" | "));
	assert.ok(!systems.some((t) => /restarting/.test(t)), `the watchdog shot a healthy compaction: ${systems.join(" | ")}`);
});

test("a compaction that never finishes is still rescued", async () => {
	const dir = tempDir("pi-super-compact-stuck-");
	// The summarization call can wedge like any other provider call. Waiting on it forever
	// would mean the one turn nobody can nudge also switches the watchdog off for good.
	const fakePi = join(dir, "fake-pi.mjs");
	writeFileSync(
		fakePi,
		`process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (c) => {
	buf += c;
	let i;
	while ((i = buf.indexOf("\\n")) >= 0) {
		const line = buf.slice(0, i);
		buf = buf.slice(i + 1);
		if (!line.trim()) continue;
		if (JSON.parse(line).type !== "prompt") continue;
		process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
		process.stdout.write(JSON.stringify({ type: "compaction_start", reason: "threshold" }) + "\\n");
		// ...and no compaction_end, ever
	}
});
setInterval(() => {}, 1000);
`,
	);
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi}\n`, { mode: 0o755 });
	const { MetaAgent } = await import("../dist/server/meta.js");
	const meta = new MetaAgent({
		metaDir: join(import.meta.dirname, "..", "src", "meta"),
		socketArgs: [],
		piBin: shim,
		sessionDir: join(dir, "sessions"),
		stallMs: 100,
		compactionStallMs: 400,
		watchdogMs: 50,
	});
	const systems = [];
	meta.on("item", (item) => item.kind === "system" && systems.push(item.text));
	meta.prompt("summarize the day");
	const deadline = Date.now() + 6000;
	while (Date.now() < deadline && !systems.some((t) => /restarting/.test(t))) await new Promise((r) => setTimeout(r, 50));
	await meta.stop();

	assert.ok(systems.some((t) => /compaction has not finished in .*restarting/.test(t)), systems.join(" | "));
});

test("/new on a dead agent starts clean instead of resuming the old context", async () => {
	const dir = tempDir("pi-super-newsession-");
	const argvLog = join(dir, "argv.log");
	const sessions = join(dir, "sessions");
	mkdirSync(sessions, { recursive: true });
	// a session file exactly as a previous run would have left it
	writeFileSync(
		join(sessions, "old.jsonl"),
		`${JSON.stringify({ type: "session", id: "old" })}\n${JSON.stringify({ type: "message", message: { role: "user", content: "the context to forget" } })}\n`,
	);
	const fakePi = join(dir, "fake-pi.mjs");
	writeFileSync(fakePi, `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(argvLog)}, process.argv.slice(2).join(" "));
setInterval(() => {}, 1000);
`);
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi} "$@"\n`, { mode: 0o755 });
	const { MetaAgent } = await import("../dist/server/meta.js");
	const meta = new MetaAgent({
		metaDir: join(import.meta.dirname, "..", "src", "meta"),
		socketArgs: [],
		piBin: shim,
		sessionDir: sessions,
	});
	assert.equal(meta.hasPreviousSession, true, "the fixture is only meaningful if there is something to resume");
	meta.newSession();
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline && !existsSync(argvLog)) await new Promise((r) => setTimeout(r, 50));
	await meta.stop();

	const argv = readFileSync(argvLog, "utf8");
	assert.ok(!/--session /.test(argv), `"forget the conversation" resumed it anyway: ${argv}`);
	assert.match(argv, /--session-dir/, "the fresh session is still persisted for later resumes");
	assert.equal(meta.transcript.length > 0 && meta.transcript.every((i) => i.kind === "system"), true);
});

// --- passkey store ---------------------------------------------------------

test("a second process's revocation is honoured, not overwritten", async () => {
	const { PasskeyStore } = await import("../dist/server/webauthn.js");
	const dir = tempDir("pi-super-pk-");
	const server = new PasskeyStore(dir);
	// hand-write a credential + session, as a real enrolment would leave behind
	writeFileSync(
		join(dir, "passkeys.json"),
		JSON.stringify({
			credentials: [{ id: "cred1", publicKey: "x", counter: 0, label: "phone", createdAt: "now" }],
			sessions: [{ id: "sid1", credentialId: "cred1", label: "phone", createdAt: 0, expiresAt: Date.now() + 3600_000 }],
		}),
	);
	assert.equal(server.enrolled, true, "the running server picks up the file it did not write");
	assert.equal(server.sessionAlive("sid1"), true);

	// `pi-super --remove-passkey` is a *different process* on the same file
	const cli = new PasskeyStore(dir);
	assert.equal(cli.removeCredential("phone"), true);

	assert.equal(server.enrolled, false, "revocation must reach the running server");
	assert.equal(server.sessionAlive("sid1"), false, "the credential's sessions go with it");
	server.revokeAllSessions(); // any save must not resurrect the removed credential
	assert.equal(new PasskeyStore(dir).credentials.length, 0);
});

test("a pairing link signs in one device for a year, renewed while used, revocable", async () => {
	const { PasskeyStore } = await import("../dist/server/webauthn.js");
	const dir = tempDir("pi-super-pairing-");
	// minted by the CLI, redeemed by the server: two processes, one file
	const code = new PasskeyStore(dir).mintPairing("grandma-phone");
	assert.match(code, /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
	for (const secret of [code, code.replace("-", "")]) {
		assert.ok(!readFileSync(join(dir, "passkeys.json"), "utf8").includes(secret), "only a hash is on disk");
	}
	const server = new PasskeyStore(dir);
	const paired = server.redeemPairing(code, true);
	assert.match(paired.cookie, /Max-Age=31536000/);
	assert.equal(server.redeemPairing(code, true), undefined, "single use");
	// typed: any case, any spacing
	const typed = server.mintPairing("typed-phone");
	assert.equal(server.redeemPairing(` ${typed.toLowerCase().replace("-", " ")} `, true).label, "typed-phone");
	const req = { headers: { cookie: paired.cookie.split(";")[0] } };
	const session = server.sessionFor(req);
	assert.equal(session.label, "grandma-phone");
	assert.deepEqual(server.pairedDevices.map((s) => s.label), ["grandma-phone", "typed-phone"]);
	assert.equal(server.renewPaired(session, true), undefined, "fresh: nothing to renew");

	// a day of use later the expiry moves, and the browser gets the cookie to match
	const file = join(dir, "passkeys.json");
	const data = JSON.parse(readFileSync(file, "utf8"));
	data.sessions[0].expiresAt -= 2 * 24 * 3600 * 1000;
	writeFileSync(file, JSON.stringify(data));
	const aged = server.sessionFor(req);
	const agedExpiry = aged.expiresAt;
	assert.match(server.renewPaired(aged, true) ?? "", /Max-Age=31536000/);
	assert.ok(new PasskeyStore(dir).sessionFor(req).expiresAt > agedExpiry + 24 * 3600 * 1000, "renewed on disk");

	// a link nobody opened in time is dead
	const late = server.mintPairing("late");
	const stale = JSON.parse(readFileSync(file, "utf8"));
	stale.pairings[0].expiresAt = Date.now() - 1;
	writeFileSync(file, JSON.stringify(stale));
	assert.equal(server.redeemPairing(late, true), undefined);

	// revoked by name from the command line (another process), and --logout kills links in flight
	assert.equal(new PasskeyStore(dir).removeCredential("grandma-phone"), true);
	assert.equal(server.sessionFor(req), undefined);
	const pending = server.mintPairing("pending");
	new PasskeyStore(dir).revokeAllSessions();
	assert.equal(server.redeemPairing(pending, true), undefined);
});

test("one session logs out without evicting the others", async () => {
	const { PasskeyStore } = await import("../dist/server/webauthn.js");
	const dir = tempDir("pi-super-pk2-");
	const store = new PasskeyStore(dir);
	const sessions = ["a", "b"].map((id) => ({
		id,
		credentialId: "cred1",
		label: id,
		createdAt: 0,
		expiresAt: Date.now() + 3600_000,
	}));
	writeFileSync(
		join(dir, "passkeys.json"),
		JSON.stringify({ credentials: [{ id: "cred1", publicKey: "x", counter: 0, label: "phone", createdAt: "now" }], sessions }),
	);
	store.revokeSession("a");
	assert.equal(store.sessionAlive("a"), false);
	assert.equal(store.sessionAlive("b"), true);
});

// --- peeking at a file the terminal mentioned ------------------------------

test("readPeek resolves against the pane cwd and classifies what it finds", async () => {
	const { readPeek, MAX_TEXT_BYTES } = await import("../dist/server/files.js");
	const dir = tempDir("pi-super-peek-");
	writeFileSync(join(dir, "note.txt"), "hello\nworld\n");
	writeFileSync(join(dir, "shot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
	writeFileSync(join(dir, "core.bin"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1]));

	// a bare token, as printed by an agent working in that directory
	const rel = readPeek("note.txt", dir);
	assert.equal(rel.ok, true);
	assert.equal(rel.path, join(dir, "note.txt"));
	assert.equal(rel.body.toString(), "hello\nworld\n");
	assert.equal(rel.type, "application/octet-stream", "never a type a browser renders on its own");
	assert.equal(rel.truncated, false);

	assert.equal(readPeek(join(dir, "shot.png")).kind, "image");
	assert.equal(readPeek("core.bin", dir).error, "binary file", "no point rendering ELF in a <pre>");
	assert.equal(readPeek("nope.txt", dir).status, 404);

	// a directory lists itself, directories first, so the popup can be a file browser
	mkdirSync(join(dir, "sub"), { recursive: true });
	const listing = readPeek(dir);
	assert.equal(listing.kind, "dir");
	const entries = JSON.parse(listing.body.toString()).entries;
	assert.deepEqual(entries.map((e) => e.name), ["sub", "core.bin", "note.txt", "shot.png"]);
	assert.equal(entries[0].dir, true);
	assert.equal(entries.find((e) => e.name === "note.txt").size, 12);

	// a phone must not be handed a whole log file
	writeFileSync(join(dir, "big.log"), "x".repeat(MAX_TEXT_BYTES + 5000));
	const big = readPeek("big.log", dir);
	assert.equal(big.body.length, MAX_TEXT_BYTES);
	assert.equal(big.truncated, true);
	assert.equal(big.bytes, MAX_TEXT_BYTES + 5000);
});

// --- dictation vocabulary ---------------------------------------------------
// The whole value of dictation mode is that the prompt biases the recogniser, so what goes
// into the prompt has to be the jargon actually on screen — not the English around it.

test("buildVocabulary primes on-screen jargon and drops prose", () => {
	const pane = `
		$ npm run build && systemctl --user restart pi-super
		error: the file was not found, and that is all we can say about it
		src/server/dictation.ts:12:5 - error TS2554
	`;
	const vocab = buildVocabulary(pane, ["grand-endeavors", "pi-super docs"]);
	const words = vocab.split(", ");

	for (const core of ["pi-super", "tmux", "systemd", "rebase"]) {
		assert.ok(words.includes(core), `core vocabulary must survive: ${core}`);
	}
	assert.ok(words.includes("grand-endeavors"), "window names are the user's own words");
	assert.ok(words.includes("systemctl"), "commands on screen are exactly what gets misheard");
	assert.ok(!words.includes("the") && !words.includes("that"), "prose is noise here");
	assert.equal(new Set(words.map((w) => w.toLowerCase())).size, words.length, "no duplicates");
	// the hint rides in every session's instructions: it must stay small
	assert.ok(vocab.length <= 500, `vocabulary too long: ${vocab.length}`);
});

test("dictationInstructions carries the prompt plus the vocabulary", () => {
	const metaDir = new URL("../src/meta", import.meta.url).pathname;
	const instructions = dictationInstructions(metaDir, "pi-super, tmux");
	assert.match(instructions, /NEVER speak/, "the prompt file is what makes it a microphone");
	assert.match(instructions, /pi-super, tmux/);

	// a missing prompt file must still produce a usable microphone, not an empty prompt
	const fallback = dictationInstructions("/nonexistent", "");
	assert.match(fallback, /[Nn]ever speak/);
});

test("rotation keeps what is still owed, and a dead log says so", async () => {
	const { PromptLog } = await import("../dist/server/prompts.js");
	const dir = tempDir("pi-super-prompts-");
	const log = new PromptLog(dir);
	const owed = log.record("the batch of feedback", "voice");
	// push the log past the 4 MiB rotation threshold with answered traffic
	for (let i = 0; i < 160; i++) log.answered([`filler-${i}-${"x".repeat(30_000)}`]);
	assert.ok(existsSync(join(dir, "prompts.jsonl.1")), "the log rotated");
	assert.deepEqual(
		log.unanswered().map((p) => p.id),
		[owed],
	);
	// a second rotation must not drop it with the byte window it was first written in
	for (let i = 0; i < 160; i++) log.answered([`filler2-${i}-${"x".repeat(30_000)}`]);
	assert.deepEqual(
		new PromptLog(dir).unanswered().map((p) => p.id),
		[owed],
		"a prompt nobody answered survives being rotated out twice",
	);

	assert.equal(log.broken, undefined);
	const dead = new PromptLog(dir);
	rmSync(dir, { recursive: true, force: true });
	writeFileSync(dir, ""); // the state dir is now a file: every write must fail
	dead.record("into the void", "chat");
	assert.ok(dead.broken, "a log that cannot be written must admit it, not pretend");
});

// --- window list grouping (mirrors ~/bin/tmux-switch) ------------------------

test("prettyPath shortens project and home paths", () => {
	assert.equal(prettyPath("/h/projects/hai/pi-super", "/h"), "hai/pi-super");
	assert.equal(prettyPath("/h/src/linux", "/h"), "src/linux");
	assert.equal(prettyPath("/h", "/h"), "~");
	assert.equal(prettyPath("/h/notes", "/h"), "~/notes");
	assert.equal(prettyPath("/hx/notes", "/h"), "/hx/notes");
	assert.equal(prettyPath("/etc", "/h"), "/etc");
});

test("foldWorktree files side-agent worktrees under their repo", () => {
	assert.deepEqual(foldWorktree("/h/projects/pi-super-agent-worktree-3", "/h"), {
		root: "/h/projects/pi-super",
		label: "pi-super",
		worktree: 3,
	});
	assert.deepEqual(foldWorktree("/h/projects/pi-super", "/h"), { root: "/h/projects/pi-super", label: "pi-super" });
});

test("projectOf falls back to the path outside git and for a vanished dir", async () => {
	const dir = tempDir("pi-super-proj-");
	try {
		assert.equal((await projectOf(dir)).root, dir);
		assert.equal((await projectOf(join(dir, "gone-agent-worktree-2"))).root, join(dir, "gone"));
	} finally {
		rmSync(dir, { recursive: true });
	}
});

// --- direct mode: a pi's session file as a chat ------------------------------

const msg = (id, parentId, message) => JSON.stringify({ type: "message", id, parentId, message });
const header = (cwd) => JSON.stringify({ type: "session", version: 3, id: "s", cwd });

test("SessionView shows the active branch only, with tool results folded into their calls", () => {
	const text = [
		header("/p"),
		msg("a", null, { role: "user", content: "first question" }),
		msg("b", "a", { role: "assistant", content: [{ type: "text", text: "abandoned answer" }], stopReason: "stop" }),
		// the user went back in /tree and asked again from the root
		msg("c", null, { role: "user", content: [{ type: "text", text: "second question" }, { type: "image" }] }),
		msg("d", "c", { role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "looking" }, { type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }], stopReason: "toolUse" }),
		msg("e", "d", { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "a.txt" }], isError: false }),
	].join("\n");
	const view = SessionView.fromText(text);
	assert.deepEqual(
		view.items.map((i) => [i.kind, i.text ?? i.name, i.result]),
		[
			["user", "second question\n🖼", undefined],
			["assistant", "looking", undefined],
			["tool", "bash", "a.txt"],
		],
	);
	assert.equal(view.busy, true, "a tool result means pi owes the next step");
	assert.equal(view.leaf, "e");
});

test("SessionView live entries: the turn's answer is final, narration between tools a status", () => {
	const view = SessionView.fromText([header("/p"), msg("a", null, { role: "user", content: "go" })].join("\n"));
	const out = { items: [], speak: [] };
	assert.ok(view.append(JSON.parse(msg("b", "a", { role: "assistant", content: [{ type: "text", text: "checking the build" }, { type: "toolCall", id: "t", name: "bash", arguments: {} }], stopReason: "toolUse" })), out));
	assert.ok(view.append(JSON.parse(msg("c", "b", { role: "toolResult", toolCallId: "t", content: "ok" })), out));
	assert.ok(view.append(JSON.parse(msg("d", "c", { role: "assistant", content: [{ type: "text", text: "All green." }], stopReason: "stop" })), out));
	assert.deepEqual(out.speak, [
		{ kind: "status", message: "checking the build" },
		{ kind: "final", message: "All green." },
	]);
	// the tool item is reported twice: when called and when its result came back
	assert.deepEqual(out.items.map((i) => i.kind), ["assistant", "tool", "tool", "assistant"]);
	assert.equal(view.busy, false);
	assert.equal(view.append(JSON.parse(msg("x", "b", { role: "user", content: "elsewhere" })), out), false, "not at the leaf: rebuild");
	const err = { items: [], speak: [] };
	view.append(JSON.parse(msg("e", "d", { role: "assistant", content: [], stopReason: "error", errorMessage: '400 {"error":{"message":"overloaded"}}' })), err);
	assert.deepEqual(err.speak, [{ kind: "final", message: "The agent's model call failed: overloaded" }]);
});

test("sessionDirFor follows pi's precedence: env, project setting, global setting, per-cwd default", () => {
	const home = tempDir("pi-super-home-");
	const cwd = join(home, "proj");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	assert.equal(sessionDirFor(cwd, {}, home), join(home, ".pi", "agent", "sessions", `--${cwd.slice(1).replaceAll("/", "-")}--`));
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ sessionDir: "~/global-sessions" }));
	assert.equal(sessionDirFor(cwd, {}, home), join(home, "global-sessions"));
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ sessionDir: "local" }));
	assert.equal(sessionDirFor(cwd, {}, home), join(cwd, "local"), "relative to the cwd");
	assert.equal(sessionDirFor(cwd, { PI_CODING_AGENT_SESSION_DIR: "/x/y" }, home), "/x/y");
});

test("screenScore counts screen lines that a session accounts for, even from the tail of a long reply", () => {
	const long = `${"Intro paragraph that has long scrolled off the top. ".repeat(20)}\nThe **fix** is in \`term.ts\`: we now clamp the cursor row.`;
	const tail = msg("a", null, { role: "assistant", content: [{ type: "text", text: long }] });
	const screen = "  The fix is in term.ts: we now clamp the cursor row.\n────────────\n  ~/projects/x • status line";
	assert.equal(screenScore(tail, screenLines(screen)), 1);
	assert.equal(screenScore(msg("b", null, { role: "user", content: "unrelated" }), screenLines(screen)), 0);
});

test("SessionLocator: the screen picks among a cwd's sessions, and the pick sticks", async () => {
	const dir = tempDir("pi-super-sessions-");
	const write = (name, cwd, text, mtime) => {
		const file = join(dir, name);
		writeFileSync(file, `${header(cwd)}\n${msg("a", null, { role: "assistant", content: [{ type: "text", text }] })}\n`);
		utimesSync(file, mtime / 1000, mtime / 1000);
		return file;
	};
	const now = Date.now();
	const mine = write("1.jsonl", "/p", "the answer that is on this very screen", now - 60_000);
	write("2.jsonl", "/p", "a subagent wrote this somewhere else", now - 1000);
	write("3.jsonl", "/other", "the answer that is on this very screen", now);
	let screen = "the answer that is on this very screen";
	const locator = new SessionLocator();
	assert.equal(await locator.locate(dir, "/p", now - 3_600_000, async () => screen), mine);
	// a fresher file that matches nothing does not take over
	write("4.jsonl", "/p", "another subagent", Date.now() + 5000);
	assert.equal(await locator.locate(dir, "/p", now - 3_600_000, async () => screen), mine);
	// a /new in that pi: the screen now shows the new conversation
	const fresh = write("5.jsonl", "/p", "brand new conversation about something", Date.now() + 10_000);
	screen = "brand new conversation about something";
	assert.equal(await locator.locate(dir, "/p", now - 3_600_000, async () => screen), fresh);
	// /resume of an old session writes nothing; only the screen says so
	const lines = ["the resumed session's first long line here", "and its second long line right below it", "plus a third long line to be sure of it"];
	const old = write("0.jsonl", "/p", lines.join("\n"), now - 86_400_000);
	screen = lines.join("\n");
	assert.equal(await locator.locate(dir, "/p", now - 3_600_000, async () => screen), old);
	assert.equal(await new SessionLocator().locate(dir, "/nowhere", 0, async () => ""), undefined);
	// A resumed old session, idle since this pi started, while some other pi wrote a fresher
	// file in the same cwd: the one fresh file is not the answer just for being the only one.
	const dir2 = tempDir("pi-super-sessions-");
	const put = (name, text, mtime) => {
		const file = join(dir2, name);
		writeFileSync(file, `${header("/q")}\n${msg("a", null, { role: "assistant", content: [{ type: "text", text }] })}\n`);
		utimesSync(file, mtime / 1000, mtime / 1000);
		return file;
	};
	const resumed = put("old.jsonl", "what this pi resumed and still shows on screen", now - 86_400_000);
	put("new.jsonl", "what another pi in this directory wrote", now);
	assert.equal(await new SessionLocator().locate(dir2, "/q", now - 60_000, async () => "what this pi resumed and still shows on screen"), resumed);
});

test("directVoiceInstructions names the project and carries the conversation's tail", () => {
	const metaDir = new URL("../src/meta", import.meta.url).pathname;
	const text = directVoiceInstructions(metaDir, "trapla", [
		{ role: "user", text: "why is the drag broken?" },
		{ role: "assistant", text: "Because the hit test uses stale bounds." },
	]);
	assert.match(text, /\*\*trapla\*\* project/);
	assert.doesNotMatch(text, /\{\{project\}\}/);
	assert.match(text, /User: why is the drag broken\?\n\nAgent: Because the hit test/);
	assert.doesNotMatch(directVoiceInstructions(metaDir, "x", []), /Where the conversation is/);
});

// --- compression ------------------------------------------------------------

test("negotiate prefers brotli, honours q=0, falls back to identity", () => {
	assert.equal(negotiate("gzip, deflate, br, zstd"), "br");
	assert.equal(negotiate("gzip, br;q=0"), "gzip");
	assert.equal(negotiate(["deflate", "gzip;q=0.5"]), "gzip");
	assert.equal(negotiate("deflate"), "identity");
	assert.equal(negotiate(undefined), "identity");
});

test("compressedFile round-trips, follows a rebuild, leaves tiny files alone", async () => {
	const dir = tempDir("pi-super-compress-");
	const file = join(dir, "index-abc.js");
	const v1 = "const x = 1;\n".repeat(500);
	writeFileSync(file, v1);
	const br = await compressedFile(file, "br");
	assert.equal(br.encoding, "br");
	assert.ok(br.body.length < v1.length / 4);
	assert.equal(brotliDecompressSync(br.body).toString(), v1);
	assert.equal(gunzipSync((await compressedFile(file, "gzip")).body).toString(), v1);
	// a rebuild rewrites the file: the cached copy must not outlive it
	const v2 = "const y = 2;\n".repeat(500);
	writeFileSync(file, v2);
	utimesSync(file, new Date(), new Date(Date.now() + 5000));
	assert.equal(brotliDecompressSync((await compressedFile(file, "br")).body).toString(), v2);
	writeFileSync(join(dir, "m.json"), "{}");
	assert.deepEqual(await compressedFile(join(dir, "m.json"), "br"), { body: Buffer.from("{}"), encoding: "identity" });
});

// --- Even glasses (Custom Agent) ------------------------------------------

test("glasses: answers follow the real agent's turns — quick, slow, steered, failed, reset", async () => {
	const dir = tempDir("pi-super-glasses-bridge-");
	const fakePi = join(dir, "fake-pi.mjs");
	// one growing assistant item per turn, settled before its last patch: the real shape
	writeFileSync(
		fakePi,
		`process.stdin.setEncoding("utf8");
let buf = "";
let busy = false;
const say = (ev) => process.stdout.write(JSON.stringify(ev) + "\\n");
const text = (delta) => say({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
process.stdin.on("data", (chunk) => {
	buf += chunk;
	let i;
	while ((i = buf.indexOf("\\n")) >= 0) {
		const cmd = JSON.parse(buf.slice(0, i));
		buf = buf.slice(i + 1);
		if (cmd.type !== "prompt" || busy) continue; // a steer folds into the turn in flight
		const m = cmd.message;
		say({ type: "agent_start" });
		if (m.includes("slow")) {
			busy = true;
			text("Asked muaddib to run the tests.");
			setTimeout(() => {
				text(" Tests pass: 212 green.");
				say({ type: "agent_settled" });
				busy = false;
			}, 300);
		} else if (m.includes("fail")) {
			say({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "boom" } });
			say({ type: "agent_settled" });
		} else {
			text(m.includes("windows") ? "Twelve windows." : "Nothing else.");
			say({ type: "agent_settled" });
		}
	}
});
setInterval(() => {}, 1000);
`,
	);
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi}\n`, { mode: 0o755 });
	const { MetaAgent } = await import("../dist/server/meta.js");
	const { GlassesBridge } = await import("../dist/server/glasses.js");
	const meta = new MetaAgent({ metaDir: join(import.meta.dirname, "..", "src", "meta"), socketArgs: [], piBin: shim, sessionDir: join(dir, "sessions") });
	const sent = [];
	const send = (m) => (sent.push(m), meta.prompt(m));
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	try {
		const bridge = new GlassesBridge(meta, 150);
		assert.equal(await bridge.ask("how many windows?", send), "Twelve windows.");
		assert.equal(sent[0], "[glasses] how many windows?");

		// a long job: its first line now, the rest with the next ask
		assert.match(await bridge.ask("slow: run the tests", send), /^Asked muaddib to run the tests\. \(Still working/);
		await sleep(400);
		assert.equal(await bridge.ask("anything new?", send), "Earlier: Tests pass: 212 green.\n\nNow: Nothing else.");

		// a second utterance mid-turn takes over the rest of that turn, without repeating it
		const patient = new GlassesBridge(meta, 5000);
		const first = patient.ask("slow: run the tests", send);
		await sleep(50);
		const second = patient.ask("and tell me when done", send);
		assert.equal(await first, "Asked muaddib to run the tests.");
		assert.equal(await second, "Tests pass: 212 green.");

		// a dead turn says why instead of "Done."
		assert.match(await patient.ask("fail please", send), /model call failed: boom/);

		// /new drops what the old conversation still owed the glasses
		assert.match(await bridge.ask("slow: again", send), /Still working/);
		meta.newSession();
		await sleep(400);
		assert.equal(await bridge.ask("anything new?", send), "Nothing else.");
		for (const ev of ["speak", "state", "settled", "exit"]) assert.equal(meta.listenerCount(ev), 0, `${ev} listener leaked`);
	} finally {
		await meta.stop();
	}
});

test("glasses: the Custom Agent door needs its own token and answers in OpenAI shape", async () => {
	const dir = tempDir("pi-super-glasses-");
	const fakePi = join(dir, "fake-pi.mjs");
	writeFileSync(
		fakePi,
		`process.stdin.setEncoding("utf8");
let buf = "";
const say = (ev) => process.stdout.write(JSON.stringify(ev) + "\\n");
process.stdin.on("data", (chunk) => {
	buf += chunk;
	let i;
	while ((i = buf.indexOf("\\n")) >= 0) {
		const cmd = JSON.parse(buf.slice(0, i));
		buf = buf.slice(i + 1);
		if (cmd.type !== "prompt") continue;
		say({ type: "agent_start" });
		say({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "heard: " + cmd.message } });
		say({ type: "agent_settled" });
	}
});
setInterval(() => {}, 1000);
`,
	);
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi}\n`, { mode: 0o755 });
	const { createServer } = await import("../dist/server/server.js");
	const { ensureGlassesToken, removeGlassesToken } = await import("../dist/server/glasses.js");
	const cfg = {
		...parseArgs(["--state-dir", join(dir, "state")]),
		clientDir: dir,
		metaDir: join(import.meta.dirname, "..", "src", "meta"),
		piBin: shim,
	};
	mkdirSync(cfg.stateDir, { recursive: true });
	const server = createServer(cfg, "x".repeat(43));
	await new Promise((resolve) => server.http.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${server.http.address().port}`;
	const call = (path, token, body) =>
		fetch(base + path, {
			method: body ? "POST" : "GET",
			headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
			body: body && JSON.stringify(body),
		});
	try {
		assert.equal((await call("/v1/models", "x".repeat(43))).status, 404, "closed until --glasses, even to the app token");
		const token = ensureGlassesToken(cfg.stateDir);
		assert.equal((await call("/v1/models", "x".repeat(43))).status, 401, "the app token is not the glasses token");
		assert.equal((await call(`/v1/models?token=${token}`)).status, 401, "a bearer header only");
		assert.equal((await call("/api/state", token)).status, 401, "the glasses token opens nothing else");
		const models = await call("/v1/models", token);
		assert.equal(models.status, 200);
		assert.equal((await models.json()).object, "list");
		const res = await call("/v1/chat/completions", token, {
			model: "openclaw",
			messages: [{ role: "user", content: "what is the muaddib agent doing" }],
		});
		assert.equal(res.status, 200);
		assert.match(res.headers.get("content-type"), /^application\/json/);
		const reply = await res.json();
		assert.equal(reply.choices[0].message.content, "heard: [glasses] what is the muaddib agent doing");
		removeGlassesToken(cfg.stateDir);
		assert.equal((await call("/v1/models", token)).status, 404, "--glasses-off reaches a running server");
	} finally {
		await server.close();
	}
});

test("glasses plugin: its token opens super's chat and the voice dial, and nothing else", async () => {
	const { WebSocket } = await import("ws");
	const dir = tempDir("pi-super-glasses-plugin-");
	const fakePi = join(dir, "fake-pi.mjs");
	writeFileSync(
		fakePi,
		`process.stdin.setEncoding("utf8");
let buf = "";
const say = (ev) => process.stdout.write(JSON.stringify(ev) + "\\n");
process.stdin.on("data", (chunk) => {
	buf += chunk;
	let i;
	while ((i = buf.indexOf("\\n")) >= 0) {
		const cmd = JSON.parse(buf.slice(0, i));
		buf = buf.slice(i + 1);
		if (cmd.type !== "prompt") continue;
		say({ type: "agent_start" });
		say({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "heard: " + cmd.message } });
		say({ type: "agent_settled" });
	}
});
setInterval(() => {}, 1000);
`,
	);
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi}\n`, { mode: 0o755 });
	const { createServer } = await import("../dist/server/server.js");
	const { ensureGlassesToken, removeGlassesToken } = await import("../dist/server/glasses.js");
	// the live setup: passkeys are the gate, so the app token alone opens nothing either
	const cfg = {
		...parseArgs(["--state-dir", join(dir, "state"), "--auth", "passkey"]),
		clientDir: dir,
		metaDir: join(import.meta.dirname, "..", "src", "meta"),
		piBin: shim,
	};
	mkdirSync(cfg.stateDir, { recursive: true });
	const appToken = "x".repeat(43);
	const server = createServer(cfg, appToken);
	await new Promise((resolve) => server.http.listen(0, "127.0.0.1", resolve));
	const port = server.http.address().port;
	const base = `http://127.0.0.1:${port}`;
	const call = (path, token, init = {}) =>
		fetch(base + path, { ...init, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers } });
	/** resolves with the open socket, or with the HTTP status the upgrade was refused with */
	const dial = (path, protocols, opts = {}) =>
		new Promise((resolve) => {
			const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols, opts);
			ws.once("open", () => resolve(ws));
			ws.once("unexpected-response", (_req, res) => resolve(res.statusCode));
			ws.once("error", () => resolve("error"));
		});
	const glassesWs = (token) => dial("/ws/glasses", ["pi-super-glasses", `bearer.${token}`]);
	try {
		assert.equal((await call("/api/glasses/voice/config", appToken)).status, 404, "closed until --glasses");
		assert.equal(await glassesWs(appToken), 404);
		const token = ensureGlassesToken(cfg.stateDir);

		// CORS: the Even WebView is another origin, and Authorization makes every call preflight
		const pre = await fetch(`${base}/api/glasses/voice/offer`, {
			method: "OPTIONS",
			headers: { origin: "https://even.example", "access-control-request-headers": "authorization,content-type" },
		});
		assert.equal(pre.status, 204);
		assert.equal(pre.headers.get("access-control-allow-origin"), "*");
		assert.match(pre.headers.get("access-control-allow-headers"), /Authorization/);
		assert.equal((await call("/api/glasses/voice/config", appToken)).status, 401, "the app token is not the glasses token");
		const cfgRes = await call("/api/glasses/voice/config", token);
		assert.equal(cfgRes.status, 200);
		assert.equal(cfgRes.headers.get("access-control-allow-origin"), "*");
		assert.equal((await cfgRes.json()).meta, true);
		for (const q of ["?target=%251", "?mode=dictation"]) {
			const res = await call(`/api/glasses/voice/offer${q}`, token, { method: "POST", body: "v=0" });
			assert.equal(res.status, 403, `${q}: direct mode and dictation read the screen`);
		}
		assert.equal((await call("/api/glasses/state", token)).status, 404);

		// everything else stays behind the passkey
		for (const path of ["/api/state", "/api/capture?target=%251", "/api/file?path=/etc/passwd", "/api/voice/config"]) {
			assert.equal((await call(path, token)).status, 401, path);
			assert.equal((await call(`${path}${path.includes("?") ? "&" : "?"}token=${token}`)).status, 401, `${path} ?token=`);
		}
		assert.equal((await call("/api/upload", token, { method: "POST", body: "x" })).status, 401);
		assert.equal(await dial("/ws", ["pi-super-glasses", `bearer.${token}`]), 401, "no terminal");
		assert.equal(await dial(`/ws?token=${token}`), 401, "no terminal via ?token=");
		assert.equal(await dial("/ws/meta", ["pi-super-glasses", `bearer.${token}`]), 401);
		assert.equal(await dial("/ws/meta", undefined, { headers: { authorization: `Bearer ${token}` } }), 401);
		assert.equal(await glassesWs("y".repeat(64)), 401, "a wrong token");
		assert.equal(await dial("/ws/glasses", [`bearer.${token}`]), 401, "the protocol must be named too");
		assert.equal(await dial("/ws/glasses", undefined, { headers: { cookie: `pi_super=${appToken}` } }), 401, "no cookies here");

		// the socket: super's conversation, talk and listen only
		const ws = await glassesWs(token);
		assert.ok(ws instanceof WebSocket, `glasses socket refused: ${ws}`);
		assert.equal(ws.protocol, "pi-super-glasses", "the token is never echoed back");
		const inbox = [];
		const waitFor = (pred, what) =>
			new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 5000);
				const check = () => {
					const hit = inbox.find(pred);
					if (hit) {
						clearTimeout(timer);
						resolve(hit);
					} else setTimeout(check, 20);
				};
				check();
			});
		ws.on("message", (data) => inbox.push(JSON.parse(String(data))));
		await waitFor((m) => m.t === "init", "init");
		for (const t of ["target", "newSession", "start", "stop", "active"]) {
			ws.send(JSON.stringify({ t, window: "%1" }));
			await waitFor((m) => m.t === "error" && m.error.includes(t), `${t} refused`);
		}
		// a prompt addressed to a pi is dropped like any prompt that outlived a switch
		ws.send(JSON.stringify({ t: "prompt", text: "rm -rf", source: "voice", target: "%1" }));
		ws.send(JSON.stringify({ t: "prompt", text: "what is muaddib doing", source: "voice", target: null }));
		const reply = await waitFor((m) => m.t === "item" && m.item.kind === "assistant" && m.item.text.includes("muaddib"), "the reply");
		assert.equal(reply.item.text, "heard: what is muaddib doing");
		assert.ok(!inbox.some((m) => m.t === "item" && String(m.item.text).includes("rm -rf") && m.item.kind !== "system"));
		ws.close();

		removeGlassesToken(cfg.stateDir);
		assert.equal(await glassesWs(token), 404, "--glasses-off reaches a running server");
		assert.equal((await call("/api/glasses/voice/config", token)).status, 404);
	} finally {
		await server.close();
	}
});

// --- Even Dashboard widget -------------------------------------------------

test("widget: working and done agents by name, idle ones only counted, every container in budget", async () => {
	const { summarize, widgetData, roughMeasure, loadMeasure } = await import("../dist/server/widget.js");
	const now = 1_800_000_000;
	const win = (over) => ({ name: "pi", paneCmd: "pi", paneCwd: "/home/u/proj", paneTitle: "", agentState: "", agentSince: 0, ...over });
	const windows = [
		win({ paneTitle: "π - Tests green, PR open - muaddib", agentState: "done", agentSince: now - 600 }),
		win({ name: "agent-fix-auth", paneCmd: "bash", paneTitle: "π - repo-agent-worktree-0001", agentState: "working", agentSince: now - 120 }),
		win({ paneTitle: "π - Asked which API key to use - money", agentState: "done", agentSince: now - 30 }),
		win({ name: "notes", paneTitle: "u@host: /home/u/notes", agentState: "working", agentSince: now - 5 }),
		win({ paneTitle: "π - Old news - pasky", agentState: "idle", agentSince: now - 86400 }),
		win({ paneTitle: "π - japan", agentState: "idle" }),
		win({ name: "mutt", paneCmd: "mutt", paneTitle: "u@host: /home/u" }),
	];
	const s = summarize(windows);
	assert.deepEqual(
		s.done.map((a) => [a.name, a.what]),
		[
			["money", "Asked which API key to use"],
			["muaddib", "Tests green, PR open"],
		],
		"newest first; a pi named by its title's dir",
	);
	assert.deepEqual(
		s.working.map((a) => [a.name, a.what]),
		[
			["notes", ""],
			["fix-auth", ""],
		],
		"a side agent by its branch; neither a bare dir title nor a shell title says what",
	);
	assert.equal(s.idle, 2, "idle pis are counted, a window without a pi is not");

	const d = widgetData(s, now);
	assert.deepEqual(Object.keys(d), ["card_top", "card_bottom", "exp_top", "exp_bottom"]);
	// a second line carries on indented when the card has room for it
	const card = `${d.card_top}\n${d.card_bottom}`.replace(/\n {2}/g, " ");
	assert.match(card, /^★ money 30s: Asked which API key to use\n/);
	assert.match(card, /★ muaddib 10m: Tests green, PR open/);
	assert.match(card, /● notes 5s/);
	assert.match(card, /○ 2 idle/);
	assert.doesNotMatch(card, /pasky|japan|mutt/, "idle windows are not listed");
	assert.match(d.exp_top, /^★ 2 waiting {3}● 2 working {3}○ 2 idle\n/);

	// a crowd with long titles in a multibyte script: the containers' 5 lines and 512 bytes hold,
	// every line fits the view's width, and the done agents still reach the card
	const crowd = [];
	for (let i = 0; i < 30; i++) {
		crowd.push(
			win({
				name: `agent-${"ž".repeat(20)}${i}`,
				paneTitle: `π - ${"Příliš žluťoučký kůň úpěl ďábelské ódy ".repeat(4)} - dir`,
				agentState: i % 3 ? "working" : "done",
				agentSince: now - i * 60,
			}),
		);
	}
	for (const measure of [roughMeasure, await loadMeasure()]) {
		const big = widgetData(summarize(crowd), now, measure);
		for (const [field, text] of Object.entries(big)) {
			assert.ok(Buffer.byteLength(text) <= 512, `${field}: ${Buffer.byteLength(text)} bytes`);
			const lines = text.split("\n");
			assert.ok(lines.length <= 5, `${field}: ${lines.length} lines`);
			const px = field.startsWith("card") ? 336 : 560;
			for (const line of lines) assert.ok(measure(line) <= px, `${field}: "${line}" is ${measure(line)} px`);
		}
		const cardLines = `${big.card_top}\n${big.card_bottom}`.split("\n");
		assert.ok(cardLines.filter((l) => l.startsWith("★")).length >= 2, "done agents keep their place among many working ones");
		assert.match(cardLines.at(-1), /^\+\d+★ \+\d+●$/, "the card says how many did not fit");
		assert.match(big.exp_bottom, /… and \d+ more$/);
	}

	const quiet = widgetData(summarize([win({ agentState: "idle" })]), now);
	assert.equal(quiet.card_top, "Nothing working or waiting.\n○ 1 idle");
});

test("widget endpoint: the glasses token in the POST body, and nothing else, opens it", async () => {
	const dir = tempDir("pi-super-widget-");
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} -e "setInterval(() => {}, 1000)"\n`, { mode: 0o755 });
	const { createServer } = await import("../dist/server/server.js");
	const { ensureGlassesToken, removeGlassesToken } = await import("../dist/server/glasses.js");
	const cfg = {
		...parseArgs(["--state-dir", join(dir, "state"), "--auth", "passkey"]),
		// a tmux server that does not exist: no sessions, and nobody's real windows
		socketArgs: ["-L", `pi-super-widget-test-${process.pid}`],
		clientDir: dir,
		metaDir: join(import.meta.dirname, "..", "src", "meta"),
		piBin: shim,
	};
	mkdirSync(cfg.stateDir, { recursive: true });
	const appToken = "x".repeat(43);
	const server = createServer(cfg, appToken);
	await new Promise((resolve) => server.http.listen(0, "127.0.0.1", resolve));
	const base = `http://127.0.0.1:${server.http.address().port}`;
	const widget = (body, init = {}) =>
		fetch(`${base}/api/glasses/widget`, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
			body: typeof body === "string" ? body : JSON.stringify(body),
			...init,
		});
	try {
		assert.equal((await widget({ token: appToken })).status, 404, "closed until --glasses");
		const token = ensureGlassesToken(cfg.stateDir);
		const res = await widget({ token });
		assert.equal(res.status, 200);
		assert.equal(res.headers.get("cache-control"), "no-store");
		assert.deepEqual(await res.json(), {
			card_top: "Nothing working or waiting.",
			card_bottom: "",
			exp_top: "★ 0 waiting   ● 0 working",
			exp_bottom: "",
		});
		assert.equal((await widget({ token: appToken })).status, 401, "the app token is not the glasses token");
		assert.equal((await widget({})).status, 401);
		assert.equal((await widget("{nope")).status, 400);
		// a body is a token, not an upload: refused, the connection cut short
		const huge = await widget({ token: "z".repeat(5000) }).then((r) => r.status, () => "reset");
		assert.ok(huge === 400 || huge === "reset", String(huge));
		assert.equal((await fetch(`${base}/api/glasses/widget?token=${token}`)).status, 401, "never from the URL");
		assert.equal((await widget({ token }, { method: "PUT" })).status, 401, "only the widget route reads a token from the body");
		assert.equal((await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${token}` } })).status, 401);
		// guessing is throttled like on the rest of the glasses door
		for (let i = 0; i < 10; i++) await widget({ token: "y".repeat(64) });
		assert.equal((await widget({ token })).status, 429);
		removeGlassesToken(cfg.stateDir);
		assert.equal((await widget({ token })).status, 404, "--glasses-off reaches a running server");
	} finally {
		await server.close();
	}
});

test("replies to the restart nudge are marked internal, live and rehydrated; the user's are not", async () => {
	const dir = tempDir("pi-super-nudge-");
	const sessions = join(dir, "sessions");
	mkdirSync(sessions, { recursive: true });
	const nudge = "[pi-super] The pi-super server restarted and resumed your session. If you had unfinished business";
	const msg = (role, text) => JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text }] } });
	writeFileSync(
		join(sessions, "s.jsonl"),
		[JSON.stringify({ type: "session" }), msg("user", "how are things"), msg("assistant", "Fine."), msg("user", nudge), msg("assistant", "All quiet.")].join("\n") + "\n",
	);
	const fakePi = join(dir, "fake-pi.mjs");
	writeFileSync(
		fakePi,
		`process.stdin.setEncoding("utf8");
let buf = "";
const say = (ev) => process.stdout.write(JSON.stringify(ev) + "\\n");
process.stdin.on("data", (chunk) => {
	buf += chunk;
	let i;
	while ((i = buf.indexOf("\\n")) >= 0) {
		const cmd = JSON.parse(buf.slice(0, i));
		buf = buf.slice(i + 1);
		if (cmd.type !== "prompt") continue;
		say({ type: "agent_start" });
		say({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: cmd.message.startsWith("[pi-super]") ? "Nothing pending." : "Twelve." } });
		say({ type: "agent_settled" });
	}
});
setInterval(() => {}, 1000);
`,
	);
	const shim = join(dir, "pi");
	writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${fakePi}\n`, { mode: 0o755 });
	const { MetaAgent } = await import("../dist/server/meta.js");
	const meta = new MetaAgent({ metaDir: join(import.meta.dirname, "..", "src", "meta"), socketArgs: [], piBin: shim, sessionDir: sessions });
	const settled = () => new Promise((resolve) => meta.once("settled", resolve));
	try {
		let done = settled();
		meta.start(); // resumes s.jsonl and nudges
		await done;
		done = settled();
		meta.prompt("how many windows?");
		await done;
		const replies = meta.transcript.filter((i) => i.kind === "assistant").map((i) => [i.text, i.internal === true]);
		assert.deepEqual(replies, [
			["Fine.", false],
			["All quiet.", true],
			["Nothing pending.", true],
			["Twelve.", false],
		]);
	} finally {
		await meta.stop();
	}
});
