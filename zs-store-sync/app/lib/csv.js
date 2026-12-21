// app/lib/csv.js
// One CSV cell. A leading = + - @ (or tab / carriage return) is neutralised so
// a value copied from a store can't run as a formula when the file is opened in
// a spreadsheet. Plain numbers are left alone (-5 is a number, not a formula).
// Cells with a quote, comma, CR or LF are quoted per RFC 4180.
export function csvCell(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}
