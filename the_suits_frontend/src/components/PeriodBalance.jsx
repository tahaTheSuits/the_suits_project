// Period stock balance for the selected report dates:
//   opening + stock in − stock out + adjustments = closing
// verified against the ledger at the end of the period. When the period
// reaches today, the closing balance is also compared with the stored stock
// (✓ Balanced / ⚠ Mismatch, with the reconciliation breakdown on click).
import { useCallback, useEffect, useRef, useState } from "react";
import { api, downloadFile, getErrorMessage, rangeSlug } from "../api.js";
import { useToast } from "../toast.js";
import LedgerCheck from "./LedgerCheck.jsx";
import PeriodLockControl from "./PeriodLockControl.jsx";

const signed = (n) => (n > 0 ? `+${n}` : String(n));

export default function PeriodBalance({ fromDate, toDate, rangeInvalid, periodLabel, onChanged, refreshKey }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const notify = useToast();
  const loadSeqRef = useRef(0);
  const lastParamsRef = useRef(null); // params of the balance on screen

  const fetchBalance = useCallback(async (params) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const res = await api.get("/api/reports/stock-balance", { params });
      if (seq !== loadSeqRef.current) return;
      setData(res.data);
      lastParamsRef.current = params;
    } catch (err) {
      if (seq === loadSeqRef.current) setError(getErrorMessage(err, "Failed to load the stock balance"));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  const load = async () => {
    if (rangeInvalid) return setError("The From date must be on or before the To date.");
    await fetchBalance({ from: fromDate || undefined, to: toDate || undefined });
  };

  // Stock or product data changed elsewhere: refetch the balance on screen.
  useEffect(() => {
    if (!refreshKey) return undefined;
    const timer = setTimeout(() => {
      if (lastParamsRef.current) fetchBalance(lastParamsRef.current);
    }, 250);
    return () => clearTimeout(timer);
  }, [refreshKey, fetchBalance]);

  // Printable PDF of the balance for the dates currently selected above
  // (GET /api/export/stock-balance/pdf, same data as this table).
  const exportPdf = async () => {
    if (rangeInvalid) return setError("The From date must be on or before the To date.");
    setExporting(true);
    try {
      await downloadFile("/api/export/stock-balance/pdf", `stock-balance-report_${rangeSlug(fromDate, toDate)}.pdf`, {
        from: fromDate || undefined,
        to: toDate || undefined,
      });
      notify(`Stock balance PDF downloaded (${periodLabel}).`, "success");
    } catch (err) {
      console.error(err);
      notify(getErrorMessage(err, "Stock balance PDF export failed"), "error");
    } finally {
      setExporting(false);
    }
  };

  // onChanged reloads the inventory, which bumps refreshKey and refetches.
  const afterReconcile = async () => {
    await onChanged?.();
  };

  return (
    <section className="period-balance">
      <div className="current-stock-header">
        <h2 className="reports-section-title">Stock balance for the period</h2>
        <div className="current-stock-actions">
          <PeriodLockControl />
          <button onClick={load} disabled={loading || rangeInvalid}>
            {loading ? "Checking..." : data ? "Refresh" : "Check balance"}
          </button>
          <button onClick={exportPdf} disabled={exporting || rangeInvalid} title={`Download a printable PDF of the stock balance for ${periodLabel}`}>
            {exporting ? "Exporting..." : "Export PDF"}
          </button>
        </div>
      </div>
      <p className="field-hint">
        Opening balance + stock in − stock out + adjustments = closing, for {periodLabel}. Uses the dates above.
      </p>
      {error && <p className="reports-error">{error}</p>}
      {data && (
        <>
          <p className="current-stock-summary">
            {data.label} · {data.summary.products} products ·{" "}
            <span className="status-pill ok">{data.summary.balanced} balanced</span>{" "}
            {data.summary.mismatched > 0 && <span className="status-pill low">{data.summary.mismatched} mismatched</span>}
            {data.summary.specialAllowances > 0 && (
              <span className="muted">
                {" "}
                · {data.summary.specialAllowances} special allowance{data.summary.specialAllowances === 1 ? "" : "s"} (see notes)
              </span>
            )}
            {!data.comparesStoredStock && <span className="muted"> · period ends before today: checked against the ledger only</span>}
          </p>
          <div className="table-wrapper">
            {data.rows.length === 0 ? (
              <p className="loading-state">No stock and no movements in this period.</p>
            ) : (
              <table className="reports-table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Unit</th>
                    <th>Opening</th>
                    <th>In</th>
                    <th>Out</th>
                    <th>Adjustments</th>
                    <th>Closing</th>
                    <th>Check</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rows.map((r) => (
                    <tr key={r._id} className={r.balanced ? undefined : "mismatch-row"}>
                      <td data-label="Product">
                        {r.product}
                        {!r.isActive && <span className="archived-tag">archived</span>}
                        {r.notesText && (
                          <span className="balance-notes" title={r.notesText}>
                            {r.notesText}
                          </span>
                        )}
                      </td>
                      <td data-label="Unit">{r.unit}</td>
                      <td data-label="Opening" className={r.opening < 0 ? "negative-qty" : undefined}>
                        {r.opening}
                      </td>
                      <td data-label="In">{r.periodIn}</td>
                      <td data-label="Out">{r.periodOut}</td>
                      <td data-label="Adjustments">{r.periodAdjusted ? signed(r.periodAdjusted) : "–"}</td>
                      <td data-label="Closing">{r.closing}</td>
                      <td data-label="Check">
                        {r.reconciliation ? (
                          <LedgerCheck
                            productId={r._id}
                            productName={r.product}
                            reconciliation={r.reconciliation}
                            onChanged={afterReconcile}
                            compact
                          />
                        ) : r.periodVerified ? (
                          <span className="ledger-badge balanced static" title="Opening + movements equals the ledger at the end of the period">
                            ✓ Verified
                          </span>
                        ) : (
                          <span className="ledger-badge mismatch static">⚠ Ledger {r.closingLedger}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </section>
  );
}
