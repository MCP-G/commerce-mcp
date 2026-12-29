import { forgetTokens } from "@commerce-mcp/shared";
import { callTool, listTools, mockFetch, post, TEST_TOKEN, type Recorded } from "@commerce-mcp/shared/testing";
import { beforeEach, expect, test } from "vitest";
import { storeHost } from "../src/client.js";
import worker from "../src/index.js";
import { gid, term } from "../src/server.js";

const env = { MCP_BEARER_TOKEN: TEST_TOKEN, SHOPIFY_STORE: "my-shop", SHOPIFY_CLIENT_ID: "id", SHOPIFY_CLIENT_SECRET: "shh" };
const pageInfo = { hasNextPage: false, endCursor: null };
const sent = (r: Recorded) => JSON.parse(r.body) as { query: string; variables: Record<string, unknown> };

let minted: number;
const signIn = (r: Recorded) => (r.url.pathname === "/admin/oauth/access_token" ? { access_token: `t${++minted}`, expires_in: 86399 } : undefined);

beforeEach(() => {
	forgetTokens();
	minted = 0;
});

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

test("signs in with client credentials once, then queries the pinned API version", async () => {
	const seen = mockFetch((r) => signIn(r) ?? { data: { shop: { name: "My Shop" } } });
	expect((await callTool(worker, env, "shopify_get_shop")).data).toEqual({ name: "My Shop" });
	await callTool(worker, env, "shopify_get_shop");
	expect(minted).toBe(1);
	expect(Object.fromEntries(new URLSearchParams(seen[0]!.body))).toEqual({ grant_type: "client_credentials", client_id: "id", client_secret: "shh" });
	expect(seen[1]!.url.href).toBe("https://my-shop.myshopify.com/admin/api/2026-10/graphql.json");
	expect(seen[1]!.headers.get("x-shopify-access-token")).toBe("t1");
});

test("an expired token is replaced and the query repeated", async () => {
	mockFetch((r) => signIn(r) ?? (r.headers.get("x-shopify-access-token") === "t1" ? new Response("", { status: 401 }) : { data: { shop: {} } }));
	expect((await callTool(worker, env, "shopify_get_shop")).isError).toBeFalsy();
	expect(minted).toBe(2);
});

test("an older app's fixed token is used as it is", async () => {
	const seen = mockFetch(() => ({ data: { shop: {} } }));
	await callTool(worker, { MCP_BEARER_TOKEN: TEST_TOKEN, SHOPIFY_STORE: "my-shop", SHOPIFY_ACCESS_TOKEN: "old" }, "shopify_get_shop");
	expect(seen.map((r) => r.headers.get("x-shopify-access-token"))).toEqual(["old"]);
});

test("credentials can only go to a myshopify.com host", () => {
	expect(storeHost("https://My-Shop.myshopify.com/")).toBe("my-shop.myshopify.com");
	for (const bad of ["evil.com", "evil.com/x", "a.b", "shop@evil.com", "shop.myshopify.com.evil.com", ""]) {
		expect(() => storeHost(bad)).toThrow(/SHOPIFY_STORE/);
	}
});

test("search values are quoted, so they cannot add filters", () => {
	expect(term("title", 'x" OR status:"draft')).toBe('title:"x\\" OR status:\\"draft"');
});

test("ids of the wrong kind are refused", () => {
	expect(gid("Order", 5)).toBe("gid://shopify/Order/5");
	expect(gid("Order", "gid://shopify/Order/5")).toBe("gid://shopify/Order/5");
	expect(() => gid("Order", "gid://shopify/Customer/5")).toThrow(/not a Order id/);
});

test("order search maps the filters and passes the cursor on", async () => {
	const seen = mockFetch((r) => signIn(r) ?? { data: { orders: { nodes: [{ id: "gid://shopify/Order/1", name: "#1001" }], pageInfo: { hasNextPage: true, endCursor: "CUR" } } } });
	const { data, text } = await callTool(worker, env, "shopify_list_orders", { fulfillmentStatus: "unshipped", createdFrom: "2026-01-01", first: 5 });
	expect(sent(seen.at(-1)!).variables).toEqual({ first: 5, query: 'fulfillment_status:"unshipped" AND created_at:>="2026-01-01T00:00:00Z"' });
	expect(data.next).toEqual({ after: "CUR" });
	expect(text).toContain("MORE");
});

test("personal fields are not even requested by default", async () => {
	const seen = mockFetch((r) => signIn(r) ?? { data: { order: { id: "1", lineItems: { nodes: [], pageInfo } } } });
	await callTool(worker, env, "shopify_get_order", { id: 1 });
	expect(sent(seen.at(-1)!).query).not.toMatch(/email|phone|shippingAddress|billingAddress|customer|note/);

	expect((await callTool(worker, env, "shopify_get_order", { id: 1, includePersonalData: true })).isError).toBe(true);
	await callTool(worker, { ...env, ALLOW_PERSONAL_DATA: "true" }, "shopify_get_order", { id: 1, includePersonalData: true });
	expect(sent(seen.at(-1)!).query).toMatch(/shippingAddress/);
});

test("says so when nested lists are cut short", async () => {
	mockFetch((r) => signIn(r) ?? { data: { order: { lineItems: { nodes: [{}], pageInfo: { hasNextPage: true, endCursor: "x" } } } } });
	expect((await callTool(worker, env, "shopify_get_order", { id: 1 })).text).toContain("Only the first 1 line items are shown");
});

test("GraphQL errors inside a 200 are errors", async () => {
	mockFetch((r) => signIn(r) ?? { errors: [{ message: "Access denied for orders field.", extensions: { code: "ACCESS_DENIED" } }] });
	const { isError, text } = await callTool(worker, env, "shopify_list_orders");
	expect(isError).toBe(true);
	expect(text).toContain("missing an access scope");
});

test("a missing record is an error, not an empty success", async () => {
	mockFetch((r) => signIn(r) ?? { data: { product: null } });
	expect((await callTool(worker, env, "shopify_get_product", { id: 9 })).isError).toBe(true);
});

test("stock lookup needs a SKU or a location, not both", async () => {
	const seen = mockFetch(() => undefined);
	expect((await callTool(worker, env, "shopify_get_inventory_levels")).isError).toBe(true);
	expect((await callTool(worker, env, "shopify_get_inventory_levels", { sku: "A", locationId: 1 })).isError).toBe(true);
	expect(seen).toHaveLength(0);
});
