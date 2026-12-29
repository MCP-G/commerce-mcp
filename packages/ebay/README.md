# eBay MCP server

Ask about orders, fulfilments, inventory, traffic and seller standards for one eBay seller account. **Read-only: it has no tools that change anything**, and it only asks eBay for read-only scopes.

Tests run against mocked APIs only.

> [!IMPORTANT]
> The inventory and offer tools only see items managed through eBay's **Inventory API**. Listings made on the eBay website, or with older tools, do not appear there. Orders, traffic and seller standards cover everything.

## Tools

| Tool | What it does | Personal data |
|---|---|---|
| `ebay_get_inventory_items` | Inventory API items (SKU, product details, condition, quantity). | None |
| `ebay_get_inventory_item` | One Inventory API item by SKU. | None |
| `ebay_get_offers` | Price, format, category, quantity limits and listing status for one SKU. eBay's API has no way to list all offers at once. | None |
| `ebay_search_orders` | Orders by date and despatch status. | On request only |
| `ebay_get_order` | One order with line items, pricing, payment and despatch status. | On request only |
| `ebay_get_shipping_fulfillments` | Shipments for one order: carrier, tracking number, date and items. | None |
| `ebay_get_seller_standards` | Seller level (TOP_RATED, ABOVE_STANDARD or BELOW_STANDARD) and the metrics behind it, per programme and evaluation cycle. | None |
| `ebay_get_traffic_report` | Impressions, views, click-through and sales conversion, by day or by listing. | None |
| `ebay_get_selling_limits` | Whether seller registration is complete, and the account's quantity and value limits. | None |
| `ebay_get_rate_tables` | The seller's shipping rate tables: names, ids and countries. | None |

## Set up

You need Node.js 22 or later, a Cloudflare account and an [eBay developer](https://developer.ebay.com) account.

**1. Create a production keyset** under **Application Keys**. The App ID is `EBAY_CLIENT_ID` and the Cert ID is `EBAY_CLIENT_SECRET`.

**2. Get a refresh token.** Click **User Tokens** next to the App ID and set up a RuName (eBay's name for a redirect address). Then follow eBay's [authorisation code flow](https://developer.ebay.com/develop/guides-v2/authorization), signing in as the *seller*, with these scopes:

```
https://api.ebay.com/oauth/api_scope/sell.inventory.readonly
https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly
https://api.ebay.com/oauth/api_scope/sell.account.readonly
https://api.ebay.com/oauth/api_scope/sell.analytics.readonly
```

Keep the `refresh_token` from the reply. It lasts about 18 months and does not change when used.

**3. Deploy.** Set `EBAY_MARKETPLACE_ID` in `wrangler.toml` first if you are not on eBay UK (`EBAY_GB`):

```bash
npm install                                   # once, in the repository's top folder
cd packages/ebay
npx wrangler login
npx wrangler deploy

openssl rand -hex 32                          # your MCP_BEARER_TOKEN: keep a copy
npx wrangler secret put MCP_BEARER_TOKEN
npx wrangler secret put EBAY_CLIENT_ID
npx wrangler secret put EBAY_CLIENT_SECRET
npx wrangler secret put EBAY_REFRESH_TOKEN
```

The server refuses every request until `MCP_BEARER_TOKEN` is set.

## Connect

Your server's address is `https://ebay-mcp.<your-subdomain>.workers.dev/mcp`. In Claude Code:

```bash
claude mcp add --transport http ebay \
  https://ebay-mcp.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <your MCP_BEARER_TOKEN>"
```

To try it locally first, copy `.dev.vars.example` to `.dev.vars`, fill it in and run `npx wrangler dev`.

## Personal data

Fields marked "on request only" are left out or shown as `[redacted]`. To get them, set `ALLOW_PERSONAL_DATA = "true"` in `wrangler.toml`, redeploy, and have the call pass `includePersonalData: true`. Both are needed.

Buyer usernames, names, contact details, tax ids and checkout notes are redacted. The country is kept.

## Good to know

- Without dates, eBay returns orders from the last 90 days.
- eBay can filter orders by "still to ship" or "shipped", with part-shipped orders in both. It has no finer choice.
- Traffic reports cover at most 90 days at a time, and go back two years.
- eBay cannot list every offer at once, so `ebay_get_offers` takes one SKU.

Not affiliated with or endorsed by eBay.
