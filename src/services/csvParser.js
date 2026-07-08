const { parse } = require("csv-parse/sync");

/**
 * Parses a raw CSV buffer/string into an array of plain objects keyed by the
 * CSV's own header row. We deliberately do NOT assume any fixed column
 * names here - whatever headers the file has is what each row gets keyed by.
 * AI-based field mapping happens later, in aiExtractor.
 */
function parseCsv(rawInput) {
  const input = Buffer.isBuffer(rawInput)
    ? rawInput.toString("utf8")
    : rawInput;

  // Strip BOM if present (common in Excel-exported CSVs)
  const cleaned = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;

  let records;
  try {
    records = parse(cleaned, {
      columns: (header) => header.map((h) => (h || "").trim()),
      skip_empty_lines: true,
      trim: true,
      relax_column_count: true, // tolerate ragged rows from messy exports
      relax_quotes: true,
      bom: true,
    });
  } catch (err) {
    const parseError = new Error(`Failed to parse CSV: ${err.message}`);
    parseError.code = "CSV_PARSE_ERROR";
    throw parseError;
  }

  if (!records.length) {
    const emptyError = new Error("CSV file has no data rows.");
    emptyError.code = "CSV_EMPTY";
    throw emptyError;
  }

  // Drop fully-blank rows and attach a stable row_index for traceability
  return records
    .map((row, idx) => ({ row_index: idx, ...row }))
    .filter((row) =>
      Object.entries(row).some(
        ([key, val]) => key !== "row_index" && String(val ?? "").trim() !== ""
      )
    );
}

function getHeaders(rawInput) {
  const input = Buffer.isBuffer(rawInput) ? rawInput.toString("utf8") : rawInput;
  const firstLine = input.split(/\r?\n/, 1)[0] || "";
  return firstLine
    .replace(/^\uFEFF/, "")
    .split(",")
    .map((h) => h.trim().replace(/^"|"$/g, ""));
}

module.exports = { parseCsv, getHeaders };
