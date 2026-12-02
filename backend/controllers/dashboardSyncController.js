// POST /api/occupancy/pull-dashboard
// body (or query): { from?: "YYYY-MM-DD", to?: "YYYY-MM-DD", force?: boolean }
//
// Pulls daily occupancy/service data from the-suites-admin-dashboard
// (see utils/dashboardClient.js) and applies it through the same upsert
// pipeline as POST /api/occupancy/sync: one record per date, idempotent,
// stale updatedAt skipped, manual overrides respected unless force=true.
// Defaults to the last 7 business days; at most 366 days per pull.
//
// A failed pull never writes anything: stored days (and their real active
// room counts) stay as they were, and are never replaced by zeros.
//
// GET /api/occupancy/dashboard-status
//   { config: { configured, host, dailyPath, keyVariable, ... } (no secrets),
//     status: { lastAttemptAt, lastSuccessAt, lastSuccess, lastError } }
const { DashboardError, fetchDashboardDays, mapDashboardDay, describeConfig } = require("../utils/dashboardClient");
const { applySyncRecords, summarizeResults, OccupancyError, MAX_SYNC_RECORDS } = require("./occupancyController");
const { ExportError } = require("../utils/exportHelpers");
const { parseDayKey, resolveDayRange, businessTimeZone } = require("../utils/businessDay");
const { Setting } = require("../models/settingModel");
const Occupancy = require("../models/occupancyModel");

const STATUS_KEY = "dashboard_sync_status";

// One pull at a time per API process (prevents double clicks / overlapping
// runs from hammering the dashboard or racing each other).
let pullInProgress = false;

const STATUS_TEXT = {
  created: "created",
  updated: "updated",
  unchanged: "unchanged",
  skipped_manual_override: "skipped (manual override)",
  skipped_stale: "skipped (older than stored)",
  invalid: "invalid",
};

const describe = (summary, fetched) => {
  if (fetched === 0) return "The dashboard returned no days for this period.";
  const parts = Object.keys(STATUS_TEXT)
    .filter((k) => summary[k])
    .map((k) => `${summary[k]} ${STATUS_TEXT[k]}`);
  return `Fetched ${fetched} day${fetched === 1 ? "" : "s"} from the dashboard: ${parts.join(", ")}.`;
};

const readForce = (value) => value === true || value === "true" || value === 1 || value === "1";

async function readStatus() {
  const doc = await Setting.findOne({ key: STATUS_KEY }).lean();
  return {
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastSuccess: null,
    lastError: null,
    ...(doc?.value || {}),
  };
}

// Status bookkeeping must never break a sync.
async function writeStatus(patch) {
  try {
    const current = await readStatus();
    await Setting.updateOne({ key: STATUS_KEY }, { $set: { value: { ...current, ...patch } } }, { upsert: true });
  } catch (err) {
    console.warn("[dashboard-sync] could not save the sync status:", err.message);
  }
}

// Stored days in a range: what the reports keep using after a failed sync.
async function storedDaysIn(from, to) {
  const records = await Occupancy.find({ date: { $gte: from, $lte: to } }, { date: 1 }).lean();
  return records.length;
}

exports.getDashboardStatus = async (_req, res) => {
  try {
    res.json({ config: describeConfig(), status: await readStatus(), timeZone: businessTimeZone() });
  } catch (err) {
    console.error("[dashboard-sync] status failed:", err);
    res.status(500).json({ message: "Could not read the dashboard sync status." });
  }
};

exports.pullFromDashboard = async (req, res) => {
  const input = { ...(req.query || {}), ...(req.body || {}) };

  let range;
  try {
    range = resolveDayRange({ from: input.from, to: input.to }, { defaultDays: 7, maxDays: MAX_SYNC_RECORDS });
  } catch (err) {
    if (err instanceof ExportError) return res.status(err.status).json({ message: err.message, code: "invalid_range" });
    throw err;
  }
  const force = readForce(input.force);

  if (pullInProgress) {
    return res.status(409).json({ message: "A dashboard sync is already running. Try again in a moment.", code: "sync_in_progress" });
  }
  pullInProgress = true;
  const attemptAt = new Date();

  try {
    const { days, mode, warning, attempts } = await fetchDashboardDays({ from: range.from, to: range.to });

    const results = [];
    const records = [];
    const seen = new Set();
    days.forEach((day) => {
      const record = mapDashboardDay(day);
      const date = parseDayKey(record.date);
      if (!date) {
        results.push({ date: record.date ?? null, status: "invalid", message: "Missing or invalid date (expected YYYY-MM-DD)." });
      } else if (date < range.from || date > range.to) {
        results.push({ date, status: "invalid", message: `Outside the requested range ${range.from}..${range.to}.` });
      } else if (seen.has(date)) {
        results.push({ date, status: "invalid", message: "Date appears more than once in the dashboard response." });
      } else {
        seen.add(date);
        records.push({ ...record, date });
      }
    });

    if (records.length) {
      const applied = await applySyncRecords(records, { force });
      results.push(...applied.results);
    }
    results.sort((a, b) => String(a.date).localeCompare(String(b.date)));

    const summary = summarizeResults(results);
    const message = describe(summary, days.length) + (warning ? ` ${warning}` : "");
    await writeStatus({
      lastAttemptAt: attemptAt,
      lastSuccessAt: new Date(),
      lastSuccess: { from: range.from, to: range.to, mode, fetchedDays: days.length, summary, warning: warning || null },
      lastError: null,
    });
    res.json({
      message,
      mode,
      warning: warning || null,
      attempts,
      from: range.from,
      to: range.to,
      timeZone: businessTimeZone(),
      force,
      fetchedDays: days.length,
      summary,
      results,
      // Days in the range the dashboard did not send (left unchanged).
      missingDays: range.days.filter((d) => !seen.has(d)),
    });
  } catch (err) {
    if (err instanceof DashboardError) {
      console.warn(`[dashboard-sync] ${err.code}: ${err.message}`);
      const storedDays = await storedDaysIn(range.from, range.to).catch(() => null);
      await writeStatus({
        lastAttemptAt: attemptAt,
        lastError: { code: err.code, message: err.message, status: err.details?.dashboardStatus ?? null, at: new Date(), from: range.from, to: range.to },
      });
      const status = await readStatus().catch(() => null);
      return res.status(err.status).json({
        message: err.message,
        code: err.code,
        retryable: !["dashboard_not_configured", "dashboard_key_missing", "dashboard_auth_failed"].includes(err.code),
        dashboardStatus: err.details?.dashboardStatus ?? null,
        attempts: err.details?.attempts ?? null,
        // Nothing was changed: the report keeps using what is stored.
        fallback: {
          storedDays,
          totalDays: range.days.length,
          lastSuccessAt: status?.lastSuccessAt || null,
        },
      });
    }
    if (err instanceof OccupancyError) {
      return res.status(err.status).json({ message: err.message, code: "invalid_records" });
    }
    console.error("[dashboard-sync] failed:", err);
    res.status(500).json({ message: "Dashboard sync failed unexpectedly.", code: "internal_error" });
  } finally {
    pullInProgress = false;
  }
};
