import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { type Project, projectOf } from "./projects.js";

// tmux >= 3.4 escapes control characters (\037 etc.) in non-tty output, so a control
// separator is unusable. Newline works instead: tmux sanitises control chars *inside*
// field values too, so a value can never contain a raw newline and break the framing.
const FS = "\n";
const DELETED = " (deleted)";

/** Everything appOwnsPageKeys() needs, in one display-message. */
export const PANE_KEY_FORMAT =
	"#{alternate_on}\n#{pane_in_mode}\n#{cursor_flag}\n#{wrap_flag}\n#{keypad_cursor_flag}\n#{keypad_flag}\n#{mouse_any_flag}\n#{pane_current_command}";

const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ash", "ksh", "mksh", "csh", "tcsh", "nu", "elvish", "xonsh"]);

/**
 * Does the application in the pane own PgUp/PgDn (it paints the whole screen and keeps
 * its own scrollback), or should the keys drive tmux's copy-mode over the pane history?
 *
 * `#{alternate_on}` is the honest answer — but only where tmux is allowed to act on
 * smcup. With `set -g alternate-screen off` (a deliberate config: it keeps full-screen
 * output in the scrollback) tmux drops the sequence and the flag never leaves 0, which
 * is why every PgUp on a pi or vim pane used to open copy-mode instead of reaching the
 * app. So when the flag is silent, fall back on the traces such an app leaves anyway —
 * application cursor keys/keypad, mouse tracking, a hidden cursor, autowrap turned off.
 * Measured with alternate-screen off: vim/less/top set the keypad modes, pi and mutt
 * hide the cursor (pi also drops autowrap), while a shell or a scrolling build (npm,
 * make) sets none of them and correctly keeps copy-mode.
 *
 * A hidden cursor *and* autowrap off together is pi's signature and conclusive on its
 * own: no shell prompt is ever in that state. It has to be, because the command name
 * cannot be trusted — a side-agent pane runs pi from a `launch.sh`, and tmux names the
 * pane after the foreground process group leader, i.e. `bash`. A single one of those
 * two flags is weaker (a TUI that died without restoring them leaves it behind), so
 * there the shell name still vetoes: losing the scrollback at a prompt is the worse
 * failure.
 */
export function appOwnsPageKeys(displayMessageOutput: string): boolean {
	const [alt, inMode, cursor, wrap, keypadCursor, keypad, mouse, command] = displayMessageOutput.split(FS);
	if (alt === "1" || inMode === "1") return true;
	if (cursor === "0" && wrap === "0") return true;
	// login shells report themselves as `-bash`
	if (SHELLS.has((command ?? "").replace(/^-/, ""))) return false;
	return keypadCursor === "1" || keypad === "1" || mouse === "1" || cursor === "0" || wrap === "0";
}

export interface TmuxSession {
	id: string;
	name: string;
	windows: number;
	attached: number;
	group: string;
	created: number;
}

export interface TmuxWindow {
	id: string; // @12
	index: number;
	name: string;
	active: boolean;
	panes: number;
	activity: boolean;
	bell: boolean;
	width: number;
	height: number;
	paneId: string; // %34
	paneCmd: string;
	panePid: number;
	paneCwd: string;
	/** tmux appends " (deleted)" to a removed cwd (a finished side-agent worktree); stripped off paneCwd */
	cwdGone: boolean;
	paneTitle: string;
	/**
	 * pi agent activity, from the @agent_state/@agent_since window options that
	 * ~/.pi/agent/extensions/tmux-agent-state.ts publishes: working | done (finished,
	 * not yet looked at) | idle, or "" for a window without a pi in it.
	 */
	agentState: string;
	/** unix seconds of the last agentState change, 0 if unknown */
	agentSince: number;
	/** filled in by withProjects(), for the grouped window list */
	project?: Project;
}

export class TmuxError extends Error {}

/** Thin, injection-safe wrapper around the tmux CLI of an *already running* server. */
export class Tmux {
	/** e.g. ["-S", "/tmp/tmux-1000/default"] or ["-L", "mysock"] or [] for default */
	constructor(private readonly socketArgs: string[] = []) {}

	run(args: string[], stdin?: string | Buffer): Promise<string> {
		const argv = [...this.socketArgs, ...args];
		return new Promise((resolve, reject) => {
			const child = execFile(
				"tmux",
				argv,
				// bounded: a wedged tmux server must not pile up children or buffers
				{ maxBuffer: 16 * 1024 * 1024, encoding: "utf8", timeout: 15000, killSignal: "SIGKILL" },
				(err, stdout, stderr) => {
					if (err) {
						reject(new TmuxError(`tmux ${argv.join(" ")}: ${String(stderr || err.message).trim()}`));
						return;
					}
					resolve(stdout);
				},
			);
			if (stdin !== undefined) {
				child.stdin?.end(stdin);
			}
		});
	}

	/** Same as run() but resolves to null instead of throwing (for best-effort calls). */
	async tryRun(args: string[], stdin?: string | Buffer): Promise<string | null> {
		try {
			return await this.run(args, stdin);
		} catch {
			return null;
		}
	}

	/** Split newline-per-field output into records of `fields` fields. */
	private static rows(out: string, fields: number): string[][] {
		const lines = out.split("\n");
		if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
		const records: string[][] = [];
		for (let i = 0; i + fields <= lines.length; i += fields) {
			records.push(lines.slice(i, i + fields) as string[]);
		}
		return records;
	}

	async listSessions(): Promise<TmuxSession[]> {
		const f = [
			"#{session_id}",
			"#{session_name}",
			"#{session_windows}",
			"#{session_attached}",
			"#{session_group}",
			"#{session_created}",
		].join(FS);
		const out = await this.tryRun(["list-sessions", "-F", f]);
		if (out === null) return [];
		return Tmux.rows(out, 6).map((r) => ({
			id: r[0]!,
			name: r[1]!,
			windows: Number(r[2]),
			attached: Number(r[3]),
			group: r[4]!,
			created: Number(r[5]),
		}));
	}

	async hasSession(name: string): Promise<boolean> {
		return (await this.tryRun(["has-session", "-t", `=${name}`])) !== null;
	}

	async listWindows(session: string): Promise<TmuxWindow[]> {
		const f = [
			"#{window_id}",
			"#{window_index}",
			"#{window_name}",
			"#{window_active}",
			"#{window_panes}",
			"#{window_activity_flag}",
			"#{window_bell_flag}",
			"#{window_width}",
			"#{window_height}",
			"#{pane_id}",
			"#{pane_current_command}",
			"#{pane_pid}",
			"#{pane_current_path}",
			"#{pane_title}",
			"#{@agent_state}",
			"#{@agent_since}",
		].join(FS);
		const out = await this.run(["list-windows", "-t", `=${session}`, "-F", f]);
		return Tmux.rows(out, 16).map((r) => ({
			id: r[0]!,
			index: Number(r[1]),
			name: r[2]!,
			active: r[3] === "1",
			panes: Number(r[4]),
			activity: r[5] === "1",
			bell: r[6] === "1",
			width: Number(r[7]),
			height: Number(r[8]),
			paneId: r[9]!,
			paneCmd: r[10]!,
			panePid: Number(r[11]),
			paneCwd: r[12]!.endsWith(DELETED) ? r[12]!.slice(0, -DELETED.length) : r[12]!,
			cwdGone: r[12]!.endsWith(DELETED),
			paneTitle: r[13]!,
			agentState: r[14]!,
			agentSince: Number(r[15]) || 0,
		}));
	}

	/** listWindows() with each window's project (git repo) attached, for the grouped drawer. */
	async listWindowsWithProjects(session: string): Promise<TmuxWindow[]> {
		const windows = await this.listWindows(session);
		await Promise.all(windows.map(async (w) => (w.project = await projectOf(w.paneCwd))));
		return windows;
	}

	/** Window that our session currently has selected, plus its geometry. */
	async currentWindow(session: string): Promise<TmuxWindow | undefined> {
		const windows = await this.listWindows(session);
		return windows.find((w) => w.active);
	}

	async capture(target: string, opts: { lines?: number; escapes?: boolean; join?: boolean } = {}): Promise<string> {
		const args = ["capture-pane", "-p", "-t", target];
		if (opts.join !== false) args.push("-J");
		if (opts.escapes) args.push("-e");
		if (opts.lines && opts.lines > 0) args.push("-S", String(-opts.lines));
		return this.run(args);
	}

	/** Paste arbitrary text into a pane using a tmux buffer (safe for any bytes). */
	async pasteText(target: string, text: string, opts: { bracketed?: boolean } = {}): Promise<void> {
		// per-operation buffer name: two clients pasting at once must not interleave
		const buffer = `pi-super-${randomBytes(6).toString("hex")}`;
		await this.run(["load-buffer", "-b", buffer, "-"], text);
		const args = ["paste-buffer", "-d", "-b", buffer, "-t", target];
		if (opts.bracketed !== false) args.push("-p");
		try {
			await this.run(args);
		} finally {
			await this.tryRun(["delete-buffer", "-b", buffer]);
		}
	}

	/** Send tmux key names (Enter, C-c, Up, Escape, ...). */
	async sendKeys(target: string, keys: string[]): Promise<void> {
		if (keys.length === 0) return;
		await this.run(["send-keys", "-t", target, ...keys]);
	}

	/**
	 * PageUp with tmux's own smarts: for shell panes enter copy mode scrolled up a page
	 * (`-e`: PageDown past the bottom exits copy mode again); when already in copy mode
	 * keep paging; full-screen apps (vim, htop, pi) want the key itself.
	 *
	 * PageDown needs no counterpart: sent raw it is consumed by copy mode when the pane
	 * is in it, and reaches the application when it is not.
	 */
	async smartPageUp(target: string): Promise<void> {
		const out = await this.run(["display-message", "-p", "-t", target, PANE_KEY_FORMAT]);
		if (appOwnsPageKeys(out)) await this.sendKeys(target, ["PageUp"]);
		else await this.run(["copy-mode", "-eu", "-t", target]);
	}

	/**
	 * Jump back to the live bottom of the pane: leave copy mode if it is in it (that is
	 * where scrolled-back history lives); a full-screen app gets `piKey` — whatever this
	 * pi installation binds to `tui.altScreen.bottom` (see pi-keybindings.ts; undefined
	 * means unbound on purpose, so send nothing rather than poke the editor). Sent to
	 * every app, not just pi: telling pi apart is guesswork, and the usual local binding
	 * (ctrl+end) is also the right key in vim and irssi — mutt (End) is the acceptable
	 * casualty. A shell prompt is already at the bottom, so nothing to do.
	 */
	async smartScrollBottom(target: string, piKey: string | undefined): Promise<void> {
		const out = await this.run(["display-message", "-p", "-t", target, PANE_KEY_FORMAT]);
		if (out.split(FS)[1] === "1") await this.run(["copy-mode", "-q", "-t", target]);
		else if (appOwnsPageKeys(out) && piKey !== undefined) await this.sendKeys(target, [piKey]);
	}

	async newSessionGrouped(name: string, base: string): Promise<void> {
		await this.run(["new-session", "-d", "-s", name, "-t", `=${base}`]);
	}

	async killSession(name: string): Promise<void> {
		await this.tryRun(["kill-session", "-t", `=${name}`]);
	}

	/** Session-scoped option. The trailing colon matters: `-t =name` is not a valid target here. */
	async setOption(session: string, option: string, value: string): Promise<string | null> {
		return this.tryRun(["set-option", "-t", `=${session}:`, option, value]);
	}

	async selectWindow(session: string, windowId: string): Promise<void> {
		await this.run(["select-window", "-t", `${session}:${windowId}`]);
	}

	/**
	 * Reorder: put `src` immediately before/after `dst`. tmux shifts the windows from there
	 * up to the next free index by one; everything else keeps its number. The windows are
	 * shared with the base session, so this reorders them for everyone.
	 *
	 * No renumbering to 0..n-1 afterwards. `move-window -r` used to follow, but on a grouped
	 * session (which ours always is) tmux renumbers only that session's own view: the phone
	 * and the desktop then disagree on the numbers, until the next move syncs the compacted
	 * view back and renumbers every desktop window at once. The gaps are wanted anyway —
	 * window numbers are muscle memory on the desktop.
	 */
	async moveWindow(session: string, src: string, dst: string, where: "before" | "after"): Promise<void> {
		if (src === dst) return;
		await this.run(["move-window", where === "before" ? "-b" : "-a", "-s", `${session}:${src}`, "-t", `${session}:${dst}`]);
	}

	async newWindow(
		session: string,
		opts: { cwd?: string; name?: string; command?: string; index?: number } = {},
	): Promise<string> {
		const args = ["new-window", "-P", "-F", "#{window_id}", "-t", `=${session}:${opts.index ?? ""}`];
		// tmux otherwise inherits pi-super's long-running process cwd (often the pi-super
		// checkout), while the drawer explicitly promises that a blank cwd means home.
		args.push("-c", opts.cwd || homedir());
		if (opts.name) args.push("-n", opts.name);
		if (opts.command) args.push(opts.command);
		return (await this.run(args)).trim();
	}

	async killWindow(target: string): Promise<void> {
		await this.run(["kill-window", "-t", target]);
	}

	async renameWindow(target: string, name: string): Promise<void> {
		await this.run(["rename-window", "-t", target, name]);
	}

	async version(): Promise<string> {
		return (await this.run(["-V"])).trim();
	}
}
