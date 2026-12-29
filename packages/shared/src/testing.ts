/** Test helpers. Not imported by any server. */

export const TEST_TOKEN = "test-token-that-is-long-enough-0123456789";

export interface Recorded {
	method: string;
	url: URL;
	headers: Headers;
	body: string;
}

type Reply = Response | Record<string, unknown> | unknown[];

/** Replace global fetch. Every request must match a route, so nothing can reach the network. */
export function mockFetch(routes: (request: Recorded) => Reply | undefined | Promise<Reply | undefined>): Recorded[] {
	const seen: Recorded[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const request: Recorded = {
			method: init?.method ?? "GET",
			url: new URL(String(input)),
			headers: new Headers(init?.headers),
			body: String(init?.body ?? ""),
		};
		seen.push(request);
		const reply = await routes(request);
		if (reply === undefined) throw new Error(`Unmocked request: ${request.method} ${request.url}`);
		return reply instanceof Response ? reply : Response.json(reply);
	}) as typeof fetch;
	return seen;
}

type Worker<E> = { fetch(request: Request, env: E): Promise<Response> };

export function post<E>(worker: Worker<E>, env: E, body: unknown, headers: Record<string, string> = {}, path = "/mcp") {
	return worker.fetch(
		new Request(`https://mcp.test${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				authorization: `Bearer ${TEST_TOKEN}`,
				...headers,
			},
			body: JSON.stringify(body),
		}),
		env
	);
}

export interface CallResult {
	isError?: boolean;
	text: string;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	data: any;
}

/** Call a tool through the worker's real HTTP entry point. */
export async function callTool<E>(worker: Worker<E>, env: E, name: string, args: unknown = {}): Promise<CallResult> {
	const response = await post(worker, env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
	const { result, error } = (await response.json()) as {
		result?: { isError?: boolean; content: Array<{ text: string }>; structuredContent?: unknown };
		error?: { message: string };
	};
	if (error) return { isError: true, text: error.message, data: undefined };
	return { isError: result!.isError, text: result!.content[0]!.text, data: result!.structuredContent };
}

export interface ListedTool {
	name: string;
	description: string;
	annotations: { readOnlyHint?: boolean; destructiveHint?: boolean };
	inputSchema: { properties: Record<string, unknown> };
}

export async function listTools<E>(worker: Worker<E>, env: E): Promise<ListedTool[]> {
	const response = await post(worker, env, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
	return ((await response.json()) as { result: { tools: ListedTool[] } }).result.tools;
}
