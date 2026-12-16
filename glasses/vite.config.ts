import { defineConfig } from "vite";

// The call itself is pi-super's own client code (../src/client/voice.ts), imported rather
// than copied, so the glasses and the app cannot drift apart.
//
// PI_SUPER_FAKE_EVEN_SDK swaps the Even app bridge for a stand-in, so tests/glasses-e2e.mjs
// can drive the plugin in plain Chrome.
const fake = process.env.PI_SUPER_FAKE_EVEN_SDK;
export default defineConfig({
	base: "./",
	resolve: fake ? { alias: { "@evenrealities/even_hub_sdk": fake } } : {},
	server: { host: true, port: 5173, fs: { allow: [".."] } },
	build: { target: "es2022" },
});
