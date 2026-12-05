import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

/**
 * HTTP compression for what the phone downloads.
 *
 * On a slow mobile link the uncompressed client bundle (≈330 KB, ≈90 KB as brotli) was most
 * of the wait between opening the app and seeing the terminal, and the reader view pulls a
 * ≈150 KB capture every 2.5 s. Both are text that shrinks 4–7×.
 */

const brotli = promisify(brotliCompress);
const gz = promisify(gzip);

export type Encoding = "br" | "gzip" | "identity";

/** Pick one coding from Accept-Encoding; q=0 is an explicit refusal. */
export function negotiate(acceptEncoding: string | string[] | undefined): Encoding {
	const header = Array.isArray(acceptEncoding) ? acceptEncoding.join(",") : (acceptEncoding ?? "");
	const ok = new Set<string>();
	for (const part of header.split(",")) {
		const [name, ...params] = part.trim().toLowerCase().split(";");
		if (!name) continue;
		const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
		if (q && Number(q.slice(2)) === 0) continue;
		ok.add(name);
	}
	if (ok.has("br")) return "br";
	if (ok.has("gzip")) return "gzip";
	return "identity";
}

const COMPRESSIBLE = /^(text\/|application\/(json|javascript|manifest\+json)|image\/svg\+xml)/;
export const compressible = (contentType: string): boolean => COMPRESSIBLE.test(contentType);

/** Below this the headers cost more than the saving. */
const MIN_BYTES = 1024;

/**
 * Client files compressed once per build, not per request: brotli at its best quality takes
 * a noticeable fraction of a second on the main bundle. Keyed by path, invalidated by mtime
 * (a rebuild rewrites the files). The promise is cached so a burst of requests right after a
 * build compresses once.
 */
const staticCache = new Map<string, { mtimeMs: number; ready: Promise<{ raw: Buffer; br: Buffer; gzip: Buffer }> }>();

export async function compressedFile(file: string, wanted: Encoding): Promise<{ body: Buffer; encoding: Encoding }> {
	const { mtimeMs } = await stat(file);
	let entry = staticCache.get(file);
	if (!entry || entry.mtimeMs !== mtimeMs) {
		const ready = (async () => {
			const raw = await readFile(file);
			const [b, g] = await Promise.all([
				brotli(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
				gz(raw, { level: 9 }),
			]);
			return { raw, br: b, gzip: g };
		})();
		entry = { mtimeMs, ready };
		staticCache.set(file, entry);
		// a failed read must not stick: the next request tries again
		ready.catch(() => staticCache.get(file) === entry && staticCache.delete(file));
	}
	const c = await entry.ready;
	const encoding = c.raw.length < MIN_BYTES ? "identity" : wanted;
	return { body: encoding === "br" ? c.br : encoding === "gzip" ? c.gzip : c.raw, encoding };
}

/**
 * Compress a dynamic response body for this request. Fast settings: it runs on every poll,
 * and gzip at level 6 already gets most of the way on terminal text.
 */
export async function compressBody(req: IncomingMessage, body: string | Buffer): Promise<{ body: Buffer; encoding: Encoding }> {
	const raw = typeof body === "string" ? Buffer.from(body, "utf8") : body;
	const encoding = raw.length < MIN_BYTES ? "identity" : negotiate(req.headers["accept-encoding"]);
	if (encoding === "br") {
		return { body: await brotli(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }), encoding };
	}
	if (encoding === "gzip") return { body: await gz(raw, { level: 6 }), encoding };
	return { body: raw, encoding };
}

/** Headers that go with an encoded body; `vary` either way, the response depends on the request. */
export function encodingHeaders(encoding: Encoding, length: number): Record<string, string> {
	return {
		vary: "accept-encoding",
		"content-length": String(length),
		...(encoding === "identity" ? {} : { "content-encoding": encoding }),
	};
}
