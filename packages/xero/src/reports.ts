/** Xero reports arrive as nested rows of cells. Flatten them to something a reader can use. */

export interface XeroCell {
	Value?: string;
	Attributes?: Array<{ Id?: string; Value?: string }>;
}
export interface XeroRow {
	RowType: "Header" | "Section" | "Row" | "SummaryRow";
	Title?: string;
	Cells?: XeroCell[];
	Rows?: XeroRow[];
}
export interface XeroReport {
	ReportName?: string;
	ReportTitles?: string[];
	ReportDate?: string;
	Rows?: XeroRow[];
}

export interface FlatReport {
	name?: string;
	titles: string[];
	columns: string[];
	rows: Array<{ section?: string; total?: true; accountId?: string; cells: string[] }>;
}

export function flattenReport(report: XeroReport | undefined): FlatReport {
	const flat: FlatReport = { name: report?.ReportName, titles: report?.ReportTitles ?? [], columns: [], rows: [] };
	const visit = (rows: XeroRow[], section?: string) => {
		for (const row of rows) {
			const cells = (row.Cells ?? []).map((c) => c.Value ?? "");
			if (row.RowType === "Header") flat.columns = cells;
			else if (row.RowType === "Section") visit(row.Rows ?? [], row.Title || section);
			else {
				const accountId = row.Cells?.[0]?.Attributes?.find((a) => a.Id === "accountID" || a.Id === "account")?.Value;
				flat.rows.push({
					...(section ? { section } : {}),
					...(row.RowType === "SummaryRow" ? { total: true as const } : {}),
					...(accountId ? { accountId } : {}),
					cells,
				});
			}
		}
	};
	visit(report?.Rows ?? []);
	return flat;
}

/** Closing balance per account, found by column name rather than position. */
export function closingBalances(report: FlatReport): Map<string, number> {
	const column = report.columns.findIndex((c) => c.toLowerCase() === "closing balance");
	const balances = new Map<string, number>();
	if (column === -1) return balances;
	for (const row of report.rows) {
		const value = Number(row.cells[column]);
		if (!row.total && row.accountId && row.cells[column] && Number.isFinite(value)) balances.set(row.accountId, value);
	}
	return balances;
}
