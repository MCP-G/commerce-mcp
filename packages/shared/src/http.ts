import { ApiError } from "./errors.js";

export type QueryValue = string | number | boolean | undefined;
export type Query = Record<string, QueryValue | readonly string[]>;

/**
 * Build a URL with every value percent-encoded. URLSearchParams is avoided on
 * purpose: it writes a space as "+", which some of these APIs read literally.
 * Arrays become one comma-separated value; an item containing a comma is
 * refused because it would silently turn into two items.
 */
export function buildUrl(base: string, path: string, query: Query = {}): string {
	const parts: string[] = [];
	for (const [key, value] of Object.entries(query)) {
		if (value === undefined || value === "") continue;
		let text: string;
		if (Array.isArray(value)) {
			if (value.length === 0) continue;
			const bad = value.find((v) => v.includes(","));
			if (bad !== undefined) throw new ApiError(`"${bad}" contains a comma, which this API cannot take in a list.`);
			text = value.join(",");
		} else {
			text = String(value);
		}
		parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(text)}`);
	}
	return `${base}${path}${parts.length ? `?${parts.join("&")}` : ""}`;
}

export interface CallOptions {
	/** Name used in error messages, e.g. "Xero". */
	service: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string;
	/**
	 * True when repeating the call cannot change anything twice. Defaults to true
	 * for GET only. Other calls are retried on 429 (the API refused the request
	 * before doing any work) but never after a 5xx or a timeout.
	 */
	idempotent?: boolean;
	timeoutMs?: number;
	/** Pull a short, human-readable reason out of the API's JSON error body. */
	errorDetail?: (json: unknown) => string | undefined;
	/** Extra advice for particular statuses. */
	hint?: (status: number) => string | undefined;
	/** Injected in tests. */
	sleep?: (ms: number) => Promise<void>;
}

const MAX_ATTEMPTS = 3;
const MAX_WAIT_MS = 10_000;

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Make a request; resolve with a 2xx response or throw an ApiError. */
export async function call(url: string, options: CallOptions): Promise<Response> {
	const method = options.method ?? "GET";
	const idempotent = options.idempotent ?? method === "GET";
	const sleep = options.sleep ?? realSleep;
	const where = `${options.service} ${method} ${new URL(url).pathname}`;

	for (let attempt = 1; ; attempt++) {
		const lastAttempt = attempt >= MAX_ATTEMPTS;
		let response: Response;
		try {
			response = await fetch(url, {
				method,
				headers: options.headers,
				body: options.body,
				// Following a redirect could hand credentials to another host.
				redirect: "manual",
				signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
			});
		} catch {
			if (idempotent && !lastAttempt) {
				await sleep(backoff(attempt));
				continue;
			}
			throw new ApiError(`${where} got no response (network error or timeout).`);
		}

		if (response.ok) return response;

		const retryable = response.status === 429 || (idempotent && response.status >= 500);
		if (retryable && !lastAttempt) {
			await response.body?.cancel();
			await sleep(retryAfter(response) ?? backoff(attempt));
			continue;
		}
		throw await toApiError(response, where, options);
	}
}

/** As call(), then parse JSON. A 2xx that is not JSON is an error, not data. */
export async function callJson<T>(url: string, options: CallOptions): Promise<{ data: T; response: Response }> {
	const response = await call(url, options);
	const text = await response.text();
	try {
		return { data: JSON.parse(text) as T, response };
	} catch {
		throw new ApiError(
			`${options.service} answered ${response.status} but the body was not JSON. Check the configured address.`,
			response.status
		);
	}
}

function backoff(attempt: number): number {
	return 1000 * 2 ** (attempt - 1);
}

function retryAfter(response: Response): number | undefined {
	const seconds = Number(response.headers.get("retry-after") ?? "");
	return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_WAIT_MS) : undefined;
}

async function toApiError(response: Response, where: string, options: CallOptions): Promise<ApiError> {
	if (response.status >= 300 && response.status < 400) {
		return new ApiError(`${where} answered with a redirect (${response.status}), which is refused. Check the configured address.`, response.status);
	}
	let detail: string | undefined;
	try {
		detail = options.errorDetail?.(JSON.parse(await response.text()))?.replace(/\s+/g, " ").trim().slice(0, 400);
	} catch {
		// Not JSON, or not the expected shape: say nothing rather than echo it.
	}
	const hint = options.hint?.(response.status);
	return new ApiError(
		`${where} failed (${response.status})${detail ? `: ${detail}` : ""}${hint ? ` ${hint}` : ""}`,
		response.status
	);
}

/** OAuth token endpoints: only the standard error fields are ever repeated. */
export function oauthErrorDetail(json: unknown): string | undefined {
	const { error, error_description } = (json ?? {}) as { error?: unknown; error_description?: unknown };
	const parts = [error, error_description].filter((x): x is string => typeof x === "string");
	return parts.length ? parts.join(": ") : undefined;
}

export function basicAuth(user: string, password: string): string {
	const bytes = new TextEncoder().encode(`${user}:${password}`);
	return `Basic ${btoa(String.fromCharCode(...bytes))}`;
}

const tokenStore = new Map<string, { value: string; expiresAt: number }>();

/** For tests. */
export function forgetTokens(): void {
	tokenStore.clear();
}

/**
 * Keeps a short-lived access token in this Worker instance's memory, so not
 * every request has to mint one. Nothing is written to disk or KV.
 *
 * Only the finished token is shared between requests. The in-flight promise
 * stays on the instance, because Workers do not let one request wait on
 * another request's I/O.
 */
export class TokenCache {
	private pending?: Promise<string>;

	constructor(
		/** Identifies the credentials, so a changed secret never reuses an old token. */
		private readonly key: string,
		private readonly mint: () => Promise<{ value: string; expiresInSeconds: number }>
	) {}

	async get(): Promise<string> {
		const cached = tokenStore.get(this.key);
		if (cached && cached.expiresAt > Date.now()) return cached.value;
		this.pending ??= this.mint()
			.then(({ value, expiresInSeconds }) => {
				tokenStore.set(this.key, { value, expiresAt: Date.now() + Math.max(expiresInSeconds - 60, 0) * 1000 });
				return value;
			})
			.finally(() => {
				this.pending = undefined;
			});
		return this.pending;
	}

	clear(): void {
		tokenStore.delete(this.key);
	}
}

/** Run a call; if the token was rejected (401), mint a new one and try once more. */
export async function withFreshToken<T>(tokens: Pick<TokenCache, "get" | "clear">, run: (token: string) => Promise<T>): Promise<T> {
	try {
		return await run(await tokens.get());
	} catch (error) {
		if (!(error instanceof ApiError) || error.status !== 401) throw error;
		tokens.clear();
		return run(await tokens.get());
	}
}
