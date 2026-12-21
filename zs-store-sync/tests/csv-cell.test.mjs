import { test } from "node:test";
import assert from "node:assert/strict";
import { csvCell } from "../app/lib/csv.js";

test("csvCell: empty values", () => {
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(undefined), "");
  assert.equal(csvCell(""), "");
});

test("csvCell: quotes cells with comma, quote, LF and CR", () => {
  assert.equal(csvCell("a,b"), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell("line1\nline2"), '"line1\nline2"');
  assert.equal(csvCell("line1\rline2"), '"line1\rline2"');
  assert.equal(csvCell("line1\r\nline2"), '"line1\r\nline2"');
  assert.equal(csvCell("plain"), "plain");
});

test("csvCell: neutralises spreadsheet formulas", () => {
  assert.equal(csvCell("=HYPERLINK(\"x\")"), "\"'=HYPERLINK(\"\"x\"\")\"");
  assert.equal(csvCell("+1+1"), "'+1+1");
  assert.equal(csvCell("-2+3"), "'-2+3");
  assert.equal(csvCell("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(csvCell("\tcmd"), "'\tcmd");
  assert.equal(csvCell("\rcmd"), "\"'\rcmd\"");
  assert.equal(csvCell("a=b"), "a=b");
});

test("csvCell: numbers stay numbers", () => {
  assert.equal(csvCell(-5), "-5");
  assert.equal(csvCell(42), "42");
  assert.equal(csvCell(0), "0");
});
