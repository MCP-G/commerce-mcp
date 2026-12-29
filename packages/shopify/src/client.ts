import {
	ApiError,
	callJson,
	oauthErrorDetail,
	requireSettings,
	TokenCache,
	ToolError,
	withFreshToken,
} from "@commerce-mcp/shared";

export interface ShopifyEnv {
	/** "my-shop" or "my-shop.myshopify.com" */
	SHOPIFY_STORE?: string;
	/** Dev Dashboard app credentials: the way to set this up today. */
	SHOPIFY_CLIENT_ID?: string;
	SHOPIFY_CLIENT_SECRET?: string;
	/** Token of an older app made in the store admin. Used instead, if set. */
	SHOPIFY_ACCESS_TOKEN?: string;
}

/** Shopify supports each version for at least 12 months. This one: until 16 October 2027. */
export const API_VERSION = "2026-10";

interface GraphQLError {
	message?: string;
	extensions?: { code?: string };
}

const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class ShopifyClient {
	private readonly host: string;
	private readonly tokens: Pick<TokenCache, "get" | "clear">;

	constructor(
		env: ShopifyEnv,
		private readonly sleep: (ms: number) => Promise<void> = sleepFor
	) {
		const { SHOPIFY_STORE } = requireSettings(env, ["SHOPIFY_STORE"]);
		this.host = storeHost(SHOPIFY_STORE);

		const fixed = env.SHOPIFY_ACCESS_TOKEN?.trim();
		if (fixed) {
			this.tokens = { get: async () => fixed, clear: () => undefined };
		} else {
			const id = requireSettings(env, ["SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET"]);
			this.tokens = new TokenCache(`shopify|${this.host}|${id.SHOPIFY_CLIENT_ID}|${id.SHOPIFY_CLIENT_SECRET}`, () =>
				this.mint(id.SHOPIFY_CLIENT_ID, id.SHOPIFY_CLIENT_SECRET)
			);
		}
	}

	/** Run a query. This client only ever sends queries, never mutations. */
	async query<T>(document: string, variables: Record<string, unknown> = {}): Promise<T> {
		for (let attempt = 1; ; attempt++) {
			const { data } = await withFreshToken(this.tokens, (token) =>
				callJson<{ data?: T; errors?: GraphQLError[] | string }>(`https://${this.host}/admin/api/${API_VERSION}/graphql.json`, {
					service: "Shopify",
					method: "POST",
					headers: { "X-Shopify-Access-Token": token, "Content-Type": "application/json", Accept: "application/json" },
					body: JSON.stringify({ query: document, variables }),
					idempotent: true,
					errorDetail: (json) => describe((json as { errors?: GraphQLError[] | string }).errors),
					hint: (status) => (status === 401 ? "Check the app credentials." : status === 404 ? "Check SHOPIFY_STORE." : undefined),
				})
			);
			// GraphQL reports problems, including rate limits, inside a 200.
			if (!data.errors) {
				if (!data.data) throw new ToolError("Shopify answered without any data.");
				return data.data;
			}
			const codes = Array.isArray(data.errors) ? data.errors.map((e) => e.extensions?.code) : [];
			if (codes.includes("THROTTLED") && attempt < 3) {
				await this.sleep(2000 * attempt);
				continue;
			}
			const hint = codes.includes("ACCESS_DENIED") ? " The app is missing an access scope; see the Shopify README." : "";
			throw new ApiError(`Shopify refused the query: ${describe(data.errors)}${hint}`, 400);
		}
	}

	private async mint(clientId: string, clientSecret: string) {
		const { data } = await callJson<{ access_token?: string; expires_in?: number }>(`https://${this.host}/admin/oauth/access_token`, {
			service: "Shopify sign-in",
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
			body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }).toString(),
			idempotent: true,
			errorDetail: oauthErrorDetail,
			hint: () => "The app must be installed on the store, and both must belong to the same Shopify organisation.",
		});
		if (!data.access_token) throw new ToolError("Shopify sign-in answered without an access token.");
		return { value: data.access_token, expiresInSeconds: data.expires_in ?? 3600 };
	}
}

/** Only ever talk to a *.myshopify.com host: the credentials go wherever this points. */
export function storeHost(store: string): string {
	const name = store
		.toLowerCase()
		.replace(/^https?:\/\//, "")
		.replace(/\/+$/, "")
		.replace(/\.myshopify\.com$/, "");
	if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
		throw new ToolError('SHOPIFY_STORE must be the myshopify name, e.g. "my-shop" or "my-shop.myshopify.com".');
	}
	return `${name}.myshopify.com`;
}

function describe(errors: GraphQLError[] | string | undefined): string {
	const text = typeof errors === "string" ? errors : (errors ?? []).map((e) => e.message).filter(Boolean).join("; ");
	return (text || "no reason given").slice(0, 400);
}
