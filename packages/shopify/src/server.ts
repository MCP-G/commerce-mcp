import {
	addTool,
	checkPersonalData,
	COMMON_INSTRUCTIONS,
	dateTimeArg,
	includePersonalData,
	ok,
	page,
	ToolError,
	toUtc,
	type PersonalDataEnv,
} from "@commerce-mcp/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ShopifyClient, type ShopifyEnv } from "./client.js";
import * as q from "./queries.js";

export interface Env extends ShopifyEnv, PersonalDataEnv {}

interface Connection {
	nodes: unknown[];
	pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

const after = z.string().optional().describe("Cursor from the previous page's next.after");
const first = (max: number, fallback: number) => z.number().int().min(1).max(max).default(fallback).describe(`Results per page (max ${max})`);
const idArg = (noun: string) => z.union([z.number().int().positive(), z.string().min(1)]).describe(`${noun} id: the number, or gid://shopify/${noun}/…`);

/** Accept 123, "123" or "gid://shopify/Order/123"; refuse an id of another type. */
export function gid(type: string, id: string | number): string {
	const text = String(id).trim();
	const number = /^\d+$/.test(text) ? text : new RegExp(`^gid://shopify/${type}/(\\d+)$`).exec(text)?.[1];
	if (!number) throw new ToolError(`"${text}" is not a ${type} id.`);
	return `gid://shopify/${type}/${number}`;
}

/** One term of Shopify's search syntax, quoted so the value cannot add terms of its own. */
export function term(field: string | undefined, value: string, comparator = ""): string {
	const quoted = `"${value.replace(/[\\"]/g, "\\$&")}"`;
	return field ? `${field}:${comparator}${quoted}` : quoted;
}

const search = (terms: Array<string | undefined | false>) => terms.filter(Boolean).join(" AND ") || undefined;

const next = (c: Connection) => (c.pageInfo.hasNextPage ? { after: c.pageInfo.endCursor } : null);

/** Say so when a nested list was longer than we fetch. */
const cut = (c: Connection | undefined, noun: string) =>
	c?.pageInfo.hasNextPage ? ` Only the first ${c.nodes.length} ${noun} are shown; there are more.` : "";

export function createServer(env: Env): McpServer {
	const server = new McpServer(
		{ name: "shopify-mcp", version: "0.1.0" },
		{
			instructions:
				"Read-only access to one Shopify store: products, collections, orders, fulfilments, customers, stock and " +
				"locations. Nothing here can change the store. Orders older than 60 days are only visible if the app has " +
				"the read_all_orders scope, so do not treat a missing old order as proof that it never existed. " +
				COMMON_INSTRUCTIONS,
		}
	);
	let client: ShopifyClient | undefined;
	const shopify = () => (client ??= new ShopifyClient(env));

	addTool(
		server,
		"shopify_list_products",
		{
			title: "List or search products",
			description: "Products with status, price range and total stock, most recently updated first.",
			input: {
				search: z.string().max(200).optional().describe("Words to look for in title, description and similar"),
				title: z.string().max(200).optional(),
				sku: z.string().max(200).optional(),
				vendor: z.string().max(200).optional(),
				productType: z.string().max(200).optional(),
				status: z.enum(["active", "archived", "draft"]).optional(),
				updatedAfter: dateTimeArg.optional(),
				first: first(100, 50),
				after,
			},
		},
		async (a) => {
			const query = search([
				a.search && term(undefined, a.search),
				a.title && term("title", a.title),
				a.sku && term("sku", a.sku),
				a.vendor && term("vendor", a.vendor),
				a.productType && term("product_type", a.productType),
				a.status && term("status", a.status),
				a.updatedAfter && term("updated_at", toUtc(a.updatedAfter), ">="),
			]);
			const { products } = await shopify().query<{ products: Connection }>(q.PRODUCTS, { first: a.first, after: a.after, query });
			return page("product(s)", { items: products.nodes, next: next(products) });
		}
	);

	addTool(
		server,
		"shopify_get_product",
		{
			title: "Get one product",
			description: "One product with options, variants (up to 100), prices, SKUs, stock and images.",
			input: { id: idArg("Product") },
		},
		async (a) => {
			const { product } = await shopify().query<{ product: { variants: Connection } | null }>(q.PRODUCT, { id: gid("Product", a.id) });
			if (!product) throw new ToolError(`No product with id ${a.id}.`);
			return ok(`Product found.${cut(product.variants, "variants")}`, product);
		}
	);

	addTool(
		server,
		"shopify_list_collections",
		{
			title: "List collections",
			description: "Collections with product counts, by title.",
			input: { title: z.string().max(200).optional(), first: first(100, 50), after },
		},
		async (a) => {
			const query = search([a.title && term("title", a.title)]);
			const { collections } = await shopify().query<{ collections: Connection }>(q.COLLECTIONS, { first: a.first, after: a.after, query });
			return page("collection(s)", { items: collections.nodes, next: next(collections) });
		}
	);

	addTool(
		server,
		"shopify_list_orders",
		{
			title: "List or search orders",
			description: "Orders, newest first, with status and totals but no customer details. Covers open, closed and cancelled orders unless status is given.",
			input: {
				name: z.string().max(50).optional().describe("Order name, e.g. #1001"),
				status: z.enum(["open", "closed", "cancelled"]).optional(),
				fulfillmentStatus: z.enum(["unshipped", "partial", "shipped", "fulfilled", "unfulfilled", "scheduled", "on_hold"]).optional(),
				financialStatus: z.enum(["pending", "authorized", "partially_paid", "paid", "partially_refunded", "refunded", "voided", "expired"]).optional(),
				sku: z.string().max(200).optional().describe("Orders containing this SKU"),
				createdFrom: dateTimeArg.optional().describe("Created at or after"),
				createdBefore: dateTimeArg.optional().describe("Created before (a plain date excludes that day)"),
				first: first(100, 50),
				after,
			},
		},
		async (a) => {
			const query = search([
				a.name && term("name", a.name),
				a.status && term("status", a.status),
				a.fulfillmentStatus && term("fulfillment_status", a.fulfillmentStatus),
				a.financialStatus && term("financial_status", a.financialStatus),
				a.sku && term("sku", a.sku),
				a.createdFrom && term("created_at", toUtc(a.createdFrom), ">="),
				a.createdBefore && term("created_at", toUtc(a.createdBefore), "<"),
			]);
			const { orders } = await shopify().query<{ orders: Connection }>(q.ORDERS, { first: a.first, after: a.after, query });
			return page("order(s)", { items: orders.nodes, next: next(orders) });
		}
	);

	addTool(
		server,
		"shopify_get_order",
		{
			title: "Get one order",
			description: "One order with line items, tax, shipping, discounts and refunds. Customer details only on request.",
			input: { id: idArg("Order"), includePersonalData },
		},
		async (a) => {
			const personal = checkPersonalData(env, a.includePersonalData);
			const { order } = await shopify().query<{ order: { lineItems: Connection } | null }>(q.order(personal), { id: gid("Order", a.id) });
			if (!order) throw new ToolError(`No order with id ${a.id}. Orders older than 60 days need the read_all_orders scope.`);
			return ok(`Order found.${cut(order.lineItems, "line items")}`, order);
		}
	);

	addTool(
		server,
		"shopify_list_fulfillments",
		{
			title: "List an order's fulfilments",
			description: "Shipments for one order: carrier, tracking number, status and dates.",
			input: { orderId: idArg("Order") },
		},
		async (a) => {
			const { order } = await shopify().query<{ order: { fulfillments: unknown[] } | null }>(q.FULFILLMENTS, { id: gid("Order", a.orderId) });
			if (!order) throw new ToolError(`No order with id ${a.orderId}. Orders older than 60 days need the read_all_orders scope.`);
			return ok(`${order.fulfillments.length} fulfilment(s).`, order);
		}
	);

	addTool(
		server,
		"shopify_list_customers",
		{
			title: "List or search customers",
			description: "Customers with order counts and total spend. Names and contact details only on request.",
			input: {
				search: z.string().max(200).optional().describe("Name, email or phone to look for"),
				tag: z.string().max(200).optional(),
				country: z.string().max(100).optional(),
				first: first(100, 50),
				after,
				includePersonalData,
			},
		},
		async (a) => {
			const personal = checkPersonalData(env, a.includePersonalData);
			const query = search([a.search && term(undefined, a.search), a.tag && term("tag", a.tag), a.country && term("country", a.country)]);
			const { customers } = await shopify().query<{ customers: Connection }>(q.customers(personal), { first: a.first, after: a.after, query });
			return page("customer(s)", { items: customers.nodes, next: next(customers) });
		}
	);

	addTool(
		server,
		"shopify_get_customer",
		{
			title: "Get one customer",
			description: "One customer's order count, total spend and last order. Name, contact details, note and address only on request.",
			input: { id: idArg("Customer"), includePersonalData },
		},
		async (a) => {
			const personal = checkPersonalData(env, a.includePersonalData);
			const { customer } = await shopify().query<{ customer: unknown }>(q.customer(personal), { id: gid("Customer", a.id) });
			if (!customer) throw new ToolError(`No customer with id ${a.id}.`);
			return ok("Customer found.", customer);
		}
	);

	addTool(
		server,
		"shopify_get_shop",
		{ title: "Get shop settings", description: "Store name, domain, currency, time zone and plan.", input: {} },
		async () => ok("Shop settings.", (await shopify().query<{ shop: unknown }>(q.SHOP)).shop)
	);

	addTool(
		server,
		"shopify_get_inventory_levels",
		{
			title: "Get stock levels",
			description: "Available, on-hand, committed and incoming stock. Give a SKU (every location), or a location (every item there).",
			input: {
				sku: z.string().min(1).max(200).optional(),
				locationId: idArg("Location").optional(),
				first: first(100, 50),
				after,
			},
		},
		async (a) => {
			if ((a.sku === undefined) === (a.locationId === undefined)) throw new ToolError("Give either sku or locationId, not both.");
			if (a.sku !== undefined) {
				const { inventoryItems } = await shopify().query<{ inventoryItems: { nodes: Array<{ inventoryLevels: Connection }> } & Connection }>(
					q.INVENTORY_BY_ITEM,
					{ first: a.first, after: a.after, query: term("sku", a.sku) }
				);
				const result = page("item(s)", { items: inventoryItems.nodes, next: next(inventoryItems) });
				const partial = inventoryItems.nodes.find((n) => n.inventoryLevels.pageInfo.hasNextPage);
				if (partial) result.content[0]!.text = `NOTE:${cut(partial.inventoryLevels, "locations")}\n${result.content[0]!.text}`;
				return result;
			}
			const { location } = await shopify().query<{ location: { inventoryLevels: Connection } | null }>(q.INVENTORY_BY_LOCATION, {
				id: gid("Location", a.locationId!),
				first: a.first,
				after: a.after,
			});
			if (!location) throw new ToolError(`No location with id ${a.locationId}.`);
			return page("stock level(s) at this location", { items: location.inventoryLevels.nodes, next: next(location.inventoryLevels) });
		}
	);

	addTool(
		server,
		"shopify_list_locations",
		{ title: "List locations", description: "Warehouses and shops, including inactive ones.", input: { first: first(100, 50), after } },
		async (a) => {
			const { locations } = await shopify().query<{ locations: Connection }>(q.LOCATIONS, { first: a.first, after: a.after });
			return page("location(s)", { items: locations.nodes, next: next(locations) });
		}
	);

	return server;
}
