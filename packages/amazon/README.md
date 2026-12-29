# Amazon MCP server

> [!WARNING]
> **UNTESTED against live Seller Central.** This server has never been run against a real Amazon seller account. It follows Amazon's published API models, and its tests use made-up responses. Start with the read tools. Try a write on a listing you don't mind about, and check the result in Seller Central.

Ask about orders, listings, FBA stock, prices, settlements and reports for one Amazon seller account in one marketplace. **Three tools change live data**, and each shows a preview first.

## Tools

| Tool | What it does | Personal data | Changes data? |
|---|---|---|---|
| `amazon_get_account_info` | The marketplaces this account sells in, and whether any has suspended listings. | None | No |
| `amazon_search_orders` | Orders created in a period, with status, items and totals. | None | No |
| `amazon_get_order` | One order with items, totals, tax, packages and tracking. | On request only | No |
| `amazon_search_listings` | Your listings with title, ASIN, status, price and stock. | None | No |
| `amazon_get_listing` | One listing in full: attributes, price, stock and any issues Amazon has raised. | None | No |
| `amazon_get_fba_inventory` | Stock held by Amazon: available, inbound, reserved and unsellable. | None | No |
| `amazon_get_pricing` | Your current offer prices for up to 20 SKUs. | None | No |
| `amazon_get_offers` | Offers on one ASIN: Buy Box price, lowest prices and competing sellers. | None | No |
| `amazon_list_settlement_groups` | Settlement periods with totals and transfer status. | None | No |
| `amazon_list_transactions` | Sales, fees, refunds and transfers, with breakdowns. | None | No |
| `amazon_request_report` | Ask Amazon to prepare a report. | Types with buyer data are off by default | No (starts a report job) |
| `amazon_get_report_status` | Whether a requested report is ready: IN_QUEUE, IN_PROGRESS, DONE, CANCELLED or FATAL. | None | No |
| `amazon_download_report` | Read lines from a finished report, 200 at a time by default. | Types with buyer data are off by default | No |
| `amazon_update_listing_price` | Set the standard (B2C) price of one of your listings. | None | **Yes, after a preview** |
| `amazon_update_listing_quantity` | Set the available quantity of a listing you despatch yourself. | None | **Yes, after a preview** |
| `amazon_confirm_shipment` | Confirm despatch of an order you ship yourself, with carrier and tracking number. | None | **Yes, after a preview** |

### The three write tools

Calling one without a `confirmToken` returns a preview and changes nothing. Calling it again with the same arguments and the token makes the change. The token fits only those arguments, lasts ten minutes, works once, and stops working if the live data moves. There is a full example in the [main README](../../README.md#preview-then-confirm).

They also refuse some things outright:

- **Price**: a currency that differs from the listing's. It warns about a change of more than 20%, a price below the listing's own minimum, and a sale price that would hide the change.
- **Stock**: FBA listings, whose stock Amazon controls.
- **Shipment**: orders Amazon fulfils, orders already shipped or cancelled, more units than are outstanding, and dates in the future or before the order. Confirming a shipment tells the buyer, and cannot be undone from here.

`amazon_request_report` has no preview. It asks Amazon to prepare a file and changes no listing, order or setting.

Amazon applies listing changes in the background. "Accepted" means accepted, not live.

## Set up

You need Node.js 22 or later, a Cloudflare account, and a Professional selling account registered as an SP-API developer. No AWS account or keys: Amazon dropped that requirement in October 2023.

**1. Create a private SP-API app** in Seller Central's developer area, with these roles:

| Role | Needed for |
|---|---|
| Product Listing | Listings, prices, offers, FBA stock, account information |
| Inventory and Order Tracking | Orders, and confirming shipments |
| Finance and Accounting | Settlements and transactions |
| Direct to Consumer Shipping (Restricted) | Buyers' delivery addresses. Leave it out unless you need them |

**2. Authorise the app** for your own account with **Authorize app**. That gives you the refresh token. If you change the roles later, authorise it again.

**3. Set your region and marketplace** in `wrangler.toml`. They start as `eu` and the UK. Your seller id is the *merchant token* in Seller Central's account information.

**4. Deploy:**

```bash
npm install                                   # once, in the repository's top folder
cd packages/amazon
npx wrangler login
npx wrangler deploy

openssl rand -hex 32                          # your MCP_BEARER_TOKEN: keep a copy
npx wrangler secret put MCP_BEARER_TOKEN
npx wrangler secret put LWA_CLIENT_ID
npx wrangler secret put LWA_CLIENT_SECRET
npx wrangler secret put LWA_REFRESH_TOKEN
npx wrangler secret put AMAZON_SELLER_ID
```

The server refuses every request until `MCP_BEARER_TOKEN` is set.

## Connect

Your server's address is `https://amazon-mcp.<your-subdomain>.workers.dev/mcp`. In Claude Code:

```bash
claude mcp add --transport http amazon \
  https://amazon-mcp.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <your MCP_BEARER_TOKEN>"
```

To try it locally first, copy `.dev.vars.example` to `.dev.vars`, fill it in and run `npx wrangler dev`.

## Personal data

Fields marked "on request only" are left out or shown as `[redacted]`. To get them, set `ALLOW_PERSONAL_DATA = "true"` in `wrangler.toml`, redeploy, and have the call pass `includePersonalData: true`. Both are needed.

Here, buyer and address details are not redacted afterwards: they are not requested from Amazon at all. Reports are files that cannot be redacted reliably, so only [a list of types without buyer data](src/server.ts) is allowed until you change that setting.

## Good to know

- **The client secret expires every 180 days.** Amazon warns you first. Rotate it, then set `LWA_CLIENT_SECRET` again.
- Amazon's rate limits are low. Reads are retried after a "too many requests" reply. A write is never repeated after a timeout, because it may have gone through: you are told so, and to check first.
- Financial data can leave out orders from the last 48 hours.
- Reports over 10 MB are refused. Ask for a shorter period.
- This uses the 2026-01-01 Orders API and the 2024-06-19 Finances API. The older versions are being removed in 2027.

Not affiliated with or endorsed by Amazon.
