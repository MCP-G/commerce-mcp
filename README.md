# Commerce MCP

**Ask Claude about your shop, and get answers from the shop.** Five small [MCP](https://modelcontextprotocol.io) servers for Xero, Shopify, WooCommerce, eBay and Amazon. You run them yourself on Cloudflare Workers, so your API keys stay in your own account.

> "Which invoices are overdue, and who owes the most?"
> "What's low on stock in WooCommerce?"
> "How did our eBay click-through change this month?"
> "Put the clay pot up to £12.50 on Amazon." *(It shows you the change first. Nothing happens until you agree.)*

| Server | Tools | Can it change anything? | Tested how |
|---|---|---|---|
| [Xero](packages/xero) | 10 | No, read-only | Mocked API |
| [Shopify](packages/shopify) | 11 | No, read-only | Mocked API; queries checked against Shopify's 2026-10 schema |
| [WooCommerce](packages/woocommerce) | 11 | No, read-only | Mocked API |
| [eBay](packages/ebay) | 10 | No, read-only | Mocked API |
| [Amazon](packages/amazon) | 16 | **Yes, 3 tools**, each with a preview | Mocked API. **⚠️ UNTESTED against live Seller Central** |

Use one or all five. Each is deployed on its own, with its own keys.

> [!WARNING]
> **The Amazon server has never been run against a real Seller Central account.** It follows Amazon's published API models and passes its tests, but those tests use made-up responses. Try the read tools first, and try the write tools on a listing you don't mind about.

## Preview, then confirm

Four of these servers have no write tools at all. The Amazon one can change a price, change a stock level and mark an order as shipped, and none of those can happen in one step.

The first call changes nothing. It reads the live listing and says exactly what it would do:

```jsonc
// amazon_update_listing_price { "sku": "POT-1", "price": 12.5, "currency": "GBP" }
{
  "status": "preview",
  "changes": [{ "field": "price (GBP, including tax)", "from": 10, "to": 12.5 }],
  "warnings": ["Large change: 25%. Check for a misplaced decimal point."],
  "request": {
    "method": "PATCH",
    "path": "/listings/2021-08-01/items/SELLER/POT-1",
    "query": { "marketplaceIds": "A1F83G8C2ARO7P" },
    "body": {
      "productType": "PLANTER",
      "patches": [{
        "op": "merge",
        "path": "/attributes/purchasable_offer",
        "value": [{
          "marketplace_id": "A1F83G8C2ARO7P",
          "currency": "GBP",
          "audience": "ALL",
          "our_price": [{ "schedule": [{ "value_with_tax": 12.5 }] }]
        }]
      }]
    }
  },
  "confirmToken": "v1.1798551502292.WtQqZcljG_cQbP6Ag2GFqw.fxwvTsjiq2ZS3JjNeC…",
  "expiresAt": "2026-12-29T13:38:22.292Z"
}
```

To go ahead, the same call is made again with that `confirmToken`. The server refuses if:

- any argument is different (the price, the SKU, anything)
- the token was issued for another tool or another seller account
- the live price has moved since the preview, or there's a new warning, such as a buyer asking to cancel
- ten minutes have passed
- the token has been used before, even if two confirmations arrive at the same moment

The token is an HMAC signed with a key only the server has. A plain hash would not do, because a model can work out a hash for itself and "confirm" something it never previewed.

**What it can't do** is prove that a person read the preview. Leave your MCP client's approval prompt on for these three tools.

## Quick start

You need Node.js 22 or later and a Cloudflare account. This is WooCommerce, the quickest to set up; the others only differ in how you get the keys.

```bash
git clone https://github.com/MCP-G/commerce-mcp.git
cd commerce-mcp
npm install
cd packages/woocommerce

npx wrangler login
npx wrangler deploy

openssl rand -hex 32                          # your MCP_BEARER_TOKEN: keep a copy
npx wrangler secret put MCP_BEARER_TOKEN
npx wrangler secret put WC_STORE_URL          # https://shop.example.com
npx wrangler secret put WC_CONSUMER_KEY       # WooCommerce > Settings > Advanced > REST API
npx wrangler secret put WC_CONSUMER_SECRET    # a key with Read permission is enough
```

Until the token is set, the server refuses every request, so deploying first is safe.

Then connect it. In Claude Code:

```bash
claude mcp add --transport http woocommerce \
  https://woocommerce-mcp.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <your token>"
```

Any other MCP client that speaks Streamable HTTP works too: give it the same address and header. If yours cannot send a header, see `ALLOW_KEY_IN_URL` in `wrangler.toml`, and read the note beside it.

Setup for each server: [Xero](packages/xero) · [Shopify](packages/shopify) · [WooCommerce](packages/woocommerce) · [eBay](packages/ebay) · [Amazon](packages/amazon)

## Security

- **Closed by default.** No token set, or one shorter than 32 characters, means no access. Only `/health` is open, and it gives just the server's name.
- **Least access.** Each README lists the smallest set of permissions that works. The eBay server asks for read-only scopes, so its access token cannot be used to change anything.
- **Customer data stays out unless you want it.** Names, emails, phone numbers and addresses are left out or redacted. To get them, the server must have `ALLOW_PERSONAL_DATA = "true"` *and* the call must ask. Where the API allows, they are not even requested.
- **No silent gaps.** When there are more results than fit, the answer says so and says how to get the rest.
- **Nothing is stored** except Xero's rotating sign-in tokens (in your KV) and the ids of used confirm tokens (in your Durable Object, deleted after they expire).

[SECURITY.md](SECURITY.md) has the full list, including what this does *not* protect against, and how to report a problem.

## Honest limits

- The tests use mocked APIs: 96 of them, covering sign-in, token refresh, request shapes, paging, redaction and attempts to get a write past the preview. No server here has a record of live use. If you run one against a real account, [an issue](https://github.com/MCP-G/commerce-mcp/issues) saying how it went would help.
- One server, one account, one token. There are no per-user logins.
- What a tool returns goes to whichever AI model you connect. That is your data-protection decision to make.
- These APIs change. Amazon removes its older Orders API on 27 March 2027 and older Finances calls on 27 August 2027; this code already uses the replacements. Shopify's version 2026-10 is supported until October 2027.

## How it's built

TypeScript, npm workspaces, and three runtime dependencies: the official MCP SDK, zod, and `packages/shared`, which holds what all five need (sign-in check, HTTP, redaction, preview and confirm).

```bash
npm test
npm run typecheck
npm run build      # bundles each Worker without deploying
```

Pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[MIT](LICENSE).

Not affiliated with, or endorsed by, Xero, Shopify, Automattic (WooCommerce), eBay or Amazon. Their names and trademarks belong to them and are used only to say what each server connects to.
