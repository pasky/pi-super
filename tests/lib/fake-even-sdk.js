/**
 * Stand-in for @evenrealities/even_hub_sdk, for driving the glasses plugin in plain Chrome
 * (tests/glasses-e2e.mjs builds the plugin with this aliased in). It plays the glasses: it
 * records what the plugin draws, delivers mic PCM the way the Even app does — 1600 B of
 * 16 kHz s16le every 50 ms while audioControl(true) — and lets the test press buttons.
 *
 *   window.__glasses.pcm      Uint8Array the "mic" plays once, then silence
 *   window.__glasses.screen   every text the plugin put on the glasses, in order
 *   window.__glasses.fire(t)  a gesture: "LONG_PRESS_EVENT", "CLICK_EVENT", …
 *   window.__glassesPreset    set before load: { storage } the plugin finds saved
 */

export const AudioInputSource = { Glasses: "glasses", Phone: "phone" };

export const OsEventTypeList = {};
for (const [name, n] of Object.entries({
	CLICK_EVENT: 0,
	SCROLL_TOP_EVENT: 1,
	SCROLL_BOTTOM_EVENT: 2,
	DOUBLE_CLICK_EVENT: 3,
	FOREGROUND_ENTER_EVENT: 4,
	FOREGROUND_EXIT_EVENT: 5,
	ABNORMAL_EXIT_EVENT: 6,
	SYSTEM_EXIT_EVENT: 7,
	IMU_DATA_REPORT: 8,
	LONG_PRESS_EVENT: 9,
	LONG_PRESS_RELEASE_EVENT: 10,
})) {
	OsEventTypeList[name] = n;
	OsEventTypeList[n] = name;
}

class Props {
	constructor(p) {
		Object.assign(this, p);
	}
}
export class TextContainerProperty extends Props {}
export class TextContainerUpgrade extends Props {}
export class CreateStartUpPageContainer extends Props {}

const g = (window.__glasses = {
	pcm: new Uint8Array(0),
	screen: [],
	storage: { ...window.__glassesPreset?.storage },
	calls: [],
	micOpen: false,
	sent: 0,
	listeners: [],
	/** the Even app stops delivering the mic, silently, until it is reopened */
	stall() {
		stalled = true;
	},
	/** play `pcm` from its start again */
	replay() {
		offset = 0;
	},
	fire(name) {
		const type = OsEventTypeList[name];
		// CLICK_EVENT is 0, and protobuf leaves zeros off the wire: the real app sends no eventType
		const sysEvent = type === 0 ? {} : { eventType: type };
		for (const cb of g.listeners) cb({ sysEvent });
	},
});

let micTimer;
let stalled = false;
let offset = 0;
const bridge = {
	async getLocalStorage(key) {
		return g.storage[key] ?? "";
	},
	async setLocalStorage(key, value) {
		g.storage[key] = value;
		return true;
	},
	async createStartUpPageContainer(page) {
		g.calls.push(["createStartUpPageContainer"]);
		g.screen.push(page.textObject[0].content);
		return 0;
	},
	async textContainerUpgrade(up) {
		// a BLE round trip
		await new Promise((r) => setTimeout(r, 40));
		g.screen.push(up.content);
		return true;
	},
	async audioControl(open) {
		g.calls.push(["audioControl", open]);
		g.micOpen = open;
		clearInterval(micTimer);
		if (!open) return true;
		stalled = false;
		micTimer = setInterval(() => {
			if (stalled) return;
			const chunk = new Uint8Array(1600);
			if (offset < g.pcm.length) chunk.set(g.pcm.subarray(offset, offset + 1600));
			offset += 1600;
			g.sent++;
			for (const cb of g.listeners) cb({ audioEvent: { audioPcm: chunk, source: "glasses", speakerRole: "self" } });
		}, 50);
		return true;
	},
	async shutDownPageContainer(mode) {
		g.calls.push(["shutDownPageContainer", mode]);
		return true;
	},
	onEvenHubEvent(cb) {
		g.listeners.push(cb);
		return () => {};
	},
};

export async function waitForEvenAppBridge() {
	return bridge;
}
