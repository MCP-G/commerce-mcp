import {
	addTool,
	checkPersonalData,
	COMMON_INSTRUCTIONS,
	dateArg,
	includePersonalData,
	ok,
	page,
	pick,
	redact,
	ToolError,
	type PersonalDataEnv,
	type Query,
	type RedactRules,
} from "@commerce-mcp/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { XeroClient, type XeroEnv } from "./client.js";
import { closingBalances, flattenReport, type XeroReport } from "./reports.js";

export interface Env extends XeroEnv, PersonalDataEnv {}

const PERSONAL: RedactRules = {
	mask: [
		"EmailAddress", "FirstName", "LastName", "SkypeUserName", "TaxNumber", "BankAccountDetails",
		"PhoneNumber", "PhoneAreaCode", "PhoneCountryCode", "ContactPersons", "BatchPayments", "CompanyNumber",
	],
	keepOnly: { Addresses: ["AddressType", "Country"] },
	lastFour: ["BankAccountNumber"],
};

const guid = z.guid("Must be a Xero id (a GUID)");
const pageArg = z.number().int().min(1).default(1).describe("Page number");
const PAGE_SIZE = 100;

interface Paged {
	pagination?: { page?: number; pageCount?: number; itemCount?: number };
}

function nextPage(data: Paged, count: number, current: number) {
	const more = data.pagination?.pageCount !== undefined ? current < data.pagination.pageCount : count >= PAGE_SIZE;
	return more ? { page: current + 1 } : null;
}

/** Xero's filter syntax for a date. Input is already validated as yyyy-mm-dd. */
function xeroDate(date: string): string {
	const [y, m, d] = date.split("-").map(Number);
	return `DateTime(${y}, ${m}, ${d})`;
}

export function createServer(env: Env): McpServer {
	const server = new McpServer(
		{ name: "xero-mcp", version: "0.1.0" },
		{
			instructions:
				"Read-only access to one Xero organisation: invoices, bills, contacts, bank balances and reports. " +
				"Nothing here can change Xero. Find ids with the search tools first. Amounts are in the currency " +
				"shown on each record; report figures are in the organisation's base currency. " +
				COMMON_INSTRUCTIONS,
		}
	);
	let client: XeroClient | undefined;
	const xero = () => (client ??= new XeroClient(env));

	const report = async (name: string, query: Query) => {
		const data = await xero().get<{ Reports?: XeroReport[] }>(`/Reports/${name}`, query);
		return flattenReport(data.Reports?.[0]);
	};

	addTool(
		server,
		"xero_search_invoices",
		{
			title: "Search invoices and bills",
			description:
				"List sales invoices (ACCREC) and bills (ACCPAY), newest first. For money owed to you now, use " +
				"type ACCREC and status AUTHORISED; add dueBefore with today's date for overdue only.",
			input: {
				type: z.enum(["ACCREC", "ACCPAY"]).optional().describe("ACCREC = sales invoices, ACCPAY = bills. Omit for both."),
				status: z.enum(["DRAFT", "SUBMITTED", "AUTHORISED", "PAID", "VOIDED"]).optional().describe("AUTHORISED = approved and not fully paid"),
				contactId: guid.optional().describe("Only this contact"),
				dateFrom: dateArg.optional().describe("Invoice date on or after (yyyy-mm-dd)"),
				dateTo: dateArg.optional().describe("Invoice date on or before (yyyy-mm-dd)"),
				dueBefore: dateArg.optional().describe("Due date before (yyyy-mm-dd)"),
				page: pageArg,
			},
		},
		async (a) => {
			const where = [
				a.type && `Type=="${a.type}"`,
				a.dateFrom && `Date>=${xeroDate(a.dateFrom)}`,
				a.dateTo && `Date<=${xeroDate(a.dateTo)}`,
				a.dueBefore && `DueDate<${xeroDate(a.dueBefore)}`,
			].filter(Boolean);
			const data = await xero().get<Paged & { Invoices?: Array<Record<string, unknown>> }>("/Invoices", {
				Statuses: a.status,
				ContactIDs: a.contactId,
				where: where.join(" AND "),
				order: "Date DESC",
				page: a.page,
				pageSize: PAGE_SIZE,
			});
			const items = (data.Invoices ?? []).map((i) => ({
				...pick(i, ["InvoiceID", "InvoiceNumber", "Reference", "Type", "Status"]),
				Contact: pick(i.Contact, ["ContactID", "Name"]),
				Date: i.DateString,
				DueDate: i.DueDateString,
				...pick(i, ["Total", "AmountDue", "AmountPaid", "AmountCredited", "CurrencyCode"]),
			}));
			return page("invoice(s)", { items, total: data.pagination?.itemCount, next: nextPage(data, items.length, a.page) });
		}
	);

	addTool(
		server,
		"xero_get_invoice",
		{
			title: "Get one invoice or bill",
			description: "Full detail of one invoice or bill: line items, amounts, payments and credit notes.",
			input: {
				invoiceIdOrNumber: z.string().min(1).max(255).describe("InvoiceID (GUID) or number, e.g. INV-0042"),
				includePersonalData,
			},
		},
		async (a) => {
			const personal = checkPersonalData(env, a.includePersonalData);
			const data = await xero().get<{ Invoices?: unknown[] }>(`/Invoices/${encodeURIComponent(a.invoiceIdOrNumber)}`);
			const invoice = data.Invoices?.[0];
			if (!invoice) throw new ToolError(`No invoice found for "${a.invoiceIdOrNumber}".`);
			return ok("Invoice found.", personal ? invoice : redact(invoice, PERSONAL));
		}
	);

	addTool(
		server,
		"xero_get_aged_receivables",
		{
			title: "Aged receivables for one contact",
			description:
				"Xero's Aged Receivables report for ONE contact. Xero has no all-contacts version in its API; " +
				"for that, use xero_search_invoices with type ACCREC, status AUTHORISED and dueBefore.",
			input: {
				contactId: guid.describe("From xero_search_contacts"),
				date: dateArg.optional().describe("As at this date (yyyy-mm-dd). Omit for Xero's default."),
			},
		},
		async (a) => ok("Aged receivables.", await report("AgedReceivablesByContact", { contactId: a.contactId, date: a.date }))
	);

	const periods = z.number().int().min(1).max(11).optional().describe("Number of earlier periods to compare with");
	const timeframe = z.enum(["MONTH", "QUARTER", "YEAR"]).optional().describe("Length of each comparison period. Needed with periods.");
	const checkPeriods = (a: { periods?: number; timeframe?: string }) => {
		if (a.periods !== undefined && !a.timeframe) throw new ToolError("Give timeframe (MONTH, QUARTER or YEAR) as well as periods.");
	};
	const standardLayout = z.boolean().optional().describe("true = ignore custom report layouts");

	addTool(
		server,
		"xero_get_profit_and_loss",
		{
			title: "Profit and loss",
			description: "Profit and Loss report for a date range, with optional comparison periods.",
			input: {
				fromDate: dateArg,
				toDate: dateArg,
				periods,
				timeframe,
				trackingCategoryID: guid.optional(),
				trackingOptionID: guid.optional(),
				standardLayout,
			},
		},
		async (a) => {
			checkPeriods(a);
			if (a.fromDate > a.toDate) throw new ToolError("fromDate is after toDate.");
			return ok(`Profit and loss, ${a.fromDate} to ${a.toDate}.`, await report("ProfitAndLoss", a));
		}
	);

	addTool(
		server,
		"xero_get_balance_sheet",
		{
			title: "Balance sheet",
			description: "Balance Sheet report as at a date, with optional comparison periods.",
			input: { date: dateArg.optional().describe("As at (yyyy-mm-dd). Default: today."), periods, timeframe, standardLayout },
		},
		async (a) => {
			checkPeriods(a);
			return ok(`Balance sheet as at ${a.date ?? "today"}.`, await report("BalanceSheet", a));
		}
	);

	addTool(
		server,
		"xero_get_trial_balance",
		{
			title: "Trial balance",
			description: "Trial Balance report as at a date: debits and credits for every account.",
			input: {
				date: dateArg.optional().describe("As at (yyyy-mm-dd). Default: today."),
				paymentsOnly: z.boolean().optional().describe("true = cash basis"),
			},
		},
		async (a) => ok(`Trial balance as at ${a.date ?? "today"}.`, await report("TrialBalance", a))
	);

	addTool(
		server,
		"xero_search_contacts",
		{
			title: "Search contacts",
			description:
				"Find customers and suppliers. Returns names, ids and what they owe or are owed. Contact names are " +
				"always shown; for a sole trader that is a person's name.",
			input: {
				searchTerm: z.string().max(200).optional().describe("Matches name, email, account number and similar"),
				contactStatus: z.enum(["ACTIVE", "ARCHIVED"]).default("ACTIVE"),
				role: z.enum(["customer", "supplier"]).optional().describe("Omit for both"),
				page: pageArg,
			},
		},
		async (a) => {
			const where = [
				`ContactStatus=="${a.contactStatus}"`,
				a.role === "customer" && "IsCustomer==true",
				a.role === "supplier" && "IsSupplier==true",
			].filter(Boolean);
			const data = await xero().get<Paged & { Contacts?: unknown[] }>("/Contacts", {
				searchTerm: a.searchTerm,
				where: where.join(" AND "),
				includeArchived: a.contactStatus === "ARCHIVED" ? true : undefined,
				page: a.page,
				pageSize: PAGE_SIZE,
			});
			const items = (data.Contacts ?? []).map((c) =>
				pick(c, ["ContactID", "Name", "AccountNumber", "ContactStatus", "IsCustomer", "IsSupplier", "DefaultCurrency", "Balances"])
			);
			return page("contact(s)", { items, total: data.pagination?.itemCount, next: nextPage(data, items.length, a.page) });
		}
	);

	addTool(
		server,
		"xero_get_contact",
		{
			title: "Get one contact",
			description: "Full record for one contact: payment terms, balances and settings. Personal details are redacted by default.",
			input: { contactId: guid, includePersonalData },
		},
		async (a) => {
			const personal = checkPersonalData(env, a.includePersonalData);
			const data = await xero().get<{ Contacts?: unknown[] }>(`/Contacts/${a.contactId}`);
			const contact = data.Contacts?.[0];
			if (!contact) throw new ToolError(`No contact found with id ${a.contactId}.`);
			return ok("Contact found.", personal ? contact : redact(contact, PERSONAL));
		}
	);

	addTool(
		server,
		"xero_get_bank_accounts",
		{
			title: "Bank accounts and balances",
			description:
				"Active bank accounts with their balance in Xero as at today (UTC). This is the balance in Xero's books, " +
				"which differs from the bank's own figure when transactions are not reconciled.",
			input: {},
		},
		async () => {
			const data = await xero().get<{ Accounts?: Array<Record<string, unknown>> }>("/Accounts", {
				where: 'Type=="BANK" AND Status=="ACTIVE"',
			});
			const today = new Date().toISOString().slice(0, 10);
			const balances = closingBalances(await report("BankSummary", { fromDate: `${today.slice(0, 8)}01`, toDate: today }));
			const accounts = (data.Accounts ?? []).map((a) => ({
				...pick(a, ["AccountID", "Name", "Code", "CurrencyCode", "BankAccountNumber"]),
				closingBalance: balances.get(String(a.AccountID)) ?? null,
			}));
			const unknown = accounts.filter((a) => a.closingBalance === null).length;
			return ok(
				`${accounts.length} bank account(s).${unknown ? ` No balance reported for ${unknown} of them (null means unknown, not zero).` : ""}`,
				redact({ accounts }, PERSONAL)
			);
		}
	);

	addTool(
		server,
		"xero_get_bank_summary",
		{
			title: "Bank summary",
			description: "Bank Summary report: opening balance, money in, money out and closing balance per account.",
			input: {
				fromDate: dateArg.optional().describe("Omit both dates for Xero's default period"),
				toDate: dateArg.optional(),
			},
		},
		async (a) => ok("Bank summary.", await report("BankSummary", a))
	);

	return server;
}
