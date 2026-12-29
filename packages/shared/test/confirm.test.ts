import { beforeEach, expect, test } from "vitest";
import { ApiError, CONFIRM_TTL_MS, Confirmer, type ConfirmedWrite, type Ledger } from "../src/index.js";

const SECRET = "a-test-secret-of-at-least-32-characters";
let live: number;
let clock: number;
let writes: unknown[];
let used: Set<string>;
let ledger: Ledger;

beforeEach(() => {
	live = 10;
	clock = 1_800_000_000_000;
	writes = [];
	used = new Set();
	ledger = { claim: async (nonce) => !used.has(nonce) && !!used.add(nonce) };
});

const confirmer = (secret = SECRET) => new Confirmer(secret, ledger, () => clock);

function write(over: Partial<ConfirmedWrite> & { price?: number } = {}): ConfirmedWrite {
	const { price = 12, ...rest } = over;
	return {
		tool: "set_price",
		account: "shop-1",
		args: { sku: "A", price },
		plan: async () => ({
			summary: "Change price.",
			changes: [{ field: "price", from: live, to: price }],
			request: { method: "PATCH", path: "/a", body: { price } },
		}),
		execute: async (plan) => {
			writes.push(plan.request.body);
			return { summary: "Done." };
		},
		...rest,
	};
}

async function preview(over = {}): Promise<string> {
	const result = await confirmer().run(write(over));
	return result.structuredContent!.confirmToken as string;
}

test("the first call previews and writes nothing", async () => {
	const result = await confirmer().run(write());
	expect(result.structuredContent).toMatchObject({
		status: "preview",
		changes: [{ field: "price", from: 10, to: 12 }],
		request: { method: "PATCH", path: "/a", body: { price: 12 } },
	});
	expect(writes).toEqual([]);
});

test("the matching token lets exactly the previewed write through", async () => {
	const confirmToken = await preview();
	const result = await confirmer().run(write({ confirmToken }));
	expect(result.structuredContent).toMatchObject({ status: "done" });
	expect(writes).toEqual([{ price: 12 }]);
});

test("a token cannot be used for another payload, tool or account", async () => {
	const confirmToken = await preview();
	for (const other of [{ price: 1 }, { tool: "set_stock" }, { account: "shop-2" }]) {
		await expect(confirmer().run(write({ confirmToken, ...other }))).rejects.toThrow(/does not match/);
	}
	expect(writes).toEqual([]);
});

test("made-up, altered and empty tokens are refused without reading anything", async () => {
	const good = await preview();
	const parts = good.split(".");
	const later = [parts[0], Number(parts[1]) + 1, ...parts.slice(2)].join(".");
	let reads = 0;
	const plan = async () => {
		reads++;
		return write().plan();
	};
	for (const confirmToken of ["", "yes", "v1.1.a.b.c", later, `${good}.x`, good.slice(0, -4)]) {
		await expect(confirmer().run(write({ confirmToken, plan }))).rejects.toThrow(/Nothing was changed/);
	}
	expect(reads).toBe(0);
	expect(writes).toEqual([]);
});

test("a token expires", async () => {
	const confirmToken = await preview();
	clock += CONFIRM_TTL_MS;
	await expect(confirmer().run(write({ confirmToken }))).rejects.toThrow(/expired/);
	expect(writes).toEqual([]);
});

test("a token works once, even when two confirmations race", async () => {
	const confirmToken = await preview();
	const results = await Promise.allSettled([confirmer().run(write({ confirmToken })), confirmer().run(write({ confirmToken }))]);
	expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
	expect(writes).toHaveLength(1);
});

test("if the live value moved after the preview, the write is refused", async () => {
	const confirmToken = await preview();
	live = 11;
	await expect(confirmer().run(write({ confirmToken }))).rejects.toThrow(/live data has changed/);
	expect(writes).toEqual([]);
});

test("changing the server's bearer token cancels outstanding confirmations", async () => {
	const confirmToken = await preview();
	await expect(confirmer("another-secret-of-at-least-32-characters").run(write({ confirmToken }))).rejects.toThrow(/does not match/);
});

test("without a ledger or a secret, writes are off", async () => {
	await expect(new Confirmer(SECRET, undefined).run(write())).rejects.toThrow(/writes are off/);
	expect(() => new Confirmer(undefined, ledger)).toThrow(/writes are off/);
});

test("an unclear outcome is reported as unclear, a refusal as a refusal", async () => {
	const run = async (error: Error) =>
		confirmer().run(write({ confirmToken: await preview(), execute: () => Promise.reject(error) }));
	const lost = await run(new ApiError("No response."));
	expect(lost.isError).toBe(true);
	expect(lost.content[0]!.text).toContain("may or may not");
	await expect(run(new ApiError("Refused.", 400))).rejects.toThrow("Refused.");
});
