#!/usr/bin/env node
import { existsSync, statSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureToken } from "./auth.js";
import { ensureGlassesToken, removeGlassesToken } from "./glasses.js";
import { defaultClientDir, defaultMetaDir, helpText, migrateLegacyStateDir, parseArgs } from "./config.js";
import { createServer } from "./server.js";
import { Tmux } from "./tmux.js";
import { PasskeyStore } from "./webauthn.js";

const moduleDir = dirname(fileURLToPath(import.meta.url));

async function main(): Promise<void> {
	let args: ReturnType<typeof parseArgs>;
	try {
		args = parseArgs(process.argv.slice(2));
	} catch (err) {
		process.stderr.write(`pi-super: ${String((err as Error).message)}\n\n${helpText()}`);
		process.exit(2);
	}
	if (args.help) {
		process.stdout.write(helpText());
		return;
	}

	migrateLegacyStateDir(args.stateDir);
	const token = ensureToken(args.stateDir, args.resetToken);
	if (args.resetToken) {
		process.stdout.write(`new token: ${token}\n`);
		return;
	}
	if (args.printUrl) {
		// Printing ?token=… once passkeys are the gate advertises a credential the server
		// will refuse — and invites pasting a still-powerful secret into a chat window.
		const store = new PasskeyStore(args.stateDir);
		// same rule the startup banner uses: in `passkey` mode the token opens nothing at
		// all, enrolled or not
		const tokenUsable = tokenOpensApp(args, store);
		process.stdout.write(
			tokenUsable
				? `http://${args.host}:${args.port}/?token=${token}\n`
				: `http://${args.host}:${args.port}/\n# passkey unlock — the token no longer opens the app (--allow-token to keep it working)\n`,
		);
		return;
	}

	if (args.pair) {
		const code = new PasskeyStore(args.stateDir).mintPairing(args.pair);
		const base = (args.publicUrl ?? `http://${args.host}:${args.port}`).replace(/\/+$/, "");
		process.stdout.write(
			`${base}/${code}\n` +
				`# or open ${base}/ and type ${code}\n` +
				`# one device, once, within 24 hours: it then stays signed in as "${args.pair}"\n`,
		);
		return;
	}

	if (args.glasses === "off") {
		process.stdout.write(removeGlassesToken(args.stateDir) ? "glasses token revoked\n" : "the glasses door was already closed\n");
		return;
	}
	if (args.glasses === "on") {
		if (args.simpleProject || !args.metaEnabled) {
			process.stderr.write("pi-super: --glasses talks to super: not with simple mode or --no-meta\n");
			process.exit(2);
		}
		const glassesToken = ensureGlassesToken(args.stateDir);
		// The Even app resolves the URL on the phone: loopback would be the phone itself.
		const url = args.publicUrl
			? `${args.publicUrl.replace(/\/+$/, "")}/v1/chat/completions`
			: "https://<this machine as your phone reaches it, e.g. its tailscale serve name>/v1/chat/completions";
		process.stdout.write(
			`Even app → Even AI → Agent configuration → Custom agent:\n` +
				`  URL:   ${url}\n` +
				`  Token: ${glassesToken}\n` +
				`# The token is as strong as the app (super runs commands): keep it on https,\n` +
				`# e.g. tailscale serve (the Even app refuses plain http to a hostname anyway).\n` +
				`# What you say is transcribed by Even's cloud ASR before it reaches super.\n` +
				`# The pi-super Even Hub plugin (glasses/, our own mic) takes the same token.\n` +
				`# Revoke with --glasses-off.\n`,
		);
		return;
	}

	if (args.listPasskeys || args.removePasskey || args.logout) {
		const store = new PasskeyStore(args.stateDir);
		if (args.removePasskey) {
			const removed = store.removeCredential(args.removePasskey);
			process.stdout.write(removed ? `removed ${args.removePasskey}\n` : `no such passkey: ${args.removePasskey}\n`);
		}
		if (args.logout) {
			store.revokeAllSessions();
			process.stdout.write("all passkey sessions revoked\n");
		}
		if (args.listPasskeys) {
			if (store.credentials.length === 0) process.stdout.write("no passkeys enrolled\n");
			for (const c of store.credentials) {
				process.stdout.write(`${c.label}\t${c.id.slice(0, 16)}…\tadded ${c.createdAt}\tlast used ${c.lastUsedAt ?? "never"}\n`);
			}
			for (const s of store.pairedDevices) {
				process.stdout.write(`${s.label}\tpaired device\tsince ${new Date(s.createdAt).toISOString()}\tuntil ${new Date(s.expiresAt).toISOString()}\n`);
			}
		}
		return;
	}

	const cfg = { ...args, clientDir: defaultClientDir(moduleDir), metaDir: defaultMetaDir(moduleDir) };
	if (cfg.muaddibHome && !existsSync(join(cfg.muaddibHome, "config.json"))) {
		process.stderr.write(`pi-super: --muaddib ${cfg.muaddibHome} has no config.json\n`);
		process.exit(2);
	}
	// muaddib does its work in its own sandbox: there is no tmux to need, start or check
	if (!cfg.muaddibHome) await prepareTmux(cfg);

	const server = createServer(cfg, token);
	server.http.listen(cfg.port, cfg.host, () => {
		server.resumeMeta();
		process.stdout.write(`pi-super listening on http://${cfg.host}:${cfg.port}\n`);
		if (cfg.muaddibHome) process.stdout.write(`  simple mode: voice-only chat, muaddib in ${cfg.muaddibHome}\n`);
		else if (cfg.simpleProject) process.stdout.write(`  simple mode: voice-only chat, super works in ${cfg.simpleProject}\n`);
		const store = new PasskeyStore(cfg.stateDir);
		const tokenUsable = tokenOpensApp(cfg, store);
		process.stdout.write(
			tokenUsable
				? `  open: http://${displayHost(cfg.host)}:${cfg.port}/?token=${token}\n`
				: `  open: http://${displayHost(cfg.host)}:${cfg.port}/ (passkey unlock)\n`,
		);
		if (cfg.simpleProject && !tokenUsable) {
			process.stdout.write(
				`  a device gets in through a one-time link: node ${process.argv.slice(1).join(" ")} --pair <name>\n` +
					`  paired: ${store.pairedDevices.map((s) => s.label).join(", ") || "none yet"}\n`,
			);
		} else if (store.enrolled && cfg.authMode !== "token") {
			process.stdout.write(
				`  passkey required (${store.credentials.length} enrolled${cfg.allowToken ? ", token still accepted" : ""})\n`,
			);
		} else {
			process.stdout.write("  no passkey enrolled yet — open the app and add one from the menu\n");
		}
		if (cfg.host !== "127.0.0.1" && cfg.host !== "localhost") {
			process.stdout.write("  ! bound off-loopback: terminal access == shell access, use TLS/VPN\n");
		}
	});

	const shutdown = () => {
		void server.close().then(() => process.exit(0));
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
}

/** Same rule as server.ts's passkeyRequired(): does the bearer token alone open the app? */
function tokenOpensApp(
	cfg: { authMode: string; allowToken: boolean; simpleProject?: string },
	store: PasskeyStore,
): boolean {
	if (cfg.authMode === "token" || cfg.allowToken) return true;
	return cfg.authMode === "auto" && !store.enrolled && !cfg.simpleProject;
}

async function prepareTmux(cfg: { socketArgs: string[]; simpleProject?: string; baseSession?: string }): Promise<void> {
	const tmux = new Tmux(cfg.socketArgs);
	try {
		await tmux.version();
	} catch {
		process.stderr.write("pi-super: cannot talk to tmux — is a tmux server running?\n");
		process.exit(1);
	}
	if (cfg.simpleProject) {
		if (!existsSync(cfg.simpleProject) || !statSync(cfg.simpleProject).isDirectory()) {
			process.stderr.write(`pi-super: --simple ${cfg.simpleProject} is not a directory\n`);
			process.exit(2);
		}
		// Simple mode owns its tmux (its own server, by default): nobody is going to start it
		// by hand on a box that is somebody's grandma's.
		const session = cfg.baseSession as string;
		if (!(await tmux.hasSession(session))) {
			await tmux.run(["new-session", "-d", "-s", session, "-c", cfg.simpleProject]);
			process.stdout.write(`pi-super: started tmux session ${session} (tmux ${cfg.socketArgs.join(" ")} attach)\n`);
		}
	}
	if ((await tmux.listSessions()).length === 0) {
		process.stderr.write("pi-super: no tmux sessions found — start tmux first\n");
		process.exit(1);
	}
}

function displayHost(host: string): string {
	if (host !== "0.0.0.0" && host !== "::") return host;
	for (const addrs of Object.values(networkInterfaces())) {
		for (const a of addrs ?? []) {
			if (a.family === "IPv4" && !a.internal) return a.address;
		}
	}
	return "localhost";
}

main().catch((err) => {
	process.stderr.write(`pi-super: ${String(err?.stack ?? err)}\n`);
	process.exit(1);
});
