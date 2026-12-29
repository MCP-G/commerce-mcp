import {
	ApiError,
	basicAuth,
	buildUrl,
	call,
	callJson,
	forgetTokens,
	oauthErrorDetail,
	requireSettings,
	sha256,
	toBase64Url,
	TokenCache,
	ToolError,
	withFreshToken,
	type Query,
} from "@commerce-mcp/shared";

export interface XeroEnv {
	XERO_CLIENT_ID?: string;
	XERO_CLIENT_SECRET?: string;
	XERO_TENANT_ID?: string;
	/** Only the starting point: Xero replaces it on first use. The live one is in KV. */
	XERO_REFRESH_TOKEN?: string;
	XERO_TOKENS?: KVNamespace;
}

const TOKEN_URL = "https://identity.xero.com/connect/token";
const API = "https://api.xero.com/api.xro/2.0";

export const REFRESH_KEY = "xero:refresh:v1";
export const ACCESS_KEY = "xero:access:v1";

interface StoredRefresh {
	token: string;
	/** Fingerprint of the XERO_REFRESH_TOKEN secret this chain started from. */
	seed: string;
}
interface StoredAccess {
	token: string;
	expiresAt: number;
	seed: string;
}

export { forgetTokens };

/**
 * Xero gives out a new refresh token with every refresh and retires the old one
 * after a 30-minute grace period; unused ones die after 60 days. So the newest
 * token must be saved before anything else happens, under its own key with no
 * expiry. Losing it means sending the user through the OAuth flow again.
 */
export class XeroClient {
	private readonly settings;
	private readonly kv: KVNamespace;
	private readonly tokens: TokenCache;
	/** Set after a 401, to skip the KV copy of the access token too. */
	private distrustStored = false;

	constructor(env: XeroEnv) {
		this.settings = requireSettings(env, ["XERO_CLIENT_ID", "XERO_CLIENT_SECRET", "XERO_TENANT_ID", "XERO_REFRESH_TOKEN"]);
		if (!env.XERO_TOKENS) throw new ToolError("The XERO_TOKENS KV binding is missing. See the Xero README, step 4.");
		this.kv = env.XERO_TOKENS;
		this.tokens = new TokenCache(`xero|${this.settings.XERO_CLIENT_ID}|${this.settings.XERO_REFRESH_TOKEN}`, () => this.mint());
	}

	async get<T>(path: string, query?: Query): Promise<T> {
		const url = buildUrl(API, path, query);
		const cache = {
			get: () => this.tokens.get(),
			clear: () => {
				this.distrustStored = true;
				this.tokens.clear();
			},
		};
		return withFreshToken(cache, async (token) => {
			const { data } = await callJson<T>(url, {
				service: "Xero",
				headers: { Authorization: `Bearer ${token}`, "Xero-tenant-id": this.settings.XERO_TENANT_ID, Accept: "application/json" },
				errorDetail: xeroErrorDetail,
				hint: (status) =>
					status === 401 || status === 403
						? "Check XERO_TENANT_ID, and that the app was authorised with the scopes in the Xero README."
						: status === 429
							? "Xero's rate limit was reached. Wait a minute and try again."
							: undefined,
			});
			return data;
		});
	}

	private async mint(): Promise<{ value: string; expiresInSeconds: number }> {
		const seed = toBase64Url(await sha256(this.settings.XERO_REFRESH_TOKEN));

		if (!this.distrustStored) {
			const access = await this.kv.get<StoredAccess>(ACCESS_KEY, "json");
			// TokenCache takes 60 seconds off, so only accept one with time left after that.
			if (access?.seed === seed && access.expiresAt > Date.now() + 90_000) {
				return { value: access.token, expiresInSeconds: (access.expiresAt - Date.now()) / 1000 };
			}
		}

		const stored = await this.kv.get<StoredRefresh>(REFRESH_KEY, "json");
		// A different seed means someone set a new secret after re-authorising: use that.
		const current = stored?.seed === seed ? stored.token : this.settings.XERO_REFRESH_TOKEN;
		try {
			return await this.refresh(current, seed);
		} catch (error) {
			// Another Worker may have refreshed at the same moment. If KV has moved on, use its token.
			const latest = await this.kv.get<StoredRefresh>(REFRESH_KEY, "json");
			if (error instanceof ApiError && error.status === 400 && latest?.seed === seed && latest.token !== current) {
				return this.refresh(latest.token, seed);
			}
			throw error;
		}
	}

	private async refresh(refreshToken: string, seed: string): Promise<{ value: string; expiresInSeconds: number }> {
		const response = await call(TOKEN_URL, {
			service: "Xero sign-in",
			method: "POST",
			headers: {
				Authorization: basicAuth(this.settings.XERO_CLIENT_ID, this.settings.XERO_CLIENT_SECRET),
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
			},
			body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }).toString(),
			// Safe to repeat: Xero accepts the previous token again for 30 minutes.
			idempotent: true,
			errorDetail: oauthErrorDetail,
			hint: () => "If this persists, repeat the authorisation step in the Xero README and set XERO_REFRESH_TOKEN again.",
		});
		const body = (await response.json().catch(() => ({}))) as {
			access_token?: string;
			refresh_token?: string;
			expires_in?: number;
		};
		if (!body.access_token) throw new ToolError("Xero sign-in answered without an access token.");

		if (body.refresh_token && body.refresh_token !== refreshToken) {
			await this.kv.put(REFRESH_KEY, JSON.stringify({ token: body.refresh_token, seed } satisfies StoredRefresh));
		}
		const expiresInSeconds = body.expires_in ?? 1800;
		await this.kv.put(
			ACCESS_KEY,
			JSON.stringify({ token: body.access_token, seed, expiresAt: Date.now() + expiresInSeconds * 1000 } satisfies StoredAccess),
			{ expirationTtl: Math.max(60, Math.floor(expiresInSeconds)) }
		);
		this.distrustStored = false;
		return { value: body.access_token, expiresInSeconds };
	}
}

function xeroErrorDetail(json: unknown): string | undefined {
	const body = json as { Message?: string; Detail?: string; Elements?: Array<{ ValidationErrors?: Array<{ Message?: string }> }> };
	const validation = body.Elements?.flatMap((e) => e.ValidationErrors ?? []).map((v) => v.Message);
	return validation?.filter(Boolean).join("; ") || body.Detail || body.Message;
}
