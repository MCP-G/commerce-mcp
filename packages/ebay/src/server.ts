import {
	addTool,
	checkPersonalData,
	COMMON_INSTRUCTIONS,
	dateArg,
	dateTimeArg,
	includePersonalData,
	ok,
	page,
	redact,
	ToolError,
	toUtc,
	type PersonalDataEnv,
	type RedactRules,
} from "@commerce-mcp/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EbayClient, type EbayEnv } from "./client.js";

export interface Env extends EbayEnv, PersonalDataEnv {}

const ADDRESS = ["countryCode"];
const PERSONAL: RedactRules = {
	mask: ["username", "fullName", "companyName", "email", "primaryPhone", "buyerCheckoutNotes", "taxIdentifier", "taxpayerId", "giftDetails"],
	keepOnly: { contactAddress: ADDRESS, taxAddress: ADDRESS, finalDestinationAddress: ADDRESS },
};

export const METRICS = [
	"CLICK_THROUGH_RATE",
	"LISTING_IMPRESSION_SEARCH_RESULTS_PAGE",
	"LISTING_IMPRESSION_STORE",
	"LISTING_IMPRESSION_TOTAL",
	"LISTING_VIEWS_SOURCE_DIRECT",
	"LISTING_VIEWS_SOURCE_OFF_EBAY",
	"LISTING_VIEWS_SOURCE_OTHER_EBAY",
	"LISTING_VIEWS_SOURCE_SEARCH_RESULTS_PAGE",
	"LISTING_VIEWS_SOURCE_STORE",
	"LISTING_VIEWS_TOTAL",
	"SALES_CONVERSION_RATE",
	"TOTAL_IMPRESSION_TOTAL",
	"TRANSACTION",
] as const;

const DAY_MS = 86_400_000;
const compact = (date: string) => date.replaceAll("-", "");

export function createServer(env: Env): McpServer {
	const server = new McpServer(
		{ name: "ebay-mcp", version: "0.1.0" },
		{
			instructions:
				"Read-only access to one eBay seller account: orders, fulfilments, inventory, offers, traffic and seller " +
				"standards. Nothing here can change the account. IMPORTANT: the inventory and offer tools only see items " +
				"managed through eBay's Inventory API. Listings made on the eBay website or with older tools do not appear, " +
				"so an empty result does not mean the seller has no listings. " +
				COMMON_INSTRUCTIONS,
		}
	);
	let client: EbayClient | undefined;
	const ebay = () => (client ??= new EbayClient(env));

	addTool(
		server,
		"ebay_get_inventory_items",
		{
			title: "List inventory items",
			description: "Inventory API items (SKU, product details, condition, quantity). Does not include listings made outside the Inventory API.",
			input: {
				limit: z.number().int().min(1).max(200).default(50),
				page: z.number().int().min(0).default(0).describe("Page number, starting at 0"),
			},
		},
		async (a) => {
			const data = await ebay().get<{ inventoryItems?: unknown[]; total?: number; next?: string }>("/sell/inventory/v1/inventory_item", {
				limit: a.limit,
				offset: a.page,
			});
			return page("inventory item(s)", { items: data.inventoryItems ?? [], total: data.total, next: data.next ? { page: a.page + 1 } : null });
		}
	);

	addTool(
		server,
		"ebay_get_inventory_item",
		{ title: "Get one inventory item", description: "One Inventory API item by SKU.", input: { sku: z.string().min(1).max(50) } },
		async (a) => ok("Inventory item found.", await ebay().get(`/sell/inventory/v1/inventory_item/${encodeURIComponent(a.sku)}`))
	);

	addTool(
		server,
		"ebay_get_offers",
		{
			title: "Get offers for a SKU",
			description: "Price, format, category, quantity limits and listing status for one SKU. eBay's API has no way to list all offers at once.",
			input: { sku: z.string().min(1).max(50) },
		},
		async (a) => {
			const data = await ebay().get<{ offers?: unknown[]; total?: number }>("/sell/inventory/v1/offer", { sku: a.sku });
			return page("offer(s)", { items: data.offers ?? [], total: data.total, next: null });
		}
	);

	addTool(
		server,
		"ebay_search_orders",
		{
			title: "Search orders",
			description: "Orders by date and despatch status. Without dates, eBay returns the last 90 days. Buyer details are redacted by default.",
			input: {
				status: z
					.enum(["to_ship", "shipped"])
					.optional()
					.describe("to_ship = not started or part shipped. shipped = fully or part shipped. eBay offers only these two groupings."),
				createdFrom: dateTimeArg.optional(),
				createdTo: dateTimeArg.optional().describe("Up to this moment (a plain date means its first second, UTC)"),
				limit: z.number().int().min(1).max(200).default(50),
				offset: z.number().int().min(0).default(0).describe("Number of orders to skip"),
				includePersonalData,
			},
		},
		async (a) => {
			const personal = checkPersonalData(env, a.includePersonalData);
			if (a.createdTo && !a.createdFrom) throw new ToolError("createdTo needs createdFrom.");
			const filter = [
				a.createdFrom && `creationdate:[${toUtc(a.createdFrom)}..${a.createdTo ? toUtc(a.createdTo) : ""}]`,
				a.status && `orderfulfillmentstatus:{${a.status === "to_ship" ? "NOT_STARTED|IN_PROGRESS" : "FULFILLED|IN_PROGRESS"}}`,
			].filter(Boolean);
			const data = await ebay().get<{ orders?: unknown[]; total?: number; next?: string }>("/sell/fulfillment/v1/order", {
				filter: filter.join(","),
				limit: a.limit,
				offset: a.offset,
			});
			const orders = data.orders ?? [];
			return page("order(s)", {
				items: personal ? orders : redact(orders, PERSONAL),
				total: data.total,
				next: data.next ? { offset: a.offset + a.limit } : null,
			});
		}
	);

	const orderId = z.string().min(1).max(100).describe("eBay order id");

	addTool(
		server,
		"ebay_get_order",
		{
			title: "Get one order",
			description: "One order with line items, pricing, payment and despatch status. Buyer details are redacted by default.",
			input: { orderId, includePersonalData },
		},
		async (a) => {
			const personal = checkPersonalData(env, a.includePersonalData);
			const order = await ebay().get(`/sell/fulfillment/v1/order/${encodeURIComponent(a.orderId)}`);
			return ok("Order found.", personal ? order : redact(order, PERSONAL));
		}
	);

	addTool(
		server,
		"ebay_get_shipping_fulfillments",
		{ title: "Get an order's shipments", description: "Shipments for one order: carrier, tracking number, date and items.", input: { orderId } },
		async (a) => {
			const data = await ebay().get<{ fulfillments?: unknown[]; total?: number }>(
				`/sell/fulfillment/v1/order/${encodeURIComponent(a.orderId)}/shipping_fulfillment`
			);
			return page("shipment(s)", { items: data.fulfillments ?? [], total: data.total, next: null });
		}
	);

	addTool(
		server,
		"ebay_get_seller_standards",
		{
			title: "Get seller standards",
			description: "Seller level (TOP_RATED, ABOVE_STANDARD or BELOW_STANDARD) and the metrics behind it, per programme and evaluation cycle.",
			input: {},
		},
		async () => ok("Seller standards.", await ebay().get("/sell/analytics/v1/seller_standards_profile"))
	);

	addTool(
		server,
		"ebay_get_traffic_report",
		{
			title: "Get traffic report",
			description: "Impressions, views, click-through and sales conversion, by day or by listing. At most 90 days at a time and two years back.",
			input: {
				dimension: z.enum(["DAY", "LISTING"]).default("DAY").describe("LISTING without listingIds covers at most 200 listings"),
				metrics: z.array(z.enum(METRICS)).min(1).default(["LISTING_IMPRESSION_TOTAL", "LISTING_VIEWS_TOTAL", "TRANSACTION"]),
				dateFrom: dateArg.describe("First day (yyyy-mm-dd, US Pacific time)"),
				dateTo: dateArg.describe("Last day (yyyy-mm-dd, US Pacific time)"),
				listingIds: z.array(z.string().regex(/^\d+$/)).max(200).optional(),
			},
		},
		async (a) => {
			const days = (Date.parse(a.dateTo) - Date.parse(a.dateFrom)) / DAY_MS;
			if (days < 0) throw new ToolError("dateFrom is after dateTo.");
			if (days > 90) throw new ToolError("eBay allows at most 90 days in one traffic report.");
			const filter = [
				`marketplace_ids:{${ebay().marketplace}}`,
				`date_range:[${compact(a.dateFrom)}..${compact(a.dateTo)}]`,
				a.listingIds?.length && `listing_ids:{${a.listingIds.join("|")}}`,
			].filter(Boolean);
			const report = await ebay().get("/sell/analytics/v1/traffic_report", {
				dimension: a.dimension,
				metric: a.metrics,
				filter: filter.join(","),
			});
			return ok(`Traffic report, ${a.dateFrom} to ${a.dateTo}, by ${a.dimension.toLowerCase()}.`, report);
		}
	);

	addTool(
		server,
		"ebay_get_selling_limits",
		{ title: "Get selling limits", description: "Whether seller registration is complete, and the account's quantity and value limits.", input: {} },
		async () => ok("Selling limits.", await ebay().get("/sell/account/v1/privilege"))
	);

	addTool(
		server,
		"ebay_get_rate_tables",
		{
			title: "Get shipping rate tables",
			description: "The seller's shipping rate tables: names, ids and countries.",
			input: { countryCode: z.string().regex(/^[A-Z]{2}$/).optional().describe("Two-letter country code, e.g. GB") },
		},
		async (a) => {
			const data = await ebay().get<{ rateTables?: unknown[] }>("/sell/account/v1/rate_table", { country_code: a.countryCode });
			return page("rate table(s)", { items: data.rateTables ?? [], next: null });
		}
	);

	return server;
}
