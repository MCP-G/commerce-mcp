# Security

## Reporting a problem

Please report privately, through GitHub: open the **Security** tab of this repository and choose **Report a vulnerability**. Do not open a public issue, and do not include real credentials or customer data in the report.

Only the latest version on `main` is supported.

## What these servers protect against

| Risk | What is done |
|---|---|
| Someone finds your server's address | Every request to `/mcp` needs the bearer token. It is compared by SHA-256 digest in constant time. |
| The token was never set, or is weak | The server refuses everything until `MCP_BEARER_TOKEN` is at least 32 characters. |
| The token ends up in a log | Tokens in the address (`?key=`) are refused unless you switch that on. |
| A wrong setting sends credentials elsewhere | API hosts are fixed, or checked: `*.myshopify.com` only, `https` only for WooCommerce, a list of three for Amazon. Redirects are refused. |
| An error message leaks a secret | Only the API's own short error text is passed on, never a raw response body. |
| An argument smuggles in extra filters | All input is validated, then escaped for the query language it goes into. |
| The model changes something nobody agreed to | Amazon writes need a preview and a matching, single-use confirm token. See [the README](README.md#preview-then-confirm). |
| Customer data reaches the model needlessly | Left out or redacted unless you allow it in the server's settings *and* the call asks for it. |

## What they do not protect against

- **A client that approves everything.** The confirm token proves that a preview was made and that nothing has changed since. It cannot prove that a person read it. Keep your MCP client's approval prompt on for the write tools.
- **Prompt injection as such.** Order notes and product text come from strangers. The servers tell the model to treat them as data, but that is advice to a model, not a guarantee. Four of the five servers have no write tools at all, which limits the damage.
- **Anyone who holds the bearer token.** It gives full use of that server. There is one token per server and no per-user accounts. If it leaks, set a new one: that also cancels any outstanding confirmations.
- **Personal data in free text.** Redaction works by field. A name typed into a product title or an order reference will come through.
