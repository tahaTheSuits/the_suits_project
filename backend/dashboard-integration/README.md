# Dashboard integration route (for the-suites-admin-dashboard)

**Why "Sync from Dashboard" failed with 404 / 502:** the warehouse asks the
dashboard for `GET /api/integrations/warehouse/daily`, but the dashboard
(server/src/index.js) does not have that route. Express answers
`404 Cannot GET /api/integrations/warehouse/daily`. The warehouse used to
relay that as a 502 with the raw HTML page in the message. A plain 502 also
appears when the dashboard's host is asleep or restarting (gateway error).

The warehouse now:

* retries network errors, timeouts and 502 / 503 / 504 answers (2 extra tries
  by default), then shows a short, readable message (never the HTML page);
* reports a missing route as `dashboard_endpoint_missing`, and in that case
  takes **today's** active service rooms from the dashboard's Staff Board
  (`/api/services/today` + `/api/dashboard/summary`). Other days are left as
  they are stored;
* never writes anything on a failed sync, so stored real counts are never
  replaced by zeros. The UI shows the error, a Retry button and how many days
  of stored data the report is using.

To sync past days too (weekly / monthly reports), add the route below to the
dashboard.

## Install in the dashboard

1. Copy `warehouseIntegration.js` and `warehouseDailyCore.js` to
   `server/src/routes/` in the dashboard repository.
2. In `server/src/index.js`, next to the other routers:

   ```js
   import { warehouseIntegrationRouter } from './routes/warehouseIntegration.js';
   app.use('/api/integrations/warehouse', warehouseIntegrationRouter);
   ```

3. Dashboard environment:
   * `WAREHOUSE_API_KEY`: a long random value.
   * `HOTEL_TIME_ZONE`: e.g. `Asia/Riyadh` (same as `TZ` on the warehouse API).
4. Warehouse API environment:
   * `DASHBOARD_API_URL`: the dashboard **API** base URL (the Render service,
     not the Netlify website). A trailing `/api` is tolerated.
   * `DASHBOARD_API_KEY`: the same value as the dashboard's `WAREHOUSE_API_KEY`.
5. Deploy the dashboard, then press **Sync from Dashboard** in the warehouse.

## What it returns per day

| Field | Meaning |
|---|---|
| `occupiedApartments` | Rooms with a stay in house that night |
| `housekeepingCount` | **Active housekeeping rooms**: in-house stays whose housekeeping plan is due that weekday (daily, or the chosen days) |
| `waterCount` | Active water-service rooms (water plan due that day) |
| `laundryCount` | Active laundry rooms |
| `servicedApartments` | Rooms with at least one service due |
| `totalApartments` | Apartments in the dashboard (e.g. 30): reported, never used as a consumption denominator |
| `breakdown.*ApartmentNumbers` | The room numbers behind each count |

Service plans have no history in the dashboard, so past days use each
stay's current plan. Today's numbers match the Staff Board.
