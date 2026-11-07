import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
	root: "src/client",
	base: "./",
	build: {
		outDir: "../../dist/client",
		emptyOutDir: true,
		target: "es2022",
		rollupOptions: {
			// two pages, one codebase: the full app, and simple mode's voice-only chat
			// (docs/simple.md). The server picks which one it serves.
			input: {
				index: resolve(import.meta.dirname, "src/client/index.html"),
				simple: resolve(import.meta.dirname, "src/client/simple.html"),
			},
		},
	},
});
