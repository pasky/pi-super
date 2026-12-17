/**
 * The Even Hub plugin's (glasses/) pure parts: the glasses-mic PCM → MediaStream bridge and
 * the display composer. The real mic cannot be had without the hardware, so what feeds the
 * call is checked here against a fake AudioContext that records what was scheduled.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { GlassesMic, PCM_RATE, PcmClock, s16leToFloat32 } from "../glasses/src/pcm.ts";
import { charBudget, Hud } from "../glasses/src/hud.ts";

const s16 = (...values) => {
	const buf = new Uint8Array(values.length * 2);
	const view = new DataView(buf.buffer);
	values.forEach((v, i) => view.setInt16(i * 2, v, true));
	return buf;
};

test("s16le PCM decodes little-endian, in [-1, 1), from any offset", () => {
	assert.deepEqual([...s16leToFloat32(s16(0, 16384, -32768, 32767))], [0, 0.5, -1, 32767 / 32768]);
	// a view into a larger buffer (as a bridge decoder may hand out), plus an odd byte
	const big = new Uint8Array(9);
	big.set(s16(-16384, 8192), 3);
	assert.deepEqual([...s16leToFloat32(big.subarray(3, 8))], [-0.5, 0.25]);
	assert.equal(s16leToFloat32(new Uint8Array(1)).length, 0);
});

test("chunks play back to back behind a small lead; a dry queue restarts, a flood is dropped", () => {
	const clock = new PcmClock(0.12, 0.6);
	const d = 0.05;
	// steady 20/s with jitter: contiguous, latency stays at the lead
	const starts = [];
	for (let i = 0; i < 40; i++) starts.push(clock.schedule(1 + i * d + (i % 3) * 0.02, d));
	for (let i = 1; i < starts.length; i++) assert.ok(Math.abs(starts[i] - starts[i - 1] - d) < 1e-9, `gap at ${i}`);
	assert.ok(Math.abs(starts[0] - 1.12) < 1e-9);
	// the stream stalls for 2 s: the next chunk starts a lead after it arrives, not in the past
	const late = clock.schedule(5, d);
	assert.ok(Math.abs(late - 5.12) < 1e-9);
	// 30 chunks arrive at once (JS was frozen): what is more than maxLead ahead is dropped
	const burst = Array.from({ length: 30 }, () => clock.schedule(6, d));
	const kept = burst.filter((s) => s !== null);
	assert.ok(kept.length >= 9 && kept.length <= 11, `kept ${kept.length}`);
	assert.ok(Math.max(...kept) <= 6 + 0.6);
});

/** what a Web Audio graph would have played into the call */
function fakeContext() {
	const played = [];
	const ctx = {
		currentTime: 10,
		state: "running",
		resumed: 0,
		async resume() {
			ctx.resumed++;
		},
		closed: false,
		async close() {
			ctx.closed = true;
		},
		createMediaStreamDestination() {
			const track = { readyState: "live", stop() { track.readyState = "ended"; } };
			return { stream: { getAudioTracks: () => [track], getTracks: () => [track] }, disconnect() {} };
		},
		createBuffer(channels, length, rate) {
			assert.equal(channels, 1);
			return { length, rate, data: null, copyToChannel(d, ch) { assert.equal(ch, 0); this.data = Float32Array.from(d); } };
		},
		createBufferSource() {
			const src = { buffer: null, dest: null, connect(d) { src.dest = d; }, start(at) { played.push({ at, buffer: src.buffer, dest: src.dest }); } };
			return src;
		},
	};
	return { ctx, played };
}

test("glasses PCM is played into the call's stream at 16 kHz, only while a call holds it", () => {
	const { ctx, played } = fakeContext();
	const mic = new GlassesMic(() => ctx);
	const chunk = s16(...Array.from({ length: 800 }, (_, i) => (i % 2 ? 1000 : -1000)));
	mic.push(chunk);
	assert.equal(played.length, 0, "no call, nothing scheduled (but counted, for the watchdog)");
	assert.equal(mic.frames, 1);

	const stream = mic.open();
	mic.push(chunk, "self");
	mic.push(chunk, "self");
	assert.equal(played.length, 2);
	assert.equal(played[0].buffer.rate, PCM_RATE);
	assert.equal(played[0].buffer.length, 800);
	assert.ok(Math.abs(played[0].buffer.data[1] - 1000 / 32768) < 1e-9);
	assert.ok(Math.abs(played[1].at - played[0].at - 800 / PCM_RATE) < 1e-9, "back to back");
	assert.ok(played[0].at >= ctx.currentTime, "never in the past");

	// the Even app's speaker classification can silence the phone's loudspeaker
	mic.selfOnly = true;
	mic.push(chunk, "other");
	assert.ok(played[2].buffer.data.every((x) => x === 0));
	mic.push(chunk, "self");
	assert.ok(played[3].buffer.data.some((x) => x !== 0));
	assert.deepEqual(mic.roles, { self: 3, other: 1, unknown: 1 });

	// the call hung up: its tracks stop, and so does the feeding
	for (const t of stream.getTracks()) t.stop();
	mic.push(chunk);
	assert.equal(played.length, 4);
	// a redial gets a fresh stream, fed again
	const again = mic.open();
	assert.notEqual(again, stream);
	mic.push(chunk);
	assert.equal(played.length, 5);
	assert.equal(played[4].dest.stream, again);
	mic.close();
	mic.push(chunk);
	assert.equal(played.length, 5);
});

test("a suspended context is resumed rather than silently starving the call", () => {
	const { ctx } = fakeContext();
	const mic = new GlassesMic(() => ctx);
	mic.open();
	const before = ctx.resumed;
	ctx.state = "suspended";
	mic.push(s16(1, 2));
	assert.equal(ctx.resumed, before + 1);
});

test("the glasses show the status and the newest of the conversation that fits", () => {
	const hud = new Hud(charBudget(120));
	hud.status = "● LIVE";
	hud.upsert({ key: "v1", tag: "you: ", text: "what is muaddib doing" });
	hud.upsert({ key: "m5", tag: "super: ", text: "Asked" });
	// a streaming reply grows in place
	hud.upsert({ key: "m5", tag: "super: ", text: "Asked muaddib to\nrun the tests." });
	assert.equal(hud.render(), "● LIVE\nyou: what is muaddib doing\nsuper: Asked muaddib to run the tests.");
	hud.upsert({ key: "m6", tag: "> ", text: "Tests pass: 212 green, and the build is clean on all three targets." });
	const out = hud.render();
	assert.ok(out.length <= 120);
	assert.ok(out.startsWith("● LIVE\n"));
	assert.ok(out.endsWith("> Tests pass: 212 green, and the build is clean on all three targets."));
	assert.ok(!out.includes("muaddib doing"), "the oldest goes first");
	// one entry longer than the screen: its end, which is the news while it streams
	hud.upsert({ key: "m7", tag: "super: ", text: `${"blah ".repeat(60)}the end.` });
	const long = hud.render();
	assert.ok(long.length <= 120, long);
	assert.match(long, /^● LIVE\n….*the end\.$/);
	// an emptied entry disappears
	hud.upsert({ key: "m7", tag: "super: ", text: "" });
	assert.ok(hud.render().endsWith("all three targets."));
});

test("which conversation items reach the glasses", () => {
	assert.deepEqual(Hud.fromItem({ kind: "assistant", id: 3, text: "hi" }), { key: "m3", tag: "super: ", text: "hi", role: "reply" });
	assert.equal(Hud.fromItem({ kind: "speak", id: 4, text: "on it", speech: "ack" }).tag, "> ");
	assert.equal(Hud.fromItem({ kind: "speak", id: 4, text: "still going", speech: "status" }).tag, "~ ");
	assert.equal(Hud.fromItem({ kind: "user", id: 5, text: "x" }), undefined, "the call's caption already showed it");
	assert.equal(Hud.fromItem({ kind: "tool", id: 6, name: "bash" }), undefined);
	assert.equal(Hud.fromItem({ kind: "system", id: 7, text: "meta agent started" }), undefined);
});

test("super's written reply replaces its closing words of the same turn, not progress or older turns", () => {
	const hud = new Hud(charBudget(1000));
	const item = (kind, id, text, speech) => Hud.fromItem({ kind, id, text, speech });
	hud.upsert({ key: "v1", tag: "you: ", text: "first", role: "caption" });
	hud.upsert(item("speak", 1, "one, spoken", "final"));
	hud.upsert({ key: "v2", tag: "you: ", text: "second", role: "caption" });
	hud.upsert(item("speak", 2, "asked muaddib", "ack"));
	hud.upsert(item("speak", 3, "two, spoken", "final"));
	hud.upsert(item("assistant", 4, "Two, written."));
	assert.equal(hud.render(), "you: first\n> one, spoken\nyou: second\n> asked muaddib\nsuper: Two, written.");
});

test("super's chat socket on the glasses token reconnects and keeps what was said meanwhile", async () => {
	const { WebSocketServer } = await import("ws");
	const { createMetaSocket } = await import("../glasses/src/meta-socket.ts");
	const wss = new WebSocketServer({ port: 0, handleProtocols: (p) => (p.has("pi-super-glasses") ? "pi-super-glasses" : false) });
	await new Promise((r) => wss.once("listening", r));
	const prompts = [];
	const offered = [];
	let sockets = 0;
	wss.on("connection", (ws, req) => {
		sockets++;
		offered.push(req.headers["sec-websocket-protocol"]);
		ws.send(JSON.stringify({ t: "init", transcript: [], state: { running: true, busy: false } }));
		ws.on("message", (d) => {
			const m = JSON.parse(String(d));
			if (m.t === "prompt") prompts.push(m);
		});
	});
	const meta = createMetaSocket(`http://127.0.0.1:${wss.address().port}`, "t0k3n");
	const ups = [];
	meta.onConnection = (up) => ups.push(up);
	const until = async (pred) => {
		for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 25));
		assert.ok(pred());
	};
	try {
		await until(() => meta.connected);
		assert.equal(offered[0], "pi-super-glasses, bearer.t0k3n");
		meta.send("hello", "voice");
		await until(() => prompts.length === 1);
		assert.deepEqual(prompts[0], { t: "prompt", text: "hello", source: "voice", target: null });
		// the server goes away; what is said meanwhile waits for the next socket
		for (const ws of wss.clients) ws.terminate();
		await until(() => !meta.connected);
		meta.send("while down", "voice");
		await until(() => sockets === 2 && prompts.length === 2);
		assert.equal(prompts[1].text, "while down");
		assert.deepEqual(ups, [true, false, true]);
	} finally {
		meta.close();
		wss.close();
	}
});

test("the HUD scrolls back through earlier messages and pages through a long one", () => {
	const hud = new Hud(charBudget(120));
	hud.status = "● LIVE";
	for (let i = 1; i <= 8; i++) hud.upsert({ key: `v${i}`, tag: "you: ", text: `question number ${i}`, role: "caption" });
	hud.upsert({ key: "m1", tag: "super: ", text: `${"long answer words ".repeat(20)}the end.`, role: "reply" });
	const live = hud.render();
	assert.ok(live.startsWith("● LIVE") && live.endsWith("the end."), live);
	// back to the beginning of the long answer, then to earlier questions
	const seen = [live];
	while (hud.scroll("back")) seen.push(hud.render());
	assert.ok(seen.length >= 3, `${seen.length} screens`);
	assert.match(seen.at(-1), /question number 1\b/);
	assert.ok(seen.at(-1).startsWith("↑ earlier"), "scrolled back, the head says how to get back");
	for (const s of seen) assert.ok(s.length <= 120, s);
	assert.ok(seen.some((s) => s.includes("super: long answer")), "the long answer's first page is reachable");
	// new text arriving below does not move the view
	const before = hud.render();
	hud.upsert({ key: "v9", tag: "you: ", text: "question number 9", role: "caption" });
	assert.equal(hud.render(), before);
	while (hud.scroll("forward"));
	assert.ok(hud.render().endsWith("question number 9"));
	assert.equal(hud.scrolledBack, false);
});

test("with a track generator the uplink needs no audio clock, and every dial starts fresh", () => {
	const made = [];
	const makeGenerator = () => {
		const g = { track: { kind: "audio", stopped: false }, writes: [], closed: false };
		made.push(g);
		return { track: g.track, write: (samples, ts) => g.writes.push({ samples, ts }), close: () => (g.closed = true) };
	};
	globalThis.MediaStream ??= class { constructor(tracks) { this.tracks = tracks; } getTracks() { return this.tracks; } getAudioTracks() { return this.tracks; } };
	const mic = new GlassesMic(() => assert.fail("no AudioContext on the generator path"), makeGenerator);
	const chunk = s16(...Array.from({ length: 800 }, (_, i) => (i % 2 ? 1000 : -1000)));
	mic.open();
	assert.equal(mic.mode, "generator");
	mic.push(chunk, "self");
	mic.push(chunk, "self");
	const [g] = made;
	assert.equal(g.writes.length, 2);
	assert.equal(g.writes[0].samples[1], 1000);
	assert.equal(g.writes[1].ts - g.writes[0].ts, 50_000, "timestamps advance by the audio written");
	mic.selfOnly = true;
	mic.push(chunk, "other");
	assert.ok(g.writes[2].samples.every((x) => x === 0));
	// a redial closes the old track and starts over
	mic.open();
	assert.ok(g.closed);
	assert.equal(made.length, 2);
	mic.push(chunk, "self");
	assert.equal(made[1].writes[0].ts, 0);
	mic.close();
	assert.ok(made[1].closed);
	assert.equal(mic.mode, "none");
});

test("a redial never reuses the previous dial's (possibly stalled) context", () => {
	const contexts = [];
	const mic = new GlassesMic(() => {
		const { ctx } = fakeContext();
		contexts.push(ctx);
		return ctx;
	}, () => undefined);
	mic.open();
	mic.open();
	assert.equal(contexts.length, 2);
	assert.ok(contexts[0].closed, "the old one is closed");
});
