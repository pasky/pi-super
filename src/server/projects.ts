import { execFile } from "node:child_process";
import { homedir } from "node:os";

/** pi-side-agents worktrees live next to their repo as `<repo>-agent-worktree-N`. */
const WORKTREE_RE = /-agent-worktree-(\d+)$/;

export interface Project {
	/** repo top level (worktrees folded into their repo), or the path itself outside git */
	root: string;
	/** short display name for the group header */
	label: string;
	/** side-agent worktree number, when the pane sits in one */
	worktree?: number;
}

/** ~/projects/x -> x, ~/src/x -> src/x, $HOME -> ~, other home paths -> ~/... */
export function prettyPath(path: string, home = homedir()): string {
	if (path.startsWith(`${home}/projects/`)) return path.slice(home.length + "/projects/".length);
	if (path.startsWith(`${home}/src/`)) return `src/${path.slice(home.length + "/src/".length)}`;
	if (path === home) return "~";
	if (path.startsWith(`${home}/`)) return `~/${path.slice(home.length + 1)}`;
	return path;
}

export function foldWorktree(top: string, home = homedir()): Project {
	const m = WORKTREE_RE.exec(top);
	const root = m ? top.slice(0, m.index) : top;
	return { root, label: prettyPath(root, home), ...(m ? { worktree: Number(m[1]) } : {}) };
}

function gitTop(path: string): Promise<string> {
	return new Promise((resolve) => {
		execFile("git", ["-C", path, "rev-parse", "--show-toplevel"], { timeout: 2000, killSignal: "SIGKILL" }, (err, out) =>
			resolve(err ? "" : String(out).trim()),
		);
	});
}

// The window list is polled every second or so per client, and a git spawn per pane per
// poll would be absurd; a pane's repo practically never changes under a given cwd.
const TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; project: Promise<Project> }>();

export function projectOf(path: string): Promise<Project> {
	const hit = cache.get(path);
	if (hit && Date.now() - hit.at < TTL_MS) return hit.project;
	if (cache.size > 500) cache.clear();
	const project = gitTop(path).then((top) => foldWorktree(top || path));
	cache.set(path, { at: Date.now(), project });
	return project;
}
