import {
	addTool,
	confirmTokenArg,
	isDateTime,
	ToolError,
	WRITE,
	type Change,
	type Confirmer,
	type Plan,
} from "@commerce-mcp/shared";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AmazonClient } from "./client.js";

/** The three tools that change something. Every one goes through Confirmer.run(). */

const PREVIEW_FIRST =
	" The first call only previews: it returns the old and new values and a confirmToken, and changes nothing. " +
	"Show that to the user, and call again with the token only if they agree.";

const LARGE_CHANGE = 0.2;

export const skuArg = z.string().min(1).max(40).describe("Your seller SKU, exactly as in Seller Central");

interface Offer {
	marketplace_id?: string;
	audience?: string;
	currency?: string;
	our_price?: Array<{ schedule?: Array<{ value_with_tax?: number }> }>;
	discounted_price?: unknown;
	minimum_seller_allowed_price?: Array<{ schedule?: Array<{ value_with_tax?: number }> }>;
}
interface Listing {
	summaries?: Array<{ marketplaceId?: string; productType?: string; itemName?: string }>;
	productTypes?: Array<{ marketplaceId?: string; productType?: string }>;
	attributes?: { purchasable_offer?: Offer[] };
	fulfillmentAvailability?: Array<{ fulfillmentChannelCode: string; quantity?: number }>;
}
interface Submission {
	status?: string;
	submissionId?: string;
	issues?: Array<{ code?: string; message?: string; severity?: string }>;
}
export interface Order {
	orderId: string;
	createdTime: string;
	salesChannel?: { marketplaceId?: string };
	fulfillment?: { fulfillmentStatus?: string; fulfilledBy?: string };
	orderItems: Array<{
		orderItemId: string;
		quantityOrdered: number;
		product?: { sellerSku?: string; title?: string };
		fulfillment?: { quantityFulfilled?: number; quantityUnfulfilled?: number };
		cancellation?: { cancellationRequest?: unknown };
	}>;
	packages?: Array<{ packageReferenceId?: string; trackingNumber?: string }>;
}

const listingPath = (amazon: AmazonClient, sku: string) =>
	`/listings/2021-08-01/items/${encodeURIComponent(amazon.sellerId)}/${encodeURIComponent(sku)}`;

async function readListing(amazon: AmazonClient, sku: string) {
	const listing = await amazon.get<Listing>(listingPath(amazon, sku), {
		marketplaceIds: amazon.marketplaceId,
		includedData: ["summaries", "attributes", "fulfillmentAvailability", "productTypes"],
	});
	const here = <T extends { marketplaceId?: string }>(list?: T[]) => list?.find((x) => x.marketplaceId === amazon.marketplaceId);
	const productType = here(listing.productTypes)?.productType ?? here(listing.summaries)?.productType;
	if (!productType) throw new ToolError(`SKU "${sku}" has no listing in marketplace ${amazon.marketplaceId}.`);
	return { listing, productType, name: here(listing.summaries)?.itemName };
}

/** Send a listing patch exactly as previewed. Amazon can answer 200 and still refuse it. */
async function submitPatch(amazon: AmazonClient, plan: Plan, what: string) {
	const { method, path, query, body } = plan.request;
	const result = await amazon.send<Submission>(method as "PATCH", path, query as Record<string, string>, body);
	const issues = result?.issues ?? [];
	if (result?.status !== "ACCEPTED") {
		const reasons = issues.map((i) => i.message ?? i.code).join("; ").slice(0, 600);
		throw new ToolError(`Amazon refused the ${what} (${result?.status ?? "no status"}). Nothing was changed. ${reasons}`);
	}
	return {
		summary: `Amazon accepted the ${what}. It is applied in the background, so check the listing in a few minutes.${issues.length ? ` Amazon reported ${issues.length} issue(s).` : ""}`,
		data: { submissionId: result.submissionId, issues },
	};
}

export function addWriteTools(server: McpServer, amazon: () => AmazonClient, confirmer: () => Confirmer): void {
	const account = () => `${amazon().sellerId}/${amazon().marketplaceId}`;

	addTool(
		server,
		"amazon_update_listing_price",
		{
			title: "Change a listing's price",
			description: "Set the standard (B2C) price of one of your listings." + PREVIEW_FIRST,
			annotations: WRITE,
			input: {
				sku: skuArg,
				price: z
					.number()
					.positive()
					.max(1_000_000)
					.refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, "At most two decimal places")
					.describe("New price including tax"),
				currency: z.string().regex(/^[A-Z]{3}$/).describe("Must match the listing's currency, e.g. GBP"),
				confirmToken: confirmTokenArg,
			},
		},
		async ({ confirmToken, ...args }) =>
			confirmer().run({
				tool: "amazon_update_listing_price",
				account: account(),
				args,
				confirmToken,
				plan: async () => {
					const { sku, price, currency } = args;
					const { listing, productType, name } = await readListing(amazon(), sku);
					const offer = listing.attributes?.purchasable_offer?.find(
						(o) => (o.marketplace_id ?? amazon().marketplaceId) === amazon().marketplaceId && (o.audience ?? "ALL") === "ALL"
					);
					const current = offer?.our_price?.[0]?.schedule?.[0]?.value_with_tax;
					if (offer?.currency && offer.currency !== currency) {
						throw new ToolError(`This listing is priced in ${offer.currency}, not ${currency}. Nothing was changed.`);
					}
					if (current === price) throw new ToolError(`The price is already ${price} ${currency}. Nothing to change.`);

					const warnings: string[] = [];
					if (current === undefined) warnings.push("The current price could not be read, so there is no old value to compare with.");
					else if (Math.abs(price - current) / current > LARGE_CHANGE) {
						warnings.push(`Large change: ${(((price - current) / current) * 100).toFixed(0)}%. Check for a misplaced decimal point.`);
					}
					const floor = offer?.minimum_seller_allowed_price?.[0]?.schedule?.[0]?.value_with_tax;
					if (floor !== undefined && price < floor) warnings.push(`Below the minimum price set on this listing (${floor} ${currency}).`);
					if (offer?.discounted_price) warnings.push("A sale price is also set and is not changed, so buyers may see that instead.");

					return {
						summary: `Change the price of SKU "${sku}"${name ? ` (${name})` : ""} from ${current ?? "unknown"} to ${price} ${currency}.`,
						changes: [{ field: `price (${currency}, including tax)`, from: current ?? null, to: price }],
						warnings,
						request: {
							method: "PATCH",
							path: listingPath(amazon(), sku),
							query: { marketplaceIds: amazon().marketplaceId },
							body: {
								productType,
								patches: [
									{
										op: "merge",
										path: "/attributes/purchasable_offer",
										value: [
											{
												marketplace_id: amazon().marketplaceId,
												currency,
												audience: "ALL",
												our_price: [{ schedule: [{ value_with_tax: price }] }],
											},
										],
									},
								],
							},
						},
					};
				},
				execute: (plan) => submitPatch(amazon(), plan, "price change"),
			})
	);

	addTool(
		server,
		"amazon_update_listing_quantity",
		{
			title: "Change a listing's stock",
			description:
				"Set the available quantity of a listing you despatch yourself. Refuses FBA listings, whose stock Amazon controls." + PREVIEW_FIRST,
			annotations: WRITE,
			input: { sku: skuArg, quantity: z.number().int().min(0).max(1_000_000), confirmToken: confirmTokenArg },
		},
		async ({ confirmToken, ...args }) =>
			confirmer().run({
				tool: "amazon_update_listing_quantity",
				account: account(),
				args,
				confirmToken,
				plan: async () => {
					const { sku, quantity } = args;
					const { listing, productType, name } = await readListing(amazon(), sku);
					const channels = listing.fulfillmentAvailability ?? [];
					const own = channels.find((c) => c.fulfillmentChannelCode === "DEFAULT");
					if (!own || channels.some((c) => c.fulfillmentChannelCode !== "DEFAULT")) {
						throw new ToolError(`SKU "${sku}" is not a plain seller-fulfilled listing, so its stock cannot be set here. Nothing was changed.`);
					}
					const current = own.quantity;
					if (current === quantity) throw new ToolError(`The quantity is already ${quantity}. Nothing to change.`);
					return {
						summary: `Change the stock of SKU "${sku}"${name ? ` (${name})` : ""} from ${current ?? "unknown"} to ${quantity}.`,
						changes: [{ field: "quantity", from: current ?? null, to: quantity }],
						warnings: quantity === 0 ? ["Zero stock stops the listing from selling."] : [],
						request: {
							method: "PATCH",
							path: listingPath(amazon(), sku),
							query: { marketplaceIds: amazon().marketplaceId },
							body: {
								productType,
								patches: [
									{
										op: "merge",
										path: "/attributes/fulfillment_availability",
										value: [{ fulfillment_channel_code: "DEFAULT", quantity }],
									},
								],
							},
						},
					};
				},
				execute: (plan) => submitPatch(amazon(), plan, "stock change"),
			})
	);

	addTool(
		server,
		"amazon_confirm_shipment",
		{
			title: "Mark an order as shipped",
			description:
				"Confirm despatch of an order you ship yourself, with carrier and tracking number. Amazon then tells the buyer." + PREVIEW_FIRST,
			annotations: WRITE,
			input: {
				orderId: z.string().regex(/^\d{3}-\d{7}-\d{7}$/, "Must look like 123-1234567-1234567"),
				carrierCode: z.string().min(1).max(100).describe('Carrier code as Amazon lists it, or "Other"'),
				carrierName: z.string().min(1).max(100).optional().describe('Needed when carrierCode is "Other"'),
				shippingMethod: z.string().min(1).max(100).optional(),
				trackingNumber: z.string().min(1).max(100),
				shipDate: z.string().refine(isDateTime, "ISO 8601 with a time zone, e.g. 2026-01-31T09:00:00Z"),
				items: z
					.array(z.object({ orderItemId: z.string().min(1), quantity: z.number().int().positive() }))
					.min(1)
					.optional()
					.describe("For part shipments. Omit to ship everything still outstanding."),
				confirmToken: confirmTokenArg,
			},
		},
		async ({ confirmToken, ...args }) =>
			confirmer().run({
				tool: "amazon_confirm_shipment",
				account: account(),
				args,
				confirmToken,
				plan: () => planShipment(amazon(), args),
				execute: async (plan) => {
					await amazon().send("POST", plan.request.path, undefined, plan.request.body);
					return { summary: `Order ${args.orderId} is marked as shipped.` };
				},
			})
	);
}

async function planShipment(
	amazon: AmazonClient,
	args: {
		orderId: string;
		carrierCode: string;
		carrierName?: string;
		shippingMethod?: string;
		trackingNumber: string;
		shipDate: string;
		items?: Array<{ orderItemId: string; quantity: number }>;
	}
): Promise<Plan> {
	const stop = (why: string) => new ToolError(`${why} Nothing was changed.`);
	if (args.carrierCode.toLowerCase() === "other" && !args.carrierName) throw stop('carrierName is needed when carrierCode is "Other".');

	const { order } = await amazon.get<{ order: Order }>(`/orders/2026-01-01/orders/${args.orderId}`, {
		includedData: ["FULFILLMENT", "PACKAGES", "CANCELLATION"],
	});
	const { fulfilledBy, fulfillmentStatus } = order.fulfillment ?? {};
	if (fulfilledBy !== "MERCHANT") throw stop("Amazon fulfils this order, so there is nothing for you to confirm.");
	if (fulfillmentStatus !== "UNSHIPPED" && fulfillmentStatus !== "PARTIALLY_SHIPPED") {
		throw stop(`This order cannot be shipped: its status is ${fulfillmentStatus}.`);
	}
	if (order.salesChannel?.marketplaceId !== amazon.marketplaceId) {
		throw stop(`This order belongs to marketplace ${order.salesChannel?.marketplaceId ?? "unknown"}, not the one this server is set up for.`);
	}
	const shipped = Date.parse(args.shipDate);
	if (shipped > Date.now()) throw stop("shipDate is in the future.");
	if (shipped < Date.parse(order.createdTime)) throw stop("shipDate is before the order was placed.");

	const outstanding = new Map(
		order.orderItems.map((i) => [i.orderItemId, i.fulfillment?.quantityUnfulfilled ?? 0] as const).filter(([, n]) => n > 0)
	);
	const items = args.items ?? [...outstanding].map(([orderItemId, quantity]) => ({ orderItemId, quantity }));
	if (items.length === 0) throw stop("Nothing on this order is waiting to ship.");
	if (new Set(items.map((i) => i.orderItemId)).size !== items.length) throw stop("The same orderItemId is listed twice.");

	const changes: Change[] = items.map(({ orderItemId, quantity }) => {
		const left = outstanding.get(orderItemId);
		if (left === undefined) throw stop(`Order item ${orderItemId} is not waiting to ship.`);
		if (quantity > left) throw stop(`Order item ${orderItemId} has ${left} left to ship, not ${quantity}.`);
		const item = order.orderItems.find((i) => i.orderItemId === orderItemId)!;
		const done = item.fulfillment?.quantityFulfilled ?? 0;
		return { field: `units shipped of ${item.product?.sellerSku ?? orderItemId} (${item.quantityOrdered} ordered)`, from: done, to: done + quantity };
	});

	const packages = order.packages ?? [];
	const reference = String(Math.max(0, ...packages.map((p) => Number(p.packageReferenceId)).filter(Number.isInteger)) + 1);
	const carrier = args.carrierName ?? args.carrierCode;
	changes.push({ field: `package ${reference}`, from: null, to: `${carrier}, tracking ${args.trackingNumber}, shipped ${args.shipDate}` });

	const warnings = ["Amazon will tell the buyer that the order has shipped. This cannot be undone from here."];
	if (packages.some((p) => p.trackingNumber === args.trackingNumber)) warnings.push("This tracking number is already on another package of this order.");
	if (order.orderItems.some((i) => i.cancellation?.cancellationRequest)) warnings.push("There is a cancellation request on this order.");

	return {
		summary: `Mark ${items.reduce((n, i) => n + i.quantity, 0)} unit(s) of order ${args.orderId} as shipped with ${carrier}, tracking ${args.trackingNumber}.`,
		changes,
		warnings,
		request: {
			method: "POST",
			path: `/orders/v0/orders/${args.orderId}/shipmentConfirmation`,
			body: {
				marketplaceId: amazon.marketplaceId,
				packageDetail: {
					packageReferenceId: reference,
					carrierCode: args.carrierCode,
					carrierName: args.carrierName,
					shippingMethod: args.shippingMethod,
					trackingNumber: args.trackingNumber,
					shipDate: args.shipDate,
					orderItems: items,
				},
			},
		},
	};
}
