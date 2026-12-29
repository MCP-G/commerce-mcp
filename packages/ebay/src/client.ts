import { basicAuth, buildUrl, callJson, oauthErrorDetail, requireSettings, TokenCache, ToolError, withFreshToken, type Query } from "@commerce-mcp/shared";

export interface EbayEnv {
	EBAY_CLIENT_ID?: string;
	EBAY_CLIENT_SECRET?: string;
	/** From eBay's consent flow. Lasts about 18 months and does not rotate. */
	EBAY_REFRESH_TOKEN?: string;
	/** e.g. EBAY_GB, EBAY_US, EBAY_DE */
	EBAY_MARKETPLACE_ID?: string;
}

const API = "https://api.ebay.com";

/** Read-only scopes. The access token this server holds cannot change a listing or an order. */
export const SCOPES = [
	"https://api.ebay.com/oauth/api_scope/sell.inventory.readonly",
	"https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly",
	"https://api.ebay.com/oauth/api_scope/sell.account.readonly",
	"https://api.ebay.com/oauth/api_scope/sell.analytics.readonly",
];

export class EbayClient {
	readonly marketplace: string;
	private readonly settings;
	private readonly tokens: TokenCache;

	constructor(env: EbayEnv) {
		this.settings = requireSettings(env, ["EBAY_CLIENT_ID", "EBAY_CLIENT_SECRET", "EBAY_REFRESH_TOKEN", "EBAY_MARKETPLACE_ID"]);
		this.marketplace = this.settings.EBAY_MARKETPLACE_ID;
		if (!/^EBAY_[A-Z_]+$/.test(this.marketplace)) throw new ToolError("EBAY_MARKETPLACE_ID must look like EBAY_GB or EBAY_US.");
		this.tokens = new TokenCache(`ebay|${this.settings.EBAY_CLIENT_ID}|${this.settings.EBAY_REFRESH_TOKEN}`, () => this.mint());
	}

	get<T>(path: string, query?: Query): Promise<T> {
		const url = buildUrl(API, path, query);
		return withFreshToken(this.tokens, async (token) => {
			const { data } = await callJson<T>(url, {
				service: "eBay",
				headers: { Authorization: `Bearer ${token}`, "X-EBAY-C-MARKETPLACE-ID": this.marketplace, Accept: "application/json" },
				errorDetail: ebayErrorDetail,
				hint: (status) => (status === 403 ? "The refresh token may not have been granted the scopes in the eBay README." : undefined),
			});
			return data;
		});
	}

	private async mint() {
		const { data } = await callJson<{ access_token?: string; expires_in?: number }>(`${API}/identity/v1/oauth2/token`, {
			service: "eBay sign-in",
			method: "POST",
			headers: {
				Authorization: basicAuth(this.settings.EBAY_CLIENT_ID, this.settings.EBAY_CLIENT_SECRET),
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
			},
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: this.settings.EBAY_REFRESH_TOKEN,
				scope: SCOPES.join(" "),
			}).toString(),
			idempotent: true,
			errorDetail: oauthErrorDetail,
			hint: () => "Check the client id and secret, and that the refresh token is current and was granted these scopes.",
		});
		if (!data.access_token) throw new ToolError("eBay sign-in answered without an access token.");
		return { value: data.access_token, expiresInSeconds: data.expires_in ?? 7200 };
	}
}

function ebayErrorDetail(json: unknown): string | undefined {
	const { errors } = json as { errors?: Array<{ errorId?: number; message?: string; longMessage?: string }> };
	return errors?.map((e) => `${e.longMessage ?? e.message ?? "no message"}${e.errorId ? ` (eBay error ${e.errorId})` : ""}`).join("; ");
}
