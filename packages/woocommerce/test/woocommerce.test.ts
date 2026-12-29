import { callTool, listTools, mockFetch, post, TEST_TOKEN } from "@commerce-mcp/shared/testing";
import { expect, test } from "vitest";
import { storeUrl } from "../src/client.js";
import worker from "../src/index.js";

const env = { MCP_BEARER_TOKEN: TEST_TOKEN, WC_STORE_URL: "https://shop.test/", WC_CONSUMER_KEY: "ck", WC_CONSUMER_SECRET: "cs" };
const list = (items: unknown[], total: number, pages: number) =>
	Response.json(items, { headers: { "x-wp-total": String(total), "x-wp-totalpages": String(pages) } });

test("refuses a request without the token", async () => {
	const seen = mockFetch(() => undefined);
	expect((await post(worker, env, {}, { authorization: "" })).status).toBe(401);
	expect(seen).toHaveLength(0);
});

test("eleven tools, all read-only", async () => {
	const tools = await listTools(worker, env);
	expect(tools).toHaveLength(11);
	expect(tools.every((t) => t.annotations.readOnlyHint === true)).toBe(true);
});

test("the store address must be https and nothing but an address", () => {
	expect(storeUrl("https://shop.test/blog/")).toBe("https://shop.test/blog");
	for (const bad of ["http://shop.test", "shop.test", "https://u:p@shop.test", "https://shop.test/?a=1"]) expect(() => storeUrl(bad)).toThrow(/WC_STORE_URL/);
});

test("order search covers whole days, sends the key in a header and reports the total", async () => {
	const seen = mockFetch(() => list([{ id: 7, number: "7", total: "9.99", billing: { email: "a@b.test" } }], 120, 3));
	const { data, text } = await callTool(worker, env, "wc_list_orders", { status: "processing", dateFrom: "2026-01-01", dateTo: "2026-01-31" });
	const { url, headers } = seen[0]!;
	expect(url.pathname).toBe("/wp-json/wc/v3/orders");
	expect(url.searchParams.get("after")).toBe("2026-01-01T00:00:00");
	expect(url.searchParams.get("before")).toBe("2026-01-31T23:59:59");
	expect(url.href).not.toContain("ck");
	expect(headers.get("authorization")).toBe(`Basic ${btoa("ck:cs")}`);
	expect(data).toEqual({ items: [{ id: 7, number: "7", total: "9.99" }], total: 120, next: { page: 2 } });
	expect(text).toContain("1 of 120 order(s)");
});

test("the last page says it is the last", async () => {
	mockFetch(() => list([{ id: 1 }], 1, 1));
	expect((await callTool(worker, env, "wc_list_orders")).data.next).toBeNull();
});

test("an order is redacted, and its pay link is never returned", async () => {
	mockFetch(() => ({
		id: 7,
		order_key: "wc_order_abc",
		payment_url: "https://shop.test/pay?key=wc_order_abc",
		billing: { first_name: "Jo", email: "jo@b.test", country: "GB", company: "" },
		customer_ip_address: "1.2.3.4",
		meta_data: [{ key: "_vat", value: "GB123" }],
		line_items: [{ name: "Pot", quantity: 2 }],
	}));
	const { data } = await callTool(worker, env, "wc_get_order", { id: 7 });
	expect(data).toMatchObject({ billing: { first_name: "[redacted]", country: "GB", company: "" }, customer_ip_address: "[redacted]", meta_data: "[redacted]", line_items: [{ name: "Pot", quantity: 2 }] });

	const full = await callTool(worker, { ...env, ALLOW_PERSONAL_DATA: "true" }, "wc_get_order", { id: 7, includePersonalData: true });
	expect(full.data.billing.email).toBe("jo@b.test");
	expect(full.text).not.toContain("wc_order_abc");
});

test("a variable product comes with its variations", async () => {
	const seen = mockFetch((r) => (r.url.pathname.endsWith("/variations") ? list([{ id: 2, sku: "P-RED", stock_quantity: 3 }], 1, 1) : { id: 1, type: "variable" }));
	const { data } = await callTool(worker, env, "wc_get_product", { id: 1 });
	expect(data.variationDetails).toEqual([{ id: 2, sku: "P-RED", stock_quantity: 3 }]);
	expect(seen).toHaveLength(2);
});

test("low stock is worked out across pages, lowest first", async () => {
	const p = (id: number, stock_quantity: number | null, manage_stock = true) => ({ id, stock_quantity, manage_stock });
	mockFetch((r) => (r.url.searchParams.get("page") === "1" ? list([p(1, 4), p(2, 50), p(3, null, false)], 4, 2) : list([p(4, 1)], 4, 2)));
	const { data } = await callTool(worker, env, "wc_get_stock_report", { threshold: 5 });
	expect(data.items.map((i: { id: number }) => i.id)).toEqual([4, 1]);
	expect(data).toMatchObject({ checked: 4, complete: true });
});

test("a low stock check that stops early says so", async () => {
	const seen = mockFetch(() => list([{ id: 1, manage_stock: true, stock_quantity: 0 }], 5000, 50));
	const { data, text } = await callTool(worker, env, "wc_get_stock_report");
	expect(seen).toHaveLength(10);
	expect(data.complete).toBe(false);
	expect(text).toContain("INCOMPLETE");
});

test("errors carry WooCommerce's message; an HTML page is not taken for data", async () => {
	mockFetch(() => Response.json({ code: "woocommerce_rest_cannot_view", message: "Sorry, you cannot list resources." }, { status: 401 }));
	const refused = await callTool(worker, env, "wc_list_orders");
	expect(refused.isError).toBe(true);
	expect(refused.text).toContain("Sorry, you cannot list resources.");

	mockFetch(() => new Response("<html>Maintenance</html>"));
	expect((await callTool(worker, env, "wc_list_orders")).isError).toBe(true);
});

test("report periods and dates cannot be mixed", async () => {
	const seen = mockFetch(() => [{ total_sales: "10.00" }]);
	expect((await callTool(worker, env, "wc_get_sales_report", { period: "week", dateFrom: "2026-01-01" })).isError).toBe(true);
	expect(seen).toHaveLength(0);
	expect((await callTool(worker, env, "wc_get_sales_report", { period: "week" })).data).toEqual({ total_sales: "10.00" });
});
