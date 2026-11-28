const express = require('express');
const { requireAuth } = require('../middleware/auth');
const pool = require('../db/pool');
const { getUserDefaultAirfieldId } = require('../db/airfields');

const router = express.Router();

router.get('/', requireAuth, async (req, res) => {
  const today = new Date().toISOString().split('T')[0];
  const active = res.locals.airfields;
  const defaultId = await getUserDefaultAirfieldId(req.session.userId, active);
  const result = await pool.query(
    'SELECT id, airfield_id FROM flight_days WHERE date = $1 ORDER BY id',
    [today]
  );

  // Tämän päivän kirjaus kentittäin. Käyttäjän oletuskenttä ensin.
  const fields = active
    .map(a => ({ airfield: a, flightDay: result.rows.find(r => r.airfield_id === a.id) || null }))
    .sort((x, y) => (y.airfield.id === defaultId) - (x.airfield.id === defaultId));

  res.render('index', {
    title: 'Etusivu',
    fields,
    todayFlightDay: fields[0] ? fields[0].flightDay : null,
    today
  });
});

module.exports = router;
