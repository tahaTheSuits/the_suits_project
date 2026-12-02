// Client for the-suites-admin-dashboard's warehouse integration endpoint:
//
//   GET {DASHBOARD_API_URL}/api/integrations/warehouse/daily?from=YYYY-MM-DD&to=YYYY-MM-DD
//   -> { days: [ { date, totalApartments, occupiedApartments, ..., isSunday,
//                  isHoliday, holidayName, noScheduledCleaning, noServiceReason,
//                  pausedServiceApartments, breakdown: { ... }, updatedAt } ] }
//
// Dashboard versions without that route answer 404 ("Cannot GET ..."). The
// client then falls back to the dashboard's Staff Board endpoints, which
// only know TODAY's active services:
//   GET /api/services/today       rooms with housekeeping / laundry / water due
//   GET /api/dashboard/summary    total / occupied apartments
// so a daily sync still records real active service rooms for today. Past
// days need the integration route (see backend/dashboard-integration/).
//
// Transient upstream failures (network errors, timeouts, 502/503/504 from the
// dashboard's host, e.g. a sleeping free-tier server) are retried. Error
// messages are short and human-readable: HTML error pages are summarised,
// never passed through.
//
// Environment:
//   DASHBOARD_API_URL             base URL of the dashboard API (trailing
//                                 slashes, "/api" or the full integration
//                                 path are tolerated and removed)
//   DASHBOARD_API_KEY             API key for the dashboard (preferred).
//                                 Fallbacks, in order: WAREHOUSE_API_KEY,
//                                 OCCUPANCY_SYNC_TOKEN
//   DASHBOARD_DAILY_PATH          override of the integration path
//   DASHBOARD_TIMEOUT_MS          per-attempt timeout, default 15000
//   DASHBOARD_RETRIES             extra attempts on transient errors, default 2
//   DASHBOARD_RETRY_DELAY_MS      delay before a retry (× attempt), default 1500
//   DASHBOARD_STAFF_BOARD_FALLBACK  "false" disables the today-only fallback
//
// The key is sent as both "X-Api-Key: <key>" and "Authorization: Bearer <key>"
// and is never logged or returned to clients.

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 1500;
const DAILY_PATH = "/api/integrations/warehouse/daily";
const STAFF_BOARD = { services: "/api/services/today", summary: "/api/dashboard/summary" };
const KEY_VARS = ["DASHBOARD_API_KEY", "WAREHOUSE_API_KEY", "OCCUPANCY_SYNC_TOKEN"];
const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const { META_FIELDS } = require("./occupancyMeta");
const { dayKeyOf } = require("./businessDay");

// Fields copied from the dashboard into the Occupancy sync pipeline.
const MAPPED_FIELDS = [
  "totalApartments",
  "occupiedApartments",
  "vacantApartments",
  "checkIns",
  "checkOuts",
  "servicedApartments",
  "housekeepingCount",
  "laundryCount",
  "waterCount",
  "note",
  // Day metadata + apartment-number breakdown (utils/occupancyMeta.js).
  ...META_FIELDS,
];

class DashboardError extends Error {
  // status: HTTP status this API answers with; code: stable machine code.
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const positiveNumber = (value, fallback) => {
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
};

// "https://x.com/api/" or ".../api/integrations/warehouse/daily" -> "https://x.com"
function normalizeBaseUrl(base) {
  const path = base.pathname.replace(/\/+$/, "");
  const trimmed = path.replace(/\/api(\/integrations(\/warehouse(\/daily)?)?)?$/i, "");
  return { baseUrl: `${base.origin}${trimmed}`, adjusted: trimmed !== path };
}

function readConfig(env = process.env) {
  const rawUrl = (env.DASHBOARD_API_URL || "").trim();
  if (!rawUrl) {
    throw new DashboardError(
      503,
      "dashboard_not_configured",
      "Dashboard sync is not configured: set DASHBOARD_API_URL on the warehouse API.",
    );
  }
  let base;
  try {
    base = new URL(rawUrl);
  } catch {
    throw new DashboardError(503, "dashboard_not_configured", "DASHBOARD_API_URL is not a valid URL.");
  }
  if (!["http:", "https:"].includes(base.protocol)) {
    throw new DashboardError(503, "dashboard_not_configured", "DASHBOARD_API_URL must start with http:// or https://.");
  }

  const keyVar = KEY_VARS.find((name) => (env[name] || "").trim());
  if (!keyVar) {
    throw new DashboardError(
      503,
      "dashboard_key_missing",
      "Dashboard API key is missing: set DASHBOARD_API_KEY (or WAREHOUSE_API_KEY / OCCUPANCY_SYNC_TOKEN).",
    );
  }

  const customPath = (env.DASHBOARD_DAILY_PATH || "").trim();
  const { baseUrl, adjusted } = normalizeBaseUrl(base);
  return {
    baseUrl,
    host: base.host,
    baseUrlAdjusted: adjusted,
    dailyPath: customPath && customPath.startsWith("/") ? customPath : DAILY_PATH,
    apiKey: env[keyVar].trim(),
    keyVar,
    timeoutMs: positiveNumber(env.DASHBOARD_TIMEOUT_MS, 0) || DEFAULT_TIMEOUT_MS,
    retries: Math.min(5, Math.floor(positiveNumber(env.DASHBOARD_RETRIES, DEFAULT_RETRIES))),
    retryDelayMs: positiveNumber(env.DASHBOARD_RETRY_DELAY_MS, DEFAULT_RETRY_DELAY_MS),
    staffBoardFallback: String(env.DASHBOARD_STAFF_BOARD_FALLBACK || "").trim().toLowerCase() !== "false",
  };
}

// Non-secret view of the configuration for the status endpoint.
function describeConfig(env = process.env) {
  try {
    const c = readConfig(env);
    return {
      configured: true,
      host: c.host,
      dailyPath: c.dailyPath,
      keyVariable: c.keyVar,
      baseUrlAdjusted: c.baseUrlAdjusted,
      retries: c.retries,
      timeoutMs: c.timeoutMs,
      staffBoardFallback: c.staffBoardFallback,
    };
  } catch (err) {
    if (err instanceof DashboardError) return { configured: false, code: err.code, message: err.message };
    throw err;
  }
}

function buildDailyUrl(baseUrl, from, to, path = DAILY_PATH) {
  const query = new URLSearchParams({ from, to });
  return `${baseUrl}${path}?${query}`;
}

const decodeEntities = (text) =>
  text
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

const squash = (text, max = 160) => {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

// Short, human-readable summary of an error body: the JSON message, the
// text of an HTML error page (<pre> as Express sends it, else <title>), or
// plain text. Never a full HTML document.
function summarizeBody(text, body) {
  const message = body && typeof body === "object" ? body.message || body.error : null;
  if (typeof message === "string" && message.trim()) return squash(message);
  const raw = String(text || "");
  if (/<\s*(!doctype|html|head|body|pre|title)\b/i.test(raw)) {
    const pick = (tag) => {
      const m = raw.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i"));
      return m ? squash(decodeEntities(m[1].replace(/<[^>]+>/g, " "))) : "";
    };
    return pick("pre") || pick("title") || pick("h1") || "an HTML error page";
  }
  return squash(raw);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// GET with timeout + retries on transient failures. Returns
// { response, text, body, attempts } or throws a DashboardError for
// network / timeout / upstream-unavailable after the last attempt.
async function getJson(url, config, fetchImpl, { label }) {
  const attempts = config.retries + 1;
  let lastFailure = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (attempt > 1) await sleep(config.retryDelayMs * (attempt - 1));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "X-Api-Key": config.apiKey,
          Authorization: `Bearer ${config.apiKey}`,
        },
        signal: controller.signal,
      });
      const text = await response.text().catch(() => "");
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      if (TRANSIENT_STATUSES.has(response.status)) {
        lastFailure = { kind: "upstream", status: response.status, detail: summarizeBody(text, body) };
        continue;
      }
      return { response, text, body, attempts: attempt };
    } catch (err) {
      lastFailure =
        err?.name === "AbortError"
          ? { kind: "timeout" }
          : { kind: "network", detail: err?.cause?.code || err?.code || err?.message || "network error" };
    } finally {
      clearTimeout(timer);
    }
  }

  const tries = `${attempts} attempt${attempts === 1 ? "" : "s"}`;
  const details = { url, host: config.host, attempts };
  if (lastFailure.kind === "timeout") {
    throw new DashboardError(
      504,
      "dashboard_timeout",
      `The dashboard (${config.host}) did not answer ${label} within ${config.timeoutMs / 1000}s (${tries}). It may be starting up; try again in a minute.`,
      details,
    );
  }
  if (lastFailure.kind === "network") {
    throw new DashboardError(
      502,
      "dashboard_unreachable",
      `Could not reach the dashboard at ${config.host} (${lastFailure.detail}, ${tries}). Check that it is running and that DASHBOARD_API_URL is correct.`,
      details,
    );
  }
  throw new DashboardError(
    502,
    "dashboard_upstream_unavailable",
    `The dashboard's server is unavailable (HTTP ${lastFailure.status}${lastFailure.detail ? `: ${lastFailure.detail}` : ""}) after ${tries}. If it is hosted on a plan that sleeps, it may be waking up: try again in a minute.`,
    { ...details, dashboardStatus: lastFailure.status },
  );
}

function assertOk({ response, text, body }, config, { url, path }) {
  if (response.status === 401 || response.status === 403) {
    throw new DashboardError(
      502,
      "dashboard_auth_failed",
      `The dashboard rejected the API key (${response.status}). Check ${config.keyVar} on the warehouse API.`,
      { url, host: config.host, dashboardStatus: response.status },
    );
  }
  if (response.status === 404) {
    const detail = summarizeBody(text, body);
    throw new DashboardError(
      502,
      "dashboard_endpoint_missing",
      `The dashboard at ${config.host} has no ${path} endpoint (HTTP 404${detail ? `: ${detail}` : ""}). The deployed dashboard does not include the warehouse integration route yet (see backend/dashboard-integration/README.md), or DASHBOARD_API_URL points to the website instead of the dashboard API.`,
      { url, host: config.host, dashboardStatus: 404, path },
    );
  }
  if (!response.ok) {
    const detail = summarizeBody(text, body);
    throw new DashboardError(
      502,
      "dashboard_error",
      `The dashboard returned an error (HTTP ${response.status})${detail ? `: ${detail}` : ""}.`,
      { url, host: config.host, dashboardStatus: response.status },
    );
  }
}

const KINDS = { housekeeping: "housekeeping", laundry: "laundry", water: "water" };
const isCount = (v) => Number.isInteger(v) && v >= 0;

// One day record from the Staff Board's "today's services" + summary.
function staffBoardDay(rows, summary, date) {
  const labelOf = (r) => String(r?.apartmentLabel ?? r?.apartment ?? "").trim();
  const due = (kind) => rows.filter((r) => Array.isArray(r?.services) && r.services.includes(kind));
  const listOf = (items) => [...new Set(items.map(labelOf).filter(Boolean))];
  const housekeeping = due(KINDS.housekeeping);
  const laundry = due(KINDS.laundry);
  const water = due(KINDS.water);
  const serviced = rows.filter((r) => Array.isArray(r?.services) && r.services.length > 0);
  const day = {
    date,
    housekeepingCount: housekeeping.length,
    laundryCount: laundry.length,
    waterCount: water.length,
    servicedApartments: serviced.length,
    breakdown: {
      housekeepingApartmentNumbers: listOf(housekeeping),
      laundryApartmentNumbers: listOf(laundry),
      waterApartmentNumbers: listOf(water),
      servicedApartmentNumbers: listOf(serviced),
    },
    note: "Active service rooms from the dashboard Staff Board (today's services).",
    updatedAt: new Date().toISOString(),
  };
  const cards = summary?.cards;
  if (cards && isCount(cards.totalApartments)) {
    day.totalApartments = cards.totalApartments;
    if (isCount(cards.occupied) && cards.occupied <= cards.totalApartments) day.occupiedApartments = cards.occupied;
  }
  // Rooms with a service due cannot exceed the apartments in inventory.
  if (isCount(day.totalApartments) && day.servicedApartments > day.totalApartments) delete day.totalApartments;
  return day;
}

async function fetchStaffBoardToday(config, fetchImpl, date) {
  const servicesUrl = `${config.baseUrl}${STAFF_BOARD.services}`;
  const services = await getJson(servicesUrl, config, fetchImpl, { label: "today's services" });
  assertOk(services, config, { url: servicesUrl, path: STAFF_BOARD.services });
  if (!Array.isArray(services.body)) {
    throw new DashboardError(502, "dashboard_bad_response", "The dashboard's today's-services list was not a JSON array.", {
      url: servicesUrl,
      host: config.host,
    });
  }
  // Totals are optional: without them the service counts are still used.
  let summary = null;
  try {
    const summaryUrl = `${config.baseUrl}${STAFF_BOARD.summary}`;
    const res = await getJson(summaryUrl, config, fetchImpl, { label: "the summary" });
    if (res.response.ok) summary = res.body;
  } catch {
    summary = null;
  }
  return staffBoardDay(services.body, summary, date);
}

// Fetches days [from, to] from the dashboard.
// Returns { url, days, mode: "integration" | "staff_board_today", warning?, attempts }.
async function fetchDashboardDays(
  { from, to },
  { env = process.env, fetchImpl = globalThis.fetch, today = dayKeyOf(new Date()) } = {},
) {
  const config = readConfig(env);
  const url = buildDailyUrl(config.baseUrl, from, to, config.dailyPath);

  try {
    const result = await getJson(url, config, fetchImpl, { label: "the daily integration request" });
    assertOk(result, config, { url, path: config.dailyPath });
    if (!result.body || !Array.isArray(result.body.days)) {
      throw new DashboardError(
        502,
        "dashboard_bad_response",
        `The dashboard answered ${config.dailyPath} without a JSON days[] list${result.body ? "" : ` (${summarizeBody(result.text, null) || "empty response"})`}.`,
        { url, host: config.host },
      );
    }
    return { url, days: result.body.days, mode: "integration", attempts: result.attempts };
  } catch (err) {
    if (!(err instanceof DashboardError) || err.code !== "dashboard_endpoint_missing" || !config.staffBoardFallback) throw err;
    if (today < from || today > to) {
      err.message += ` The Staff Board fallback only covers today (${today}), which is outside ${from}..${to}.`;
      err.details.fallback = "not_applicable";
      throw err;
    }
    let day;
    try {
      day = await fetchStaffBoardToday(config, fetchImpl, today);
    } catch (fallbackErr) {
      err.message += ` The Staff Board fallback also failed: ${fallbackErr.message}`;
      err.details.fallback = "failed";
      throw err;
    }
    return {
      url: `${config.baseUrl}${STAFF_BOARD.services}`,
      days: [day],
      mode: "staff_board_today",
      warning: `The dashboard has no ${config.dailyPath} endpoint, so only today's active service rooms were taken from its Staff Board. Other days were left unchanged (stored data is kept).`,
      attempts: 1,
    };
  }
}

// Maps one dashboard day to a sync record. Only known fields are copied;
// fields the dashboard omits stay unchanged in the warehouse (null clears).
function mapDashboardDay(day) {
  if (!day || typeof day !== "object") return { date: null };
  const record = { date: typeof day.date === "string" ? day.date.trim() : day.date };
  MAPPED_FIELDS.forEach((field) => {
    if (Object.prototype.hasOwnProperty.call(day, field)) record[field] = day[field];
  });
  if (day.updatedAt !== undefined && day.updatedAt !== null && day.updatedAt !== "") {
    record.updatedAt = day.updatedAt;
  }
  return record;
}

module.exports = {
  DashboardError,
  readConfig,
  describeConfig,
  normalizeBaseUrl,
  buildDailyUrl,
  summarizeBody,
  staffBoardDay,
  fetchDashboardDays,
  mapDashboardDay,
  KEY_VARS,
  DAILY_PATH,
  STAFF_BOARD,
};
