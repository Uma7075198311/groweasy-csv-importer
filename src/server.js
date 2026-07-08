require("dotenv").config();
const express = require("express");
const cors = require("cors");
const importRouter = require("./routes/import");

const app = express();
const PORT = process.env.PORT || 4000;

const allowedOrigins = (process.env.CORS_ORIGIN || "*")
  .split(",")
  .map((s) => s.trim());

app.use(
  cors({
    origin: allowedOrigins.includes("*") ? true : allowedOrigins,
  })
);
app.use(express.json());

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", hasApiKey: Boolean(process.env.ANTHROPIC_API_KEY) });
});

app.use("/api/import", importRouter);

// Central error handler (catches anything unhandled, e.g. bad JSON)
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error." });
});

app.listen(PORT, () => {
  console.log(`GrowEasy CSV Importer backend listening on port ${PORT}`);
});
