import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		// Only exists inside the Workers runtime. The stub is just the base class.
		alias: { "cloudflare:workers": fileURLToPath(new URL("./packages/amazon/test/workers-stub.ts", import.meta.url)) },
	},
	test: { include: ["packages/*/test/**/*.test.ts"] },
});
