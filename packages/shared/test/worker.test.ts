import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, test } from "vitest";
import { addTool, createWorker, ok, type AuthEnv } from "../src/index.js";
import { callTool, post, TEST_TOKEN } from "../src/testing.js";

let built = 0;
const worker = createWorker<AuthEnv>({
	name: "demo-mcp",
	createServer: () => {
		built++;
		const server = new McpServer({ name: "demo", version: "0" });
		addTool(server, "demo_boom", { title: "Boom", description: "Throws", input: {} }, async () => {
			throw new Error("secret-in-a-stack-trace");
		});
		addTool(server, "demo_ok", { title: "Ok", description: "Works", input: {} }, async () => ok("fine"));
		return server;
	},
});
const env: AuthEnv = { MCP_BEARER_TOKEN: TEST_TOKEN };
const list = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

test("a request without the right token is refused before a server is even built", async () => {
	const before = built;
	for (const authorization of ["", "Bearer wrong", `Basic ${TEST_TOKEN}`, `Bearer ${TEST_TOKEN}x`, `Bearer ${TEST_TOKEN.slice(0, -1)}`]) {
		expect((await post(worker, env, list, { authorization })).status).toBe(401);
	}
	expect(built).toBe(before);
});

test("the right token is accepted", async () => {
	expect((await post(worker, env, list)).status).toBe(200);
});

test("with no token configured, or a short one, everything is refused", async () => {
	expect((await post(worker, {}, list, { authorization: "Bearer " })).status).toBe(503);
	expect((await post(worker, { MCP_BEARER_TOKEN: "" }, list, { authorization: "Bearer undefined" })).status).toBe(503);
	expect((await post(worker, { MCP_BEARER_TOKEN: "short" }, list, { authorization: "Bearer short" })).status).toBe(503);
});

test("?key= works only when switched on", async () => {
	const path = `/mcp?key=${TEST_TOKEN}`;
	expect((await post(worker, env, list, { authorization: "" }, path)).status).toBe(401);
	expect((await post(worker, { ...env, ALLOW_KEY_IN_URL: "true" }, list, { authorization: "" }, path)).status).toBe(200);
	expect((await post(worker, { ...env, ALLOW_KEY_IN_URL: "true" }, list, { authorization: "" }, "/mcp?key=nope")).status).toBe(401);
});

test("only /health is open, and it gives nothing away", async () => {
	const health = await worker.fetch(new Request("https://mcp.test/health"), {});
	expect(await health.json()).toEqual({ ok: true, service: "demo-mcp" });
	for (const path of ["/", "/sse", "/mcp/", "/MCP", "/mcp/x"]) expect((await post(worker, env, list, {}, path)).status).toBe(404);
	expect((await worker.fetch(new Request("https://mcp.test/mcp"), env)).status).toBe(401);
});

test("an unexpected error does not leak its message", async () => {
	const result = await callTool(worker, env, "demo_boom");
	expect(result.isError).toBe(true);
	expect(result.text).not.toContain("secret");
});

test("unknown arguments are an error, not ignored", async () => {
	expect((await callTool(worker, env, "demo_ok", { surprise: 1 })).isError).toBe(true);
	expect((await callTool(worker, env, "demo_ok")).isError).toBeFalsy();
});
