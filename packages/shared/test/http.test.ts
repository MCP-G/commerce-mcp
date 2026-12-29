import { beforeEach, expect, test } from "vitest";
import { buildUrl, call, callJson, forgetTokens, redact, isDate, isDateTime, toUtc, TokenCache, withFreshToken } from "../src/index.js";
import { mockFetch } from "../src/testing.js";

const waits: number[] = [];
const base = { service: "Demo", sleep: async (ms: number) => void waits.push(ms) };
const URL_ = "https://api.test/thing";

beforeEach(() => {
	waits.length = 0;
	forgetTokens();
});

test("query values cannot break out of their parameter", () => {
	expect(buildUrl("https://a.test", "/p", { q: "a&admin=1 #x", n: 2, skip: undefined, list: ["x", "y"] })).toBe(
		"https://a.test/p?q=a%26admin%3D1%20%23x&n=2&list=x%2Cy"
	);
	expect(() => buildUrl("https://a.test", "/p", { list: ["a,b"] })).toThrow(/comma/);
});

test("reads are retried after 429 and 5xx, honouring Retry-After", async () => {
	const replies = [new Response("", { status: 429, headers: { "retry-after": "2" } }), new Response("", { status: 503 }), Response.json({ a: 1 })];
	const seen = mockFetch(() => replies.shift());
	expect((await callJson(URL_, base)).data).toEqual({ a: 1 });
	expect(seen).toHaveLength(3);
	expect(waits).toEqual([2000, 2000]);
});

test("writes are never repeated after a 5xx or a lost connection", async () => {
	const seen = mockFetch(() => new Response("", { status: 500 }));
	await expect(call(URL_, { ...base, method: "POST" })).rejects.toThrow(/500/);
	expect(seen).toHaveLength(1);

	const lost = mockFetch(() => undefined);
	await expect(call(URL_, { ...base, method: "PATCH" })).rejects.toThrow(/no response/);
	expect(lost).toHaveLength(1);
});

test("redirects are refused, so credentials stay with the configured host", async () => {
	mockFetch(() => new Response("", { status: 302, headers: { location: "https://evil.test" } }));
	await expect(call(URL_, base)).rejects.toThrow(/redirect/);
});

test("raw error bodies are never repeated", async () => {
	mockFetch(() => new Response("<html>token=abc123</html>", { status: 400 }));
	const error = await call(URL_, base).catch((e: Error) => e.message);
	expect(error).toBe("Demo GET /thing failed (400)");
});

test("a 200 that is not JSON is an error", async () => {
	mockFetch(() => new Response("<html>login</html>"));
	await expect(callJson(URL_, base)).rejects.toThrow(/not JSON/);
});

test("concurrent calls share one token, and a 401 refreshes it once", async () => {
	let minted = 0;
	const tokens = new TokenCache("k", async () => ({ value: `t${++minted}`, expiresInSeconds: 3600 }));
	expect(await Promise.all([tokens.get(), tokens.get()])).toEqual(["t1", "t1"]);

	const seen = mockFetch((r) => (r.headers.get("authorization") === "t2" ? { ok: true } : new Response("", { status: 401 })));
	await withFreshToken(tokens, (t) => call(URL_, { ...base, headers: { authorization: t } }));
	expect(seen).toHaveLength(2);
	expect(minted).toBe(2);
});

test("only real dates pass, and date-times must state a zone", () => {
	expect([isDate("2026-02-28"), isDate("2026-02-30"), isDate("2026-2-1"), isDate("x")]).toEqual([true, false, false, false]);
	expect(isDateTime("2026-01-31T09:00:00")).toBe(false);
	expect(isDateTime("2026-01-31T25:00:00Z")).toBe(false);
	expect(toUtc("2026-07-01T09:00:00+01:00")).toBe("2026-07-01T08:00:00Z");
	expect(toUtc("2026-07-01")).toBe("2026-07-01T00:00:00Z");
});

test("redaction reaches nested values, keeps blanks visible and does not touch the original", () => {
	const source = { a: [{ email: "x@y.test", phone: "" }], billing: { city: "Leeds", country: "GB" }, acc: "12345678" };
	const rules = { mask: ["email", "phone"], keepOnly: { billing: ["country"] }, lastFour: ["acc"] };
	expect(redact(source, rules)).toEqual({
		a: [{ email: "[redacted]", phone: "" }],
		billing: { city: "[redacted]", country: "GB" },
		acc: "…5678",
	});
	expect(source.a[0]!.email).toBe("x@y.test");
});
