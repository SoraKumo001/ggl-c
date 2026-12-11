export type OutputFormat = "json" | "table" | "csv";

function toCellString(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

function extractRows(data: unknown): Array<Record<string, unknown>> | null {
  if (Array.isArray(data)) {
    if (data.length === 0) return [];
    if (typeof data[0] === "object" && data[0] !== null) {
      return data as Array<Record<string, unknown>>;
    }
    return null;
  }
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    for (const key of ["items", "rows", "services", "profiles"]) {
      if (Array.isArray(obj[key])) {
        return obj[key] as Array<Record<string, unknown>>;
      }
    }
    return [obj];
  }
  return null;
}

function escapeCsv(val: string): string {
  if (/[",\r\n]/.test(val)) return `"${val.replace(/"/g, '""')}"`;
  return val;
}

export function formatOutput(data: unknown, format: OutputFormat, pretty: boolean): string {
  if (format === "json") {
    return JSON.stringify(data, null, pretty ? 2 : 0);
  }

  const rows = extractRows(data);
  if (!rows || rows.length === 0) {
    return format === "csv" ? "" : "(no results)";
  }

  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];

  if (format === "csv") {
    const header = columns.map(escapeCsv).join(",");
    const lines = rows.map((r) => columns.map((c) => escapeCsv(toCellString(r[c]))).join(","));
    return [header, ...lines].join("\n");
  }

  // ASCII table
  const matrix = rows.map((r) => columns.map((c) => toCellString(r[c]).slice(0, 60)));
  const widths = columns.map((col, i) =>
    Math.max(col.length, ...matrix.map((row) => row[i].length)),
  );

  const fmtRow = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  const sep = widths.map((w) => "-".repeat(w)).join("  ");
  return [fmtRow(columns), sep, ...matrix.map(fmtRow)].join("\n");
}
