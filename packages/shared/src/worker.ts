import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { equalSecrets } from "./crypto.js";

export interface AuthEnv {
	/** Shared secret that every MCP client must present. At least 32 characters. */
	MCP_BEARER_TOKEN?: string;
	/** Exactly "true" also accepts ?key=<token> in the URL. Off by default: URLs end up in logs. */
	ALLOW_KEY_IN_URL?: string;
}

const MIN_TOKEN_LENGTH = 32;

/**
 * The whole HTTP surface of a server: GET /health (open, says nothing useful)
 * and /mcp (always authenticated). Each request gets its own McpServer, so there
 * is no session state to leak between callers.
 */
export function createWorker<E extends AuthEnv>(options: {
	name: string;
	createServer: (env: E) => McpServer;
}): { fetch(request: Request, env: E): Promise<Response> } {
	return {
		async fetch(request, env) {
			const url = new URL(request.url);
			if (url.pathname === "/health" && request.method === "GET") return json({ ok: true, service: options.name }, 200);
			if (url.pathname !== "/mcp") return json({ error: "Not found" }, 404);

			const refusal = await authorise(request, url, env);
			if (refusal) return refusal;

			// No server-initiated messages and no sessions, so POST is all there is.
			if (request.method !== "POST") return json({ error: "Use POST" }, 405, { Allow: "POST" });

			const server = options.createServer(env);
			const transport = new WebStandardStreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: true,
			});
			await server.connect(transport);
			return transport.handleRequest(request);
		},
	};
}

async function authorise(request: Request, url: URL, env: AuthEnv): Promise<Response | undefined> {
	const expected = env.MCP_BEARER_TOKEN?.trim();
	if (!expected || expected.length < MIN_TOKEN_LENGTH) {
		return json({ error: `Server is locked: MCP_BEARER_TOKEN is missing or shorter than ${MIN_TOKEN_LENGTH} characters.` }, 503);
	}
	const header = /^Bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
	const given = header ?? (env.ALLOW_KEY_IN_URL === "true" ? url.searchParams.get("key") : null);
	if (given && (await equalSecrets(given, expected))) return undefined;
	return json({ error: "Missing or wrong token. Send Authorization: Bearer <token>." }, 401, { "WWW-Authenticate": "Bearer" });
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
	});
}
