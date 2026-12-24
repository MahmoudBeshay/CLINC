/**
 * Minimal RFC-4180 CSV builder (Phase 3, Task 7): header row + one line per
 * row object, in the given column order. Cells containing comma, double
 * quote, or newline are quoted with doubled inner quotes. Dates serialize to
 * ISO-8601; null/undefined serialize to an empty cell. The UTF-8 BOM is
 * added by the caller (controller) so this helper stays byte-pure.
 */
export function toCsv(
  columns: readonly string[],
  rows: ReadonlyArray<Record<string, string | number | Date | null | undefined>>,
): string {
  const cell = (value: string | number | Date | null | undefined): string => {
    if (value === null || value === undefined) return '';
    const s = value instanceof Date ? value.toISOString() : String(value);
    return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const lines = [columns.join(',')];
  for (const row of rows) {
    lines.push(columns.map((c) => cell(row[c])).join(','));
  }
  return `${lines.join('\n')}\n`;
}
