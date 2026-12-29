import { forgetTokens } from "@commerce-mcp/shared";
import { callTool, listTools, mockFetch, post, TEST_TOKEN, type Recorded } from "@commerce-mcp/shared/testing";
import { beforeEach, expect, test } from "vitest";
import worker from "../src/index.js";

const env = { MCP_BEARER_TOKEN: TEST_TOKEN, EBAY_CLIENT_ID: "id", EBAY_CLIENT_SECRET: "shh", EBAY_REFRESH_TOKEN: "refresh", EBAY_MARKETPLACE_ID: "EBAY_GB" };

let minted: number;
const signIn = (r: Recorded) => (r.url.pathname === "/identity/v1/oauth2/token" ? { access_token: `t${++minted}`, expires_in: 7200 } : undefined);

beforeEach(() => {
	forgetTokens();
	minted = 0;
});

test("refuses a request without the token", async () => {
	const seen = mockFetch(() => undefined);
	expect((await post(worker, env, {}, { authorization: "" })).status).toBe(401);
	expect(seen).toHaveLength(0);
});

test("ten tools, all read-only", async () => {
	const tools = await listTools(worker, env);
	expect(tools).toHaveLength(10);
	expect(tools.every((t) => t.annotations.readOnlyHint === true)).toBe(true);
});

test("asks only for read-only scopes, and reuses the token", async () => {
	const seen = mockFetch((r) => signIn(r) ?? {});
	await callTool(worker, env, "ebay_get_selling_limits");
	await callTool(worker, env, "ebay_get_selling_limits");
	expect(minted).toBe(1);
	const form = new URLSearchParams(seen[0]!.body);
	expect(form.get("grant_type")).toBe("refresh_token");
	expect(form.get("scope")!.split(" ").every((s) => s.endsWith(".readonly"))).toBe(true);
	expect(seen[0]!.headers.get("authorization")).toBe(`Basic ${btoa("id:shh")}`);
});

test("a rejected token is refreshed once; a second refusal is reported", async () => {
	mockFetch((r) => signIn(r) ?? new Response("", { status: 401 }));
	expect((await callTool(worker, env, "ebay_get_selling_limits")).isError).toBe(true);
	expect(minted).toBe(2);
});

test("order search builds eBay's filter, redacts the buyer and pages by offset", async () => {
	const seen = mockFetch(
		(r) =>
			signIn(r) ?? {
				total: 80,
				next: "https://api.ebay.com/next",
				orders: [{
					orderId: "1",
					buyer: { username: "jo99", buyerRegistrationAddress: { fullName: "Jo", contactAddress: { city: "Leeds", countryCode: "GB" }, email: "j@x.test" } },
					fulfillmentStartInstructions: [{ shippingStep: { shipTo: { fullName: "Jo", primaryPhone: { phoneNumber: "0113" }, contactAddress: { addressLine1: "1 High St", postalCode: "LS1", countryCode: "GB" } } } }],
					pricingSummary: { total: { value: "9.99", currency: "GBP" } },
				}],
			}
	);
	const { data, text } = await callTool(worker, env, "ebay_search_orders", { status: "to_ship", createdFrom: "2026-01-01", limit: 50 });
	expect(seen.at(-1)!.url.searchParams.get("filter")).toBe("creationdate:[2026-01-01T00:00:00Z..],orderfulfillmentstatus:{NOT_STARTED|IN_PROGRESS}");
	expect(data.next).toEqual({ offset: 50 });
	expect(data.items[0].pricingSummary.total.value).toBe("9.99");
	expect(text).not.toMatch(/jo99|Jo"|Leeds|High St|LS1|0113|j@x/);
	expect(text).toContain('"countryCode":"GB"');
});

test("the traffic report is a GET with a filter, and is limited to 90 days", async () => {
	const seen = mockFetch((r) => signIn(r) ?? { records: [] });
	await callTool(worker, env, "ebay_get_traffic_report", { dimension: "LISTING", metrics: ["LISTING_VIEWS_TOTAL"], dateFrom: "2026-01-01", dateTo: "2026-01-31", listingIds: ["11", "22"] });
	const { method, url } = seen.at(-1)!;
	expect(method).toBe("GET");
	expect(url.pathname).toBe("/sell/analytics/v1/traffic_report");
	expect(Object.fromEntries(url.searchParams)).toEqual({
		dimension: "LISTING",
		metric: "LISTING_VIEWS_TOTAL",
		filter: "marketplace_ids:{EBAY_GB},date_range:[20260101..20260131],listing_ids:{11|22}",
	});
	const count = seen.length;
	expect((await callTool(worker, env, "ebay_get_traffic_report", { dateFrom: "2026-01-01", dateTo: "2026-06-01" })).isError).toBe(true);
	expect(seen).toHaveLength(count);
});

test("a SKU is escaped in the path", async () => {
	const seen = mockFetch((r) => signIn(r) ?? {});
	await callTool(worker, env, "ebay_get_inventory_item", { sku: "A/../B?x" });
	expect(seen.at(-1)!.url.href).toBe("https://api.ebay.com/sell/inventory/v1/inventory_item/A%2F..%2FB%3Fx");
});

test("eBay's own error message comes back", async () => {
	mockFetch((r) => signIn(r) ?? Response.json({ errors: [{ errorId: 25713, message: "Offer not available." }] }, { status: 404 }));
	const { isError, text } = await callTool(worker, env, "ebay_get_offers", { sku: "A" });
	expect(isError).toBe(true);
	expect(text).toBe("eBay GET /sell/inventory/v1/offer failed (404): Offer not available. (eBay error 25713)");
});
