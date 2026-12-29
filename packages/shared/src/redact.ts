import { z } from "zod";
import { ToolError } from "./errors.js";

export const REDACTED = "[redacted]";

export interface RedactRules {
	/** Replace the value of these keys, wherever they appear. */
	mask: readonly string[];
	/** For these keys, keep only the listed sub-keys (e.g. the country of an address). */
	keepOnly?: Readonly<Record<string, readonly string[]>>;
	/** Show only the last four characters. */
	lastFour?: readonly string[];
}

/** Copy a value with personal data removed. Empty values stay empty, so absence is still visible. */
export function redact<T>(value: T, rules: RedactRules): T {
	const mask = new Set(rules.mask);
	const lastFour = new Set(rules.lastFour ?? []);
	const keepOnly = rules.keepOnly ?? {};

	const walk = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(walk);
		if (!v || typeof v !== "object") return v;
		const out: Record<string, unknown> = {};
		for (const [key, child] of Object.entries(v)) {
			if (isEmpty(child)) out[key] = child;
			else if (mask.has(key)) out[key] = REDACTED;
			else if (lastFour.has(key)) out[key] = `…${String(child).slice(-4)}`;
			else if (Object.hasOwn(keepOnly, key)) out[key] = trim(child, keepOnly[key]!);
			else out[key] = walk(child);
		}
		return out;
	};
	const trim = (v: unknown, keys: readonly string[]): unknown => {
		if (Array.isArray(v)) return v.map((x) => trim(x, keys));
		if (!v || typeof v !== "object") return REDACTED;
		return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, keys.includes(k) || isEmpty(x) ? x : REDACTED]));
	};
	return walk(value) as T;
}

function isEmpty(v: unknown): boolean {
	return v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
}

export interface PersonalDataEnv {
	/** Must be exactly "true" for any tool to return customer personal data. */
	ALLOW_PERSONAL_DATA?: string;
}

/** The argument that asks for personal data. Off unless asked for, and refused unless the server allows it. */
export const includePersonalData = z
	.boolean()
	.default(false)
	.describe(
		"Include customer personal data (names, email, phone, addresses). Leave false unless the task needs it. " +
			"Refused unless the server is configured to allow it."
	);

export function checkPersonalData(env: PersonalDataEnv, requested: boolean): boolean {
	if (requested && env.ALLOW_PERSONAL_DATA !== "true") {
		throw new ToolError(
			'Personal data is switched off on this server. To allow it, set ALLOW_PERSONAL_DATA = "true" in wrangler.toml and redeploy.'
		);
	}
	return requested;
}
