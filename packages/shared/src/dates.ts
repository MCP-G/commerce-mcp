import { z } from "zod";

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** True for a real calendar date: 2026-02-28 yes, 2026-02-30 no. */
export function isDate(text: string): boolean {
	const m = DATE.exec(text);
	if (!m) return false;
	const d = new Date(`${text}T00:00:00Z`);
	return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(text);
}

export function isDateTime(text: string): boolean {
	const m = DATE_TIME.exec(text);
	return m !== null && isDate(m[1]!) && !Number.isNaN(Date.parse(text));
}

/** yyyy-mm-dd */
export const dateArg = z.string().refine(isDate, "Must be a real date as yyyy-mm-dd");

/** yyyy-mm-dd (midnight UTC) or an ISO 8601 date-time that states its time zone. */
export const dateTimeArg = z
	.string()
	.refine((s) => isDate(s) || isDateTime(s), "Must be yyyy-mm-dd, or ISO 8601 with a time zone, e.g. 2026-01-31T09:00:00Z");

export function toUtc(text: string): string {
	return (isDate(text) ? new Date(`${text}T00:00:00Z`) : new Date(text)).toISOString().replace(".000Z", "Z");
}
