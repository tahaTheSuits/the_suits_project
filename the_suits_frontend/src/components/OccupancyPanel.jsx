// Consumption vs occupancy: daily occupancy / housekeeping records (synced
// from the admin dashboard or entered manually) combined with corrected stock
// out per product. Collapsed by default so it adds no requests on page load.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, basisInfo, cadenceInfo, downloadFile, getErrorMessage, rangeSlug } from "../api.js";
import { useToast } from "../toast.js";
import { dayBadge } from "../dayStatus.js";
import DayDetailsModal, { DashboardLink } from "./DayDetailsModal.jsx";

const FIELDS = [
  { key: "totalApartments", label: "Total apartments" },
  { key: "occupiedApartments", label: "Occupied" },
  { key: "checkIns", label: "Check-ins" },
  { key: "checkOuts", label: "Check-outs" },
  { key: "servicedApartments", label: "Serviced apartments" },
  { key: "housekeepingCount", label: "Housekeeping tasks" },
  { key: "laundryCount", label: "Laundry" },
  { key: "waterCount", label: "Water" },
];

const METRICS = [
  { key: "perOccupiedApartment", label: "Per occupied apt" },
  { key: "perServicedApartment", label: "Per serviced apt" },
  { key: "perHousekeepingTask", label: "Per housekeeping task" },
];

const gb = (key) => key.split("-").reverse().join("/");
const when = (iso) =>
  iso ? new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "never";

const ALERT_TYPE = {
  threshold: "Above max",
  spike: "Spike",
  rooms_dropped: "Rooms dropped, use stayed high",
  zero_service: "No service",
  non_service_day: "Non-service day",
};

// Last sync attempt / success from GET /api/occupancy/dashboard-status.
function SyncStatusLine({ status }) {
  if (!status) return null;
  const { config, status: st } = status;
  if (!config?.configured) {
    return <p className="sync-status muted">Dashboard sync: not configured on the API ({config?.message})</p>;
  }
  return (
    <p className="sync-status">
      <span className="muted">Dashboard {config.host}</span>
      {" · "}last successful sync <strong>{when(st.lastSuccessAt)}</strong>
      {st.lastSuccess?.mode === "staff_board_today" && <span className="basis-tag fixed"> today only (Staff Board)</span>}
      {st.lastError && (!st.lastSuccessAt || new Date(st.lastError.at) > new Date(st.lastSuccessAt)) && (
        <span className="sync-status-error"> · last attempt failed {when(st.lastError.at)}</span>
      )}
    </p>
  );
}

const TREND_TITLE = {
  down: "Less used than in the previous period",
  same: "Same as the previous period",
  up: "More used than in the previous period",
  high: "Significantly more used than in the previous period",
  new: "Not used in the previous period",
};

function ChangeBadge({ change }) {
  if (!change) return null;
  return (
    <span className={`pop-badge ${change.trend}`} title={TREND_TITLE[change.trend]}>
      {change.trend === "down" ? "▼ " : change.trend === "up" || change.trend === "high" ? "▲ " : ""}
      {change.label}
    </span>
  );
}
const dash = (v) => (v === null || v === undefined ? "–" : v);

function MetricCell({ metric, unit }) {
  if (!metric || metric.value === null) {
    return (
      <span className="metric-na" title={metric?.note || "No data"}>
        N/A <span className="muted">({metric?.note || "No data"})</span>
      </span>
    );
  }
  return (
    <span title={`${metric.numerator} ${unit} ÷ ${metric.denominator} over ${metric.daysWithData} day(s)`}>
      {metric.value} {unit}
      {metric.status === "partial" && (
        <span className="muted">
          {" "}
          ({metric.daysWithData}/{metric.totalDays} days)
        </span>
      )}
    </span>
  );
}

// Delay before a background refresh, so a burst of changes (save -> row
// update -> full reload) results in a single request.
const REFRESH_DELAY_MS = 250;

// embedded: shown inside a tab (always open, no Open/Hide toggle); the
// report is loaded the first time the tab becomes `active`.
export default function OccupancyPanel({ refreshKey, embedded = false, active = true }) {
  const notify = useToast();
  const [open, setOpen] = useState(embedded);
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState("");
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [forceSync, setForceSync] = useState(false);
  const [syncResult, setSyncResult] = useState(null); // { ok, message, details? }
  // Failed sync: shown until dismissed or a retry succeeds (not only a toast).
  const [syncError, setSyncError] = useState(null); // { message, code, retryable, fallback }
  const [syncStatus, setSyncStatus] = useState(null);
  // Only the date is kept: the modal always gets the current report's row,
  // so a refreshed report (new rules / data) updates an open modal too.
  const [detailsDate, setDetailsDate] = useState(null);
  const setDetailsDay = useCallback((day) => setDetailsDate(day ? day.date : null), []);
  const closeDetails = useCallback(() => setDetailsDate(null), []);
  const detailsDay = detailsDate ? report?.days.find((d) => d.date === detailsDate) || null : null;

  const loadSeqRef = useRef(0);
  const lastRangeRef = useRef(null); // range of the report on screen

  const rangeInvalid = Boolean(fromDate && toDate && fromDate > toDate);
  const params = { from: fromDate || undefined, to: toDate || undefined };

  const load = useCallback(async (from, to) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const res = await api.get("/api/reports/occupancy-consumption", {
        params: { from: from || undefined, to: to || undefined },
      });
      if (seq !== loadSeqRef.current) return; // a newer load is on its way
      setReport(res.data);
      lastRangeRef.current = { from: res.data.from, to: res.data.to };
    } catch (err) {
      if (seq === loadSeqRef.current) setError(getErrorMessage(err, "Failed to load the occupancy report"));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  // Product rules or warehouse data changed elsewhere (e.g. a consumption
  // rule saved in History): refetch the report on screen for the same days.
  useEffect(() => {
    if (!refreshKey) return undefined;
    const timer = setTimeout(() => {
      const range = lastRangeRef.current;
      if (range) load(range.from, range.to);
    }, REFRESH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [refreshKey, load]);

  const loadSyncStatus = useCallback(async () => {
    try {
      const res = await api.get("/api/occupancy/dashboard-status");
      setSyncStatus(res.data);
    } catch {
      setSyncStatus(null); // status is optional information
    }
  }, []);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !report) load(fromDate, toDate);
    if (next && !syncStatus) loadSyncStatus();
  };

  // Embedded: first load when the tab is opened (no request until then).
  const autoLoadedRef = useRef(false);
  useEffect(() => {
    if (!embedded || !active || autoLoadedRef.current) return undefined;
    autoLoadedRef.current = true;
    const timer = setTimeout(() => {
      load(fromDate, toDate);
      loadSyncStatus();
    }, 0);
    return () => clearTimeout(timer);
  }, [embedded, active, load, loadSyncStatus, fromDate, toDate]);

  const exportAs = async (format) => {
    if (rangeInvalid) return setError("The From date must be on or before the To date.");
    const ext = format === "pdf" ? "pdf" : "xlsx";
    const slug = fromDate || toDate ? rangeSlug(fromDate, toDate) : report?.slug || "last-7-days";
    setExporting(format);
    setError("");
    try {
      await downloadFile(`/api/export/occupancy-consumption/${format}`, `occupancy-consumption_${slug}.${ext}`, params);
    } catch (err) {
      notify(getErrorMessage(err, "Export failed"), "error");
    } finally {
      setExporting("");
    }
  };

  // Pulls the selected period from the-suites-admin-dashboard via the API
  // (the API holds the dashboard URL and key). Only runs on click.
  const syncFromDashboard = async () => {
    if (rangeInvalid) return setError("The From date must be on or before the To date.");
    if (
      forceSync &&
      !window.confirm(
        "Overwrite days that were edited manually in the warehouse with the dashboard's values?",
      )
    ) {
      return;
    }
    setSyncing(true);
    setSyncResult(null);
    setError("");
    try {
      const res = await api.post(
        "/api/occupancy/pull-dashboard",
        { from: fromDate || undefined, to: toDate || undefined, force: forceSync },
        // The API retries a sleeping dashboard: allow for it.
        { timeout: 120000 },
      );
      setSyncError(null);
      const invalid = (res.data.results || []).filter((r) => r.status === "invalid");
      const skippedOverride = res.data.summary?.skipped_manual_override || 0;
      notify(res.data.warning ? "Synced today's active rooms only (see the note below)." : res.data.message, invalid.length || res.data.warning ? "warning" : "success");
      // Keep a small panel only when there are details to read.
      setSyncResult(
        invalid.length || (skippedOverride && !forceSync) || res.data.warning
          ? {
              ok: invalid.length === 0,
              message: res.data.message,
              details: invalid.map((r) => `${r.date ?? "?"}: ${r.message}`),
              skippedOverride,
            }
          : null,
      );
      await load(fromDate, toDate);
    } catch (err) {
      const data = err?.response?.data || {};
      const message = getErrorMessage(err, "Sync from the dashboard failed");
      // Never silent: the panel stays with a Retry button, and the report
      // keeps showing the stored days (missing days show "–", never 0).
      setSyncError({
        message,
        code: data.code || null,
        retryable: data.retryable !== false,
        fallback: data.fallback || null,
      });
      notify("Sync from the dashboard failed. Stored data is unchanged.", "error");
    } finally {
      setSyncing(false);
      loadSyncStatus();
    }
  };

  const editDay = (day) => {
    setDetailsDay(null);
    setForm({
      date: day.date,
      ...Object.fromEntries(
        FIELDS.map((f) => [f.key, day[f.key] === null || day[f.key] === undefined ? "" : String(day[f.key])]),
      ),
      note: day.note || "",
      // A manual edit protects the day from being overwritten by the next sync
      // unless the user unticks it.
      manualOverride: true,
    });
  };

  const saveForm = async () => {
    if (!form.date) return notify("Choose a date.", "warning");
    setSaving(true);
    try {
      // Empty fields are sent as null (= unknown), never as 0.
      const body = {
        ...Object.fromEntries(FIELDS.map((f) => [f.key, form[f.key] === "" ? null : Number(form[f.key])])),
        note: form.note,
        manualOverride: form.manualOverride,
      };
      const res = await api.put(`/api/occupancy/${form.date}`, body);
      notify(res.data.message, "success");
      setForm(null);
      await load(fromDate, toDate);
    } catch (err) {
      notify(getErrorMessage(err, "Save failed"), "error");
    } finally {
      setSaving(false);
    }
  };

  const s = report?.summary;

  return (
    <section className="occupancy-panel">
      <div className="current-stock-header">
        <h2 className="reports-section-title">Consumption vs Occupancy</h2>
        {!embedded && (
          <button className="history-btn" onClick={toggle}>
            {open ? "Hide" : "Open"}
          </button>
        )}
      </div>

      {open && (
        <>
          <div className="reports-filters">
            <label>
              From
              <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="reports-input" />
            </label>
            <label>
              To
              <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="reports-input" />
            </label>
            <div className="current-stock-actions">
              <button onClick={() => load(fromDate, toDate)} disabled={loading || rangeInvalid}>
                {loading ? "Loading..." : "Load"}
              </button>
              <button onClick={() => exportAs("pdf")} disabled={Boolean(exporting) || rangeInvalid}>
                {exporting === "pdf" ? "Exporting..." : "Export PDF"}
              </button>
              <button onClick={() => exportAs("excel")} disabled={Boolean(exporting) || rangeInvalid}>
                {exporting === "excel" ? "Exporting..." : "Export Excel"}
              </button>
              <button onClick={() => editDay({ date: report?.to || "", hasRecord: false })}>Add / edit day</button>
              <button onClick={syncFromDashboard} disabled={syncing || rangeInvalid} title="Fetch this period from the admin dashboard">
                {syncing ? "Syncing..." : "Sync from Dashboard"}
              </button>
            </div>
          </div>
          <p className={`export-period${rangeInvalid ? " invalid" : ""}`}>
            {rangeInvalid
              ? "The From date must be on or before the To date."
              : "Leave dates empty for the last 7 days. Days follow the hotel's business day."}
          </p>

          <label className="inline-check sync-force">
            <input type="checkbox" checked={forceSync} onChange={(e) => setForceSync(e.target.checked)} />
            Also overwrite manually edited days when syncing
          </label>

          <SyncStatusLine status={syncStatus} />

          {syncError && (
            <div className="sync-result error" role="alert">
              <strong>Sync from Dashboard failed.</strong> <span>{syncError.message}</span>
              <p className="field-hint">
                Nothing was changed.{" "}
                {syncError.fallback
                  ? `The report keeps using the stored data: ${syncError.fallback.storedDays ?? "?"} of ${syncError.fallback.totalDays} days in this period have a record${syncError.fallback.lastSuccessAt ? ` (last successful sync ${when(syncError.fallback.lastSuccessAt)})` : ""}.`
                  : "The report keeps using the stored data."}{" "}
                Days without data show “–”, never 0 active rooms.
              </p>
              <div className="card-actions">
                {syncError.retryable && (
                  <button className="btn btn-primary btn-sm" onClick={syncFromDashboard} disabled={syncing}>
                    {syncing ? "Retrying..." : "Retry"}
                  </button>
                )}
                <button className="link-btn" onClick={() => setSyncError(null)}>
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {syncResult && (
            <div className={`sync-result ${syncResult.ok ? "ok" : "error"}`} role="status">
              <span>{syncResult.message}</span>
              {syncResult.skippedOverride > 0 && !forceSync && (
                <span className="field-hint">
                  {" "}
                  Days you edited manually were kept; tick the box above to overwrite them.
                </span>
              )}
              {syncResult.details?.length > 0 && (
                <ul>
                  {syncResult.details.slice(0, 5).map((d) => (
                    <li key={d}>{d}</li>
                  ))}
                  {syncResult.details.length > 5 && <li>…and {syncResult.details.length - 5} more</li>}
                </ul>
              )}
              <button className="link-btn" onClick={() => setSyncResult(null)}>
                Dismiss
              </button>
            </div>
          )}

          {error && <p className="reports-error">{error}</p>}

          {form && (
            <div className="correction-form occupancy-form">
              <p>
                <strong>Manual entry</strong> — empty fields mean “unknown”, not zero.
              </p>
              <div className="occupancy-grid">
                <label>
                  Date
                  <input
                    type="date"
                    className="input"
                    value={form.date}
                    onChange={(e) => setForm({ ...form, date: e.target.value })}
                  />
                </label>
                {FIELDS.map((f) => (
                  <label key={f.key}>
                    {f.label}
                    <input
                      type="number"
                      min="0"
                      step="1"
                      className="input"
                      value={form[f.key]}
                      onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                    />
                  </label>
                ))}
                <label className="occupancy-note">
                  Note
                  <input className="input" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
                </label>
              </div>
              <label className="inline-check">
                <input
                  type="checkbox"
                  checked={form.manualOverride}
                  onChange={(e) => setForm({ ...form, manualOverride: e.target.checked })}
                />
                Keep my values (dashboard sync will not overwrite this day)
              </label>
              <div className="card-actions">
                <button className="btn btn-primary" onClick={saveForm} disabled={saving}>
                  {saving ? "Saving..." : "Save day"}
                </button>
                <button className="link-btn" onClick={() => setForm(null)} disabled={saving}>
                  Cancel
                </button>
              </div>
            </div>
          )}

          {!report ? (
            <p className="loading-state">{loading ? "Loading..." : "No report loaded."}</p>
          ) : (
            <>
              <p className="current-stock-summary">
                {report.label} · occupancy data for {s.daysWithOccupancy}/{s.totalDays} days · occupied apartment-nights{" "}
                {dash(s.occupiedApartmentNights)} · serviced {dash(s.servicedApartments)} · housekeeping tasks{" "}
                {dash(s.housekeepingTasks)} · avg occupancy{" "}
                {s.averageOccupancyRate === null ? "N/A" : `${Math.round(s.averageOccupancyRate * 1000) / 10}%`}
                {s.anomalyDays > 0 && (
                  <span className="anomaly-summary">
                    {" "}
                    · ⚠ {s.anomalyDays} day{s.anomalyDays === 1 ? "" : "s"} with unusual consumption
                  </span>
                )}
                {s.windowAlerts > 0 && (
                  <span className="anomaly-summary">
                    {" "}
                    · ⚠ {s.windowAlerts} weekly / monthly alert{s.windowAlerts === 1 ? "" : "s"}
                  </span>
                )}
                {s.specialAllowances > 0 && (
                  <span className="muted">
                    {" "}
                    · {s.specialAllowances} special allowance{s.specialAllowances === 1 ? "" : "s"}
                  </span>
                )}
              </p>

              {report.comparison && (
                <>
                  <h3 className="occupancy-subtitle">
                    Compared with the previous {report.comparison.kind === "months" ? (report.comparison.months === 1 ? "month" : `${report.comparison.months} months`) : `${report.comparison.days} days`}{" "}
                    <span className="muted">({report.comparison.label})</span>
                  </h3>
                  <div className="pop-cards">
                    {report.comparison.byUnit.length === 0 ? (
                      <p className="field-hint">No stock out in either period.</p>
                    ) : (
                      report.comparison.byUnit.map((t) => (
                        <div key={t.unit} className="pop-card">
                          <div className="pop-unit">Stock out · {t.unit}</div>
                          <div className="pop-values">
                            {t.current}
                            <ChangeBadge change={t.change} />
                          </div>
                          <div className="pop-prev">previous {t.previous}</div>
                        </div>
                      ))
                    )}
                    <div className="pop-card">
                      <div className="pop-unit">Products</div>
                      <div className="pop-values">
                        <span className="pop-badge high" title="More used (including new)">▲ {report.comparison.increased}</span>
                        <span className="pop-badge down" title="Less used">▼ {report.comparison.decreased}</span>
                        <span className="pop-badge same" title="Unchanged">= {report.comparison.unchanged}</span>
                      </div>
                      <div className="pop-prev">increase of {report.comparison.significantIncreasePct}%+ shown in red</div>
                    </div>
                  </div>
                </>
              )}

              <h3 className="occupancy-subtitle">Consumption by product</h3>
              <div className="table-wrapper">
                {report.products.length === 0 ? (
                  <p className="loading-state">No stock out in this period or the previous one.</p>
                ) : (
                  <table className="reports-table">
                    <thead>
                      <tr>
                        <th>Product</th>
                        <th>Unit</th>
                        <th>Total out</th>
                        <th>Previous</th>
                        <th>Change</th>
                        <th>Use vs active rooms</th>
                        {METRICS.map((m) => (
                          <th key={m.key}>{m.label}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {report.products.map((p) => (
                        <tr key={p.productId}>
                          <td data-label="Product">
                            {p.product}
                            {p.archived && <span className="archived-tag">archived</span>}
                            {p.alertRule && (
                              <span
                                className={`basis-tag ${p.alertRule.basis}`}
                                title={
                                  p.alertRule.basis === "none"
                                    ? "No consumption alerts for this product"
                                    : `Alerts ${p.alertRule.basisLabel}${p.alertRule.normalMaxThreshold !== null ? `, normal max ${p.alertRule.normalMaxThreshold} ${p.unit}` : p.alertRule.average !== null ? `, period average ${p.alertRule.average} ${p.unit}` : ""}${p.alertRule.inferred ? " (basis set automatically from the name)" : ""}`
                                }
                              >
                                {p.alertRule.basis === "fixed" && p.alertRule.cadence && p.alertRule.cadence !== "daily"
                                  ? `Fixed ${p.alertRule.cadence}`
                                  : basisInfo(p.alertRule.basis).label}
                                {p.alertRule.normalMaxThreshold !== null ? ` ≤ ${p.alertRule.normalMaxThreshold}` : ""}
                              </span>
                            )}
                            {p.alertRule && p.alertRule.basis !== "none" && p.alertRule.cadence && p.alertRule.cadence !== "daily" && (
                              <span className="cadence-tag" title={cadenceInfo(p.alertRule.cadence).help}>
                                {cadenceInfo(p.alertRule.cadence).label}
                              </span>
                            )}
                            {p.allowances?.count > 0 && (
                              <span className="allowance-note" title={p.allowances.text}>
                                Includes {p.allowances.quantity} {p.unit} approved allowance
                                {p.allowances.count === 1 ? "" : `s (${p.allowances.count})`}:{" "}
                                {p.allowances.items
                                  .slice(0, 2)
                                  .map((a) => `${a.apartment ? `Apt ${a.apartment}: ` : ""}${a.quantity} ${p.unit}${a.note ? ` – ${a.note}` : ""}`)
                                  .join("; ")}
                                {p.allowances.count > 2 ? "; …" : ""}
                              </span>
                            )}
                            {p.unitConflicts > 0 && (
                              <span className="unit-warning">⚠ {p.unitConflicts} movement(s) in another unit</span>
                            )}
                          </td>
                          <td data-label="Unit">{p.unit}</td>
                          <td data-label="Total out">{p.totalOut}</td>
                          <td data-label="Previous">{p.previousOut ?? "–"}</td>
                          <td data-label="Change">
                            <ChangeBadge change={p.change} />
                          </td>
                          <td data-label="Use vs active rooms" className="usage-cell">
                            {p.activeUsage?.text || "–"}
                          </td>
                          {METRICS.map((m) => (
                            <td key={m.key} data-label={m.label}>
                              <MetricCell metric={p[m.key]} unit={p.unit} />
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
              <p className="field-hint">
                “Use vs active rooms” divides by the real active service rooms of each day from the dashboard / Staff
                Board (housekeeping, laundry or water rooms), never by the number of apartments. Averages use only the
                days that have that data.
              </p>

              {report.windowAlerts?.length > 0 && (
                <>
                  <h3 className="occupancy-subtitle">Weekly / monthly alerts</h3>
                  <ul className="window-alerts">
                    {report.windowAlerts.flatMap((w) =>
                      w.reasons.map((r, i) => (
                        <li key={`${w.productId}-${w.window.from}-${i}`} className={r.explainedByAllowance ? "explained" : undefined}>
                          <span className="cadence-tag">{cadenceInfo(w.cadence).label}</span>
                          <strong>{w.window.label}</strong> · {ALERT_TYPE[r.type] || r.type}
                          {r.explainedByAllowance && <span className="allowance-tag">explained by approved allowance</span>}
                          <div>{r.message}</div>
                        </li>
                      )),
                    )}
                  </ul>
                </>
              )}

              <h3 className="occupancy-subtitle">Daily occupancy and service</h3>
              <div className="table-wrapper">
                <table className="reports-table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Occupied / total</th>
                      <th>Check-ins / outs</th>
                      <th>Serviced</th>
                      <th>Housekeeping</th>
                      <th>Laundry</th>
                      <th>Water</th>
                      <th>Source</th>
                      <th>Stock out</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.days.map((d) => {
                      const badge = dayBadge(d);
                      return (
                      <tr
                        key={d.date}
                        className={[d.hasRecord ? "" : "missing-row", d.anomaly?.flagged ? "anomaly-row" : ""].join(" ").trim() || undefined}
                      >
                        <td data-label="Date">
                          <span className="day-date">
                            {gb(d.date)}
                            {badge && (
                              <span className={`day-badge ${badge.kind}`} title={d.noServiceReason || badge.text}>
                                {badge.text}
                              </span>
                            )}
                          </span>
                        </td>
                        <td data-label="Occupied / total">
                          {d.hasRecord ? `${dash(d.occupiedApartments)} / ${dash(d.totalApartments)}` : "No data"}
                        </td>
                        <td data-label="Check-ins / outs">
                          {dash(d.checkIns)} / {dash(d.checkOuts)}
                        </td>
                        <td data-label="Serviced">{dash(d.servicedApartments)}</td>
                        <td data-label="Housekeeping">{dash(d.housekeepingCount)}</td>
                        <td data-label="Laundry">{dash(d.laundryCount)}</td>
                        <td data-label="Water">{dash(d.waterCount)}</td>
                        <td data-label="Source">
                          {!d.hasRecord ? "–" : d.source === "manual" ? "Manual" : "Sync"}
                          {d.manualOverride && <span className="corrected-tag">override</span>}
                        </td>
                        <td data-label="Stock out">
                          {d.stockOutByUnit.length ? d.stockOutByUnit.map((t) => `${t.quantity} ${t.unit}`).join(" · ") : "–"}
                          {d.anomaly?.flagged && (
                            <button
                              type="button"
                              className="anomaly-badge"
                              title={d.anomaly.reasons.map((r) => r.message).join("\n")}
                              onClick={() => setDetailsDay(d)}
                            >
                              {d.anomaly.reasons.every((r) => r.explainedByAllowance) ? "ℹ Allowance" : "⚠ Unusual use"}
                            </button>
                          )}
                        </td>
                        <td data-label="" className="day-actions">
                          <button className="link-btn" onClick={() => setDetailsDay(d)}>
                            Details
                          </button>
                          <button className="link-btn" onClick={() => editDay(d)}>
                            {d.hasRecord ? "Edit" : "Add"}
                          </button>
                          <DashboardLink date={d.date} compact />
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </>
      )}
      {detailsDay && <DayDetailsModal key={detailsDay.date} day={detailsDay} onClose={closeDetails} onEdit={editDay} />}
    </section>
  );
}
