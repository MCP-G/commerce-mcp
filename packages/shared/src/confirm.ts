import { canonicalJson, equalBytes, fromBase64Url, hmac, sha256, toBase64Url } from "./crypto.js";
import { ApiError, ToolError } from "./errors.js";
import { fail, ok, type ToolResult } from "./result.js";

/**
 * Preview, then confirm.
 *
 * The first call to a write tool changes nothing. It returns the exact request
 * that would be sent, what it would change, and a confirm token. The write runs
 * only when the tool is called again with the same arguments and that token.
 *
 * The token is an HMAC, not a plain hash. A model can compute a hash of its own
 * arguments and so "confirm" something it never previewed; it cannot compute an
 * HMAC without the server's key. The key is derived from MCP_BEARER_TOKEN, so
 * there is no extra secret to manage and rotating that token cancels every
 * outstanding confirmation.
 *
 * The HMAC covers the tool, the account, the arguments, an expiry, a one-time
 * number, and a digest of the live values, warnings and request shown in the
 * preview. If any of those differ at confirmation, the write is refused.
 *
 * What this cannot do is prove that a person read the preview. That is the job
 * of the MCP client's own approval prompt.
 */

export const CONFIRM_TTL_MS = 10 * 60 * 1000;

/** Remembers used tokens. claim() must be atomic: true once per nonce, then false. */
export interface Ledger {
	claim(nonce: string, expiresAt: number): Promise<boolean>;
}

export interface Change {
	field: string;
	from: unknown;
	to: unknown;
}

/** What a write would do, worked out from live data. */
export interface Plan {
	/** One sentence, e.g. 'Change the price of SKU "X" from 10.00 to 12.00 GBP.' */
	summary: string;
	changes: Change[];
	warnings?: string[];
	/** The exact request that will be sent. */
	request: { method: string; path: string; query?: unknown; body: unknown };
}

export interface ConfirmedWrite {
	tool: string;
	/** Account the write applies to, so a token cannot cross accounts. */
	account: string;
	/** The tool's arguments, without the confirm token. */
	args: unknown;
	confirmToken?: string;
	/** Read live data and work out the change. Runs on both calls. Must not write. */
	plan: () => Promise<Plan>;
	execute: (plan: Plan) => Promise<{ summary: string; data?: unknown }>;
}

const INVALID = "Nothing was changed.";

export class Confirmer {
	private readonly key: Promise<Uint8Array>;

	constructor(
		secret: string | undefined,
		private readonly ledger: Ledger | undefined,
		private readonly now: () => number = Date.now
	) {
		if (!secret) throw new ToolError("MCP_BEARER_TOKEN is not set, so writes are off.");
		this.key = hmac(new TextEncoder().encode(secret), "commerce-mcp/confirm/v1");
	}

	async run(write: ConfirmedWrite): Promise<ToolResult> {
		if (!this.ledger) throw new ToolError("The CONFIRM_LEDGER binding is missing, so writes are off.");
		if (write.confirmToken === undefined) return this.preview(write);

		// Check the token before anything else, so a bad one costs no API calls.
		const token = await this.open(write.confirmToken, write);
		const plan = await write.plan();
		if ((await digest(plan)) !== token.planDigest) {
			throw new ToolError(`The live data has changed since the preview. ${INVALID} Ask for a new preview.`);
		}
		if (!(await this.ledger.claim(token.nonce, token.expiresAt))) {
			throw new ToolError(`This confirm token has already been used. ${INVALID} Ask for a new preview.`);
		}
		try {
			const done = await write.execute(plan);
			return ok(done.summary, { status: "done", changes: plan.changes, result: done.data });
		} catch (error) {
			// 4xx: refused. Anything else: we do not know, and must say so.
			if (error instanceof ApiError && !(error.status && error.status >= 400 && error.status < 500)) {
				return fail(`${error.message} The change may or may not have gone through. Read the live value before trying again.`);
			}
			throw error;
		}
	}

	private async preview(write: ConfirmedWrite): Promise<ToolResult> {
		const plan = await write.plan();
		const expiresAt = this.now() + CONFIRM_TTL_MS;
		const confirmToken = await this.seal(write, await digest(plan), expiresAt);
		return ok(
			`PREVIEW ONLY. Nothing has been changed. ${plan.summary} Show this to the user. If they agree, call ${write.tool} again with the same arguments plus confirmToken.`,
			{
				status: "preview",
				changes: plan.changes,
				warnings: plan.warnings ?? [],
				request: plan.request,
				confirmToken,
				expiresAt: new Date(expiresAt).toISOString(),
			}
		);
	}

	private async seal(write: ConfirmedWrite, planDigest: string, expiresAt: number): Promise<string> {
		const nonce = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
		const mac = await this.mac(write, planDigest, expiresAt, nonce);
		return ["v1", expiresAt, nonce, planDigest, toBase64Url(mac)].join(".");
	}

	private async open(token: string, write: ConfirmedWrite) {
		const [version, expiry, nonce, planDigest, signature, ...rest] = token.trim().split(".");
		const expiresAt = Number(expiry);
		const given = fromBase64Url(signature ?? "");
		if (version !== "v1" || !nonce || !planDigest || !given || rest.length || !Number.isSafeInteger(expiresAt)) {
			throw new ToolError(`That is not a confirm token from this server. ${INVALID}`);
		}
		if (!equalBytes(given, await this.mac(write, planDigest, expiresAt, nonce))) {
			throw new ToolError(`The confirm token does not match these exact arguments. ${INVALID} Ask for a new preview.`);
		}
		if (expiresAt <= this.now()) {
			throw new ToolError(`The confirm token has expired. ${INVALID} Ask for a new preview.`);
		}
		return { nonce, planDigest, expiresAt };
	}

	private async mac(write: ConfirmedWrite, planDigest: string, expiresAt: number, nonce: string) {
		const { tool, account, args } = write;
		return hmac(await this.key, canonicalJson({ tool, account, args, planDigest, expiresAt, nonce }));
	}
}

async function digest(plan: Plan): Promise<string> {
	return toBase64Url(await sha256(canonicalJson({ changes: plan.changes, warnings: plan.warnings ?? [], request: plan.request })));
}
