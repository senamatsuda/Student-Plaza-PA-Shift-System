import cors from "cors";
import express from "express";
import morgan from "morgan";
import { createStorage } from "./storage.js";
import { validateSubmissionRequest } from "./submission-request.js";

const PORT = process.env.PORT || 10000;
const DATA_FILE = process.env.DATA_FILE || "./api-data.json";
const FALLBACK_DATA_FILE = "./api-data.json";
const ADMIN_DELETE_TOKEN = process.env.ADMIN_DELETE_TOKEN;
const ADMIN_DELETE_CONFIG = {
  submissions: { columnName: "id" },
  confirmed_shifts: { columnName: "id" },
  special_days: { columnName: "id" },
  workday_availability: { columnName: "date" },
};

const storage = await initializeStorage(DATA_FILE, FALLBACK_DATA_FILE);

const app = express();

// --- ここを修正 ---
// すべてのオリジンからのアクセスを許可
app.use(cors());
// プリフライト(OPTIONS)にも CORS ヘッダを付ける
app.options("*", cors());
// -----------------

app.use(express.json({ limit: "1mb" }));
app.use(morgan("tiny"));

app.get("/", (req, res) => {
  res.json({ ok: true });
});

app.get("/api/health", async (req, res, next) => {
  try {
    const data = await storage.read();
    res.json({ ok: true, counts: buildCounts(data) });
  } catch (error) {
    next(error);
  }
});

app.get("/api/data", async (req, res, next) => {
  try {
    const data = await storage.read();
    res.json(data);
  } catch (error) {
    next(error);
  }
});

app.post("/api/data", async (req, res, next) => {
  try {
    await storage.write(req.body || {});
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

app.put("/api/pa-roster", async (req, res, next) => {
  const { names, previousNames } = req.body || {};
  if (!isPaRoster(names) || !isPaRoster(previousNames)) {
    return res.status(400).json({ error: "名簿のデータ形式が正しくありません。" });
  }

  try {
    const rosterRows = (rows) => rows.map(({ id, name, is_active }) => ({ id, name, is_active }));
    await storage.savePaRoster({
      names: rosterRows(names),
      previousNames: rosterRows(previousNames),
    });
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

function isPaRoster(rows) {
  return Array.isArray(rows) &&
    rows.every((row) =>
      Number.isSafeInteger(row?.id) && row.id > 0 &&
      typeof row.name === "string" && row.name.length > 0 &&
      row.name === row.name.trim() && typeof row.is_active === "boolean"
    ) &&
    new Set(rows.map((row) => row.id)).size === rows.length &&
    new Set(rows.map((row) => row.name)).size === rows.length;
}

app.post("/api/submissions", async (req, res, next) => {
  let submission;
  try {
    submission = validateSubmissionRequest(req.body);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  try {
    const submissions = await storage.replaceSubmissions(submission);
    return res.status(200).json({
      ok: true,
      name: submission.name,
      monthKey: submission.monthKey,
      submissions,
    });
  } catch (error) {
    next(error);
  }
});


app.post("/api/admin/delete", async (req, res, next) => {
  try {
    if (!ADMIN_DELETE_TOKEN) {
      return res.status(503).json({ error: "ADMIN_DELETE_TOKEN is not configured" });
    }

    const token = req.headers["x-admin-token"];
    if (token !== ADMIN_DELETE_TOKEN) {
      return res.status(403).json({ error: "Forbidden" });
    }

    const { tableName, values } = req.body || {};
    const config = ADMIN_DELETE_CONFIG[tableName];

    if (!config) {
      return res.status(400).json({ error: "Unsupported tableName" });
    }

    if (!Array.isArray(values)) {
      return res.status(400).json({ error: "values must be an array" });
    }

    const result = await storage.deleteRowsByColumn({
      tableName,
      columnName: config.columnName,
      values,
    });

    return res.status(200).json({
      ok: true,
      tableName,
      columnName: config.columnName,
      deletedCount: result.deletedCount,
    });
  } catch (error) {
    next(error);
  }
});

app.use((err, req, res, next) => {
  console.error(err);
  const statusCode = Number(err?.statusCode) || 500;
  const message =
    statusCode >= 500 ? "Internal server error" : err.message || "Request failed";
  res.status(statusCode).json({ error: message });
});

app.listen(PORT, () => {
  console.log(`API server listening on port ${PORT}`);
});

async function initializeStorage(primaryPath, fallbackPath) {
  const storage = createStorage(primaryPath);
  try {
    //await storage.ensureInitialized();
    return storage;
  } catch (error) {
    if (error.code === "EACCES" || error.code === "EPERM") {
      const fallbackStorage = createStorage(fallbackPath);
      await fallbackStorage.ensureInitialized();

      console.warn(
        `DATA_FILE path '${primaryPath}' is not writable. Falling back to '${fallbackPath}'.`
      );
      return fallbackStorage;
    }

    throw error;
  }
}

function buildCounts(payload) {
  return {
    names: payload.names?.length || 0,
    specialDays: payload.specialDays?.length || 0,
    submissions: payload.submissions?.length || 0,
    confirmedShifts: Object.keys(payload.confirmedShifts || {}).length,
    workdayAvailability: payload.workdayAvailability?.length || 0,
  };
}
