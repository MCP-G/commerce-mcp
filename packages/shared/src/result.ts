export interface ToolResult {
	[key: string]: unknown;
	content: Array<{ type: "text"; text: string }>;
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
}

/** Longest JSON put in the text part. The full value is always in structuredContent. */
export const MAX_TEXT = 30_000;

export function ok(summary: string, data?: unknown): ToolResult {
	if (data === undefined) return { content: [{ type: "text", text: summary }] };
	const json = JSON.stringify(data);
	const text =
		json.length <= MAX_TEXT
			? json
			: `${json.slice(0, MAX_TEXT)}\n[CUT SHORT: ${json.length - MAX_TEXT} more characters not shown here. Ask for fewer records, or fetch one by id.]`;
	const structuredContent =
		data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : { data };
	return { content: [{ type: "text", text: `${summary}\n\n${text}` }], structuredContent };
}

export function fail(message: string): ToolResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

/** One page of a list. "more" always says whether anything was left out. */
export interface Page<T> {
	items: T[];
	/** Arguments to pass for the next page, or null on the last one. */
	next: Record<string, unknown> | null;
	total?: number;
}

export function page<T>(noun: string, p: Page<T>): ToolResult {
	const total = p.total === undefined ? "" : ` of ${p.total}`;
	const more = p.next
		? ` There are MORE results: call again with ${JSON.stringify(p.next)} and the same filters.`
		: " No more pages.";
	return ok(`${p.items.length}${total} ${noun}.${more}`, p);
}

/** Copy only the named keys. */
export function pick(value: unknown, keys: readonly string[]): Record<string, unknown> {
	const source = (value ?? {}) as Record<string, unknown>;
	return Object.fromEntries(keys.filter((k) => source[k] !== undefined).map((k) => [k, source[k]]));
}
