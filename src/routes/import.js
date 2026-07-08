const express = require("express");
const multer = require("multer");
const { parseCsv } = require("../services/csvParser");
const { extractCrmRecords } = require("../services/aiExtractor");
const { CRM_FIELDS } = require("../utils/crmSchema");

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB, matches frontend hint
  fileFilter: (req, file, cb) => {
    const isCsv =
      file.mimetype === "text/csv" ||
      file.mimetype === "application/vnd.ms-excel" ||
      file.originalname.toLowerCase().endsWith(".csv");
    if (!isCsv) {
      return cb(new Error("Only .csv files are accepted."));
    }
    cb(null, true);
  },
});

router.post("/", (req, res) => {
  upload.single("file")(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ error: err.message || "Upload failed." });
    }
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded. Use field name 'file'." });
    }

    let rows;
    try {
      rows = parseCsv(req.file.buffer);
    } catch (parseErr) {
      return res.status(400).json({ error: parseErr.message });
    }

    if (rows.length > 2000) {
      return res.status(400).json({
        error: `File has ${rows.length} rows, which exceeds the 2000-row limit for this demo.`,
      });
    }

    try {
      const mapped = await extractCrmRecords(rows);

      const success = [];
      const skipped = [];

      for (const record of mapped) {
        if (record.skipped) {
          skipped.push({
            row_index: record.row_index,
            reason: record.skip_reason || "Skipped: missing email and mobile number.",
          });
        } else {
          const clean = { row_index: record.row_index };
          for (const field of CRM_FIELDS) {
            clean[field] = record[field] ?? null;
          }
          success.push(clean);
        }
      }

      return res.json({
        totalRecords: rows.length,
        totalImported: success.length,
        totalSkipped: skipped.length,
        records: success,
        skippedRecords: skipped,
      });
    } catch (aiErr) {
      console.error("AI extraction failed:", aiErr);
      return res.status(502).json({
        error: "AI extraction failed. Please check your ANTHROPIC_API_KEY and try again.",
        detail: aiErr.message,
      });
    }
  });
});

module.exports = router;
