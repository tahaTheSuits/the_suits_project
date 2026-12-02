// Occupancy-based consumption report.
//
// Stock out per product and business day uses the corrected (effective)
// quantities from Phase 2, always in the product's own unit; quantities of
// different products/units are never added together.
//
// Ratios use only the days that have the relevant data ("matched days"), so a
// day without occupancy records never inflates or deflates the average:
//
//   per occupied apartment = Σ stock out on days with occupiedApartments
//                            ÷ Σ occupiedApartments on those days
//   per serviced apartment = Σ stock out on days with servicedApartments
//                            ÷ Σ servicedApartments on those days
//   per housekeeping task  = Σ stock out on days with housekeepingCount
//                            ÷ Σ housekeepingCount on those days
//
// No matching days -> value null ("No … data"). Matching days whose
// denominator sums to 0 -> value null ("No occupied apartments" etc.).
// Never NaN, Infinity or an invented 0.
const Product = require("../models/productModel");
const StockOut = require("../models/stockOutModel");
const Occupancy = require("../models/occupancyModel");
const { DEFAULT_UNIT, normalizeUnit } = require("./units");
const { latestCorrectionLookup, EFFECTIVE_QUANTITY, IS_CORRECTED, productUnitOf } = require("./stock");
const { businessTimeZone, paddedUtcWindow, resolveDayRange } = require("./businessDay");
const { normalizeMeta } = require("./occupancyMeta");
const { consumptionRuleOf, BASIS_LABELS, CADENCE_LABELS } = require("./consumptionRule");
const {
  previousPeriodOf,
  changeOf,
  stockOutByProduct,
  periodLabel,
  SIGNIFICANT_INCREASE_PCT,
} = require("./periodComparison");

const OCCUPANCY_FIELDS = [
  "totalApartments",
  "occupiedApartments",
  "vacantApartments",
  "checkIns",
  "checkOuts",
  "servicedApartments",
  "housekeepingCount",
  "laundryCount",
  "waterCount",
];

const METRICS = [
  {
    key: "perOccupiedApartment",
    field: "occupiedApartments",
    label: "per occupied apartment",
    noData: "No occupancy data",
    zero: "No occupied apartments",
  },
  {
    key: "perServicedApartment",
    field: "servicedApartments",
    label: "per serviced apartment",
    noData: "No service data",
    zero: "No serviced apartments",
  },
  {
    key: "perHousekeepingTask",
    field: "housekeepingCount",
    label: "per housekeeping task",
    noData: "No housekeeping data",
    zero: "No housekeeping tasks",
  },
];

const FORMULAS = {
  perOccupiedApartment:
    "Σ stock out on days with occupancy data ÷ Σ occupied apartments on those days",
  perServicedApartment:
    "Σ stock out on days with service data ÷ Σ serviced apartments on those days",
  perHousekeepingTask:
    "Σ stock out on days with housekeeping data ÷ Σ housekeeping tasks on those days",
};

// Consumption alerts, per product (never mixing units), using the product's
// consumption rule (utils/consumptionRule.js):
//
//   basis         daily quantity is divided by
//   housekeeping  housekeeping rooms (housekeepingCount, else servicedApartments)
//   laundry       laundry services (laundryCount)
//   water         water-service apartments (waterCount)
//   fixed         nothing: the daily total itself is compared
//   none          never evaluated
//
//   active day      has an occupancy record and is not a Sunday or holiday
//                   (housekeeping basis: and not a day without scheduled
//                   cleaning)
//   period average  Σ quantity on active days ÷ Σ service count on those
//                   days (fixed: ÷ number of active days)
//
// A product's use on a day is flagged when:
//   non_service_day  stock out on a Sunday / holiday (housekeeping basis:
//                    also on a day without scheduled cleaning)
//   zero_service     stock out while the basis service count is 0
//   threshold        normalMaxThreshold is set and the rate (fixed: the
//                    daily quantity) exceeds it. A set threshold is the
//                    product's own limit and replaces the average rule.
//   spike            no threshold set, daily quantity > MIN_SPIKE_QUANTITY
//                    and the rate exceeds ANOMALY_FACTOR × the period average
//   rooms_dropped   no threshold set, the day's active service rooms fell to
//                    ROOM_DROP_FACTOR × the period's average active rooms or
//                    fewer while the quantity stayed at least
//                    HIGH_USE_FACTOR × the average quantity per active day
//                    (e.g. water rooms 27 -> 15 but bottles still ~26)
// Days without an occupancy record, or whose service count is unknown, are
// never flagged (except fixed-basis products, which need no count).
//
// Active service rooms are the real daily counts from the dashboard / Staff
// Board (housekeepingCount, laundryCount, waterCount). The number of
// apartments in the building is never used as a denominator.
//
// Cadence (consumptionCadence): daily products are judged per day (above).
// Weekly products are judged per 7-day window from the start of the period,
// monthly products per calendar month; their day-level use is not flagged
// (batch pulls are normal). A window's rate = Σ quantity ÷ Σ active service
// rooms on its days (room-days); fixed: the window's total quantity.
//
// Special allowances (stock outs marked specialAllowance, with a reason in
// the note) are listed on every alert they are part of. When the alert would
// not fire without them, it is marked explainedByAllowance.
const ANOMALY_FACTOR = 1.5;
const MIN_SPIKE_QUANTITY = 2;
const ROOM_DROP_FACTOR = 0.7;
const HIGH_USE_FACTOR = 0.85;
// A weekly / monthly window needs service data on at least this share of
// its days to be judged.
const MIN_WINDOW_COVERAGE = 0.5;

const SERVICE_COUNT = {
  housekeeping: (r) => (known(r.housekeepingCount) ? r.housekeepingCount : known(r.servicedApartments) ? r.servicedApartments : null),
  laundry: (r) => (known(r.laundryCount) ? r.laundryCount : null),
  water: (r) => (known(r.waterCount) ? r.waterCount : null),
};

// Two numbers side by side with enough decimals to tell them apart:
// (1.1, 0.9) -> ["1.10", "0.90"], (0.9004, 0.9) -> ["0.9004", "0.9000"].
function formatPair(a, b) {
  for (let digits = 2; digits <= 4; digits += 1) {
    const pair = [a.toFixed(digits), b.toFixed(digits)];
    if (pair[0] !== pair[1] || digits === 4) return pair;
  }
  return [String(a), String(b)];
}

// "10 pcs for 5 water apartments · 2.00 per water apartment"
function usageText(quantity, unit, count, labels) {
  if (!labels.count) return `${quantity} ${unit}`;
  if (!count) return `${quantity} ${unit} for 0 ${labels.count}`;
  return `${round(quantity)} ${unit} for ${count} ${labels.count} · ${(quantity / count).toFixed(2)} ${labels.rate}`;
}

// "6 pcs approved special allowance (Apt 12: per manager request)"
function allowanceText(allowances, unit) {
  if (!allowances?.length) return "";
  const qty = round(allowances.reduce((s, a) => s + a.quantity, 0));
  const detail = allowances
    .slice(0, 3)
    .map((a) => `${a.apartment ? `Apt ${a.apartment}: ` : ""}${a.quantity} ${unit}${a.note ? ` – ${a.note}` : ""}`)
    .join("; ");
  const more = allowances.length > 3 ? `; +${allowances.length - 3} more` : "";
  return `${qty} ${unit} approved special allowance (${detail}${more})`;
}

const isNonServiceDay = (record, basis) =>
  record.isSunday === true || record.isHoliday === true || (basis === "housekeeping" && record.noScheduledCleaning === true);

const isActiveDay = (record, basis) => Boolean(record) && !isNonServiceDay(record, basis);

const nonServiceLabel = (meta) =>
  meta.isHoliday
    ? `holiday${meta.holidayName ? ` (${meta.holidayName})` : ""}`
    : meta.isSunday
      ? "Sunday"
      : "day without scheduled cleaning";

const round = (n, digits = 3) => {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
};

const known = (v) => typeof v === "number" && Number.isFinite(v);

function computeMetric(metric, dayQty, occupancyByDay, totalDays) {
  const matchedDays = [];
  let denominator = 0;
  occupancyByDay.forEach((record, day) => {
    if (known(record[metric.field])) {
      matchedDays.push(day);
      denominator += record[metric.field];
    }
  });
  const numerator = matchedDays.reduce((sum, day) => sum + (dayQty.get(day) || 0), 0);
  const base = {
    numerator: round(numerator),
    denominator,
    daysWithData: matchedDays.length,
    totalDays,
  };
  if (matchedDays.length === 0) return { ...base, value: null, status: "no_data", note: metric.noData };
  if (denominator === 0) return { ...base, value: null, status: "zero", note: metric.zero };
  return {
    ...base,
    value: round(numerator / denominator, 4),
    status: matchedDays.length < totalDays ? "partial" : "ok",
    note: matchedDays.length < totalDays ? `Based on ${matchedDays.length} of ${totalDays} days` : "",
  };
}

const sumKnown = (records, field) => {
  const values = records.map((r) => r[field]).filter(known);
  return values.length ? values.reduce((a, b) => a + b, 0) : null;
};

async function buildOccupancyConsumptionReport(query = {}) {
  const range = resolveDayRange(query, { defaultDays: 7, maxDays: 366 });
  const timeZone = businessTimeZone();
  const window = paddedUtcWindow(range.from, range.to);

  const previous = previousPeriodOf(range.from, range.to);

  const [rows, occupancyRecords, previousOut, allowanceRows] = await Promise.all([
    StockOut.aggregate([
      { $match: { date: { $gte: window.start, $lt: window.end } } },
      { $addFields: { businessDay: { $dateToString: { format: "%Y-%m-%d", date: "$date", timezone: timeZone } } } },
      { $match: { businessDay: { $gte: range.from, $lte: range.to } } },
      latestCorrectionLookup("out"),
      {
        $group: {
          _id: { product: "$product", day: "$businessDay", unit: "$unit", corrected: IS_CORRECTED },
          quantity: { $sum: EFFECTIVE_QUANTITY },
          movements: { $sum: { $cond: [{ $gt: [EFFECTIVE_QUANTITY, 0] }, 1, 0] } },
        },
      },
    ]),
    Occupancy.find({ date: { $gte: range.from, $lte: range.to } }).sort({ date: 1 }).lean(),
    stockOutByProduct(previous, timeZone),
    // Special allowances (approved exceptions) with their reasons.
    StockOut.aggregate([
      { $match: { specialAllowance: true, date: { $gte: window.start, $lt: window.end } } },
      { $addFields: { businessDay: { $dateToString: { format: "%Y-%m-%d", date: "$date", timezone: timeZone } } } },
      { $match: { businessDay: { $gte: range.from, $lte: range.to } } },
      latestCorrectionLookup("out"),
      { $project: { product: 1, businessDay: 1, quantity: EFFECTIVE_QUANTITY, note: 1, allowanceApartment: 1 } },
      { $match: { quantity: { $gt: 0 } } },
      { $sort: { businessDay: 1 } },
    ]),
  ]);

  // Products used in either period (previous-only products show a drop to 0).
  const productIds = [...new Set([...rows.map((r) => String(r._id.product)), ...previousOut.keys()])];
  const products = await Product.find({ _id: { $in: productIds } }).lean();
  const productById = new Map(products.map((p) => [String(p._id), p]));
  const occupancyByDay = new Map(occupancyRecords.map((r) => [r.date, r]));
  const totalDays = range.days.length;

  // Per product: quantity per day + unit-conflict count.
  const perProduct = new Map();
  rows.forEach((row) => {
    const id = String(row._id.product);
    const product = productById.get(id);
    const unit = product ? productUnitOf(product) : normalizeUnit(row._id.unit) || DEFAULT_UNIT;
    const entry = perProduct.get(id) || { product, unit, dayQty: new Map(), allowances: new Map(), movements: 0, unitConflicts: 0 };
    entry.dayQty.set(row._id.day, (entry.dayQty.get(row._id.day) || 0) + row.quantity);
    entry.movements += row.movements;
    const movementUnit = normalizeUnit(row._id.unit) || DEFAULT_UNIT;
    if (!row._id.corrected && movementUnit !== unit) entry.unitConflicts += row.movements;
    perProduct.set(id, entry);
  });

  allowanceRows.forEach((a) => {
    const entry = perProduct.get(String(a.product));
    if (!entry) return;
    const list = entry.allowances.get(a.businessDay) || [];
    list.push({ date: a.businessDay, quantity: round(a.quantity), apartment: a.allowanceApartment || "", note: a.note || "" });
    entry.allowances.set(a.businessDay, list);
  });

  // Alert rule and period average on that rule's basis.
  perProduct.forEach((entry) => {
    const rule = consumptionRuleOf(entry.product || {});
    let qty = 0;
    let count = 0;
    let days = 0;
    if (rule.basis !== "none") {
      occupancyByDay.forEach((record, day) => {
        if (!isActiveDay(record, rule.basis)) return;
        if (rule.basis === "fixed") {
          qty += entry.dayQty.get(day) || 0;
          count += 1;
          days += 1;
          return;
        }
        const c = SERVICE_COUNT[rule.basis](record);
        if (c === null || c <= 0) return;
        qty += entry.dayQty.get(day) || 0;
        count += c;
        days += 1;
      });
    }
    entry.rule = {
      ...rule,
      basisLabel: BASIS_LABELS[rule.basis].rate,
      cadenceLabel: CADENCE_LABELS[rule.cadence].label,
      average: count > 0 ? round(qty / count, 4) : null,
      averageDays: days,
      // Average active service rooms and quantity per active day (rooms_dropped).
      averageActiveRooms: rule.basis !== "fixed" && days > 0 ? round(count / days, 2) : null,
      averagePerActiveDay: days > 0 ? round(qty / days, 4) : null,
    };
    entry.activeUsage = activeUsageOf(entry, rule, qty, count, days);
  });

  const productRows = [...perProduct.entries()].map(([id, entry]) => {
    const totalOut = [...entry.dayQty.values()].reduce((a, b) => a + b, 0);
    const metrics = Object.fromEntries(
      METRICS.map((m) => [m.key, computeMetric(m, entry.dayQty, occupancyByDay, totalDays)]),
    );
    const outWithoutOccupancy = [...entry.dayQty.entries()]
      .filter(([day]) => !known(occupancyByDay.get(day)?.occupiedApartments))
      .reduce((sum, [, qty]) => sum + qty, 0);
    return {
      productId: id,
      product: entry.product?.name || "Unknown product",
      archived: entry.product?.isActive === false,
      barcode: entry.product?.barcode || null,
      unit: entry.unit,
      totalOut: round(totalOut),
      movements: entry.movements,
      daysWithStockOut: [...entry.dayQty.values()].filter((q) => q > 0).length,
      outWithoutOccupancy: round(outWithoutOccupancy),
      unitConflicts: entry.unitConflicts,
      alertRule: entry.rule,
      activeUsage: entry.activeUsage,
      allowances: allowanceSummary(entry),
      windows: entry.rule.cadence === "daily" ? [] : evaluateWindows(entry, range, occupancyByDay).map(({ reasons, ...w }) => ({ ...w, flagged: reasons.length > 0 })),
      previousOut: previousOut.get(id) || 0,
      change: changeOf(totalOut, previousOut.get(id) || 0),
      ...metrics,
    };
  });
  const productsWithStockOut = productRows.length;

  // Used only in the previous period: listed with 0 this period.
  previousOut.forEach((qty, id) => {
    if (perProduct.has(id) || qty <= 0) return;
    const product = productById.get(id);
    const rule = consumptionRuleOf(product || {});
    productRows.push({
      productId: id,
      product: product?.name || "Unknown product",
      archived: product?.isActive === false,
      barcode: product?.barcode || null,
      unit: product ? productUnitOf(product) : DEFAULT_UNIT,
      totalOut: 0,
      movements: 0,
      daysWithStockOut: 0,
      outWithoutOccupancy: 0,
      unitConflicts: 0,
      alertRule: { ...rule, basisLabel: BASIS_LABELS[rule.basis].rate, cadenceLabel: CADENCE_LABELS[rule.cadence].label, average: null, averageDays: 0, averageActiveRooms: null, averagePerActiveDay: null },
      activeUsage: null,
      allowances: { count: 0, quantity: 0, items: [], text: "" },
      windows: [],
      previousOut: qty,
      change: changeOf(0, qty),
      previousOnly: true,
      ...Object.fromEntries(METRICS.map((m) => [m.key, computeMetric(m, new Map(), occupancyByDay, totalDays)])),
    });
  });
  productRows.sort((a, b) => a.product.localeCompare(b.product, "en", { sensitivity: "base" }));

  // Period-over-period totals per unit (units are never added together).
  const unitTotals = new Map();
  productRows.forEach((r) => {
    const t = unitTotals.get(r.unit) || { unit: r.unit, current: 0, previous: 0 };
    t.current = round(t.current + r.totalOut);
    t.previous = round(t.previous + r.previousOut);
    unitTotals.set(r.unit, t);
  });
  const comparison = {
    from: previous.from,
    to: previous.to,
    label: periodLabel(previous),
    kind: previous.kind,
    days: previous.days,
    months: previous.months || null,
    significantIncreasePct: SIGNIFICANT_INCREASE_PCT,
    byUnit: [...unitTotals.values()].map((t) => ({ ...t, change: changeOf(t.current, t.previous) })),
    increased: productRows.filter((r) => ["up", "high", "new"].includes(r.change.trend)).length,
    decreased: productRows.filter((r) => r.change.trend === "down").length,
    unchanged: productRows.filter((r) => r.change.trend === "same").length,
  };

  // Per day: occupancy record (or nulls) + stock out totals by unit.
  const dayOut = new Map();
  perProduct.forEach((entry) => {
    entry.dayQty.forEach((qty, day) => {
      const byUnit = dayOut.get(day) || new Map();
      byUnit.set(entry.unit, (byUnit.get(entry.unit) || 0) + qty);
      dayOut.set(day, byUnit);
    });
  });
  const days = range.days.map((day) => {
    const record = occupancyByDay.get(day);
    const fields = Object.fromEntries(OCCUPANCY_FIELDS.map((f) => [f, record && known(record[f]) ? record[f] : null]));
    return {
      date: day,
      ...fields,
      // isSunday, isHoliday, holidayName, noScheduledCleaning, noServiceReason,
      // pausedServiceApartments, breakdown (defaults for older records).
      ...normalizeMeta(record),
      hasRecord: Boolean(record),
      hasOccupancy: known(fields.occupiedApartments),
      hasService: known(fields.servicedApartments) || known(fields.housekeepingCount),
      source: record?.source || null,
      manualOverride: Boolean(record?.manualOverride),
      note: record?.note || "",
      stockOutByUnit: [...(dayOut.get(day) || new Map()).entries()].map(([unit, quantity]) => ({
        unit,
        quantity: round(quantity),
      })),
      anomaly: detectAnomalies(day, record, perProduct),
    };
  });

  // Weekly / monthly products: alerts per window.
  const windowAlerts = [];
  perProduct.forEach((entry, id) => {
    if (entry.rule.cadence === "daily" || entry.rule.basis === "none") return;
    evaluateWindows(entry, range, occupancyByDay).forEach((w) => {
      if (!w.reasons.length) return;
      windowAlerts.push({
        productId: id,
        product: entry.product?.name || "Unknown product",
        unit: entry.unit,
        cadence: entry.rule.cadence,
        window: { from: w.from, to: w.to, label: w.label, days: w.days, partial: w.partial },
        reasons: w.reasons,
      });
    });
  });
  windowAlerts.sort((a, b) => a.window.from.localeCompare(b.window.from) || a.product.localeCompare(b.product, "en", { sensitivity: "base" }));

  const recordsInRange = occupancyRecords;
  const occupancyRateDays = recordsInRange.filter((r) => known(r.totalApartments) && known(r.occupiedApartments));
  const totalForRate = occupancyRateDays.reduce((s, r) => s + r.totalApartments, 0);
  const occupiedForRate = occupancyRateDays.reduce((s, r) => s + r.occupiedApartments, 0);

  const summary = {
    totalDays,
    daysWithRecord: recordsInRange.length,
    daysWithOccupancy: days.filter((d) => d.hasOccupancy).length,
    daysWithServicedApartments: days.filter((d) => d.servicedApartments !== null).length,
    daysWithHousekeeping: days.filter((d) => d.housekeepingCount !== null).length,
    occupiedApartmentNights: sumKnown(recordsInRange, "occupiedApartments"),
    servicedApartments: sumKnown(recordsInRange, "servicedApartments"),
    housekeepingTasks: sumKnown(recordsInRange, "housekeepingCount"),
    laundry: sumKnown(recordsInRange, "laundryCount"),
    water: sumKnown(recordsInRange, "waterCount"),
    checkIns: sumKnown(recordsInRange, "checkIns"),
    checkOuts: sumKnown(recordsInRange, "checkOuts"),
    averageOccupancyRate: totalForRate > 0 ? round(occupiedForRate / totalForRate, 4) : null,
    productsWithStockOut,
    daysSunday: days.filter((d) => d.isSunday).length,
    daysHoliday: days.filter((d) => d.isHoliday).length,
    daysNoScheduledCleaning: days.filter((d) => d.noScheduledCleaning).length,
    anomalyDays: days.filter((d) => d.anomaly.flagged).length,
    windowAlerts: windowAlerts.length,
    specialAllowances: allowanceRows.length,
    anomalyFactor: ANOMALY_FACTOR,
    anomalyMinQuantity: MIN_SPIKE_QUANTITY,
  };

  return {
    from: range.from,
    to: range.to,
    label: range.label,
    slug: range.slug,
    timeZone,
    generatedAt: new Date(),
    formulas: FORMULAS,
    summary,
    comparison,
    products: productRows,
    days,
    windowAlerts,
  };
}

// Period usage against real active service rooms, in manager terms.
function activeUsageOf(entry, rule, qty, count, days) {
  if (rule.basis === "none") return null;
  const labels = BASIS_LABELS[rule.basis];
  if (rule.basis === "fixed") {
    if (!days) return { quantity: 0, activeDays: 0, text: "No active days with data" };
    // Weekly / monthly products are read per week / month.
    const span = rule.cadence === "weekly" ? { days: 7, label: "per week" } : rule.cadence === "monthly" ? { days: 365 / 12, label: "per month" } : { days: 1, label: "per day" };
    return {
      quantity: round(qty),
      activeDays: days,
      perDay: round(qty / days, 4),
      perSpan: round((qty / days) * span.days, 4),
      text: `${round(qty)} ${entry.unit} over ${days} active day${days === 1 ? "" : "s"} · ${((qty / days) * span.days).toFixed(2)} ${entry.unit} ${span.label}`,
    };
  }
  if (!count) return { quantity: round(qty), roomDays: 0, activeDays: days, text: `No ${labels.count} recorded` };
  return {
    quantity: round(qty),
    roomDays: count,
    activeDays: days,
    averageActiveRooms: round(count / days, 2),
    rate: round(qty / count, 4),
    text: `${round(qty)} ${entry.unit} for ${count} ${labels.count.replace(/s$/, "")}-days (avg ${(count / days).toFixed(1)} ${labels.count} a day over ${days} days) · ${(qty / count).toFixed(2)} ${labels.rate}`,
  };
}

function allowanceSummary(entry) {
  const items = [...entry.allowances.values()].flat();
  return {
    count: items.length,
    quantity: round(items.reduce((s, a) => s + a.quantity, 0)),
    items,
    text: allowanceText(items, entry.unit),
  };
}

// 7-day windows from the period start, or calendar months.
function windowsOf(range, cadence) {
  const out = [];
  if (cadence === "weekly") {
    for (let i = 0; i < range.days.length; i += 7) {
      const days = range.days.slice(i, i + 7);
      out.push({ from: days[0], to: days[days.length - 1], days, partial: days.length < 7 });
    }
  } else {
    const byMonth = new Map();
    range.days.forEach((d) => {
      const key = d.slice(0, 7);
      byMonth.set(key, [...(byMonth.get(key) || []), d]);
    });
    byMonth.forEach((days, key) => {
      const [y, m] = key.split("-").map(Number);
      const monthDays = new Date(Date.UTC(y, m, 0)).getUTCDate();
      out.push({ from: days[0], to: days[days.length - 1], days, partial: days.length < monthDays, month: key });
    });
  }
  return out.map((w) => ({
    ...w,
    label: w.month
      ? `${new Date(`${w.month}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" })}${w.partial ? " (part)" : ""}`
      : `${w.from.split("-").reverse().join("/")} – ${w.to.split("-").reverse().join("/")}${w.partial ? " (part week)" : ""}`,
  }));
}

// Totals per window + alerts for weekly / monthly products.
function evaluateWindows(entry, range, occupancyByDay) {
  const rule = entry.rule;
  if (rule.basis === "none") return [];
  const labels = BASIS_LABELS[rule.basis];
  const cadence = CADENCE_LABELS[rule.cadence];
  const windows = windowsOf(range, rule.cadence).map((w) => {
    const quantity = round(w.days.reduce((s, d) => s + (entry.dayQty.get(d) || 0), 0));
    const allowances = w.days.flatMap((d) => entry.allowances.get(d) || []);
    let roomDays = 0;
    let daysWithData = 0;
    w.days.forEach((d) => {
      const record = occupancyByDay.get(d);
      if (!record || !isActiveDay(record, rule.basis)) return;
      if (rule.basis === "fixed") {
        daysWithData += 1;
        return;
      }
      const c = SERVICE_COUNT[rule.basis](record);
      if (c === null) return;
      roomDays += c;
      daysWithData += 1;
    });
    return { ...w, quantity, allowances, roomDays, daysWithData, dayCount: w.days.length };
  });

  // Period reference for the average-based rules.
  const totalQty = windows.reduce((s, w) => s + w.quantity, 0);
  const totalRoomDays = windows.reduce((s, w) => s + w.roomDays, 0);
  const totalDataDays = windows.reduce((s, w) => s + w.daysWithData, 0);
  const totalDays = windows.reduce((s, w) => s + w.dayCount, 0);
  const avgRate = rule.basis === "fixed" ? null : totalRoomDays > 0 ? totalQty / totalRoomDays : null;
  const avgPerDay = totalDays > 0 ? totalQty / totalDays : null;
  const avgActiveRooms = rule.basis !== "fixed" && totalDataDays > 0 ? totalRoomDays / totalDataDays : null;
  const comparable = windows.length >= 2;

  return windows.map((w) => {
    const reasons = [];
    const enough = w.daysWithData >= Math.ceil(w.dayCount * MIN_WINDOW_COVERAGE);
    const activeRooms = w.daysWithData ? w.roomDays / w.daysWithData : null;
    const allowanceQty = w.allowances.reduce((s, a) => s + a.quantity, 0);
    const base = {
      product: entry.product?.name || "Unknown product",
      unit: entry.unit,
      basis: rule.basis,
      basisLabel: labels.rate,
      cadence: rule.cadence,
      quantity: w.quantity,
      threshold: rule.normalMaxThreshold,
      allowances: w.allowances,
      allowanceQuantity: round(allowanceQty),
    };
    const withAllowance = (reason, stillFlaggedWithout) => {
      if (!w.allowances.length) return reason;
      const text = allowanceText(w.allowances, entry.unit);
      const explained = !stillFlaggedWithout;
      return {
        ...reason,
        explainedByAllowance: explained,
        message: `${reason.message} Includes ${text}.${explained ? " Without it the use is within normal." : ""}`,
      };
    };
    const usage = rule.basis === "fixed" ? `${w.quantity} ${entry.unit} in the ${cadence.window}` : usageText(w.quantity, entry.unit, w.roomDays, { ...labels, count: `${labels.count.replace(/s$/, "")}-days` });
    const summary = { usageText: usage, roomDays: w.roomDays, averageActiveRooms: activeRooms === null ? null : round(activeRooms, 2), daysWithData: w.daysWithData };

    if (w.quantity > 0 && enough) {
      if (rule.basis === "fixed") {
        if (rule.normalMaxThreshold !== null) {
          if (w.quantity > rule.normalMaxThreshold) {
            reasons.push(withAllowance({
              ...base, ...summary, type: "threshold", rate: w.quantity,
              comparison: `${w.quantity} vs max ${rule.normalMaxThreshold} ${entry.unit} ${cadence.fixedRate}`,
              message: `${base.product}: ${w.quantity} ${entry.unit} in ${w.label}, above the cap (${w.quantity} vs max ${rule.normalMaxThreshold} ${entry.unit} ${cadence.fixedRate}).`,
            }, w.quantity - allowanceQty > rule.normalMaxThreshold));
          }
        } else if (comparable && avgPerDay && w.quantity > MIN_SPIKE_QUANTITY) {
          const expected = avgPerDay * w.dayCount;
          if (w.quantity > expected * ANOMALY_FACTOR) {
            const ratio = round(w.quantity / expected, 2);
            reasons.push(withAllowance({
              ...base, ...summary, type: "spike", rate: w.quantity, ratio,
              comparison: `${w.quantity} vs usual ${expected.toFixed(1)} ${entry.unit} for ${w.dayCount} days (${ratio}×)`,
              message: `${base.product}: ${w.quantity} ${entry.unit} in ${w.label} is ${ratio}× the period's usual ${cadence.window} (${expected.toFixed(1)} ${entry.unit}).`,
            }, w.quantity - allowanceQty > expected * ANOMALY_FACTOR));
          }
        }
      } else if (w.roomDays === 0) {
        reasons.push(withAllowance({
          ...base, ...summary, type: "zero_service", count: 0, countLabel: labels.count,
          message: `${base.product}: ${w.quantity} ${entry.unit} taken out in ${w.label} while there were 0 ${labels.count}.`,
        }, true));
      } else {
        const rate = w.quantity / w.roomDays;
        const rateWithout = (w.quantity - allowanceQty) / w.roomDays;
        if (rule.normalMaxThreshold !== null) {
          if (rate > rule.normalMaxThreshold) {
            const [r, cap] = formatPair(rate, rule.normalMaxThreshold);
            reasons.push(withAllowance({
              ...base, ...summary, type: "threshold", rate: round(rate, 4), ratio: round(rate / rule.normalMaxThreshold, 2),
              comparison: `${r} vs max ${cap} ${labels.rate}`,
              message: `${base.product}: ${usage} in ${w.label} (${r} vs max ${cap} ${labels.rate}).`,
            }, rateWithout > rule.normalMaxThreshold));
          }
        } else if (comparable && avgRate && w.quantity > MIN_SPIKE_QUANTITY && rate > avgRate * ANOMALY_FACTOR) {
          const ratio = round(rate / avgRate, 2);
          const [r, avg] = formatPair(rate, avgRate);
          reasons.push(withAllowance({
            ...base, ...summary, type: "spike", rate: round(rate, 4), ratio,
            comparison: `${r} vs average ${avg} ${labels.rate} (${ratio}×)`,
            message: `${base.product}: ${usage} in ${w.label} (${r} vs average ${avg} ${labels.rate}, ${ratio}×).`,
          }, rateWithout > avgRate * ANOMALY_FACTOR));
        } else if (
          comparable && avgActiveRooms && avgPerDay && activeRooms !== null &&
          activeRooms <= avgActiveRooms * ROOM_DROP_FACTOR &&
          w.quantity / w.dayCount >= avgPerDay * HIGH_USE_FACTOR && w.quantity > MIN_SPIKE_QUANTITY
        ) {
          reasons.push(withAllowance({
            ...base, ...summary, type: "rooms_dropped",
            comparison: `${activeRooms.toFixed(1)} vs average ${avgActiveRooms.toFixed(1)} ${labels.count} a day`,
            message: `${base.product}: active ${labels.count} dropped to ${activeRooms.toFixed(1)} a day in ${w.label} (period average ${avgActiveRooms.toFixed(1)}) but use stayed high: ${usage}.`,
          }, (w.quantity - allowanceQty) / w.dayCount >= avgPerDay * HIGH_USE_FACTOR));
        }
      }
    }
    return {
      from: w.from,
      to: w.to,
      label: w.label,
      days: w.dayCount,
      partial: w.partial,
      quantity: w.quantity,
      ...summary,
      rate: rule.basis === "fixed" ? null : w.roomDays ? round(w.quantity / w.roomDays, 4) : null,
      enoughData: enough,
      allowanceQuantity: round(allowanceQty),
      reasons,
    };
  });
}

// Reasons a day's stock out looks unusual (see the rules above).
function detectAnomalies(day, record, perProduct) {
  const reasons = [];
  if (!record) return { flagged: false, reasons };
  const meta = normalizeMeta(record);

  // Weekly / monthly products are judged per window, not per day.
  const used = [...perProduct.values()]
    .map((entry) => ({
      product: entry.product?.name || "Unknown product",
      unit: entry.unit,
      rule: entry.rule,
      quantity: round(entry.dayQty.get(day) || 0),
      allowances: entry.allowances.get(day) || [],
    }))
    .filter((u) => u.quantity > 0 && u.rule.basis !== "none" && u.rule.cadence === "daily")
    .sort((a, b) => a.product.localeCompare(b.product, "en", { sensitivity: "base" }));

  used.forEach(({ product, unit, rule, quantity, allowances }) => {
    const labels = BASIS_LABELS[rule.basis];
    const allowanceQty = allowances.reduce((s, a) => s + a.quantity, 0);
    const base = {
      product, unit, quantity, basis: rule.basis, basisLabel: labels.rate, threshold: rule.normalMaxThreshold, average: rule.average,
      ...(allowances.length ? { allowances, allowanceQuantity: round(allowanceQty) } : {}),
    };
    // Adds the allowance context; explained = the alert would not fire
    // without the approved allowance.
    const push = (reason, stillFlaggedWithout) => {
      if (!allowances.length) return reasons.push(reason);
      const explained = !stillFlaggedWithout;
      return reasons.push({
        ...reason,
        explainedByAllowance: explained,
        message: `${reason.message} Includes ${allowanceText(allowances, unit)}.${explained ? " Without it the use is within normal." : ""}`,
      });
    };

    if (isNonServiceDay(record, rule.basis)) {
      const label = nonServiceLabel(meta);
      push({
        ...base,
        type: "non_service_day",
        dayType: label,
        message: `${product}: ${quantity} ${unit} taken out on a ${label}, when no ${rule.basis === "fixed" ? "regular" : rule.basis} service is scheduled.`,
      }, quantity - allowanceQty > 0);
      return;
    }

    if (rule.basis === "fixed") {
      // Fixed: the cap is the maximum total units in one day.
      if (rule.normalMaxThreshold !== null) {
        if (quantity > rule.normalMaxThreshold) {
          const comparison = `${quantity} vs max ${rule.normalMaxThreshold} ${unit} per day`;
          push({
            ...base,
            type: "threshold",
            rate: quantity,
            ratio: round(quantity / rule.normalMaxThreshold, 2),
            comparison,
            message: `${product}: ${quantity} ${unit} taken out today, above the daily cap (${comparison}).`,
          }, quantity - allowanceQty > rule.normalMaxThreshold);
        }
      } else if (rule.average && quantity > MIN_SPIKE_QUANTITY && quantity > rule.average * ANOMALY_FACTOR) {
        const ratio = round(quantity / rule.average, 2);
        const [q, avg] = formatPair(quantity, rule.average);
        const comparison = `${q} vs average ${avg} ${unit} per day (${ratio}×)`;
        push({
          ...base,
          type: "spike",
          rate: quantity,
          ratio,
          comparison,
          message: `${product}: ${quantity} ${unit} today is ${ratio}× its period daily average (${comparison}).`,
        }, quantity - allowanceQty > rule.average * ANOMALY_FACTOR);
      }
      return;
    }

    const count = SERVICE_COUNT[rule.basis](record);
    if (count === null) return; // service count unknown: cannot judge
    if (count === 0) {
      push({
        ...base,
        type: "zero_service",
        count: 0,
        countLabel: labels.count,
        usageText: usageText(quantity, unit, 0, labels),
        message: `${product}: ${quantity} ${unit} taken out while there were 0 ${labels.count}.`,
      }, quantity - allowanceQty > 0);
      return;
    }
    // Per room / service: rate = day's quantity ÷ day's service count,
    // compared unrounded so rounding can never hide a breach.
    const exactRate = quantity / count;
    const rateWithout = (quantity - allowanceQty) / count;
    const rate = round(exactRate, 4);
    const division = `${quantity} ${unit} ÷ ${count} ${labels.count}`;
    const usage = usageText(quantity, unit, count, labels);
    if (rule.normalMaxThreshold !== null) {
      if (exactRate > rule.normalMaxThreshold) {
        const [r, cap] = formatPair(exactRate, rule.normalMaxThreshold);
        const comparison = `${r} vs max ${cap} ${labels.rate}`;
        push({
          ...base,
          type: "threshold",
          count,
          countLabel: labels.count,
          rate,
          ratio: round(exactRate / rule.normalMaxThreshold, 2),
          comparison,
          usageText: usage,
          message: `${product}: ${comparison} (${division}).`,
        }, rateWithout > rule.normalMaxThreshold);
      }
    } else if (rule.average && quantity > MIN_SPIKE_QUANTITY && exactRate > rule.average * ANOMALY_FACTOR) {
      const ratio = round(exactRate / rule.average, 2);
      const [r, avg] = formatPair(exactRate, rule.average);
      const comparison = `${r} vs average ${avg} ${labels.rate} (${ratio}×)`;
      push({
        ...base,
        type: "spike",
        count,
        countLabel: labels.count,
        rate,
        ratio,
        comparison,
        usageText: usage,
        message: `${product}: ${comparison} (${division}).`,
      }, rateWithout > rule.average * ANOMALY_FACTOR);
    } else if (
      rule.normalMaxThreshold === null &&
      rule.averageActiveRooms &&
      rule.averagePerActiveDay &&
      quantity > MIN_SPIKE_QUANTITY &&
      count <= rule.averageActiveRooms * ROOM_DROP_FACTOR &&
      quantity >= rule.averagePerActiveDay * HIGH_USE_FACTOR
    ) {
      // Fewer active rooms than usual, but the same high use.
      const comparison = `${count} vs average ${rule.averageActiveRooms.toFixed(1)} ${labels.count}`;
      push({
        ...base,
        type: "rooms_dropped",
        count,
        countLabel: labels.count,
        rate,
        averageActiveRooms: rule.averageActiveRooms,
        comparison,
        usageText: usage,
        message: `${product}: active ${labels.count} dropped to ${count} (period average ${rule.averageActiveRooms.toFixed(1)}) but use stayed high: ${usage} (average ${rule.averagePerActiveDay.toFixed(1)} ${unit} a day).`,
      }, quantity - allowanceQty >= rule.averagePerActiveDay * HIGH_USE_FACTOR);
    }
  });

  return { flagged: reasons.length > 0, reasons };
}

// "0.214 pcs" / "N/A (No occupancy data)" / "0.2 pcs (5 of 7 days)"
function metricText(metric, unit) {
  if (!metric || metric.value === null) return `N/A (${metric?.note || "No data"})`;
  return `${metric.value} ${unit}${metric.status === "partial" ? ` (${metric.daysWithData} of ${metric.totalDays} days)` : ""}`;
}

module.exports = {
  buildOccupancyConsumptionReport,
  metricText,
  usageText,
  allowanceText,
  METRICS,
  FORMULAS,
  ANOMALY_FACTOR,
  MIN_SPIKE_QUANTITY,
  ROOM_DROP_FACTOR,
  HIGH_USE_FACTOR,
};
