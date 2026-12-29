# Xero MCP server

Ask about invoices, bills, contacts, bank balances and reports in one Xero organisation. **Read-only: it has no tools that change anything.**

Tests run against mocked APIs only.

## Tools

| Tool | What it does | Personal data |
|---|---|---|
| `xero_search_invoices` | List sales invoices (ACCREC) and bills (ACCPAY), newest first. | Contact name |
| `xero_get_invoice` | Full detail of one invoice or bill: line items, amounts, payments and credit notes. | Contact name. Rest on request only |
| `xero_get_aged_receivables` | Xero's Aged Receivables report for ONE contact. | None expected |
| `xero_get_profit_and_loss` | Profit and Loss report for a date range, with optional comparison periods. | None |
| `xero_get_balance_sheet` | Balance Sheet report as at a date, with optional comparison periods. | None |
| `xero_get_trial_balance` | Trial Balance report as at a date: debits and credits for every account. | None |
| `xero_search_contacts` | Find customers and suppliers. | Contact name |
| `xero_get_contact` | Full record for one contact: payment terms, balances and settings. | Contact name. Rest on request only |
| `xero_get_bank_accounts` | Active bank accounts with their balance in Xero as at today (UTC). | Account number, last four digits |
| `xero_get_bank_summary` | Bank Summary report: opening balance, money in, money out and closing balance per account. | None |

Contact names are always shown, because an invoice list is no use without them. For a sole trader that is a person's name.

## Set up

You need Node.js 22 or later, a Cloudflare account and a Xero login that can connect apps.

**1. Create a Xero app.** At [developer.xero.com](https://developer.xero.com), add a new app of type *Web app*. Set the redirect URI to `https://localhost/callback`: nothing has to be running there. Note the client id and generate a client secret.

**2. Authorise it, once.** Open this address in a browser, on one line, with your client id in place:

```
https://login.xero.com/identity/connect/authorize?response_type=code&client_id=YOUR_CLIENT_ID&redirect_uri=https://localhost/callback&state=xyz&scope=offline_access%20accounting.invoices.read%20accounting.contacts.read%20accounting.settings.read%20accounting.reports.aged.read%20accounting.reports.balancesheet.read%20accounting.reports.profitandloss.read%20accounting.reports.trialbalance.read%20accounting.reports.banksummary.read
```

Choose the organisation. The browser then fails to load a `https://localhost/callback?code=…` page, which is expected. Copy the `code` value and use it straight away, as it expires within minutes:

```bash
curl -X POST https://identity.xero.com/connect/token \
  -u "<client id>:<client secret>" \
  -d grant_type=authorization_code \
  -d code="<the code>" \
  -d redirect_uri=https://localhost/callback
```

Keep the `refresh_token` and `access_token` from the reply.

**3. Find your tenant id.** It is the `tenantId` in:

```bash
curl https://api.xero.com/connections -H "Authorization: Bearer <access token>"
```

**4. Deploy.** Create the KV namespace first, and paste the id it prints over `REPLACE_WITH_KV_ID` in `wrangler.toml`:

```bash
npm install                                   # once, in the repository's top folder
cd packages/xero
npx wrangler login
npx wrangler kv namespace create XERO_TOKENS   # then edit wrangler.toml
npx wrangler deploy

openssl rand -hex 32                          # your MCP_BEARER_TOKEN: keep a copy
npx wrangler secret put MCP_BEARER_TOKEN
npx wrangler secret put XERO_CLIENT_ID
npx wrangler secret put XERO_CLIENT_SECRET
npx wrangler secret put XERO_TENANT_ID
npx wrangler secret put XERO_REFRESH_TOKEN
```

The server refuses every request until `MCP_BEARER_TOKEN` is set.

### About those scopes

They are Xero's newer, narrower scopes. Apps created before 2 March 2026 may still have the older broad ones instead: `accounting.transactions.read accounting.contacts.read accounting.settings.read accounting.reports.read`. Xero says those stop working in September 2027.

`accounting.reports.banksummary.read` is the one scope we could not find in Xero's own published list, only in third-party ones. If Xero rejects the address as having an invalid scope, remove it: everything still works except the two bank tools.

## Connect

Your server's address is `https://xero-mcp.<your-subdomain>.workers.dev/mcp`. In Claude Code:

```bash
claude mcp add --transport http xero \
  https://xero-mcp.<your-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer <your MCP_BEARER_TOKEN>"
```

To try it locally first, copy `.dev.vars.example` to `.dev.vars`, fill it in and run `npx wrangler dev`.

## Personal data

Fields marked "on request only" are left out or shown as `[redacted]`. To get them, set `ALLOW_PERSONAL_DATA = "true"` in `wrangler.toml`, redeploy, and have the call pass `includePersonalData: true`. Both are needed.

## Good to know

- **The refresh token changes every time it is used.** The current one is kept in KV, so the `XERO_REFRESH_TOKEN` secret is only a starting point. If the server goes unused for 60 days, Xero drops the token: repeat step 2 and set the secret again, and the new one takes over.
- Do not use the same refresh token anywhere else. Whichever program uses it first makes the other one's copy out of date.
- Aged receivables is one contact at a time, because that is all Xero's API offers. To see everything overdue, `xero_search_invoices` takes `dueBefore`.
- Bank balances are the balance in Xero, not at the bank. They differ when transactions are unreconciled.

Not affiliated with or endorsed by Xero.
