/**
 * GraphQL documents. Personal fields are left out of the query itself unless
 * asked for, so by default Shopify never sends them here at all.
 */

const MONEY = "{ shopMoney { amount currencyCode } }";
const PAGE_INFO = "pageInfo { hasNextPage endCursor }";
const ADDRESS = "{ name company address1 address2 city province zip countryCodeV2 phone }";

export const PRODUCTS = `query Products($first: Int!, $after: String, $query: String) {
	products(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) {
		nodes {
			id title handle status vendor productType tags totalInventory createdAt updatedAt
			priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
		}
		${PAGE_INFO}
	}
}`;

export const PRODUCT = `query Product($id: ID!) {
	product(id: $id) {
		id title handle status vendor productType tags totalInventory createdAt updatedAt publishedAt description
		options { name values }
		variantsCount { count }
		variants(first: 100) {
			nodes { id title sku barcode price compareAtPrice inventoryQuantity inventoryPolicy inventoryItem { id tracked } }
			${PAGE_INFO}
		}
		media(first: 10) { nodes { alt mediaContentType preview { image { url } } } }
	}
}`;

export const COLLECTIONS = `query Collections($first: Int!, $after: String, $query: String) {
	collections(first: $first, after: $after, query: $query, sortKey: TITLE) {
		nodes { id title handle sortOrder updatedAt productsCount { count } }
		${PAGE_INFO}
	}
}`;

export const ORDERS = `query Orders($first: Int!, $after: String, $query: String) {
	orders(first: $first, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
		nodes {
			id name createdAt cancelledAt closedAt displayFinancialStatus displayFulfillmentStatus
			currentSubtotalLineItemsQuantity tags
			currentTotalPriceSet ${MONEY}
			totalRefundedSet ${MONEY}
		}
		${PAGE_INFO}
	}
}`;

export const order = (personal: boolean) => `query Order($id: ID!) {
	order(id: $id) {
		id name createdAt processedAt cancelledAt cancelReason closedAt displayFinancialStatus displayFulfillmentStatus tags
		currentSubtotalPriceSet ${MONEY}
		currentTotalTaxSet ${MONEY}
		totalShippingPriceSet ${MONEY}
		currentTotalPriceSet ${MONEY}
		totalRefundedSet ${MONEY}
		discountCodes
		lineItems(first: 100) {
			nodes { id name sku quantity currentQuantity unfulfilledQuantity originalUnitPriceSet ${MONEY} discountedTotalSet ${MONEY} }
			${PAGE_INFO}
		}
		${personal ? `note email phone customer { id displayName } shippingAddress ${ADDRESS} billingAddress ${ADDRESS}` : ""}
	}
}`;

export const FULFILLMENTS = `query Fulfillments($id: ID!) {
	order(id: $id) {
		id name displayFulfillmentStatus
		fulfillments(first: 50) {
			id name status displayStatus createdAt deliveredAt estimatedDeliveryAt totalQuantity
			trackingInfo { company number url }
			location { id name }
		}
	}
}`;

const CUSTOMER_SAFE = "id state numberOfOrders amountSpent { amount currencyCode } createdAt updatedAt tags";
const CUSTOMER_PERSONAL = "firstName lastName defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber }";

export const customers = (personal: boolean) => `query Customers($first: Int!, $after: String, $query: String) {
	customers(first: $first, after: $after, query: $query, sortKey: UPDATED_AT, reverse: true) {
		nodes { ${CUSTOMER_SAFE} ${personal ? CUSTOMER_PERSONAL : ""} }
		${PAGE_INFO}
	}
}`;

export const customer = (personal: boolean) => `query Customer($id: ID!) {
	customer(id: $id) {
		${CUSTOMER_SAFE} lifetimeDuration
		lastOrder { id name createdAt }
		${personal ? `${CUSTOMER_PERSONAL} note defaultAddress ${ADDRESS}` : ""}
	}
}`;

export const SHOP = `query Shop {
	shop {
		id name myshopifyDomain primaryDomain { url } currencyCode ianaTimezone weightUnit taxesIncluded
		plan { publicDisplayName }
	}
}`;

export const LOCATIONS = `query Locations($first: Int!, $after: String) {
	locations(first: $first, after: $after, includeInactive: true) {
		nodes { id name isActive fulfillsOnlineOrders address { city countryCode } }
		${PAGE_INFO}
	}
}`;

const QUANTITIES = 'quantities(names: ["available", "on_hand", "committed", "incoming"]) { name quantity }';

export const INVENTORY_BY_ITEM = `query InventoryItems($first: Int!, $after: String, $query: String) {
	inventoryItems(first: $first, after: $after, query: $query) {
		nodes {
			id sku tracked
			inventoryLevels(first: 20) { nodes { location { id name } ${QUANTITIES} } ${PAGE_INFO} }
		}
		${PAGE_INFO}
	}
}`;

export const INVENTORY_BY_LOCATION = `query LocationInventory($id: ID!, $first: Int!, $after: String) {
	location(id: $id) {
		id name
		inventoryLevels(first: $first, after: $after) { nodes { item { id sku tracked } ${QUANTITIES} } ${PAGE_INFO} }
	}
}`;
