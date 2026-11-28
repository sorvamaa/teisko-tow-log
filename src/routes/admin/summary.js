const express = require('express');
const { requireAdmin } = require('../../middleware/auth');
const pool = require('../../db/pool');
const { getAllAirfields } = require('../../db/airfields');

const router = express.Router();

router.get('/tows', requireAdmin, async (req, res) => {
  const { from, to } = req.query;
  const year = new Date().getFullYear();
  const dateFrom = from || `${year}-01-01`;
  const dateTo = to || `${year}-12-31`;

  // Lentopaikkasuodatin (tyhjä = kaikki kentät)
  const allAirfields = await getAllAirfields();
  const used = await pool.query(
    'SELECT DISTINCT airfield_id FROM flight_days WHERE date BETWEEN $1 AND $2', [dateFrom, dateTo]
  );
  const usedIds = new Set(used.rows.map(r => r.airfield_id));
  const filterAirfields = allAirfields.filter(a => a.active || usedIds.has(a.id));
  const showAirfields = res.locals.multiAirfield || usedIds.size > 1;
  const picked = parseInt(req.query.airfield, 10);
  const airfield = showAirfields ? filterAirfields.find(a => a.id === picked) || null : null;
  const airfieldId = airfield ? airfield.id : null;
  const params = [dateFrom, dateTo, airfieldId];
  const fdFilter = 'fd.date BETWEEN $1 AND $2 AND ($3::int IS NULL OR fd.airfield_id = $3)';

  const [towsByVehicle, towsByDay, flightDayCount, pilotStats, byAirfield] = await Promise.all([
    pool.query(
      `SELECT v.name, COALESCE(SUM(t.tow_count), 0) as total_tows
       FROM vehicles v
       LEFT JOIN (
         SELECT fdv.vehicle_id, fdv.tow_count FROM flight_day_vehicles fdv
         JOIN flight_days fd ON fd.id = fdv.flight_day_id
         WHERE ${fdFilter}
       ) t ON t.vehicle_id = v.id
       GROUP BY v.id, v.name, v.active
       HAVING v.active = true OR COALESCE(SUM(t.tow_count), 0) > 0
       ORDER BY total_tows DESC`,
      params
    ),
    pool.query(
      `SELECT fd.date, a.code AS airfield_code,
              COALESCE(SUM(fdv.tow_count), 0) as total_tows,
              (SELECT COUNT(*) FROM flight_day_pilots fdp WHERE fdp.flight_day_id = fd.id) as pilot_count
       FROM flight_days fd
       LEFT JOIN airfields a ON a.id = fd.airfield_id
       LEFT JOIN flight_day_vehicles fdv ON fd.id = fdv.flight_day_id
       WHERE ${fdFilter}
       GROUP BY fd.id, fd.date, a.code, a.sort_order
       ORDER BY fd.date DESC, a.sort_order`,
      params
    ),
    pool.query(`SELECT COUNT(*) as count FROM flight_days fd WHERE ${fdFilter}`, params),
    pool.query(
      `SELECT p.name, COUNT(DISTINCT fd.date) as flight_days
       FROM pilots p
       JOIN flight_day_pilots fdp ON p.id = fdp.pilot_id
       JOIN flight_days fd ON fdp.flight_day_id = fd.id
       WHERE ${fdFilter}
       GROUP BY p.id, p.name
       ORDER BY flight_days DESC, p.name`,
      params
    ),
    pool.query(
      `SELECT a.id, a.name, COUNT(fd.id)::int AS days,
              COALESCE(SUM((SELECT SUM(fdv.tow_count) FROM flight_day_vehicles fdv WHERE fdv.flight_day_id = fd.id)), 0)::int AS tows
       FROM airfields a
       JOIN flight_days fd ON fd.airfield_id = a.id AND fd.date BETWEEN $1 AND $2
       GROUP BY a.id, a.name, a.sort_order
       ORDER BY a.sort_order, a.id`,
      [dateFrom, dateTo]
    )
  ]);

  const totalTows = towsByVehicle.rows.reduce((s, v) => s + parseInt(v.total_tows), 0);

  res.render('admin/summary-tows', {
    title: 'Hinausyhteenveto',
    dateFrom,
    dateTo,
    towsByVehicle: towsByVehicle.rows,
    towsByDay: towsByDay.rows,
    totalTows,
    flightDayCount: parseInt(flightDayCount.rows[0].count),
    pilotStats: pilotStats.rows,
    showAirfields,
    filterAirfields,
    airfield,
    byAirfield: byAirfield.rows
  });
});

// Talousyhteenveto on yhdistetty kausiraporttiin
router.get('/finance', requireAdmin, (req, res) => res.redirect('/admin/seasons/current/report'));

module.exports = router;
