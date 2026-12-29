import { forgetTokens } from "@commerce-mcp/shared";
import { callTool, listTools, mockFetch, post, TEST_TOKEN, type Recorded } from "@commerce-mcp/shared/testing";
import { beforeEach, expect, test, vi } from "vitest";
import worker, { ConfirmLedger } from "../src/index.js";

const MARKET = "A1F83G8C2ARO7P";
const ORDER = "123-1234567-1234567";

/** The real ledger class, on an in-memory stand-in for Durable Object storage. */
function ledgerBinding() {
	const data = new Map<string, number>();
	let queue: Promise<unknown> = Promise.resolve();
	let alarm: number | null = null;
	const storage = {
		get: async (k: string) => data.get(k),
		put: async (k: string, v: number) => void data.set(k, v),
		delete: async (k: string) => data.delete(k),
		list: async () => new Map(data),
		getAlarm: async () => alarm,
		setAlarm: async (at: number) => void (alarm = at),
		transaction: (run: (tx: unknown) => Promise<unknown>) => {
			const result = queue.then(() => run(storage));
			queue = result.catch(() => undefined);
			return result;
		},
	};
	const ledger = new ConfirmLedger({ storage } as never, {} as never);
	return { data, ledger, binding: { idFromName: (name: string) => name, get: () => ledger } };
}

let ledger: ReturnType<typeof ledgerBinding>;
const env = () => ({
	MCP_BEARER_TOKEN: TEST_TOKEN,
	LWA_CLIENT_ID: "id",
	LWA_CLIENT_SECRET: "shh",
	LWA_REFRESH_TOKEN: "refresh",
	AMAZON_SELLER_ID: "SELLER",
	AMAZON_MARKETPLACE_ID: MARKET,
	AMAZON_REGION: "eu",
	CONFIRM_LEDGER: ledger.binding,
});

const signIn = (r: Recorded) => (r.url.host === "api.amazon.com" ? { access_token: "access", expires_in: 3600 } : undefined);
const writesIn = (seen: Recorded[]) => seen.filter((r) => r.method !== "GET" && r.url.host !== "api.amazon.com");

beforeEach(() => {
	forgetTokens();
	ledger = ledgerBinding();
});

/** A listing at a given price and stock, which accepts patches. */
function shop(live: { price: number; quantity: number; channel?: string; status?: string }) {
	return mockFetch((r) => {
		if (r.method === "PATCH") return { sku: "POT-1", status: live.status ?? "ACCEPTED", submissionId: "s1", issues: live.status ? [{ message: "Price too low", severity: "ERROR" }] : [] };
		return (
			signIn(r) ?? {
				summaries: [{ marketplaceId: MARKET, productType: "PLANTER", itemName: "Clay pot" }],
				attributes: { purchasable_offer: [{ marketplace_id: MARKET, audience: "ALL", currency: "GBP", our_price: [{ schedule: [{ value_with_tax: live.price }] }] }] },
				fulfillmentAvailability: [{ fulfillmentChannelCode: live.channel ?? "DEFAULT", quantity: live.quantity }],
			}
		);
	});
}

const PRICE = { sku: "POT-1", price: 12.5, currency: "GBP" };

test("refuses a request without the token", async () => {
	const seen = mockFetch(() => undefined);
	expect((await post(worker, env(), {}, { authorization: "" })).status).toBe(401);
	expect(seen).toHaveLength(0);
});

test("sixteen tools, exactly three of them destructive, and all three take a confirmToken", async () => {
	const tools = await listTools(worker, env());
	expect(tools).toHaveLength(16);
	const writes = tools.filter((t) => t.annotations.destructiveHint);
	expect(writes.map((t) => t.name).sort()).toEqual(["amazon_confirm_shipment", "amazon_update_listing_price", "amazon_update_listing_quantity"]);
	expect(writes.every((t) => "confirmToken" in t.inputSchema.properties)).toBe(true);
	expect(tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name)).toEqual(
		expect.arrayContaining([...writes.map((t) => t.name), "amazon_request_report"])
	);
	expect(tools.filter((t) => !t.annotations.readOnlyHint)).toHaveLength(4);
});

test("the server's instructions say it is untested", async () => {
	const response = await post(worker, env(), {
		jsonrpc: "2.0",
		id: 1,
		method: "initialize",
		params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } },
	});
	const { result } = (await response.json()) as { result: { instructions: string } };
	expect(result.instructions).toMatch(/^UNTESTED: this server has never been run against live Seller Central/);
});

test("a price change previews old and new, and sends nothing", async () => {
	const seen = shop({ price: 10, quantity: 5 });
	const { data, text } = await callTool(worker, env(), "amazon_update_listing_price", PRICE);
	expect(text).toContain("PREVIEW ONLY. Nothing has been changed.");
	expect(data).toMatchObject({ status: "preview", changes: [{ field: "price (GBP, including tax)", from: 10, to: 12.5 }] });
	expect(data.warnings[0]).toContain("Large change: 25%");
	expect(writesIn(seen)).toHaveLength(0);
});

test("the confirmed price change sends exactly the previewed request, once", async () => {
	const seen = shop({ price: 10, quantity: 5 });
	const { data: preview } = await callTool(worker, env(), "amazon_update_listing_price", PRICE);
	const confirm = { ...PRICE, confirmToken: preview.confirmToken };
	expect((await callTool(worker, env(), "amazon_update_listing_price", confirm)).data.status).toBe("done");

	const [patch] = writesIn(seen);
	expect(patch!.url.pathname).toBe("/listings/2021-08-01/items/SELLER/POT-1");
	expect(patch!.url.searchParams.get("marketplaceIds")).toBe(MARKET);
	expect(JSON.parse(patch!.body)).toEqual(preview.request.body);
	expect(JSON.parse(patch!.body)).toEqual({
		productType: "PLANTER",
		patches: [{ op: "merge", path: "/attributes/purchasable_offer", value: [{ marketplace_id: MARKET, currency: "GBP", audience: "ALL", our_price: [{ schedule: [{ value_with_tax: 12.5 }] }] }] }],
	});

	const again = await callTool(worker, env(), "amazon_update_listing_price", confirm);
	expect(again.text).toContain("already been used");
	expect(writesIn(seen)).toHaveLength(1);
});

test("a token cannot confirm another price, SKU, tool or seller", async () => {
	const seen = shop({ price: 10, quantity: 5 });
	const { confirmToken } = (await callTool(worker, env(), "amazon_update_listing_price", PRICE)).data;
	const attempts = [
		callTool(worker, env(), "amazon_update_listing_price", { ...PRICE, price: 1, confirmToken }),
		callTool(worker, env(), "amazon_update_listing_price", { ...PRICE, sku: "POT-2", confirmToken }),
		callTool(worker, env(), "amazon_update_listing_quantity", { sku: "POT-1", quantity: 1, confirmToken }),
		callTool(worker, { ...env(), AMAZON_SELLER_ID: "OTHER" }, "amazon_update_listing_price", { ...PRICE, confirmToken }),
		callTool(worker, env(), "amazon_update_listing_price", { ...PRICE, confirmToken: "true" }),
	];
	for (const result of await Promise.all(attempts)) expect(result.isError).toBe(true);
	expect(writesIn(seen)).toHaveLength(0);
});

test("if the price moved since the preview, nothing is sent", async () => {
	const live = { price: 10, quantity: 5 };
	const seen = shop(live);
	const { confirmToken } = (await callTool(worker, env(), "amazon_update_listing_price", PRICE)).data;
	live.price = 11;
	const result = await callTool(worker, env(), "amazon_update_listing_price", { ...PRICE, confirmToken });
	expect(result.text).toContain("live data has changed");
	expect(writesIn(seen)).toHaveLength(0);
});

test("without the ledger binding, writes are off", async () => {
	const seen = shop({ price: 10, quantity: 5 });
	const result = await callTool(worker, { ...env(), CONFIRM_LEDGER: undefined }, "amazon_update_listing_price", PRICE);
	expect(result.text).toContain("writes are off");
	expect(seen).toHaveLength(0);
});

test("a refusal hidden in a 200 is reported as a refusal", async () => {
	shop({ price: 10, quantity: 5, status: "INVALID" });
	const { confirmToken } = (await callTool(worker, env(), "amazon_update_listing_price", PRICE)).data;
	const result = await callTool(worker, env(), "amazon_update_listing_price", { ...PRICE, confirmToken });
	expect(result.isError).toBe(true);
	expect(result.text).toContain("Amazon refused the price change (INVALID). Nothing was changed. Price too low");
});

test("the wrong currency, the same price and fractions of a penny are refused", async () => {
	const seen = shop({ price: 10, quantity: 5 });
	for (const over of [{ currency: "EUR" }, { price: 10 }, { price: 9.999 }, { price: 0 }]) {
		expect((await callTool(worker, env(), "amazon_update_listing_price", { ...PRICE, ...over })).isError).toBe(true);
	}
	expect(writesIn(seen)).toHaveLength(0);
});

test("stock changes work for seller-fulfilled listings and are refused for FBA", async () => {
	const seen = shop({ price: 10, quantity: 5 });
	const args = { sku: "POT-1", quantity: 8 };
	const { data } = await callTool(worker, env(), "amazon_update_listing_quantity", args);
	expect(data.changes).toEqual([{ field: "quantity", from: 5, to: 8 }]);
	await callTool(worker, env(), "amazon_update_listing_quantity", { ...args, confirmToken: data.confirmToken });
	expect(JSON.parse(writesIn(seen)[0]!.body).patches[0]).toEqual({
		op: "merge",
		path: "/attributes/fulfillment_availability",
		value: [{ fulfillment_channel_code: "DEFAULT", quantity: 8 }],
	});

	const fba = shop({ price: 10, quantity: 5, channel: "AMAZON_EU" });
	expect((await callTool(worker, env(), "amazon_update_listing_quantity", args)).isError).toBe(true);
	expect(writesIn(fba)).toHaveLength(0);
});

function order(over: Record<string, unknown> = {}) {
	return {
		orderId: ORDER,
		createdTime: "2026-01-01T10:00:00Z",
		salesChannel: { channelName: "AMAZON", marketplaceId: MARKET },
		fulfillment: { fulfillmentStatus: "PARTIALLY_SHIPPED", fulfilledBy: "MERCHANT" },
		orderItems: [
			{ orderItemId: "i1", quantityOrdered: 3, product: { sellerSku: "POT-1" }, fulfillment: { quantityFulfilled: 1, quantityUnfulfilled: 2 } },
			{ orderItemId: "i2", quantityOrdered: 1, product: { sellerSku: "POT-2" }, fulfillment: { quantityFulfilled: 1, quantityUnfulfilled: 0 } },
		],
		packages: [{ packageReferenceId: "1", trackingNumber: "OLD" }],
		...over,
	};
}
const SHIP = { orderId: ORDER, carrierCode: "Royal Mail", trackingNumber: "AB123", shipDate: "2026-01-02T09:00:00Z" };

test("a shipment is previewed, then confirmed with the next package number", async () => {
	const seen = mockFetch((r) => signIn(r) ?? (r.method === "POST" ? new Response(null, { status: 204 }) : { order: order() }));
	const { data } = await callTool(worker, env(), "amazon_confirm_shipment", SHIP);
	expect(data.changes[0]).toEqual({ field: "units shipped of POT-1 (3 ordered)", from: 1, to: 3 });
	expect(writesIn(seen)).toHaveLength(0);

	const done = await callTool(worker, env(), "amazon_confirm_shipment", { ...SHIP, confirmToken: data.confirmToken });
	expect(done.data.status).toBe("done");
	const [sent] = writesIn(seen);
	expect(sent!.url.pathname).toBe(`/orders/v0/orders/${ORDER}/shipmentConfirmation`);
	expect(JSON.parse(sent!.body)).toEqual({
		marketplaceId: MARKET,
		packageDetail: { packageReferenceId: "2", carrierCode: "Royal Mail", trackingNumber: "AB123", shipDate: "2026-01-02T09:00:00Z", orderItems: [{ orderItemId: "i1", quantity: 2 }] },
	});
});

test("a cancellation request that arrives after the preview stops the shipment", async () => {
	let current = order();
	const seen = mockFetch((r) => signIn(r) ?? (r.method === "POST" ? new Response(null, { status: 204 }) : { order: current }));
	const { confirmToken } = (await callTool(worker, env(), "amazon_confirm_shipment", SHIP)).data;
	const [first, ...others] = order().orderItems;
	current = order({ orderItems: [{ ...first, cancellation: { cancellationRequest: { requester: "BUYER" } } }, ...others] });
	const result = await callTool(worker, env(), "amazon_confirm_shipment", { ...SHIP, confirmToken });
	expect(result.isError).toBe(true);
	expect(result.text).toContain("changed since the preview");
	expect(writesIn(seen)).toHaveLength(0);
});

test("shipments that make no sense are refused", async () => {
	let current = order();
	const seen = mockFetch((r) => signIn(r) ?? { order: current });
	const refused = async (args: object) => expect((await callTool(worker, env(), "amazon_confirm_shipment", { ...SHIP, ...args })).isError).toBe(true);
	await refused({ items: [{ orderItemId: "i1", quantity: 5 }] });
	await refused({ items: [{ orderItemId: "i2", quantity: 1 }] });
	await refused({ shipDate: "2999-01-01T00:00:00Z" });
	await refused({ shipDate: "2025-01-01T00:00:00Z" });
	await refused({ carrierCode: "Other" });
	current = order({ fulfillment: { fulfillmentStatus: "UNSHIPPED", fulfilledBy: "AMAZON" } });
	await refused({});
	current = order({ fulfillment: { fulfillmentStatus: "SHIPPED", fulfilledBy: "MERCHANT" } });
	await refused({});
	expect(writesIn(seen)).toHaveLength(0);
});

test("a lost connection during a write is reported as unknown, and not repeated", async () => {
	const seen = mockFetch((r) => {
		if (r.method === "POST" && r.url.host !== "api.amazon.com") throw new Error("connection reset");
		return signIn(r) ?? { order: order() };
	});
	const { confirmToken } = (await callTool(worker, env(), "amazon_confirm_shipment", SHIP)).data;
	const result = await callTool(worker, env(), "amazon_confirm_shipment", { ...SHIP, confirmToken });
	expect(result.text).toContain("may or may not have gone through");
	expect(writesIn(seen)).toHaveLength(1);
});

test("the ledger forgets expired tokens and keeps the rest", async () => {
	vi.useFakeTimers({ now: 1_000_000 });
	expect(await ledger.ledger.claim("old", 1_000_100)).toBe(true);
	expect(await ledger.ledger.claim("new", 9_000_000)).toBe(true);
	expect(await ledger.ledger.claim("new", 9_000_000)).toBe(false);
	vi.setSystemTime(2_000_000);
	await ledger.ledger.alarm();
	expect([...ledger.data.keys()]).toEqual(["new"]);
	vi.useRealTimers();
});

test("order search uses the current Orders API, without buyer details", async () => {
	const seen = mockFetch((r) => signIn(r) ?? { orders: [{ ...order(), buyer: { buyerEmail: "x@y.test" } }], pagination: { nextToken: "N" } });
	const { data, text } = await callTool(worker, env(), "amazon_search_orders", { createdAfter: "2026-01-01", status: ["UNSHIPPED", "PARTIALLY_SHIPPED"] });
	const { url, headers } = seen.at(-1)!;
	expect(url.origin + url.pathname).toBe("https://sellingpartnerapi-eu.amazon.com/orders/2026-01-01/orders");
	expect(url.searchParams.get("fulfillmentStatuses")).toBe("UNSHIPPED,PARTIALLY_SHIPPED");
	expect(url.searchParams.get("includedData")).toBe("PROCEEDS,FULFILLMENT");
	expect(headers.get("x-amz-access-token")).toBe("access");
	expect(headers.get("x-amz-date")).toMatch(/^\d{8}T\d{6}Z$/);
	expect(data.next).toEqual({ nextToken: "N" });
	expect(text).not.toContain("x@y.test");
});

test("buyer and address are only requested when allowed", async () => {
	const seen = mockFetch((r) => signIn(r) ?? { order: order({ recipient: { deliveryAddress: { name: "Jo" } } }) });
	const plain = await callTool(worker, env(), "amazon_get_order", { orderId: ORDER });
	expect(seen.at(-1)!.url.searchParams.get("includedData")).not.toMatch(/BUYER|RECIPIENT/);
	expect(plain.data.recipient).toBe("[redacted]");
	expect((await callTool(worker, env(), "amazon_get_order", { orderId: ORDER, includePersonalData: true })).isError).toBe(true);
	await callTool(worker, { ...env(), ALLOW_PERSONAL_DATA: "true" }, "amazon_get_order", { orderId: ORDER, includePersonalData: true });
	expect(seen.at(-1)!.url.searchParams.get("includedData")).toMatch(/BUYER,RECIPIENT/);
});

test("FBA stock reads the next-page token from the right place", async () => {
	mockFetch((r) => signIn(r) ?? { payload: { inventorySummaries: [{ sellerSku: "A" }] }, pagination: { nextToken: "N" } });
	expect((await callTool(worker, env(), "amazon_get_fba_inventory")).data.next).toEqual({ nextToken: "N" });
});

test("a report is unzipped and paged, and its download address is never shown", async () => {
	const file = new Response("sku\tqty\nA\t1\nB\t2\n").body!.pipeThrough(new CompressionStream("gzip"));
	const seen = mockFetch((r) => {
		if (r.url.pathname.endsWith("/reports/r1")) return { reportType: "GET_MERCHANT_LISTINGS_ALL_DATA", processingStatus: "DONE", reportDocumentId: "d1" };
		if (r.url.pathname.endsWith("/documents/d1")) return { url: "https://files.test/x?X-Amz-Signature=sig", compressionAlgorithm: "GZIP" };
		if (r.url.host === "files.test") return new Response(file);
		return signIn(r);
	});
	const { data, text } = await callTool(worker, env(), "amazon_download_report", { reportId: "r1", lines: 2 });
	expect(data).toEqual({ items: ["sku\tqty", "A\t1"], total: 3, next: { fromLine: 3 } });
	expect(text).not.toContain("Signature");
	expect(seen.find((r) => r.url.host === "files.test")!.headers.get("x-amz-access-token")).toBeNull();
});

test("reports that may hold buyer data are off by default, to request or to read", async () => {
	const seen = mockFetch((r) => signIn(r) ?? { reportId: "r2", reportType: "GET_SELLER_FEEDBACK_DATA", processingStatus: "DONE", reportDocumentId: "d" });
	expect((await callTool(worker, env(), "amazon_request_report", { reportType: "GET_SELLER_FEEDBACK_DATA" })).isError).toBe(true);
	expect((await callTool(worker, env(), "amazon_download_report", { reportId: "r2" })).isError).toBe(true);
	expect(seen.some((r) => r.url.pathname.includes("/documents/"))).toBe(false);
	expect((await callTool(worker, { ...env(), ALLOW_PERSONAL_DATA: "true" }, "amazon_request_report", { reportType: "GET_SELLER_FEEDBACK_DATA" })).data).toEqual({ reportId: "r2" });
});

test("an unknown region is refused, so the token cannot be sent elsewhere", async () => {
	const seen = mockFetch(() => undefined);
	expect((await callTool(worker, { ...env(), AMAZON_REGION: "https://evil.test" }, "amazon_get_account_info")).isError).toBe(true);
	expect(seen).toHaveLength(0);
});

test("Amazon's error message comes back without anything else", async () => {
	mockFetch((r) => signIn(r) ?? Response.json({ errors: [{ code: "InvalidInput", message: "Bad ASIN", details: "trace" }] }, { status: 400 }));
	expect((await callTool(worker, env(), "amazon_get_offers", { asin: "B000000000" })).text).toBe(
		"Amazon GET /products/pricing/v0/items/B000000000/offers failed (400): InvalidInput: Bad ASIN"
	);
});
