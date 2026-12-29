import {
	addTool,
	checkPersonalData,
	COMMON_INSTRUCTIONS,
	dateArg,
	includePersonalData,
	ok,
	page,
	pick,
	redact,
	ToolError,
	type PersonalDataEnv,
	type RedactRules,
} from "@commerce-mcp/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { WooClient, type WooEnv, type WooList } from "./client.js";

export interface Env extends WooEnv, PersonalDataEnv {}

/** meta_data is masked too: plugins put anything in there, including addresses and VAT numbers. */
const PERSONAL: RedactRules = {
	mask: [
		"email", "first_name", "last_name", "username", "avatar_url", "phone", "customer_note", "meta_data",
		"customer_ip_address", "customer_user_agent", "transaction_id",
	],
	keepOnly: { billing: ["country"], shipping: ["country"] },
};
/** Let the holder open or pay the order without signing in. Never returned. */
const SECRET: RedactRules = { mask: ["order_key", "payment_url", "cart_hash"] };

const PRODUCT_FIELDS = ["id", "name", "slug", "sku", "type", "status", "price", "regular_price", "sale_price", "on_sale", "manage_stock", "stock_quantity", "stock_status", "categories", "permalink", "date_modified"];
const VARIATION_FIELDS = ["id", "sku", "status", "price", "regular_price", "sale_price", "manage_stock", "stock_quantity", "stock_status", "attributes"];
const ORDER_FIELDS = ["id", "number", "status", "currency", "date_created", "date_paid", "date_completed", "total", "total_tax", "shipping_total", "discount_total", "payment_method_title", "customer_id", "refunds"];
const CUSTOMER_FIELDS = ["id", "date_created", "role", "email", "first_name", "last_name", "username", "is_paying_customer"];
const COUPON_FIELDS = ["id", "code", "status", "discount_type", "amount", "date_expires", "usage_count", "usage_limit", "minimum_amount", "maximum_amount", "individual_use", "free_shipping"];

const idArg = z.number().int().positive();
const pageArg = z.number().int().min(1).default(1).describe("Page number");
const perPage = (fallback: number) => z.number().int().min(1).max(100).default(fallback).describe("Results per page (max 100)");
const direction = z.enum(["asc", "desc"]).optional();

/** Pages of 100 read when looking for low stock. */
const LOW_STOCK_PAGES = 10;

function toPage(list: WooList<unknown>, current: number, size: number, fields: readonly string[]) {
	const more = list.totalPages !== undefined ? current < list.totalPages : list.items.length >= size;
	return { items: list.items.map((i) => pick(i, fields)), total: list.total, next: more ? { page: current + 1 } : null };
}

export function createServer(env: Env): McpServer {
	const server = new McpServer(
		{ name: "woocommerce-mcp", version: "0.1.0" },
		{
			instructions:
				"Read-only access to one WooCommerce shop: products, categories, orders, customers, coupons, sales figures " +
				"and stock. Nothing here can change the shop. Dates are in the shop's own time zone. " +
				COMMON_INSTRUCTIONS,
		}
	);
	let client: WooClient | undefined;
	const woo = () => (client ??= new WooClient(env));

	addTool(
		server,
		"wc_list_products",
		{
			title: "List or search products",
			description: "Products with price and stock status.",
			input: {
				search: z.string().max(200).optional().describe("Words in the product name or description. For a SKU use sku."),
				sku: z.string().max(200).optional().describe("Exact SKU"),
				status: z.enum(["publish", "draft", "pending", "private"]).optional(),
				stockStatus: z.enum(["instock", "outofstock", "onbackorder"]).optional(),
				category: idArg.optional().describe("Category id, from wc_list_categories"),
				orderBy: z.enum(["date", "id", "title", "price", "popularity", "rating"]).optional(),
				order: direction,
				perPage: perPage(50),
				page: pageArg,
			},
		},
		async (a) => {
			const list = await woo().list("/products", {
				search: a.search,
				sku: a.sku,
				status: a.status,
				stock_status: a.stockStatus,
				category: a.category,
				orderby: a.orderBy,
				order: a.order,
				per_page: a.perPage,
				page: a.page,
				_fields: PRODUCT_FIELDS,
			});
			return page("product(s)", toPage(list, a.page, a.perPage, PRODUCT_FIELDS));
		}
	);

	addTool(
		server,
		"wc_get_product",
		{
			title: "Get one product",
			description: "Full record for one product. For a variable product, its variations (up to 100) are fetched too.",
			input: { id: idArg },
		},
		async (a) => {
			const product = await woo().get<Record<string, unknown>>(`/products/${a.id}`);
			if (product.type !== "variable") return ok("Product found.", product);
			const variations = await woo().list(`/products/${a.id}/variations`, { per_page: 100 });
			const items = variations.items.map((v) => pick(v, VARIATION_FIELDS));
			const missing = (variations.total ?? items.length) - items.length;
			return ok(`Product found, with ${items.length} variation(s).${missing > 0 ? ` ${missing} more are not shown.` : ""}`, {
				...product,
				variationDetails: items,
			});
		}
	);

	addTool(
		server,
		"wc_list_categories",
		{
			title: "List product categories",
			description: "Product categories with ids and product counts.",
			input: { search: z.string().max(200).optional(), perPage: perPage(100), page: pageArg },
		},
		async (a) => {
			const fields = ["id", "name", "slug", "parent", "count"];
			const list = await woo().list("/products/categories", { search: a.search, per_page: a.perPage, page: a.page, _fields: fields });
			return page("categories", toPage(list, a.page, a.perPage, fields));
		}
	);

	addTool(
		server,
		"wc_list_orders",
		{
			title: "List or search orders",
			description: "Orders, newest first, with status and totals but no customer details.",
			input: {
				status: z.enum(["pending", "processing", "on-hold", "completed", "cancelled", "refunded", "failed", "trash"]).optional(),
				customerId: idArg.optional(),
				productId: idArg.optional().describe("Orders containing this product"),
				search: z.string().max(200).optional(),
				dateFrom: dateArg.optional().describe("Created on or after (yyyy-mm-dd, shop time)"),
				dateTo: dateArg.optional().describe("Created on or before (yyyy-mm-dd, shop time)"),
				perPage: perPage(50),
				page: pageArg,
			},
		},
		async (a) => {
			const list = await woo().list("/orders", {
				status: a.status,
				customer: a.customerId,
				product: a.productId,
				search: a.search,
				after: a.dateFrom && `${a.dateFrom}T00:00:00`,
				before: a.dateTo && `${a.dateTo}T23:59:59`,
				orderby: "date",
				order: "desc",
				per_page: a.perPage,
				page: a.page,
				_fields: ORDER_FIELDS,
			});
			return page("order(s)", toPage(list, a.page, a.perPage, ORDER_FIELDS));
		}
	);

	addTool(
		server,
		"wc_get_order",
		{
			title: "Get one order",
			description: "One order with line items, shipping, tax, fees, coupons and refunds. Customer details are redacted by default.",
			input: { id: idArg, includePersonalData },
		},
		async (a) => {
			const personal = checkPersonalData(env, a.includePersonalData);
			const order = redact(await woo().get<unknown>(`/orders/${a.id}`), SECRET);
			return ok("Order found.", personal ? order : redact(order, PERSONAL));
		}
	);

	addTool(
		server,
		"wc_list_customers",
		{
			title: "List or search customers",
			description: "Registered customers (guest checkouts are not included). Names and emails are redacted by default.",
			input: {
				search: z.string().max(200).optional().describe("Name, email or username"),
				email: z.email().optional().describe("Exact email address"),
				role: z.enum(["all", "customer", "subscriber", "shop_manager", "administrator"]).default("customer"),
				orderBy: z.enum(["id", "name", "registered_date"]).optional(),
				order: direction,
				perPage: perPage(50),
				page: pageArg,
				includePersonalData,
			},
		},
		async (a) => {
			const personal = checkPersonalData(env, a.includePersonalData);
			const list = await woo().list("/customers", {
				search: a.search,
				email: a.email,
				role: a.role,
				orderby: a.orderBy,
				order: a.order,
				per_page: a.perPage,
				page: a.page,
				_fields: CUSTOMER_FIELDS,
			});
			const result = toPage(list, a.page, a.perPage, CUSTOMER_FIELDS);
			return page("customer(s)", personal ? result : { ...result, items: redact(result.items, PERSONAL) });
		}
	);

	addTool(
		server,
		"wc_get_customer",
		{
			title: "Get one customer",
			description: "One registered customer. Personal details are redacted by default, leaving the country.",
			input: { id: idArg, includePersonalData },
		},
		async (a) => {
			const personal = checkPersonalData(env, a.includePersonalData);
			const customer = await woo().get<unknown>(`/customers/${a.id}`);
			return ok("Customer found.", personal ? customer : redact(customer, PERSONAL));
		}
	);

	const reportInput = {
		period: z.enum(["week", "month", "last_month", "year"]).optional().describe("A named period, or give dateFrom and dateTo"),
		dateFrom: dateArg.optional(),
		dateTo: dateArg.optional(),
	};
	const reportQuery = (a: { period?: string; dateFrom?: string; dateTo?: string }) => {
		if (a.period && (a.dateFrom || a.dateTo)) throw new ToolError("Give either period or dates, not both.");
		if (a.dateTo && !a.dateFrom) throw new ToolError("dateTo needs dateFrom.");
		if (a.dateFrom && a.dateTo && a.dateFrom > a.dateTo) throw new ToolError("dateFrom is after dateTo.");
		return { period: a.period, date_min: a.dateFrom, date_max: a.dateTo };
	};

	addTool(
		server,
		"wc_get_sales_report",
		{
			title: "Sales report",
			description: "Sales totals for a period: orders, items, gross and net sales, tax, shipping, discounts and refunds.",
			input: reportInput,
		},
		async (a) => ok("Sales report.", (await woo().get<unknown[]>("/reports/sales", reportQuery(a)))[0])
	);

	addTool(
		server,
		"wc_get_top_sellers",
		{ title: "Top sellers", description: "Best-selling products by quantity for a period.", input: reportInput },
		async (a) => ok("Top sellers.", await woo().get<unknown[]>("/reports/top_sellers", reportQuery(a)))
	);

	addTool(
		server,
		"wc_list_coupons",
		{
			title: "List coupons",
			description: "Coupons with type, amount, expiry and usage.",
			input: { search: z.string().max(200).optional(), code: z.string().max(200).optional().describe("Exact code"), perPage: perPage(50), page: pageArg },
		},
		async (a) => {
			const list = await woo().list("/coupons", { search: a.search, code: a.code, per_page: a.perPage, page: a.page, _fields: COUPON_FIELDS });
			return page("coupon(s)", toPage(list, a.page, a.perPage, COUPON_FIELDS));
		}
	);

	addTool(
		server,
		"wc_get_stock_report",
		{
			title: "Stock report",
			description:
				"Products that are out of stock, on backorder, or low. Low means stock is tracked and at or below threshold. " +
				"Counts parent products, not individual variations.",
			input: {
				type: z.enum(["low", "outofstock", "onbackorder"]).default("low"),
				threshold: z.number().int().min(0).max(10_000).default(5).describe("For low: stock at or below this"),
				page: pageArg.describe("For outofstock and onbackorder. Low stock is always one combined list."),
			},
		},
		async (a) => {
			const query = { status: "publish", per_page: 100, _fields: PRODUCT_FIELDS };
			if (a.type !== "low") {
				const list = await woo().list("/products", { ...query, stock_status: a.type, page: a.page });
				return page(`product(s) ${a.type}`, toPage(list, a.page, 100, PRODUCT_FIELDS));
			}
			// The v3 API has no low-stock filter, so read products and compare here.
			const low: Array<Record<string, unknown>> = [];
			let read = 0;
			let complete = false;
			for (let n = 1; n <= LOW_STOCK_PAGES && !complete; n++) {
				const list = await woo().list<Record<string, unknown>>("/products", { ...query, stock_status: "instock", orderby: "id", order: "asc", page: n });
				read += list.items.length;
				complete = list.totalPages !== undefined ? n >= list.totalPages : list.items.length < 100;
				for (const p of list.items) {
					if (p.manage_stock === true && typeof p.stock_quantity === "number" && p.stock_quantity <= a.threshold) low.push(pick(p, PRODUCT_FIELDS));
				}
			}
			low.sort((x, y) => Number(x.stock_quantity) - Number(y.stock_quantity));
			return ok(
				`${low.length} product(s) in stock with ${a.threshold} or fewer left, out of ${read} checked.` +
					(complete ? "" : ` INCOMPLETE: this shop has more in-stock products than the ${read} checked.`),
				{ items: low, checked: read, complete }
			);
		}
	);

	return server;
}
