# Occupancy sync contract (the-suites-admin-dashboard ↔ warehouse API)

Two directions are supported, both feeding the same upsert pipeline:

* **Push** — the dashboard sends records to `POST /api/occupancy/sync`
  (sections below).
* **Pull** — the warehouse fetches records from the dashboard's
  `GET /api/integrations/warehouse/daily` (see *Pull from the dashboard* at the
  end). This is what the **Sync from Dashboard** button uses. The dashboard
  needs the route from [`dashboard-integration/`](dashboard-integration/README.md);
  without it the warehouse falls back to today's Staff Board counts.

The admin dashboard provides one record per **business day** (hotel calendar
date). The warehouse stores exactly one document per date and combines it with
stock-out data in the *Consumption vs Occupancy* report.

## Endpoint

```
POST {WAREHOUSE_API}/api/occupancy/sync
Content-Type: application/json
Authorization: Bearer <OCCUPANCY_SYNC_TOKEN>     (or  X-Sync-Token: <token>)
```

* Call it **server-to-server** (from the dashboard backend or a scheduled job).
  The warehouse API only allows browser requests from its own frontend origin,
  so a browser call from the dashboard UI would be blocked by CORS.
* `OCCUPANCY_SYNC_TOKEN` is an environment variable on the warehouse API.
  When it is set, requests without the matching token get `401`. When it is
  not set the endpoint is open (a warning is logged) — set it in production.

## Request body

```json
{
  "records": [
    {
      "date": "2026-11-24",
      "totalApartments": 120,
      "occupiedApartments": 96,
      "vacantApartments": 24,
      "checkIns": 14,
      "checkOuts": 11,
      "servicedApartments": 80,
      "housekeepingCount": 92,
      "laundryCount": 40,
      "waterCount": 60,
      "note": "optional, max 500 chars",
      "updatedAt": "2026-11-24T21:05:00Z"
    }
  ],
  "force": false
}
```

| Field | Type | Required | Meaning |
|---|---|---|---|
| `date` | `"YYYY-MM-DD"` | yes | Business day **in the hotel's time zone** (not a UTC timestamp). Unique per request. |
| `totalApartments` | integer ≥ 0 or `null` | no | Apartments in inventory that day |
| `occupiedApartments` | integer ≥ 0 or `null` | no | Occupied apartment-nights for that day; must be ≤ total |
| `vacantApartments` | integer ≥ 0 or `null` | no | Optional; if total and occupied are known it is derived and must equal total − occupied |
| `checkIns`, `checkOuts` | integer ≥ 0 or `null` | no | Arrivals / departures |
| `servicedApartments` | integer ≥ 0 or `null` | no | Apartments serviced by housekeeping; ≤ total |
| `housekeepingCount` | integer ≥ 0 or `null` | no | Housekeeping tasks/visits |
| `laundryCount` | integer ≥ 0 or `null` | no | Laundry services |
| `waterCount` | integer ≥ 0 or `null` | no | Water deliveries/services |
| `note` | string or `null` | no | Free text |
| `updatedAt` | ISO-8601 datetime | recommended | When the dashboard last changed this day. Older updates than the stored one are skipped (`skipped_stale`). |
| `force` (top level) | boolean | no | `true` also overwrites days a warehouse user protected with a manual override |

Rules:

* **Upsert by date** — sending the same day again updates it; it never creates
  a duplicate. Re-sending an identical payload returns `unchanged`.
* **Partial updates** — omitted fields keep their stored value; `null` clears a
  field (= unknown). Unknown is never treated as 0 in calculations, so send
  `0` only when the true value is zero.
* At most **366 records** per request, each date at most once.
* Integers only (no decimals), 0–100000.

### Day metadata and apartment breakdown (optional)

Each record (push or pull) may also carry:

```json
{
  "isSunday": false,
  "isHoliday": true,
  "holidayName": "Independence Day",
  "noScheduledCleaning": true,
  "noServiceReason": "Public holiday",
  "pausedServiceApartments": 12,
  "breakdown": {
    "occupiedApartmentNumbers": ["101", "102"],
    "checkInApartmentNumbers": ["102"],
    "checkOutApartmentNumbers": [],
    "servicedApartmentNumbers": [],
    "housekeepingApartmentNumbers": [],
    "laundryApartmentNumbers": [],
    "waterApartmentNumbers": [],
    "pausedServiceApartments": ["101", "102"]
  }
}
```

| Field | Type | Default | Meaning |
|---|---|---|---|
| `isSunday`, `isHoliday`, `noScheduledCleaning` | boolean | `false` | Day flags (`null` → `false`) |
| `holidayName` | string ≤ 120 or `null` | `null` | Shown as "Holiday: …" |
| `noServiceReason` | string ≤ 300 or `null` | `null` | Why scheduled cleaning was paused |
| `pausedServiceApartments` | integer ≥ 0 | `0` | Apartments whose service was paused |
| `breakdown.<list>` | array of apartment numbers (strings or numbers, ≤ 32 chars, max 5000) | `[]` | Stored as trimmed strings, duplicates removed, order kept |

Same partial-update rules: omitted fields stay unchanged, `null` resets to the
default. Inside `breakdown`, each list sent replaces the stored list and lists
not sent stay unchanged; `"breakdown": null` clears all lists. Records stored
before these fields existed are returned with the defaults.

## Response (`200`)

```json
{
  "timeZone": "Asia/Riyadh",
  "summary": { "created": 1, "updated": 3, "unchanged": 2, "skipped_manual_override": 1 },
  "results": [
    { "date": "2026-11-24", "status": "updated" },
    { "date": "2026-11-25", "status": "invalid", "message": "occupiedApartments (130) cannot exceed totalApartments (120)." }
  ]
}
```

Per-record `status`: `created` · `updated` · `unchanged` ·
`skipped_manual_override` · `skipped_stale` · `invalid` (with `message`).
Invalid records do not stop the others. Request-level errors (no `records`
array, more than 366 records, duplicate dates) return `400`; a bad token
returns `401`.

## Recommended schedule

* Nightly after the business day closes: send yesterday (and the previous
  2–3 days to pick up late corrections — it is idempotent).
* Optionally intra-day for today; the last write wins (guarded by `updatedAt`).
* Backfill: send history in chunks of ≤ 366 days.

## Time zone

`date` must be the hotel's calendar day. The warehouse groups stock-out
movements into business days using its own process time zone, so set the
same zone on the warehouse API host, e.g. `TZ=Asia/Riyadh`. The `timeZone`
field in every response shows the zone in use — the dashboard should alert if
it differs from the hotel's.

## Manual entries in the warehouse

Warehouse users can add or edit a day in the UI (`PUT /api/occupancy/:date`).
By default that marks the day `manualOverride: true`, and syncs then skip it
(`skipped_manual_override`) unless `force: true` is sent or the user unticks
"Keep my values".

## Read endpoints (for checks)

* `GET /api/occupancy?from=YYYY-MM-DD&to=YYYY-MM-DD` — stored days
* `GET /api/occupancy/YYYY-MM-DD` — one day (`404` if none)
* `GET /api/occupancy/YYYY-MM-DD/details` — `{ date, timeZone, record | null,
  meta, stockOuts[], stockOutTotals[] }`: the day's record plus the warehouse
  stock-out movements recorded on that business day (corrected quantities)
* `GET /api/reports/occupancy-consumption?from=…&to=…` — the combined report


## Pull from the dashboard (warehouse → dashboard)

The warehouse UI's **Sync from Dashboard** button (Consumption vs Occupancy
panel) calls the warehouse API, which then calls the dashboard. The browser
never sees the dashboard URL or key.

### What the dashboard must expose

```
GET {DASHBOARD_API_URL}/api/integrations/warehouse/daily?from=YYYY-MM-DD&to=YYYY-MM-DD
X-Api-Key: <key>
Authorization: Bearer <key>          (the same key is sent in both headers)
Accept: application/json
```

Response `200`:

```json
{
  "days": [
    {
      "date": "2026-11-24",
      "totalApartments": 120,
      "occupiedApartments": 96,
      "vacantApartments": 24,
      "checkIns": 14,
      "checkOuts": 11,
      "servicedApartments": 80,
      "housekeepingCount": 92,
      "laundryCount": 40,
      "waterCount": 60,
      "isSunday": false,
      "isHoliday": false,
      "holidayName": null,
      "noScheduledCleaning": false,
      "noServiceReason": null,
      "pausedServiceApartments": 0,
      "breakdown": { "occupiedApartmentNumbers": ["101", "102"] },
      "updatedAt": "2026-11-24T21:05:00Z"
    }
  ]
}
```

* Same field meanings (including the day metadata and `breakdown`) and rules as the push contract above (integers ≥ 0 or
  `null`, `date` = hotel calendar day, omitted fields stay unchanged).
* Other properties on a day are ignored. Days outside `from..to`, duplicate
  dates and invalid dates are reported as `invalid` and skipped; the other
  days are still applied.
* Days in the range that the dashboard does not return are left unchanged
  (listed in `missingDays`).
* `401`/`403` → reported as "the dashboard rejected the API key"; `404` →
  `dashboard_endpoint_missing` (the route is not deployed; see the fallback
  below); any other non-2xx, non-JSON or a body without `days[]` → reported
  as a dashboard error. HTML error pages are summarised to one short line
  (e.g. `Cannot GET /api/integrations/warehouse/daily`), never passed on.
* Network errors, timeouts and `502` / `503` / `504` answers (a sleeping or
  restarting host) are retried `DASHBOARD_RETRIES` times (default 2) with a
  growing delay before an error is reported.

### Fallback: today's Staff Board

If the dashboard answers `404` for the daily route and today (warehouse
business day) is inside the requested range, the warehouse reads the
dashboard's Staff Board instead:

* `GET /api/services/today`: rooms with housekeeping / laundry / water due
  today. Their counts become `housekeepingCount`, `laundryCount`,
  `waterCount` (and `servicedApartments` = rooms with any service), with the
  room numbers in `breakdown`.
* `GET /api/dashboard/summary` (optional): `totalApartments`, `occupiedApartments`.

Only today is written (response `mode: "staff_board_today"` with a `warning`);
other days stay as stored. Guest names are never stored. Set
`DASHBOARD_STAFF_BOARD_FALLBACK=false` to turn this off.

### Failed syncs never write zeros

A failed pull changes nothing. The error response includes
`retryable`, `dashboardStatus`, `attempts` and
`fallback: { storedDays, totalDays, lastSuccessAt }`; the UI shows it with a
Retry button and keeps using the stored days (unknown days show "–", never 0).

### Warehouse endpoint

```
POST /api/occupancy/pull-dashboard
Content-Type: application/json

{ "from": "2026-11-18", "to": "2026-11-24", "force": false }
```

* `from`/`to` optional (default: the last 7 business days), at most 366 days.
* `force: true` also overwrites days protected by a manual override.
* One pull at a time per API process (`409 sync_in_progress` otherwise).

Response `200`:

```json
{
  "message": "Fetched 7 days from the dashboard: 2 created, 3 updated, 1 unchanged, 1 skipped (manual override).",
  "from": "2026-11-18", "to": "2026-11-24", "timeZone": "Asia/Riyadh", "force": false,
  "fetchedDays": 7,
  "summary": { "created": 2, "updated": 3, "unchanged": 1, "skipped_manual_override": 1 },
  "results": [ { "date": "2026-11-18", "status": "created" } ],
  "missingDays": []
}
```

Errors (JSON `{ message, code }`):

| HTTP | code | Meaning |
|---|---|---|
| 400 | `invalid_range` | Bad/reversed dates or more than 366 days |
| 409 | `sync_in_progress` | Another pull is running |
| 503 | `dashboard_not_configured` | `DASHBOARD_API_URL` missing or not an http(s) URL |
| 503 | `dashboard_key_missing` | No API key variable set |
| 502 | `dashboard_unreachable` | DNS/connection failure (after retries) |
| 504 | `dashboard_timeout` | No answer within `DASHBOARD_TIMEOUT_MS` (after retries) |
| 502 | `dashboard_upstream_unavailable` | Dashboard host answered 502/503/504 (after retries) |
| 502 | `dashboard_endpoint_missing` | Dashboard answered 404 for the daily route and the Staff Board fallback did not apply |
| 502 | `dashboard_auth_failed` | Dashboard answered 401/403 |
| 502 | `dashboard_error` | Dashboard answered another non-2xx status |
| 502 | `dashboard_bad_response` | Not JSON or no `days[]` array |

### Sync status

`GET /api/occupancy/dashboard-status` →
`{ config: { configured, host, dailyPath, keyVariable, retries, timeoutMs,
staffBoardFallback }, status: { lastAttemptAt, lastSuccessAt, lastSuccess,
lastError } }`. The full URL and the key are never returned (only the host
and the name of the variable that holds the key).

### Environment variables (warehouse API)

| Variable | Required | Purpose |
|---|---|---|
| `DASHBOARD_API_URL` | for pull | Dashboard **API** base URL, e.g. `https://admin-api.example.com` (a trailing `/`, `/api` or the full integration path is removed automatically) |
| `DASHBOARD_API_KEY` | for pull | Key sent to the dashboard as `X-Api-Key` and `Bearer` |
| `WAREHOUSE_API_KEY` | fallback | Used if `DASHBOARD_API_KEY` is not set |
| `OCCUPANCY_SYNC_TOKEN` | push; last fallback for pull | Token the dashboard must send to `POST /api/occupancy/sync`; also used as the pull key if neither variable above is set |
| `DASHBOARD_TIMEOUT_MS` | no | Timeout per attempt in ms (default `15000`) |
| `DASHBOARD_RETRIES` | no | Extra attempts on network errors / timeouts / 502–504 (default `2`, max 5) |
| `DASHBOARD_RETRY_DELAY_MS` | no | Delay before a retry, multiplied by the attempt number (default `1500`) |
| `DASHBOARD_DAILY_PATH` | no | Override of `/api/integrations/warehouse/daily` |
| `DASHBOARD_STAFF_BOARD_FALLBACK` | no | `false` disables the today-only Staff Board fallback |
| `TZ` | recommended | Hotel time zone, e.g. `Asia/Riyadh` |

Keys are never logged or returned by the API.


## Consumption alerts: active rooms, cadence and special allowances

Consumption alerts divide each product's use by the **real active service
rooms** of the day (`housekeepingCount`, `laundryCount`, `waterCount` from the
dashboard / Staff Board). The number of apartments in the building (e.g. 30)
is reported but never used as a denominator. Reports show both the raw counts
and the rate, e.g. `10 pcs for 5 water apartments · 2.00 per water apartment`.

Per product (`PATCH /api/products/:id/consumption-rule`):

| Field | Values | Meaning |
|---|---|---|
| `consumptionBasis` | `housekeeping` · `laundry` · `water` · `fixed` · `none` | What the use is measured against |
| `consumptionCadence` | `daily` (default) · `weekly` · `monthly` | Daily: each day. Weekly: 7-day windows from the start of the report period (e.g. gloves, 1–2 boxes a week). Monthly: calendar months (monthly / 3-month reports) |
| `normalMaxThreshold` | positive number or `null` | Fixed: max units per day / week / month. Other bases: max per active room (weekly / monthly: per active room-day) |

Alert types: `threshold`, `spike` (1.5× the period average), `rooms_dropped`
(active rooms at 70% of their average or fewer while use stays at 85% of
normal or more, e.g. water rooms 27 → 15 with the same bottles),
`zero_service`, `non_service_day`. Weekly / monthly products are listed in
`windowAlerts` of `GET /api/reports/occupancy-consumption`, daily ones under
each day's `anomaly`.

### Special room allowances

A stock out can be recorded as an approved exception:

```json
POST /api/stock-out
{ "productId": "…", "quantity": 6, "note": "per manager request",
  "specialAllowance": true, "allowanceApartment": "12" }
```

The note (at least 3 characters) is the reason. Allowances can also be set or
removed when editing a stock out (`PATCH /api/movements/out/:id`, audited).
They appear:

* on every consumption alert they are part of (`allowances`,
  `explainedByAllowance: true` when the alert would not fire without them);
* per product in the consumption report (`allowances`) and its exports
  (Excel "Alerts" sheet, PDF "Consumption alerts" table);
* in the period stock balance (`notes`, `notesText`) and its PDF "Notes"
  column, together with stock adjustment reasons.
