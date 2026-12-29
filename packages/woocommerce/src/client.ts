import { basicAuth, buildUrl, callJson, requireSettings, ToolError, type Query } from "@commerce-mcp/shared";

export interface WooEnv {
	/** Final address of the shop, https only, e.g. https://shop.example.com */
	WC_STORE_URL?: string;
	WC_CONSUMER_KEY?: string;
	WC_CONSUMER_SECRET?: string;
}

export interface WooList<T> {
	items: T[];
	total?: number;
	totalPages?: number;
}

export class WooClient {
	private readonly base: string;
	private readonly auth: string;

	constructor(env: WooEnv) {
		const s = requireSettings(env, ["WC_STORE_URL", "WC_CONSUMER_KEY", "WC_CONSUMER_SECRET"]);
		this.base = `${storeUrl(s.WC_STORE_URL)}/wp-json/wc/v3`;
		this.auth = basicAuth(s.WC_CONSUMER_KEY, s.WC_CONSUMER_SECRET);
	}

	async get<T>(path: string, query?: Query): Promise<T> {
		return (await this.fetch<T>(path, query)).data;
	}

	/** WooCommerce puts the totals in headers. Dropping them hides truncation. */
	async list<T>(path: string, query?: Query): Promise<WooList<T>> {
		const { data, response } = await this.fetch<T[]>(path, query);
		if (!Array.isArray(data)) throw new ToolError("WooCommerce did not return a list.");
		return { items: data, total: header(response, "x-wp-total"), totalPages: header(response, "x-wp-totalpages") };
	}

	private fetch<T>(path: string, query?: Query) {
		return callJson<T>(buildUrl(this.base, path, query), {
			service: "WooCommerce",
			headers: { Authorization: this.auth, Accept: "application/json" },
			errorDetail: (json) => (json as { message?: string }).message,
			hint: (status) =>
				status === 401
					? "Check the consumer key and secret. Some hosts strip the Authorization header before WordPress sees it."
					: status === 403
						? "The key may lack Read permission, or a firewall may be blocking the request."
						: undefined,
		});
	}
}

/** Basic auth sends the key with every request, so plain http is refused. */
export function storeUrl(text: string): string {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new ToolError("WC_STORE_URL is not a valid address. Example: https://shop.example.com");
	}
	if (url.protocol !== "https:") throw new ToolError("WC_STORE_URL must start with https://. Plain http would expose the API key.");
	if (url.username || url.password || url.search || url.hash) throw new ToolError("WC_STORE_URL must be just the shop's address.");
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function header(response: Response, name: string): number | undefined {
	const value = response.headers.get(name);
	return value !== null && /^\d+$/.test(value) ? Number(value) : undefined;
}
