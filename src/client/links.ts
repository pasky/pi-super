/**
 * URLs in captured text. Agents print them all the time (a PR, a dev server, docs) and on
 * a phone retyping one is hopeless, so they have to be real links: tappable, and with the
 * browser's own long-press "copy link".
 */

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+/g;

/**
 * A URL as printed is usually followed by prose punctuation — "see https://x.y/z." — and
 * the full stop is not part of it. A closing bracket is, but only when the URL opened it
 * (wikipedia-style `Foo_(bar)`); otherwise it closes the sentence around the URL.
 */
function trimUrl(s: string): string {
	for (;;) {
		const last = s.at(-1);
		if (last && ".,;:!?'\"".includes(last)) s = s.slice(0, -1);
		else if (last && ")]}".includes(last)) {
			const open = { ")": "(", "]": "[", "}": "{" }[last]!;
			if (s.split(open).length >= s.split(last).length) break;
			s = s.slice(0, -1);
		} else break;
	}
	return s;
}

/** Every URL in `text`, as [start, end) spans. */
export function findUrls(text: string): Array<{ start: number; end: number; url: string }> {
	const out: Array<{ start: number; end: number; url: string }> = [];
	for (const m of text.matchAll(URL_RE)) {
		const url = trimUrl(m[0]);
		if (url.length > "https://".length) out.push({ start: m.index, end: m.index + url.length, url });
	}
	return out;
}

/** The URL straddling `index` in `text`, if any. */
export function urlAt(text: string, index: number): string | undefined {
	return findUrls(text).find((u) => index >= u.start && index < u.end)?.url;
}

/** Fill `node` with `text`, its URLs turned into links. */
export function linkify(node: HTMLElement, text: string): void {
	const parts: Array<string | Node> = [];
	let last = 0;
	for (const u of findUrls(text)) {
		parts.push(text.slice(last, u.start));
		const a = document.createElement("a");
		a.href = u.url;
		// In Chrome a new tab, so the session is still there to come back to. In the Android
		// app the WebView has no tabs: it navigates itself, and MainActivity hands anything
		// off our origin to the real browser instead.
		a.target = "_blank";
		a.rel = "noopener noreferrer";
		a.textContent = u.url;
		parts.push(a);
		last = u.end;
	}
	parts.push(text.slice(last));
	node.replaceChildren(...parts);
}

/** Open a URL found by hit-testing (the raw terminal, which has no DOM to put links in). */
export function openUrl(url: string): void {
	const a = document.createElement("a");
	a.href = url;
	a.target = "_blank";
	a.rel = "noopener noreferrer";
	a.click();
}
