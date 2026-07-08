const Anthropic = require("@anthropic-ai/sdk");
const { CRM_STATUS_VALUES, DATA_SOURCE_VALUES } = require("../utils/crmSchema");

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const MODEL = process.env.ANTHROPIC_MODEL || "claude-sonnet-5";
const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || "20", 10);
const BATCH_CONCURRENCY = parseInt(process.env.BATCH_CONCURRENCY || "3", 10);
const MAX_BATCH_RETRIES = parseInt(process.env.MAX_BATCH_RETRIES || "2", 10);

const SYSTEM_PROMPT = `You are a data-mapping engine for GrowEasy, a real-estate CRM. You receive raw rows from CSV files that were exported from many different unrelated systems (Facebook lead ads, Google Ads, Excel sheets, other CRMs, manual spreadsheets). Column names, order, and structure vary and are never guaranteed to match the target schema.

Your job: map each raw row onto the fixed GrowEasy CRM schema below, using your judgment about what each source column most likely represents (by header name, value shape, and context) - not just exact string matches.

TARGET FIELDS
- created_at: lead creation date/time. Must be a string parseable by JavaScript's \`new Date(...)\`. Prefer ISO-like "YYYY-MM-DD HH:mm:ss" or "YYYY-MM-DD". If only a date is available, that's fine. If nothing usable exists, leave null.
- name: the lead's full name.
- email: the lead's primary email address.
- country_code: phone country code, e.g. "+91". Infer from context/number formatting when possible; do not invent one with no evidence.
- mobile_without_country_code: the phone number WITHOUT the country code.
- company: company/organization name.
- city, state, country: location fields.
- lead_owner: the salesperson/agent/user responsible for this lead, if present (often an email or name).
- crm_status: MUST be exactly one of ${JSON.stringify(CRM_STATUS_VALUES)}, chosen by inferring lead status/stage from any status, disposition, or remark columns. If nothing confidently maps, use null - never invent a value outside this list.
- data_source: MUST be exactly one of ${JSON.stringify(DATA_SOURCE_VALUES)}, chosen only if the row gives a confident signal (e.g. a campaign, project, or source column literally naming or clearly implying one of these). If unsure, use null - never guess.
- crm_note: free-text notes. Populate with: any remarks/comments/follow-up notes columns, PLUS any extra email addresses beyond the first, PLUS any extra phone numbers beyond the first, PLUS any other useful info that doesn't fit a defined field. Combine multiple pieces with " | " as a separator.
- possession_time: property possession timeframe, if present (real estate context).
- description: any additional descriptive text that doesn't belong in crm_note.

RULES
1. If a row has multiple emails, use the first as "email" and append the rest to crm_note.
2. If a row has multiple phone numbers, use the first as mobile_without_country_code (+ country_code), and append the rest to crm_note.
3. A row MUST be skipped (skipped: true) if it has NEITHER a usable email NOR a usable mobile number. Give a short skip_reason in that case (e.g. "no email or phone number found"). All other CRM fields should be null when skipped.
4. Never fabricate data. If a field cannot be confidently determined, use null (or empty string), not a guess.
5. Keep every value single-line - no raw newlines inside any field (use " | " or a space instead), since these will become CSV cells.
6. Preserve the row_index exactly as given so results can be matched back to source rows.
7. Return one output object per input row, in the same order, even for skipped rows.

Call the \`return_crm_records\` tool exactly once with the full mapped batch. Do not include any other commentary.`;

const TOOL_DEFINITION = {
  name: "return_crm_records",
  description: "Return the batch of CSV rows mapped onto the GrowEasy CRM schema.",
  input_schema: {
    type: "object",
    properties: {
      records: {
        type: "array",
        items: {
          type: "object",
          properties: {
            row_index: { type: "integer" },
            skipped: { type: "boolean" },
            skip_reason: { type: ["string", "null"] },
            created_at: { type: ["string", "null"] },
            name: { type: ["string", "null"] },
            email: { type: ["string", "null"] },
            country_code: { type: ["string", "null"] },
            mobile_without_country_code: { type: ["string", "null"] },
            company: { type: ["string", "null"] },
            city: { type: ["string", "null"] },
            state: { type: ["string", "null"] },
            country: { type: ["string", "null"] },
            lead_owner: { type: ["string", "null"] },
            crm_status: {
              type: ["string", "null"],
              enum: [...CRM_STATUS_VALUES, null],
            },
            crm_note: { type: ["string", "null"] },
            data_source: {
              type: ["string", "null"],
              enum: [...DATA_SOURCE_VALUES, null],
            },
            possession_time: { type: ["string", "null"] },
            description: { type: ["string", "null"] },
          },
          required: ["row_index", "skipped"],
        },
      },
    },
    required: ["records"],
  },
};

function chunkRows(rows, size) {
  const chunks = [];
  for (let i = 0; i < rows.length; i += size) {
    chunks.push(rows.slice(i, i + size));
  }
  return chunks;
}

async function callBatch(batchRows, batchNumber) {
  const message = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 4096,
    system: SYSTEM_PROMPT,
    tools: [TOOL_DEFINITION],
    tool_choice: { type: "tool", name: "return_crm_records" },
    messages: [
      {
        role: "user",
        content: `Map this batch of ${batchRows.length} raw CSV rows (JSON array) to the CRM schema:\n\n${JSON.stringify(
          batchRows
        )}`,
      },
    ],
  });

  const toolUse = message.content.find((block) => block.type === "tool_use");
  if (!toolUse || !Array.isArray(toolUse.input?.records)) {
    throw new Error(`Batch ${batchNumber}: model did not return valid tool output`);
  }
  return toolUse.input.records;
}

async function callBatchWithRetry(batchRows, batchNumber) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_BATCH_RETRIES; attempt++) {
    try {
      return await callBatch(batchRows, batchNumber);
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_BATCH_RETRIES) {
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
  }
  // All retries exhausted: mark this whole batch as skipped rather than
  // failing the entire import.
  return batchRows.map((row) => ({
    row_index: row.row_index,
    skipped: true,
    skip_reason: `AI extraction failed after retries: ${lastErr?.message || "unknown error"}`,
  }));
}

/**
 * Runs an array of async batch-jobs with a concurrency cap.
 */
async function runWithConcurrency(jobs, concurrency) {
  const results = new Array(jobs.length);
  let cursor = 0;

  async function worker() {
    while (cursor < jobs.length) {
      const current = cursor++;
      results[current] = await jobs[current]();
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, worker);
  await Promise.all(workers);
  return results;
}

/**
 * Takes parsed CSV rows (array of {row_index, ...rawColumns}) and returns
 * CRM-mapped records via Claude, processed in batches.
 */
async function extractCrmRecords(rows, { onProgress } = {}) {
  const batches = chunkRows(rows, BATCH_SIZE);
  let completed = 0;

  const jobs = batches.map((batch, i) => async () => {
    const result = await callBatchWithRetry(batch, i + 1);
    completed++;
    if (onProgress) onProgress({ completed, total: batches.length });
    return result;
  });

  const batchResults = await runWithConcurrency(jobs, BATCH_CONCURRENCY);
  return batchResults.flat();
}

module.exports = { extractCrmRecords, BATCH_SIZE };
