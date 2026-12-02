// Period stock balance per product for date-filtered reports:
//
//   opening  = ledger balance before the period starts
//   closing  = opening + period In − period Out + period adjustments
//
// `closing` is verified against an independent calculation of the ledger up
// to the end of the period. When the period reaches today, the closing
// balance is also compared with the stored stock (Product.quantity), so the
// same Balanced / Mismatch status as the inventory is shown.
//
// notes: context for management, per product, in the period:
//   allowance   stock outs marked as an approved special allowance
//               (apartment + reason), e.g. "Apt 12: 6 – per manager request"
//   adjustment  stock adjustments with their reason
// so a higher use or an adjustment can be read with its explanation.
const Product = require("../models/productModel");
const StockIn = require("../models/stockInModel");
const StockOut = require("../models/stockOutModel");
const Adjustment = require("../models/adjustmentModel");
const { latestCorrectionLookup, EFFECTIVE_QUANTITY, productUnitOf, reconciliationOf, roundQty } = require("./stock");
const { resolveExportRange } = require("./exportHelpers");

const sumIf = (cond, value) => ({ $sum: { $cond: [cond, value, 0] } });

const movementTotals = (Model, movementType, { start, end }) =>
  Model.aggregate([
    { $match: { date: { $lte: end } } },
    latestCorrectionLookup(movementType),
    { $addFields: { qty: EFFECTIVE_QUANTITY } },
    {
      $group: {
        _id: "$product",
        before: sumIf({ $lt: ["$date", start] }, "$qty"),
        period: sumIf({ $gte: ["$date", start] }, "$qty"),
        upToEnd: { $sum: "$qty" },
        periodCount: sumIf({ $gte: ["$date", start] }, 1),
      },
    },
  ]);

const MAX_NOTES_TEXT = 3;

const allowanceNotes = ({ start, end }) =>
  StockOut.aggregate([
    { $match: { specialAllowance: true, date: { $gte: start, $lte: end } } },
    latestCorrectionLookup("out"),
    { $project: { product: 1, date: 1, quantity: EFFECTIVE_QUANTITY, note: 1, allowanceApartment: 1 } },
    { $match: { quantity: { $gt: 0 } } },
    { $sort: { date: 1 } },
  ]);

const adjustmentNotes = ({ start, end }) =>
  Adjustment.aggregate([
    { $match: { kind: "stock_adjustment" } },
    { $addFields: { at: { $ifNull: ["$date", "$createdAt"] } } },
    { $match: { at: { $gte: start, $lte: end } } },
    { $project: { product: 1, at: 1, quantityDelta: 1, reason: 1 } },
    { $sort: { at: 1 } },
  ]);

const signedText = (n) => (n > 0 ? `+${n}` : String(n));

// "Allowance Apt 12: 6 – per manager request; Adjustment +2: recount"
function notesTextOf(notes) {
  if (!notes.length) return "";
  const parts = notes.slice(0, MAX_NOTES_TEXT).map((n) =>
    n.type === "allowance"
      ? `Allowance ${n.apartment ? `Apt ${n.apartment}: ` : ""}${n.quantity}${n.note ? ` – ${n.note}` : ""}`
      : `Adjustment ${signedText(n.quantityDelta)}${n.reason ? `: ${n.reason}` : ""}`,
  );
  if (notes.length > MAX_NOTES_TEXT) parts.push(`+${notes.length - MAX_NOTES_TEXT} more`);
  return parts.join("; ");
}

const adjustmentTotals = ({ start, end }) =>
  Adjustment.aggregate([
    { $match: { kind: "stock_adjustment" } },
    { $addFields: { at: { $ifNull: ["$date", "$createdAt"] } } },
    { $match: { at: { $lte: end } } },
    {
      $group: {
        _id: "$product",
        before: sumIf({ $lt: ["$at", start] }, "$quantityDelta"),
        period: sumIf({ $gte: ["$at", start] }, "$quantityDelta"),
        upToEnd: { $sum: "$quantityDelta" },
        periodCount: sumIf({ $gte: ["$at", start] }, 1),
      },
    },
  ]);

async function buildPeriodBalance(query = {}) {
  const range = resolveExportRange(query);
  const now = new Date();
  const reachesNow = range.end >= now;

  const [ins, outs, adjs, products, allowances, adjustmentReasons] = await Promise.all([
    movementTotals(StockIn, "in", range),
    movementTotals(StockOut, "out", range),
    adjustmentTotals(range),
    Product.find().lean(),
    allowanceNotes(range),
    adjustmentNotes(range),
  ]);
  const notesByProduct = new Map();
  const addNote = (productId, note) => {
    const key = String(productId);
    notesByProduct.set(key, [...(notesByProduct.get(key) || []), note]);
  };
  allowances.forEach((a) =>
    addNote(a.product, { type: "allowance", date: a.date, quantity: roundQty(a.quantity), apartment: a.allowanceApartment || "", note: a.note || "" }),
  );
  adjustmentReasons.forEach((a) =>
    addNote(a.product, { type: "adjustment", date: a.at, quantityDelta: roundQty(a.quantityDelta), reason: a.reason || "" }),
  );
  notesByProduct.forEach((list) => list.sort((x, y) => new Date(x.date) - new Date(y.date)));
  const index = (rows) => new Map(rows.map((r) => [String(r._id), r]));
  const [inMap, outMap, adjMap] = [index(ins), index(outs), index(adjs)];
  const zero = { before: 0, period: 0, upToEnd: 0, periodCount: 0 };

  const rows = products
    .map((product) => {
      const id = String(product._id);
      const i = inMap.get(id) || zero;
      const o = outMap.get(id) || zero;
      const a = adjMap.get(id) || zero;
      const opening = roundQty(i.before - o.before + a.before);
      const periodIn = roundQty(i.period);
      const periodOut = roundQty(o.period);
      const periodAdjusted = roundQty(a.period);
      const closing = roundQty(opening + periodIn - periodOut + periodAdjusted);
      const closingLedger = roundQty(i.upToEnd - o.upToEnd + a.upToEnd);
      const activity = i.periodCount + o.periodCount + a.periodCount;
      const current = reachesNow ? reconciliationOf(product, closing) : null;
      const notes = notesByProduct.get(id) || [];
      return {
        _id: product._id,
        product: product.name,
        unit: productUnitOf(product),
        isActive: product.isActive !== false,
        opening,
        periodIn,
        periodOut,
        periodAdjusted,
        closing,
        movements: activity,
        // opening + period movements must equal the ledger at the end.
        periodVerified: closing === closingLedger,
        closingLedger,
        // Only when the period reaches today: closing vs stored stock.
        reconciliation: current,
        balanced: closing === closingLedger && (!current || current.balanced),
        notes,
        notesText: notesTextOf(notes),
      };
    })
    // Products with activity in the period, a balance, or a mismatch.
    .filter((r) => r.movements > 0 || r.opening !== 0 || r.closing !== 0 || (r.reconciliation && !r.reconciliation.balanced))
    .sort((a, b) => a.product.localeCompare(b.product, "en", { sensitivity: "base" }));

  return {
    from: range.allDates ? null : range.start,
    to: range.allDates ? null : range.end,
    label: range.label,
    slug: range.slug,
    comparesStoredStock: reachesNow,
    summary: {
      products: rows.length,
      balanced: rows.filter((r) => r.balanced).length,
      mismatched: rows.filter((r) => !r.balanced).length,
      withNotes: rows.filter((r) => r.notes.length > 0).length,
      specialAllowances: rows.reduce((n, r) => n + r.notes.filter((x) => x.type === "allowance").length, 0),
    },
    rows,
  };
}

module.exports = { buildPeriodBalance };
