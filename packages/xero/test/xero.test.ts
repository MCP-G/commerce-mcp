import { forgetTokens } from "@commerce-mcp/shared";
import { callTool, listTools, mockFetch, post, TEST_TOKEN, type Recorded } from "@commerce-mcp/shared/testing";
import { beforeEach, expect, test } from "vitest";
import { ACCESS_KEY, REFRESH_KEY } from "../src/client.js";
import worker from "../src/index.js";

const CONTACT = "11111111-2222-3333-4444-555555555555";

/** Enough of a KV namespace, recording expiry so the tests can check it. */
function fakeKv() {
	const data = new Map<string, { value: string; ttl?: number }>();
	const kv = {
		get: async (key: string) => (data.has(key) ? JSON.parse(data.get(key)!.value) : null),
		put: async (key: string, value: string, options?: { expirationTtl?: number }) => void data.set(key, { value, ttl: options?.expirationTtl }),
	};
	return { data, kv: kv as unknown as KVNamespace };
}

let store: ReturnType<typeof fakeKv>;
const env = () => ({
	MCP_BEARER_TOKEN: TEST_TOKEN,
	XERO_CLIENT_ID: "client",
	XERO_CLIENT_SECRET: "client-secret",
	XERO_TENANT_ID: "tenant",
	XERO_REFRESH_TOKEN: "seed",
	XERO_TOKENS: store.kv,
});

let refreshes: string[];
/** Xero sign-in that rotates: r1 → access a1 + refresh r1, and so on. */
function signIn(r: Recorded) {
	if (r.url.host !== "identity.xero.com") return undefined;
	refreshes.push(new URLSearchParams(r.body).get("refresh_token")!);
	const n = refreshes.length;
	return { access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 1800 };
}
const stored = (key: string) => JSON.parse(store.data.get(key)!.value);

beforeEach(() => {
	forgetTokens();
	store = fakeKv();
	refreshes = [];
});

test("refuses a request without the token", async () => {
	const seen = mockFetch(() => undefined);
	expect((await post(worker, env(), {}, { authorization: "Bearer nope" })).status).toBe(401);
	expect(seen).toHaveLength(0);
});

test("ten tools, all read-only", async () => {
	const tools = await listTools(worker, env());
	expect(tools).toHaveLength(10);
	expect(tools.every((t) => t.annotations.readOnlyHint === true)).toBe(true);
});

test("the rotated refresh token is saved without expiry, and used next time", async () => {
	mockFetch((r) => signIn(r) ?? { Contacts: [] });
	await callTool(worker, env(), "xero_search_contacts");
	expect(stored(REFRESH_KEY).token).toBe("r1");
	expect(store.data.get(REFRESH_KEY)!.ttl).toBeUndefined();
	expect(store.data.get(ACCESS_KEY)!.ttl).toBe(1800);

	// A new Worker instance, after the access token has gone.
	forgetTokens();
	store.data.delete(ACCESS_KEY);
	await callTool(worker, env(), "xero_search_contacts");
	expect(refreshes).toEqual(["seed", "r1"]);
	expect(stored(REFRESH_KEY).token).toBe("r2");
});

test("the new refresh token is saved before the API is called", async () => {
	let savedFirst = false;
	mockFetch((r) => {
		const reply = signIn(r);
		if (!reply) savedFirst = store.data.has(REFRESH_KEY);
		return reply ?? { Contacts: [] };
	});
	await callTool(worker, env(), "xero_search_contacts");
	expect(savedFirst).toBe(true);
});

test("a stored access token is reused by another instance", async () => {
	mockFetch((r) => signIn(r) ?? { Contacts: [] });
	await callTool(worker, env(), "xero_search_contacts");
	forgetTokens();
	await callTool(worker, env(), "xero_search_contacts");
	expect(refreshes).toHaveLength(1);
});

test("setting a new refresh token secret replaces the old chain", async () => {
	mockFetch((r) => signIn(r) ?? { Contacts: [] });
	await callTool(worker, env(), "xero_search_contacts");
	forgetTokens();
	await callTool(worker, { ...env(), XERO_REFRESH_TOKEN: "fresh-seed" }, "xero_search_contacts");
	expect(refreshes).toEqual(["seed", "fresh-seed"]);
});

test("if another instance rotated the token first, its token is used", async () => {
	mockFetch((r) => signIn(r) ?? { Contacts: [] });
	await callTool(worker, env(), "xero_search_contacts");
	const { seed } = stored(REFRESH_KEY);
	forgetTokens();
	store.data.delete(ACCESS_KEY);

	const tried: string[] = [];
	mockFetch((r) => {
		if (r.url.host !== "identity.xero.com") return { Contacts: [] };
		const token = new URLSearchParams(r.body).get("refresh_token")!;
		tried.push(token);
		if (token === "winner") return { access_token: "a", refresh_token: "next", expires_in: 1800 };
		store.data.set(REFRESH_KEY, { value: JSON.stringify({ token: "winner", seed }) });
		return Response.json({ error: "invalid_grant" }, { status: 400 });
	});
	expect((await callTool(worker, env(), "xero_search_contacts")).isError).toBeFalsy();
	expect(tried).toEqual(["r1", "winner"]);
	expect(stored(REFRESH_KEY).token).toBe("next");
});

test("a rejected access token is refreshed once, skipping the copy in KV", async () => {
	mockFetch((r) => signIn(r) ?? (r.headers.get("authorization") === "Bearer a1" ? new Response("", { status: 401 }) : { Contacts: [] }));
	expect((await callTool(worker, env(), "xero_search_contacts")).isError).toBeFalsy();
	expect(refreshes).toEqual(["seed", "r1"]);
});

test("a failed sign-in never shows a secret", async () => {
	mockFetch(() => Response.json({ error: "invalid_client", access_token: "leak-me", client_secret: "client-secret" }, { status: 400 }));
	const { isError, text } = await callTool(worker, env(), "xero_search_contacts");
	expect(isError).toBe(true);
	expect(text).toContain("invalid_client");
	expect(text).not.toMatch(/leak-me|client-secret|seed/);
});

test("invoice search builds a valid filter and reports further pages", async () => {
	const seen = mockFetch(
		(r) =>
			signIn(r) ?? {
				pagination: { page: 1, pageCount: 3, itemCount: 250 },
				Invoices: [{ InvoiceID: "i1", InvoiceNumber: "INV-1", Contact: { ContactID: CONTACT, Name: "Acme", EmailAddress: "x@y.test" }, DateString: "2026-01-05T00:00:00", AmountDue: 5, CurrencyCode: "GBP" }],
			}
	);
	const { data, text } = await callTool(worker, env(), "xero_search_invoices", { type: "ACCREC", status: "AUTHORISED", contactId: CONTACT, dueBefore: "2026-02-01" });
	const { searchParams, pathname } = seen.at(-1)!.url;
	expect(pathname).toBe("/api.xro/2.0/Invoices");
	expect(searchParams.get("where")).toBe('Type=="ACCREC" AND DueDate<DateTime(2026, 2, 1)');
	expect(searchParams.get("Statuses")).toBe("AUTHORISED");
	expect(searchParams.get("ContactIDs")).toBe(CONTACT);
	expect(seen.at(-1)!.headers.get("xero-tenant-id")).toBe("tenant");
	expect(data).toMatchObject({ total: 250, next: { page: 2 }, items: [{ InvoiceNumber: "INV-1", Contact: { Name: "Acme" }, AmountDue: 5 }] });
	expect(text).toContain("MORE");
	expect(text).not.toContain("x@y.test");
});

test("filters cannot be injected through arguments", async () => {
	const seen = mockFetch(signIn);
	for (const args of [{ contactId: 'x" OR 1==1' }, { dateFrom: "2026-02-30" }, { status: "PAID,DRAFT" }]) {
		expect((await callTool(worker, env(), "xero_search_invoices", args)).isError).toBe(true);
	}
	expect(seen).toHaveLength(0);
});

test("bank balances are the closing balance, matched by account id", async () => {
	const row = (id: string, name: string, cells: string[]) => ({
		RowType: "Row",
		Cells: [{ Value: name, Attributes: [{ Id: "accountID", Value: id }] }, ...cells.map((Value) => ({ Value }))],
	});
	mockFetch((r) => {
		if (r.url.pathname.endsWith("/Accounts")) {
			expect(r.url.searchParams.get("where")).toBe('Type=="BANK" AND Status=="ACTIVE"');
			return { Accounts: [{ AccountID: "b1", Name: "Current", BankAccountNumber: "12345678" }, { AccountID: "b2", Name: "Unused" }] };
		}
		if (r.url.pathname.endsWith("/BankSummary")) {
			return {
				Reports: [{
					Rows: [
						{ RowType: "Header", Cells: ["Bank Accounts", "Opening Balance", "Cash Received", "Cash Spent", "Closing Balance"].map((Value) => ({ Value })) },
						{ RowType: "Section", Rows: [row("b1", "Current", ["100.00", "50.00", "30.00", "120.00"]), { RowType: "SummaryRow", Cells: [{ Value: "Total" }, { Value: "" }, { Value: "" }, { Value: "" }, { Value: "120.00" }] }] },
					],
				}],
			};
		}
		return signIn(r);
	});
	const { data, text } = await callTool(worker, env(), "xero_get_bank_accounts");
	expect(data.accounts).toEqual([
		{ AccountID: "b1", Name: "Current", BankAccountNumber: "…5678", closingBalance: 120 },
		{ AccountID: "b2", Name: "Unused", closingBalance: null },
	]);
	expect(text).toContain("No balance reported for 1");
});

test("contact details are redacted unless both the caller and the server allow them", async () => {
	mockFetch((r) => signIn(r) ?? { Contacts: [{ ContactID: CONTACT, Name: "Acme", EmailAddress: "jo@acme.test", Addresses: [{ AddressLine1: "1 High St", Country: "UK" }] }] });
	const args = { contactId: CONTACT };
	const plain = await callTool(worker, env(), "xero_get_contact", args);
	expect(plain.data).toMatchObject({ Name: "Acme", EmailAddress: "[redacted]", Addresses: [{ AddressLine1: "[redacted]", Country: "UK" }] });
	expect((await callTool(worker, env(), "xero_get_contact", { ...args, includePersonalData: true })).isError).toBe(true);
	const allowed = await callTool(worker, { ...env(), ALLOW_PERSONAL_DATA: "true" }, "xero_get_contact", { ...args, includePersonalData: true });
	expect(allowed.data.EmailAddress).toBe("jo@acme.test");
});

test("a Xero validation error comes back in plain words", async () => {
	mockFetch((r) => signIn(r) ?? Response.json({ Message: "A validation exception occurred", Elements: [{ ValidationErrors: [{ Message: "Bad date" }] }] }, { status: 400 }));
	const { isError, text } = await callTool(worker, env(), "xero_get_trial_balance");
	expect(isError).toBe(true);
	expect(text).toBe("Xero GET /api.xro/2.0/Reports/TrialBalance failed (400): Bad date");
});
