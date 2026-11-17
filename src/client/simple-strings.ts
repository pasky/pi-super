/**
 * Every word simple mode puts on screen (docs/simple.md), per language. The instance picks
 * one with `--lang`; without it, the phone's own language decides.
 *
 * Czech says "ty": the voice already talks to her like family, and the screen must not
 * suddenly turn into a bank.
 */

const en = {
	talk: "Talk",
	hangUp: "Hang up",
	// interrupts the voice mid-sentence (it does not mute anything)
	stop: "Stop",
	// above the brain's own answer, shown where the voice left something out
	fullAnswer: "Full answer",
	stillWorking: "Still working on it, just a moment longer.",
	mute: "Mute",
	unmute: "Unmute",
	muted: "Your microphone is off. Tap the red button to talk again.",
	voice: "Voice",
	retry: "Try again",
	ready: "Tap the green button to talk.",
	connecting: "Connecting…",
	listening: "I'm listening.",
	working: "Working on it…",
	failed: "That didn't work. Tap the button to try again.",
	hint: "Hello! Tap the green button below and tell me what you need.",
	unanswered: (text: string) => `I didn't get to finish this — please ask me again:\n“${text}”`,
	broken: "Something went wrong on my side. Please ask me again.",
	notConnectedTitle: "Not connected yet",
	notConnected: "Open the link you were sent, or type the code you were given:",
	connect: "Connect",
	welcomeTitle: "Welcome",
	welcome: "Tap the button to connect this phone.",
	connectPhone: "Connect this phone",
	pairFailed: "That link or code has already been used, has expired, or was mistyped. Ask for a new one if it keeps failing.",
};

export type SimpleStrings = typeof en;

const cs: SimpleStrings = {
	talk: "Mluvit",
	hangUp: "Zavěsit",
	stop: "Přestaň",
	fullAnswer: "Celá odpověď",
	stillWorking: "Pořád na tom pracuji, ještě chvilku.",
	mute: "Ztlumit",
	unmute: "Zapnout",
	muted: "Mikrofon je vypnutý. Klepni na červené tlačítko a mluv.",
	voice: "Hlas",
	retry: "Znovu",
	ready: "Klepni na zelené tlačítko a mluv.",
	connecting: "Připojuji…",
	listening: "Poslouchám.",
	working: "Pracuji na tom…",
	failed: "Nepovedlo se. Klepni na tlačítko a zkus to znovu.",
	hint: "Ahoj! Klepni na zelené tlačítko dole a řekni mi, co potřebuješ.",
	unanswered: (text: string) => `Tohle jsem nestihl dokončit, zeptej se mě prosím znovu:\n„${text}“`,
	broken: "Něco se mi pokazilo. Zeptej se mě prosím znovu.",
	notConnectedTitle: "Telefon ještě není připojený",
	notConnected: "Otevři odkaz, který ti přišel, nebo sem napiš kód:",
	connect: "Připojit",
	welcomeTitle: "Vítej",
	welcome: "Klepni na tlačítko a telefon se připojí.",
	connectPhone: "Připojit tento telefon",
	pairFailed: "Tenhle odkaz nebo kód už byl použitý, vypršel, nebo je v něm překlep. Když to nepůjde, popros o nový.",
};

const LANGS: Record<string, SimpleStrings> = { en, cs };

/** The instance's language if it has one, else the phone's; English when we have neither. */
export function simpleStrings(lang?: string): SimpleStrings {
	const code = (lang || navigator.language || "en").slice(0, 2).toLowerCase();
	document.documentElement.lang = LANGS[code] ? code : "en";
	return LANGS[code] ?? en;
}
