#!/usr/bin/env node
/**
 * Receiver for the G2 lock test plugin (README.md). Writes each plugin run to
 * /tmp/g2-locktest/<run>/{events.jsonl,audio.wav} and prints a live line per event worth
 * seeing. `node receiver.mjs --report [<run dir>]` summarises a run (default: the latest).
 *
 *   node contrib/g2-locktest/receiver.mjs            # listen on 127.0.0.1:8731
 *   tailscale serve --bg --https=8443 http://127.0.0.1:8731
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer } from "ws";

const ROOT = "/tmp/g2-locktest";
const PORT = Number(process.env.PORT ?? 8731);
const RATE = 16000;
const GAP_MS = 1500;

const hhmmss = (t) => new Date(t).toLocaleTimeString("en-GB");

if (process.argv[2] === "--report") {
	report(process.argv[3]);
	process.exit(0);
}

function wavHeader(dataBytes) {
	const h = Buffer.alloc(44);
	h.write("RIFF", 0);
	h.writeUInt32LE(36 + dataBytes, 4);
	h.write("WAVEfmt ", 8);
	h.writeUInt32LE(16, 16);
	h.writeUInt16LE(1, 20);
	h.writeUInt16LE(1, 22);
	h.writeUInt32LE(RATE, 24);
	h.writeUInt32LE(RATE * 2, 28);
	h.writeUInt16LE(2, 32);
	h.writeUInt16LE(16, 34);
	h.write("data", 36);
	h.writeUInt32LE(dataBytes, 40);
	return h;
}

/** One plugin run, across however many socket connections it takes. */
const runs = new Map();
function runFor(id) {
	let r = runs.get(id);
	if (r) return r;
	const dir = join(ROOT, id.replace(/[^\w-]/g, "_"));
	mkdirSync(dir, { recursive: true });
	const wav = join(dir, "audio.wav");
	const existing = existsSync(wav) ? statSync(wav).size - 44 : 0;
	const fd = openSync(wav, existing > 0 ? "r+" : "w");
	if (existing <= 0) writeSync(fd, wavHeader(0), 0, 44, 0);
	r = { dir, fd, audioBytes: Math.max(0, existing), lastAudioAt: 0 };
	runs.set(id, r);
	return r;
}
function event(r, ev) {
	appendFileSync(join(r.dir, "events.jsonl"), `${JSON.stringify({ rx: Date.now(), ...ev })}\n`);
}

const http = createServer((req, res) => {
	res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" });
	res.end("g2-locktest receiver\n");
});
const wss = new WebSocketServer({ server: http, path: "/g2test" });
wss.on("connection", (ws, req) => {
	let r;
	const peer = req.headers["x-forwarded-for"] ?? req.socket.remoteAddress;
	console.log(`${hhmmss(Date.now())} connect from ${peer}`);
	ws.on("message", (data, isBinary) => {
		const now = Date.now();
		if (!isBinary) {
			let msg;
			try {
				msg = JSON.parse(String(data));
			} catch {
				return;
			}
			r ??= runFor(msg.run);
			event(r, msg);
			// a heartbeat that arrives long after it was made was queued while the socket was down
			const late = now - msg.t;
			if (msg.type === "hb") {
				if (late > 5000) r.replayed = (r.replayed ?? 0) + 1;
				else if (msg.seq % 30 === 0) console.log(`${hhmmss(now)} alive ${msg.seq}s  mic ${msg.fps}/s  frames ${msg.frames}  restarts ${msg.micRestarts}  reconnects ${msg.reconnects}  vis ${msg.vis}`);
			} else console.log(`${hhmmss(msg.t)} ${msg.type} ${JSON.stringify({ ...msg, run: undefined, t: undefined, type: undefined, ua: undefined, device: undefined })}${late > 5000 ? `  (sent ${Math.round(late / 1000)}s late)` : ""}`);
			if (msg.type === "open" && r.replayed) {
				console.log(`${hhmmss(now)}   ${r.replayed} heartbeats replayed: JS kept running while offline`);
				r.replayed = 0;
			}
			return;
		}
		if (!r) return;
		if (r.lastAudioAt && now - r.lastAudioAt > GAP_MS) {
			console.log(`${hhmmss(now)} AUDIO GAP ${((now - r.lastAudioAt) / 1000).toFixed(1)}s (since ${hhmmss(r.lastAudioAt)})`);
			event(r, { type: "audio-gap", from: r.lastAudioAt, to: now });
		}
		r.lastAudioAt = now;
		const buf = Buffer.from(data);
		writeSync(r.fd, buf, 0, buf.length, 44 + r.audioBytes);
		r.audioBytes += buf.length;
		writeSync(r.fd, wavHeader(r.audioBytes), 0, 44, 0);
	});
	ws.on("close", (code) => {
		console.log(`${hhmmss(Date.now())} disconnect (${code})`);
		if (r) event(r, { type: "rx-close", code, t: Date.now() });
	});
});
http.listen(PORT, "127.0.0.1", () => console.log(`g2-locktest receiver on 127.0.0.1:${PORT}, runs in ${ROOT}`));
process.on("SIGINT", () => {
	for (const r of runs.values()) closeSync(r.fd);
	process.exit(0);
});

function report(dirArg) {
	const dir =
		dirArg ??
		join(
			ROOT,
			readdirSync(ROOT)
				.filter((d) => existsSync(join(ROOT, d, "events.jsonl")))
				.sort()
				.at(-1),
		);
	const events = readFileSync(join(dir, "events.jsonl"), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l));
	const hbs = events.filter((e) => e.type === "hb");
	const first = events[0]?.t ?? 0;
	const lastHb = hbs.at(-1);
	const span = (lastHb?.t ?? first) - first;
	const wavBytes = existsSync(join(dir, "audio.wav")) ? statSync(join(dir, "audio.wav")).size - 44 : 0;
	const hello = events.find((e) => e.type === "hello");
	console.log(`run ${dir}`);
	console.log(`  span ${Math.round(span / 1000)}s by heartbeats (${hbs.length} heartbeats, ${Math.round((100 * hbs.length * 1000) / Math.max(span, 1))}% of seconds)`);
	console.log(`  audio received ${(wavBytes / 2 / RATE).toFixed(0)}s of ${Math.round(span / 1000)}s; frames counted by the plugin ${lastHb?.frames ?? "?"}`);
	console.log(`  mic restarts ${lastHb?.micRestarts ?? "?"}, socket reconnects ${lastHb?.reconnects ?? "?"}`);
	if (hello) console.log(`  webview: RTCPeerConnection ${hello.rtc}, getUserMedia ${hello.getUserMedia}, AudioContext ${hello.audioContext}`);
	// JS frozen = a hole in the heartbeat *creation* times (t), whatever the network did
	const frozen = [];
	for (let i = 1; i < hbs.length; i++) if (hbs[i].t - hbs[i - 1].t > 3000) frozen.push([hbs[i - 1].t, hbs[i].t]);
	console.log(`  JS paused ${frozen.length}×${frozen.map(([a, b]) => ` ${hhmmss(a)}+${Math.round((b - a) / 1000)}s`).join(",")}`);
	// mic dead while JS ran = heartbeats with fps 0
	const deaf = hbs.filter((h) => h.fps === 0).length;
	console.log(`  seconds with JS running but no mic frames: ${deaf}`);
	const gaps = events.filter((e) => e.type === "audio-gap");
	console.log(`  audio gaps at the receiver: ${gaps.length}${gaps.map((g) => ` ${hhmmss(g.from)}+${Math.round((g.to - g.from) / 1000)}s`).join(",")}`);
	for (const e of events.filter((e) => !["hb", "audio-gap"].includes(e.type)))
		console.log(`  ${hhmmss(e.t)} ${e.type} ${JSON.stringify({ ...e, rx: undefined, run: undefined, t: undefined, type: undefined, ua: undefined, device: undefined })}`);
}
