# Shopify MCP server

Ask about products, orders, fulfilments, customers and stock in one Shopify store. **Read-only: it has no tools that change anything, and never sends a mutation.**

Tests run against mocked APIs only. The GraphQL queries were also checked against Shopify's published schema for version 2026-10, which is the version the server uses.

## Tools

| Tool | What it does | Personal data |
|---|---|---|
| `shopify_list_products` | Products with status, price range and total stock, most recently updated first. | None |
| `shopify_get_product` | One product with options, variants (up to 100), prices, SKUs, stock and images. | None |
| `shopify_list_collections` | Collections with product counts, by title. | None |
| `shopify_list_orders` | Orders, newest first, with status and totals but no customer details. | None |
| `shopify_get_order` | One order with line items, tax, shipping, discounts and refunds. | On request only |
| `shopify_list_fulfillments` | Shipments for one order: carrier, tracking number, status and dates. | None |
| `shopify_list_customers` | Customers with order counts and total spend. | On request only |
| `shopify_get_customer` | One customer's order count, total spend and last order. | On request only |
| `shopify_get_shop` | Store name, domain, currency, time zone and plan. | None |
| `shopify_get_inventory_levels` | Available, on-hand, committed and incoming stock. | None |
| `shopify_list_locations` | Warehouses and shops, including inactive ones. | None |

## Set up

You need Node.js 22 or later, a Cloudflare account, and an app in Shopify's Dev Dashboard. The app and the store must belong to the same Shopify organisation.

**1. Create an app** in the [Dev Dashboard](https://dev.shopify.com/dashboard/). Give its version these access scopes, and nothing more:

| Scope | Needed for |
|---|---|
| `read_products` | Products and collections |
| `read_orders` | Orders and fulfilments from the last 60 days |
| `read_all_orders` | Orders older than 60 days. Optional |
| `read_customers` | The customer tools, and the customer on an order |
| `read_inventory` | Stock levels, and stock on products |
| `read_locations` | Locations |

**2. Install it** on your store, then copy the client id and client secret from the app's **Settings**.

**3. Deploy.** `SHOPIFY_STORE` is the myshopify name, such as `my-shop`:

```bash
npm install                                   # once, in the repository's top folder
cd packages/shopify
npx wrangler login
npx wrangler deploy

openssl rand -hex 32                          # your MCP_BEARER_TOKEN: keep a copy
npx wrangler secret put MCP_BEARER_TOKEN
npx wrangler secret put SHOPIFY_STORE
npx wrangler secret put SHOPIFY_CLIENT_ID
npx wrangler secret put SHOPIFY_CLIENT_SECRET
```

The server refuses every request until `MCP_BEARER_TOKEN` is set.

Already have a custom app made in the store admin? Those keep working. Set `SHOPIFY_ACCESS_TOKEN` to its token, in place of the client id and secret.

## Connect

Your server's address is `https://shopify-mcp.<your-subdomain>.workers.dev/mcp`. In Claude Code:

```bash
claude mcp add --transport http shopify \
  https://shopify-mcp.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <your MCP_BEARER_TOKEN>"
```

To try it locally first, copy `.dev.vars.example` to `.dev.vars`, fill it in and run `npx wrangler dev`.

## Personal data

Fields marked "on request only" are left out or shown as `[redacted]`. To get them, set `ALLOW_PERSONAL_DATA = "true"` in `wrangler.toml`, redeploy, and have the call pass `includePersonalData: true`. Both are needed.

Here, personal fields are not redacted afterwards: they are left out of the query, so Shopify never sends them.

## Good to know

- Without `read_all_orders`, Shopify leaves out orders older than 60 days without saying so. The server warns the model about this.
- Variants, line items and stock locations inside one record are capped (100, 100 and 20). If there are more, the answer says so.
- Shopify supports version 2026-10 until October 2027. To move on, change `API_VERSION` in `src/client.ts`.

Not affiliated with or endorsed by Shopify.
