/**
 * Multi-turn buffering in voice mode: when gpt-live backchannels ("mm-hmm") across pauses
 * and only attaches the final tail fragment to `delegation.created`, earlier chunks must
 * be prepended rather than silently dropped.
 */
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { removeTempDir, tempDir } from "./lib/tmp.mjs";

const OUT = tempDir("pi-super-voice-turns-");
after(() => removeTempDir(OUT));
writeFileSync(join(OUT, "package.json"), JSON.stringify({ type: "module" }));
globalThis.window = {};

const project = join(OUT, "tsconfig.json");
writeFileSync(
	project,
	JSON.stringify({
		compilerOptions: {
			outDir: OUT,
			module: "esnext",
			moduleResolution: "bundler",
			target: "es2022",
			lib: ["es2022", "dom"],
			types: [],
			strict: true,
		},
		files: [
			join(process.cwd(), "src/client/voice.ts"),
			join(process.cwd(), "src/client/native-call.ts"),
			join(process.cwd(), "src/client/meta.ts"),
		],
	}),
);
const compile = spawnSync("./node_modules/.bin/tsc", ["-p", project], { encoding: "utf8" });
if (compile.status !== 0) {
	throw new Error(`tsc failed:\n${compile.stdout}\n${compile.stderr}`);
}

const { TurnBuffer } = await import(pathToFileURL(join(OUT, "voice.js")).href);

test("prepends backchanneled chunks before a tail-only delegation", () => {
	const buf = new TurnBuffer();
	buf.push("I have small gaps in my schedule", 1_000);
	buf.push(", not being able to fill them with transactional stuff", 15_000);
	const out = buf.consumeForDelegation(". Makes sense", 25_000);
	assert.equal(out, "I have small gaps in my schedule, not being able to fill them with transactional stuff. Makes sense");
	// buffer drains on consumption
	assert.equal(buf.consumeForDelegation("next question", 26_000), "next question");
});

test("does not duplicate chunks already covered by the delegation", () => {
	const buf = new TurnBuffer();
	buf.push("focus time is the bottleneck", 1_000);
	// turn.done arrived right before delegation.created for the same final chunk
	buf.push("that's it I guess", 10_000);
	const out = buf.consumeForDelegation("that's it I guess", 10_050);
	assert.equal(out, "focus time is the bottleneck that's it I guess");
});

test("keeps earlier chunk when only a short tail overlaps with the delegation", () => {
	const buf = new TurnBuffer();
	buf.push("compress the money stuff in the end", 1_000);
	const out = buf.consumeForDelegation("in the end", 5_000);
	assert.equal(out, "compress the money stuff in the end in the end");
});

test("expires stale turns across long gaps and max age", () => {
	const buf = new TurnBuffer(60_000, 180_000);
	buf.push("hello from five minutes ago", 0);
	assert.equal(buf.consumeForDelegation("actual question", 70_000), "actual question");

	buf.push("part one", 100_000);
	buf.push("part two", 150_000);
	buf.push("part three", 200_000);
	buf.push("part four", 250_000);
	// part one is > 180s old at 290_000, even though consecutive gaps stayed < 60s
	assert.equal(buf.consumeForDelegation("done", 290_000), "part two part three part four done");
});

test("dropThrough removes chunks already forwarded directly", () => {
	const buf = new TurnBuffer();
	buf.push("first chunk", 1_000);
	buf.push("second chunk", 4_000);
	buf.dropThrough("first chunk");
	assert.equal(buf.consumeForDelegation("tail", 8_000), "second chunk tail");
});

test("clear discards buffered chunks on redial or hang-up", () => {
	const buf = new TurnBuffer();
	buf.push("said to previous agent", 1_000);
	buf.clear();
	assert.equal(buf.consumeForDelegation("hello new agent", 2_000), "hello new agent");
});
