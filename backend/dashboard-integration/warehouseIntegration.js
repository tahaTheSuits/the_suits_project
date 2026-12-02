// Drop-in route for the-suites-admin-dashboard (server/src/routes/):
//
//   GET /api/integrations/warehouse/daily?from=YYYY-MM-DD&to=YYYY-MM-DD
//   X-Api-Key: <WAREHOUSE_API_KEY>   (or Authorization: Bearer <key>)
//   -> { days: [ { date, totalApartments, occupiedApartments, ...,
//                  housekeepingCount, laundryCount, waterCount, ... } ] }
//
// Mount it in server/src/index.js, next to the other routers:
//
//   import { warehouseIntegrationRouter } from './routes/warehouseIntegration.js';
//   app.use('/api/integrations/warehouse', warehouseIntegrationRouter);
//
// Dashboard environment:
//   WAREHOUSE_API_KEY   shared key; the warehouse API sends the same value as
//                       DASHBOARD_API_KEY. Without it the route answers 503.
//   HOTEL_TIME_ZONE     calendar used for the days (default Asia/Riyadh);
//                       must match TZ on the warehouse API.
import crypto from 'node:crypto';
import { Router } from 'express';
import { Apartment } from '../models/Apartment.js';
import { Stay } from '../models/Stay.js';
import { buildDailyRows, listDays } from './warehouseDailyCore.js';

export const warehouseIntegrationRouter = Router();

function keyMatches(sent, expected) {
  const a = Buffer.from(String(sent || ''));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function requireWarehouseKey(req, res, next) {
  const expected = (process.env.WAREHOUSE_API_KEY || '').trim();
  if (!expected) {
    return res.status(503).json({ message: 'Warehouse integration is not configured: set WAREHOUSE_API_KEY on the dashboard.' });
  }
  const header = req.headers.authorization || '';
  const sent = req.headers['x-api-key'] || (header.startsWith('Bearer ') ? header.slice(7) : '');
  if (!keyMatches(sent, expected)) return res.status(401).json({ message: 'Invalid warehouse API key.' });
  next();
}

warehouseIntegrationRouter.get('/daily', requireWarehouseKey, async (req, res) => {
  const { from, to } = req.query;
  try {
    listDays(from, to);
  } catch (err) {
    return res.status(400).json({ message: err.message });
  }
  try {
    const timeZone = (process.env.HOTEL_TIME_ZONE || 'Asia/Riyadh').trim();
    // Stays that can touch the range (a small margin covers time zones).
    const start = new Date(Date.parse(`${from}T00:00:00Z`) - 2 * 86400000);
    const end = new Date(Date.parse(`${to}T23:59:59Z`) + 2 * 86400000);
    const [totalApartments, stays] = await Promise.all([
      Apartment.countDocuments(),
      Stay.find({
        status: { $in: ['active', 'checked_out'] },
        $and: [
          { $or: [{ arrivalDate: null }, { arrivalDate: { $lte: end } }] },
          { $or: [{ status: 'active' }, { actualCheckout: { $gte: start } }, { actualCheckout: null, expectedCheckout: { $gte: start } }] },
        ],
      })
        .populate('apartment')
        .lean(),
    ]);
    res.json({ days: buildDailyRows({ stays, totalApartments, from, to, timeZone }) });
  } catch (err) {
    console.error('[warehouse-integration] daily failed:', err);
    res.status(500).json({ message: 'Could not build the daily warehouse data.' });
  }
});
