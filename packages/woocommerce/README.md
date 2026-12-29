# WooCommerce MCP server

Ask about products, orders, customers, coupons, sales and stock in one WooCommerce shop. **Read-only: it has no tools that change anything.**

Tests run against mocked APIs only.

## Tools

| Tool | What it does | Personal data |
|---|---|---|
| `wc_list_products` | Products with price and stock status. | None |
| `wc_get_product` | Full record for one product. | None, unless a plugin stores some on the product |
| `wc_list_categories` | Product categories with ids and product counts. | None |
| `wc_list_orders` | Orders, newest first, with status and totals but no customer details. | None |
| `wc_get_order` | One order with line items, shipping, tax, fees, coupons and refunds. | On request only |
| `wc_list_customers` | Registered customers (guest checkouts are not included). | On request only |
| `wc_get_customer` | One registered customer. | On request only |
| `wc_get_sales_report` | Sales totals for a period: orders, items, gross and net sales, tax, shipping, discounts and refunds. | None |
| `wc_get_top_sellers` | Best-selling products by quantity for a period. | None |
| `wc_list_coupons` | Coupons with type, amount, expiry and usage. | None |
| `wc_get_stock_report` | Products that are out of stock, on backorder, or low. | None |

## Set up

You need Node.js 22 or later, a Cloudflare account and a shop on `https`.

**1. Create an API key.** In WordPress: **WooCommerce > Settings > Advanced > REST API > Add key**. Set *Permissions* to **Read**. Copy the consumer key and secret, which are shown once.

**2. Deploy.** `WC_STORE_URL` is the shop's final address, such as `https://shop.example.com`. If the shop redirects to `www`, use the `www` address, because redirects are refused:

```bash
npm install                                   # once, in the repository's top folder
cd packages/woocommerce
npx wrangler login
npx wrangler deploy

openssl rand -hex 32                          # your MCP_BEARER_TOKEN: keep a copy
npx wrangler secret put MCP_BEARER_TOKEN
npx wrangler secret put WC_STORE_URL
npx wrangler secret put WC_CONSUMER_KEY
npx wrangler secret put WC_CONSUMER_SECRET
```

The server refuses every request until `MCP_BEARER_TOKEN` is set.

## Connect

Your server's address is `https://woocommerce-mcp.<your-subdomain>.workers.dev/mcp`. In Claude Code:

```bash
claude mcp add --transport http woocommerce \
  https://woocommerce-mcp.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <your MCP_BEARER_TOKEN>"
```

To try it locally first, copy `.dev.vars.example` to `.dev.vars`, fill it in and run `npx wrangler dev`.

## Personal data

Fields marked "on request only" are left out or shown as `[redacted]`. To get them, set `ALLOW_PERSONAL_DATA = "true"` in `wrangler.toml`, redeploy, and have the call pass `includePersonalData: true`. Both are needed.

An order's key and payment link are never returned, whatever the settings: they let the holder open the order without signing in.

## Good to know

- **401 with a correct key?** Some hosts strip the `Authorization` header before WordPress sees it. That has to be fixed on the host.
- **403?** A security plugin or firewall may be blocking requests from Cloudflare.
- WooCommerce's API has no low-stock filter, so `wc_get_stock_report` reads up to 1,000 in-stock products and compares them itself. In a bigger shop the answer is marked incomplete. It looks at products, not separate variations.
- Dates are in the shop's own time zone.

Not affiliated with or endorsed by Automattic or WooCommerce.
