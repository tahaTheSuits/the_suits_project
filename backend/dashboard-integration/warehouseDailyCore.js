// Pure calculation behind GET /api/integrations/warehouse/daily for
// the-suites-admin-dashboard (no database access, so it can be tested on its
// own). Copy this file next to warehouseIntegration.js in the dashboard's
// server/src/routes/ folder.
//
// For every calendar day D in [from, to]:
//   occupied     a stay that is active or checked out, arrived on or before
//                D and leaves after D (night-based: the night of D is used)
//   due service  occupied on D and its plan is due that weekday
//                (daily, or specific_days / custom_days including D's
//                weekday); "flexible" and "none" plans are not counted
//   housekeepingCount / laundryCount / waterCount
//                number of ACTIVE service rooms for that service on D
//   servicedApartments   rooms with at least one service due on D
//   checkIns / checkOuts arrivals / departures on D
// Service plans have no history in the dashboard, so past days use each
// stay's current plan.

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const KEY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

// "YYYY-MM-DD" of a Date in the given IANA time zone.
export function dayKeyOf(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export function listDays(from, to, maxDays = 366) {
  if (!KEY.test(from || "") || !KEY.test(to || "")) throw new Error("from and to must be YYYY-MM-DD.");
  if (from > to) throw new Error("from must be on or before to.");
  const days = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += DAY_MS) {
    days.push(new Date(t).toISOString().slice(0, 10));
    if (days.length > maxDays) throw new Error(`At most ${maxDays} days per request.`);
  }
  return days;
}

const weekdayOf = (key) => DAY_LABELS[new Date(`${key}T00:00:00Z`).getUTCDay()];

export function isPlanDueOn(plan, key) {
  if (!plan || plan.planType === "none" || plan.planType === "flexible") return false;
  if (plan.planType === "daily") return true;
  if (plan.planType === "specific_days" || plan.planType === "custom_days") {
    const days = Array.isArray(plan.specificDays) ? plan.specificDays : Array.isArray(plan.customDays) ? plan.customDays : [];
    return days.includes(weekdayOf(key));
  }
  return false;
}

const labelOf = (apartment) => (apartment?.number === 99 ? "Penthouse" : String(apartment?.number ?? ""));

// stays: lean Stay docs with `apartment` populated; totalApartments: number.
export function buildDailyRows({ stays, totalApartments, from, to, timeZone = "UTC", now = new Date() }) {
  const days = listDays(from, to);
  const counted = stays.filter((s) => s && s.apartment && (s.status === "active" || s.status === "checked_out"));
  const keyOf = (d) => (d ? dayKeyOf(new Date(d), timeZone) : null);
  const spans = counted.map((s) => ({
    stay: s,
    label: labelOf(s.apartment),
    arrival: keyOf(s.arrivalDate), // null = unknown arrival (already in house)
    // Departure: actual checkout, else the expected one for checked-out
    // stays; an active stay is still in house (open-ended).
    departure: keyOf(s.actualCheckout) || (s.status === "checked_out" ? keyOf(s.expectedCheckout) : null),
    updatedAt: s.updatedAt ? new Date(s.updatedAt) : null,
  }));

  return days.map((date) => {
    const occupied = spans.filter((x) => (x.arrival === null || x.arrival <= date) && (x.departure === null || x.departure > date));
    const due = (planKey) => occupied.filter((x) => isPlanDueOn(x.stay[planKey], date));
    const housekeeping = due("housekeepingPlan");
    const laundry = due("laundryPlan");
    const water = due("waterPlan");
    const serviced = occupied.filter((x) => ["housekeepingPlan", "laundryPlan", "waterPlan"].some((p) => isPlanDueOn(x.stay[p], date)));
    const labels = (list) => [...new Set(list.map((x) => x.label))];
    const touched = spans.filter((x) => x.arrival === date || x.departure === date || occupied.includes(x));
    const latest = touched.reduce((m, x) => (x.updatedAt && (!m || x.updatedAt > m) ? x.updatedAt : m), null);
    const occupiedCount = labels(occupied).length;
    const total = Number.isInteger(totalApartments) && totalApartments >= occupiedCount ? totalApartments : null;
    return {
      date,
      totalApartments: total,
      occupiedApartments: occupiedCount,
      vacantApartments: total === null ? null : total - occupiedCount,
      checkIns: labels(spans.filter((x) => x.arrival === date)).length,
      checkOuts: labels(spans.filter((x) => x.departure === date)).length,
      servicedApartments: labels(serviced).length,
      housekeepingCount: labels(housekeeping).length,
      laundryCount: labels(laundry).length,
      waterCount: labels(water).length,
      isSunday: weekdayOf(date) === "Sun",
      breakdown: {
        occupiedApartmentNumbers: labels(occupied),
        checkInApartmentNumbers: labels(spans.filter((x) => x.arrival === date)),
        checkOutApartmentNumbers: labels(spans.filter((x) => x.departure === date)),
        servicedApartmentNumbers: labels(serviced),
        housekeepingApartmentNumbers: labels(housekeeping),
        laundryApartmentNumbers: labels(laundry),
        waterApartmentNumbers: labels(water),
      },
      updatedAt: (latest || now).toISOString(),
    };
  });
}
