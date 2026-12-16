import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface Config {
	host: string;
	port: number;
	socketArgs: string[];
	baseSession: string | undefined; // undefined => auto-detect at request time
	stateDir: string;
	statusLine: boolean;
	clientDir: string;
	metaDir: string;
	metaModel: string | undefined;
	/** explicit pi binary for the meta agent (default: `pi` from PATH) */
	piBin: string | undefined;
	metaEnabled: boolean;
	metaInheritExtensions: boolean;
	/** auto = token until a passkey is enrolled, then passkey only */
	authMode: "auto" | "token" | "passkey";
	/** keep accepting the bearer token even once passkeys are enrolled (scripts, tests) */
	allowToken: boolean;
	allowedOrigins: string[] | undefined; // undefined => same-host only
	/**
	 * Simple mode (docs/simple.md): a voice-only chat whose super works in this one
	 * directory. Undefined => the full pi-super.
	 */
	simpleProject: string | undefined;
	/**
	 * Simple mode's identity: its cookie scope, default state dir and tmux server. A hash of
	 * simpleProject unless pinned, which keeps paired devices signed in when the dir moves.
	 */
	simpleId: string | undefined;
	/**
	 * Simple mode with muaddib as the brain: its MUADDIB_HOME. Then simpleProject is the
	 * same path (it names the instance) and there is no tmux at all.
	 */
	muaddibHome: string | undefined;
	/** `muaddib` executable or its dist/app/main.js */
	muaddibBin: string;
	/** where the app is reached from outside (a proxy, Tailscale Funnel), for printed links */
	publicUrl: string | undefined;
	/** simple mode's language (screen and the voice's default), e.g. "cs"; else the phone's */
	lang: string | undefined;
}

export interface ParsedArgs extends Config {
	printUrl: boolean;
	help: boolean;
	resetToken: boolean;
	listPasskeys: boolean;
	removePasskey: string | undefined;
	logout: boolean;
	/** mint a one-time pairing link for a device with this name, print it and exit */
	pair: string | undefined;
	/** turn the Even glasses' Custom Agent door on (print its URL and token) or off, and exit */
	glasses: "on" | "off" | undefined;
}

const HELP = `pi-super — mobile meta-interface to an existing tmux server

Usage: pi-super [options]

Options:
  -p, --port <n>          Port to listen on (default 8722)
  -H, --host <addr>       Bind address (default 127.0.0.1; use 0.0.0.0 at your own risk)
  -s, --session <name>    Base tmux session to mirror (default: first non-pi-super session)
  -S, --socket-path <p>   tmux socket path (tmux -S)
  -L, --socket-name <n>   tmux socket name (tmux -L)
      --state-dir <dir>   State/uploads/token dir (default ~/.pi/super)
      --status-line       Show tmux's own status line inside the terminal view
      --meta-model <m>    Model for the meta agent (default: your pi default)
      --pi-bin <path>     pi binary for the meta agent (default: pi from PATH)
      --no-meta           Disable the meta agent
      --meta-inherit-extensions
                          Load your globally installed pi packages into the meta agent
      --origin <url>      Extra allowed WebSocket Origin (repeatable)
      --auth <mode>       auto (default) | token | passkey
                          auto: the token works until you enrol a passkey, then it doesn't
      --allow-token       Keep accepting the bearer token alongside passkeys
      --list-passkeys     List enrolled passkeys and exit
      --remove-passkey <id|label>
                          Remove an enrolled passkey or a paired device and exit
      --logout            Revoke all passkey sessions and exit
      --reset-token       Generate a fresh access token and exit
      --url               Print the access URL and exit
      --simple <dir>      Simple mode: a voice-only chat app whose super works in <dir>
                          only (own port 8723, state dir and tmux server; see docs/simple.md)
      --muaddib <home>    Simple mode, with a muaddib child as the brain instead of super:
                          <home> is its MUADDIB_HOME (config.json with the ipc room)
      --muaddib-bin <p>   muaddib executable or dist/app/main.js (default: muaddib)
      --pair <name>       Print a one-time link that signs one device in for a year (renewed
                          while used) and exit. The way into simple mode, which refuses the
                          bearer token; revoke with --remove-passkey <name>
      --public-url <url>  Where the app is reached from outside, for printed links
      --glasses           Open the door for Even G2 glasses (Even AI "Custom Agent", see
                          docs/glasses.md): print its URL and token and exit. The token
                          is as strong as the app; --glasses-off closes the door again
      --glasses-off       Revoke the glasses token (takes effect on a running server) and exit
      --lang <code>       Simple mode's language (en, cs): its screen, and what the voice
                          speaks until the user speaks something else (default: the phone's)
      --simple-id <id>    Simple mode's identity (cookies, default state dir, tmux server);
                          default: a hash of its dir. Pin the old one when the dir moves, or
                          every paired device is signed out
  -h, --help              Show this help
`;

export function parseArgs(argv: string[]): ParsedArgs {
	const cfg: ParsedArgs = {
		host: process.env.PI_SUPER_HOST ?? "127.0.0.1",
		port: Number(process.env.PI_SUPER_PORT ?? 8722),
		socketArgs: [],
		baseSession: process.env.PI_SUPER_SESSION,
		stateDir: process.env.PI_SUPER_STATE_DIR ?? join(homedir(), ".pi", "super"),
		statusLine: false,
		clientDir: "",
		metaDir: "",
		metaModel: process.env.PI_SUPER_META_MODEL,
		piBin: process.env.PI_SUPER_PI_BIN,
		metaEnabled: true,
		metaInheritExtensions: false,
		authMode: "auto",
		allowToken: false,
		allowedOrigins: undefined,
		simpleProject: undefined,
		simpleId: process.env.PI_SUPER_SIMPLE_ID,
		muaddibHome: undefined,
		muaddibBin: process.env.PI_SUPER_MUADDIB_BIN ?? "muaddib",
		publicUrl: process.env.PI_SUPER_PUBLIC_URL,
		lang: process.env.PI_SUPER_LANG,
		pair: undefined,
		glasses: undefined,
		listPasskeys: false,
		removePasskey: undefined,
		logout: false,
		printUrl: false,
		help: false,
		resetToken: false,
	};
	const origins: string[] = [];
	// which defaults simple mode may still fill in (an explicit choice always wins)
	const explicit = {
		port: process.env.PI_SUPER_PORT !== undefined,
		stateDir: process.env.PI_SUPER_STATE_DIR !== undefined,
		session: cfg.baseSession !== undefined,
		socket: false,
		simpleId: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		const next = () => {
			const v = argv[++i];
			if (v === undefined) throw new Error(`${a} requires a value`);
			return v;
		};
		switch (a) {
			case "-p":
			case "--port":
				cfg.port = Number(next());
				explicit.port = true;
				break;
			case "-H":
			case "--host":
				cfg.host = next();
				break;
			case "-s":
			case "--session":
				cfg.baseSession = next();
				explicit.session = true;
				break;
			case "-S":
			case "--socket-path":
				cfg.socketArgs = ["-S", next()];
				explicit.socket = true;
				break;
			case "-L":
			case "--socket-name":
				cfg.socketArgs = ["-L", next()];
				explicit.socket = true;
				break;
			case "--state-dir":
				cfg.stateDir = next();
				explicit.stateDir = true;
				break;
			case "--status-line":
				cfg.statusLine = true;
				break;
			case "--meta-model":
				cfg.metaModel = next();
				break;
			case "--pi-bin":
				cfg.piBin = next();
				break;
			case "--no-meta":
				cfg.metaEnabled = false;
				break;
			case "--meta-inherit-extensions":
				cfg.metaInheritExtensions = true;
				break;
			case "--auth": {
				const mode = next();
				if (mode !== "auto" && mode !== "token" && mode !== "passkey") {
					throw new Error("--auth must be auto|token|passkey");
				}
				cfg.authMode = mode;
				break;
			}
			case "--allow-token":
				cfg.allowToken = true;
				break;
			case "--list-passkeys":
				cfg.listPasskeys = true;
				break;
			case "--remove-passkey":
				cfg.removePasskey = next();
				break;
			case "--logout":
				cfg.logout = true;
				break;
			case "--origin":
				origins.push(next());
				break;
			case "--reset-token":
				cfg.resetToken = true;
				break;
			case "--url":
				cfg.printUrl = true;
				break;
			case "--simple":
				if (cfg.simpleProject) throw new Error("--simple and --muaddib are alternatives");
				cfg.simpleProject = resolve(next());
				break;
			case "--muaddib":
				if (cfg.simpleProject) throw new Error("--simple and --muaddib are alternatives");
				cfg.muaddibHome = resolve(next());
				cfg.simpleProject = cfg.muaddibHome;
				break;
			case "--pair":
				cfg.pair = next();
				break;
			case "--lang":
				cfg.lang = next();
				break;
			case "--simple-id":
				cfg.simpleId = next();
				explicit.simpleId = true;
				break;
			case "--public-url":
				cfg.publicUrl = next();
				break;
			case "--glasses":
				cfg.glasses = "on";
				break;
			case "--glasses-off":
				cfg.glasses = "off";
				break;
			case "--muaddib-bin":
				cfg.muaddibBin = resolve(next());
				break;
			case "-h":
			case "--help":
				cfg.help = true;
				break;
			default:
				throw new Error(`unknown option: ${a}`);
		}
	}
	if (origins.length > 0) cfg.allowedOrigins = origins;
	if (explicit.simpleId && !cfg.simpleProject) throw new Error("--simple-id needs --simple or --muaddib");
	if (cfg.simpleProject) {
		// A simple instance normally runs *next to* the full one, so nothing it owns may
		// default to the full one's: not the port, not the token (that is a shell), and not
		// the tmux server its super is let loose on.
		const slug = simpleSlug(cfg.simpleProject);
		if (cfg.simpleId !== undefined && !/^[\w-]+$/.test(cfg.simpleId)) throw new Error("invalid --simple-id");
		const id = (cfg.simpleId ??= simpleId(cfg.simpleProject));
		if (!explicit.port) cfg.port = 8723;
		if (!explicit.stateDir) cfg.stateDir = join(cfg.stateDir, "simple", `${slug}-${id}`);
		if (!explicit.socket) cfg.socketArgs = ["-L", `super-${slug}-${id}`];
		if (!explicit.session) cfg.baseSession = slug;
	}
	if (!Number.isFinite(cfg.port) || cfg.port <= 0 || cfg.port > 65535) throw new Error("invalid --port");
	return cfg;
}

/** A project dir as a tmux-safe name: tmux treats `.` and `:` in targets specially. */
export function simpleSlug(project: string): string {
	return basename(project).replace(/[^\w-]+/g, "_") || "simple";
}

/**
 * The name alone is lossy (~/a/work and ~/b/work), and two projects sharing a state dir or a
 * tmux server would share a credential and a conversation. The path's hash is not.
 */
export function simpleId(project: string): string {
	return createHash("sha256").update(project).digest("hex").slice(0, 8);
}

export function helpText(): string {
	return HELP;
}

/**
 * The state dir used to be ~/.pi-super; it now lives at ~/.pi/super with pi's other
 * state. Move the old dir over once, but only when the target is the stock default —
 * a custom --state-dir/PI_SUPER_STATE_DIR must never receive a surprise rename.
 */
export function migrateLegacyStateDir(stateDir: string): void {
	const legacy = join(homedir(), ".pi-super");
	if (stateDir !== join(homedir(), ".pi", "super")) return;
	if (!existsSync(legacy)) return;
	if (existsSync(stateDir)) {
		// Never merge blindly: tokens/passkeys in the wrong copy would be a silent lockout.
		process.stderr.write(
			`pi-super: both ${legacy} and ${stateDir} exist — using ${stateDir}; reconcile or delete ${legacy}\n`,
		);
		return;
	}
	mkdirSync(dirname(stateDir), { recursive: true });
	renameSync(legacy, stateDir);
	process.stdout.write(`pi-super: moved state ${legacy} -> ${stateDir}\n`);
}

/** dist/server/config.js -> dist/client */
export function defaultClientDir(moduleDir: string): string {
	const candidates = [join(moduleDir, "..", "client"), join(moduleDir, "..", "..", "dist", "client")];
	for (const c of candidates) if (existsSync(join(c, "index.html"))) return c;
	return candidates[0]!;
}

/** dist/server/config.js -> src/meta (pi loads the extension as TypeScript source) */
export function defaultMetaDir(moduleDir: string): string {
	const candidates = [join(moduleDir, "..", "..", "src", "meta"), join(moduleDir, "..", "meta")];
	for (const c of candidates) if (existsSync(join(c, "super-meta.ts"))) return c;
	return candidates[0]!;
}
