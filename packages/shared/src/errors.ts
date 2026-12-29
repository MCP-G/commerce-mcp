/** An error whose message is safe and useful to show to the model and the user. */
export class ToolError extends Error {
	override name = "ToolError";
}

/** A failed call to a commerce API. Never carries the raw response body. */
export class ApiError extends ToolError {
	override name = "ApiError";
	constructor(
		message: string,
		/** HTTP status, or undefined when no response arrived (network error, timeout). */
		readonly status?: number
	) {
		super(message);
	}
}

/** Throw one clear error naming every missing setting (names only, never values). */
export function requireSettings<K extends string>(
	settings: Partial<Record<K, string | undefined>>,
	names: readonly K[]
): Record<K, string> {
	const missing = names.filter((n) => !settings[n]?.trim());
	if (missing.length) {
		throw new ToolError(
			`Server is not configured. Missing: ${missing.join(", ")}. Set each with "npx wrangler secret put <NAME>".`
		);
	}
	return Object.fromEntries(names.map((n) => [n, settings[n]!.trim()])) as Record<K, string>;
}
