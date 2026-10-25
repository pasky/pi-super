/**
 * Scratch directories for tests and e2e scripts that do not outlive the run.
 *
 * Every dir made here is removed when the process exits (normally, via process.exit, or on
 * SIGINT/SIGTERM/SIGHUP after the registered async cleanups ran — so Chrome and servers are
 * gone before their profile/state is deleted). PI_SUPER_KEEP_TMP=1 keeps them and prints
 * where they are.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEEP_ALL = !!process.env.PI_SUPER_KEEP_TMP && process.env.PI_SUPER_KEEP_TMP !== "0";

/** dir -> keep */
const dirs = new Map();
const signalCleanups = [];
let hooked = false;

function hook() {
	if (hooked) return;
	hooked = true;
	process.on("exit", removeTempDirs);
	for (const [sig, code] of [
		["SIGINT", 130],
		["SIGTERM", 143],
		["SIGHUP", 129],
	]) {
		process.on(sig, () => {
			if (signalCleanups.length === 0) process.exit(code);
			// a second signal while cleaning up means "now"
			for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.removeAllListeners(s).on(s, () => process.exit(code));
			(async () => {
				for (const fn of signalCleanups.splice(0)) {
					try {
						await fn();
					} catch {
						/* best effort */
					}
				}
			})().finally(() => process.exit(code));
		});
	}
}

/** mkdtemp under os.tmpdir(), removed at exit. `keep` leaves it in place (and says so). */
export function tempDir(prefix, { keep = false } = {}) {
	hook();
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.set(dir, keep || KEEP_ALL);
	return dir;
}

/** Remove one dir now (if not kept). Call only once whatever writes into it has exited. */
export function removeTempDir(dir) {
	if (!dirs.has(dir)) return;
	const keep = dirs.get(dir);
	dirs.delete(dir);
	if (keep) {
		console.error(`kept temp dir: ${dir}`);
		return;
	}
	try {
		rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	} catch (e) {
		console.error(`could not remove ${dir}: ${e.message}`);
	}
}

export function removeTempDirs() {
	for (const dir of [...dirs.keys()]) removeTempDir(dir);
}

/** Run `fn` (async ok) on SIGINT/SIGTERM/SIGHUP before exiting; temp dirs go after it. */
export function onSignal(fn) {
	hook();
	signalCleanups.push(fn);
}

/** Kill a child and wait until it is gone (SIGKILL after `ms`), so it stops writing files. */
export function killAndWait(proc, ms = 5000) {
	if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
	return new Promise((resolve) => {
		const hard = setTimeout(() => proc.kill("SIGKILL"), ms);
		const give = setTimeout(resolve, ms + 2000);
		proc.once("exit", () => {
			clearTimeout(hard);
			clearTimeout(give);
			resolve();
		});
		proc.kill();
	});
}
