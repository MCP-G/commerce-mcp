import {
	ApiError,
	buildUrl,
	call,
	callJson,
	oauthErrorDetail,
	requireSettings,
	TokenCache,
	ToolError,
	withFreshToken,
	type Query,
} from "@commerce-mcp/shared";

export interface AmazonEnv {
	/** Login with Amazon (LWA) credentials of your SP-API app. */
	LWA_CLIENT_ID?: string;
	LWA_CLIENT_SECRET?: string;
	LWA_REFRESH_TOKEN?: string;
	AMAZON_SELLER_ID?: string;
	/** e.g. A1F83G8C2ARO7P (UK), ATVPDKIKX0DER (US) */
	AMAZON_MARKETPLACE_ID?: string;
	/** na, eu or fe */
	AMAZON_REGION?: string;
}

/** A fixed list, so a wrong setting cannot send the access token somewhere else. */
export const ENDPOINTS: Readonly<Record<string, string>> = {
	na: "https://sellingpartnerapi-na.amazon.com",
	eu: "https://sellingpartnerapi-eu.amazon.com",
	fe: "https://sellingpartnerapi-fe.amazon.com",
};

const MAX_REPORT_BYTES = 10 * 1024 * 1024;

/** SP-API needs only an LWA access token. AWS keys and SigV4 signing were dropped in October 2023. */
export class AmazonClient {
	readonly sellerId: string;
	readonly marketplaceId: string;
	private readonly base: string;
	private readonly settings;
	private readonly tokens: TokenCache;

	constructor(env: AmazonEnv) {
		const s = requireSettings(env, [
			"LWA_CLIENT_ID",
			"LWA_CLIENT_SECRET",
			"LWA_REFRESH_TOKEN",
			"AMAZON_SELLER_ID",
			"AMAZON_MARKETPLACE_ID",
			"AMAZON_REGION",
		]);
		const base = ENDPOINTS[s.AMAZON_REGION.toLowerCase()];
		if (!base) throw new ToolError("AMAZON_REGION must be na, eu or fe.");
		this.base = base;
		this.settings = s;
		this.sellerId = s.AMAZON_SELLER_ID;
		this.marketplaceId = s.AMAZON_MARKETPLACE_ID;
		this.tokens = new TokenCache(`amazon|${s.LWA_CLIENT_ID}|${s.LWA_REFRESH_TOKEN}`, () => this.mint());
	}

	get<T>(path: string, query?: Query): Promise<T> {
		return this.send<T>("GET", path, query);
	}

	/** POST or PATCH. Never repeated after a timeout or a 5xx, because it may already have worked. */
	async send<T>(method: "GET" | "POST" | "PATCH", path: string, query?: Query, body?: unknown): Promise<T> {
		const url = buildUrl(this.base, path, query);
		return withFreshToken(this.tokens, async (token) => {
			const response = await call(url, {
				service: "Amazon",
				method,
				headers: {
					"x-amz-access-token": token,
					"x-amz-date": new Date().toISOString().replace(/[-:]|\.\d{3}/g, ""),
					"user-agent": "commerce-mcp/0.1.0 (Language=TypeScript; Platform=CloudflareWorkers)",
					Accept: "application/json",
					...(body === undefined ? {} : { "Content-Type": "application/json" }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				errorDetail: amazonErrorDetail,
				hint: (status) =>
					status === 403
						? "Check the app's roles, that it was re-authorised after any role change, and AMAZON_REGION."
						: status === 429
							? "Amazon's rate limit was reached. Wait before trying again."
							: undefined,
			});
			const text = await response.text();
			if (!text) return undefined as T; // 204, e.g. shipment confirmation
			try {
				return JSON.parse(text) as T;
			} catch {
				throw new ApiError("Amazon answered with something other than JSON.", method === "GET" ? response.status : undefined);
			}
		});
	}

	/** Fetch a report file from its pre-signed address. That address is a credential, so it is never returned. */
	async downloadReport(documentId: string): Promise<string> {
		const doc = await this.get<{ url?: string; compressionAlgorithm?: string }>(
			`/reports/2021-06-30/documents/${encodeURIComponent(documentId)}`
		);
		if (!doc.url?.startsWith("https://")) throw new ToolError("Amazon did not give a download address for this report.");
		let file: Response;
		try {
			file = await fetch(doc.url, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
		} catch {
			throw new ApiError("The report file could not be downloaded (network error or timeout).");
		}
		if (!file.ok || !file.body) throw new ApiError(`The report file could not be downloaded (${file.status}).`, file.status);
		const body = doc.compressionAlgorithm === "GZIP" ? file.body.pipeThrough(new DecompressionStream("gzip")) : file.body;
		const charset = /charset=["']?([\w-]+)/i.exec(file.headers.get("content-type") ?? "")?.[1]?.toLowerCase() ?? "utf-8";
		return readText(body, charset.replace(/^cp(\d+)$/, "windows-$1"));
	}

	private async mint() {
		const { data } = await callJson<{ access_token?: string; expires_in?: number }>("https://api.amazon.com/auth/o2/token", {
			service: "Amazon sign-in",
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: this.settings.LWA_REFRESH_TOKEN,
				client_id: this.settings.LWA_CLIENT_ID,
				client_secret: this.settings.LWA_CLIENT_SECRET,
			}).toString(),
			idempotent: true,
			errorDetail: oauthErrorDetail,
			hint: () => "Check the LWA credentials. SP-API client secrets expire and must be rotated in Seller Central.",
		});
		if (!data.access_token) throw new ToolError("Amazon sign-in answered without an access token.");
		return { value: data.access_token, expiresInSeconds: data.expires_in ?? 3600 };
	}
}

async function readText(body: ReadableStream<Uint8Array>, charset: string): Promise<string> {
	let decoder: TextDecoder;
	try {
		decoder = new TextDecoder(charset);
	} catch {
		decoder = new TextDecoder();
	}
	const reader = body.getReader();
	let text = "";
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		size += value.byteLength;
		if (size > MAX_REPORT_BYTES) {
			await reader.cancel();
			throw new ToolError("This report is over 10 MB, too large to read here. Request a shorter date range.");
		}
		text += decoder.decode(value, { stream: true });
	}
}

function amazonErrorDetail(json: unknown): string | undefined {
	const { errors } = json as { errors?: Array<{ code?: string; message?: string }> };
	return errors?.map((e) => [e.code, e.message].filter(Boolean).join(": ")).join("; ");
}
