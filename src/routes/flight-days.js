const express = require('express');
const { body, validationResult } = require('express-validator');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const pool = require('../db/pool');
const { flightDayDateError } = require('../db/seasons');
const { getAllAirfields, getUserDefaultAirfieldId, setUserDefaultAirfieldId } = require('../db/airfields');

// Per hinaus -laskutettavien pilottien hinausmäärät lomakkeelta (pilot_tows_<id>)
function pilotTowCount(body, pilotId) {
  const v = parseInt(body[`pilot_tows_${pilotId}`], 10);
  return Number.isNaN(v) || v < 0 ? null : v;
}

// Ajoneuvojen hinausmäärät lomakkeelta (tow_<vehicleId>)
function postedVehicleTows(body) {
  const list = [];
  for (const key of Object.keys(body)) {
    if (!key.startsWith('tow_')) continue;
    const vid = parseInt(key.slice(4), 10);
    if (Number.isNaN(vid)) continue;
    list.push({ vid, towCount: parseInt(body[key], 10) || 0 });
  }
  return list;
}

const todayStr = () => new Date().toISOString().split('T')[0];
const isAdminReq = (req) => req.session.userRole === 'admin';

// Lomakkeen ajoneuvot. Admin näkee kenttien kiinteät ja satunnaiset ajoneuvot sekä lentopäivälle
// jo kirjatut (jotta niiden hinaukset eivät katoa muokatessa). Kirjaaja näkee vain kenttien
// kiinteät ajoneuvot. Selain näyttää niistä valitun kentän ajoneuvot (data-airfield).
async function formVehicles(isAdmin, flightDayId) {
  const select = `SELECT v.id, v.name, v.airfield_id
                  FROM vehicles v LEFT JOIN airfields a ON a.id = v.airfield_id`;
  const order = 'ORDER BY (v.airfield_id IS NULL), a.sort_order, v.name';
  const r = isAdmin
    ? await pool.query(
      `${select}
       WHERE v.active = true OR v.id IN (SELECT vehicle_id FROM flight_day_vehicles WHERE flight_day_id = $1)
       ${order}`, [flightDayId || 0])
    : await pool.query(`${select} WHERE v.active = true AND v.airfield_id IS NOT NULL ${order}`);
  return r.rows;
}

// Lomakkeella valittavat kentät: käytössä olevat + lentopäivän nykyinen kenttä
async function formAirfields(currentId) {
  const all = await getAllAirfields();
  return all.filter(a => a.active || a.id === currentId);
}

async function renderForm(req, res, { title, flightDay, errors, airfieldId, status }) {
  const isAdmin = isAdminReq(req);
  const [vehicles, pilots, airfields] = await Promise.all([
    formVehicles(isAdmin, flightDay && flightDay.id),
    pool.query('SELECT * FROM pilots WHERE active = true ORDER BY name'),
    formAirfields(airfieldId)
  ]);
  res.status(status || 200).render('flight-days/form', {
    title,
    flightDay,
    vehicles,
    pilots: pilots.rows,
    errors,
    isAdmin,
    formAirfieldList: airfields,
    selectedAirfieldId: airfieldId
  });
}

// Tarkistaa lomakkeelta tulleen lentopaikan. Sallitaan käytössä olevat kentät ja
// muokattaessa lentopäivän nykyinen kenttä.
async function validAirfieldId(value, currentId) {
  const id = parseInt(value, 10);
  if (Number.isNaN(id)) return null;
  const list = await formAirfields(currentId);
  return list.some(a => a.id === id) ? id : null;
}

// Onko samalle päivälle ja kentälle jo toinen lentopäivä
async function duplicateError(date, airfieldId, exceptId) {
  const r = await pool.query(
    `SELECT fd.id, a.name FROM flight_days fd JOIN airfields a ON a.id = fd.airfield_id
     WHERE fd.date = $1 AND fd.airfield_id = $2 AND fd.id <> $3 LIMIT 1`,
    [date, airfieldId, exceptId || 0]
  );
  if (!r.rows[0]) return null;
  return {
    msg: `Kentälle ${r.rows[0].name} on jo kirjattu lentopäivä tälle päivälle.`,
    link: `/flight-days/${r.rows[0].id}/edit`,
    linkText: 'Muokkaa sitä'
  };
}

async function savePilots(client, flightDayId, body) {
  const pilotIds = body.pilot_ids ? (Array.isArray(body.pilot_ids) ? body.pilot_ids : [body.pilot_ids]) : [];
  const newPilotNames = body['new_pilot_names[]'];
  const names = newPilotNames ? (Array.isArray(newPilotNames) ? newPilotNames : [newPilotNames]) : [];
  for (const name of names) {
    if (!name.trim()) continue;
    const newPilot = await client.query('INSERT INTO pilots (name) VALUES ($1) RETURNING id', [name.trim()]);
    pilotIds.push(newPilot.rows[0].id.toString());
  }
  for (const pid of pilotIds) {
    await client.query(
      'INSERT INTO flight_day_pilots (flight_day_id, pilot_id, tow_count) VALUES ($1, $2, $3)',
      [flightDayId, parseInt(pid, 10), pilotTowCount(body, pid)]
    );
  }
}

const router = express.Router();

// Admin: lista kaikista lentopäivistä
router.get('/', requireAdmin, async (req, res) => {
  const result = await pool.query(
    `SELECT fd.*, u.name as recorder_name, a.name AS airfield_name, a.code AS airfield_code,
            (SELECT COALESCE(SUM(fdv.tow_count), 0) FROM flight_day_vehicles fdv WHERE fdv.flight_day_id = fd.id) as total_tows,
            (SELECT COUNT(*) FROM flight_day_pilots fdp WHERE fdp.flight_day_id = fd.id) as pilot_count
     FROM flight_days fd
     LEFT JOIN users u ON fd.recorded_by = u.id
     LEFT JOIN airfields a ON a.id = fd.airfield_id
     ORDER BY fd.date DESC, a.sort_order`
  );
  const usedFields = new Set(result.rows.map(r => r.airfield_id));
  res.render('flight-days/list', {
    title: 'Lentopäivät',
    flightDays: result.rows,
    showAirfield: res.locals.multiAirfield || usedFields.size > 1
  });
});

router.get('/new', requireAuth, async (req, res) => {
  const active = res.locals.airfields;
  if (!active.length) {
    return res.render('error', { title: 'Ei lentopaikkoja', message: 'Yhtään lentopaikkaa ei ole käytössä.' });
  }
  const queried = parseInt(req.query.airfield, 10);
  const airfieldId = active.some(a => a.id === queried)
    ? queried
    : await getUserDefaultAirfieldId(req.session.userId, active);

  // Jos tänään on jo lentopäivä tällä kentällä, ohjaa muokkaamaan sitä
  const existing = await pool.query(
    'SELECT id FROM flight_days WHERE date = $1 AND airfield_id = $2 LIMIT 1',
    [todayStr(), airfieldId]
  );
  if (existing.rows[0]) {
    return res.redirect(`/flight-days/${existing.rows[0].id}/edit`);
  }

  await renderForm(req, res, { title: 'Uusi lentopäivä', flightDay: null, errors: null, airfieldId });
});

router.post('/',
  requireAuth,
  body('date').isDate().withMessage('Päivämäärä vaaditaan'),
  async (req, res) => {
    const errors = validationResult(req).array();
    const airfieldId = await validAirfieldId(req.body.airfield_id, null);
    if (!airfieldId) errors.push({ msg: 'Valitse lentopaikka.' });
    if (!errors.length) {
      const seasonError = await flightDayDateError(req.body.date);
      if (seasonError) errors.push({ msg: seasonError });
    }
    if (!errors.length) {
      const dup = await duplicateError(req.body.date, airfieldId, null);
      if (dup) errors.push(dup);
    }
    if (errors.length) {
      return renderForm(req, res, {
        title: 'Uusi lentopäivä',
        flightDay: formStateFromBody(req.body),
        errors,
        airfieldId: airfieldId || parseInt(req.body.airfield_id, 10) || null
      });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { date, notes } = req.body;
      const fdResult = await client.query(
        'INSERT INTO flight_days (date, notes, recorded_by, airfield_id) VALUES ($1, $2, $3, $4) RETURNING id',
        [date, notes || null, req.session.userId, airfieldId]
      );
      const flightDayId = fdResult.rows[0].id;

      for (const { vid, towCount } of postedVehicleTows(req.body)) {
        if (towCount > 0) {
          await client.query(
            'INSERT INTO flight_day_vehicles (flight_day_id, vehicle_id, tow_count) VALUES ($1, $2, $3)',
            [flightDayId, vid, towCount]
          );
        }
      }
      await savePilots(client, flightDayId, req.body);

      await client.query('COMMIT');
      await setUserDefaultAirfieldId(req.session.userId, airfieldId);
      res.redirect('/');
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('Flight day create error:', err);
      res.redirect('/flight-days/new');
    } finally {
      client.release();
    }
  }
);

// Lomakkeen tila virhetilanteessa: säilytetään valitut pilotit ja hinausmäärät
function formStateFromBody(b) {
  const state = { date: b.date, notes: b.notes, vehicleMap: {}, pilotIds: [], pilotTows: {} };
  postedVehicleTows(b).forEach(({ vid, towCount }) => { state.vehicleMap[String(vid)] = towCount; });
  const ids = b.pilot_ids ? (Array.isArray(b.pilot_ids) ? b.pilot_ids : [b.pilot_ids]) : [];
  state.pilotIds = ids.map(id => parseInt(id, 10));
  ids.forEach(id => {
    const t = pilotTowCount(b, id);
    if (t !== null) state.pilotTows[String(id)] = t;
  });
  return state;
}

router.get('/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  const [fd, vehicles, pilots] = await Promise.all([
    pool.query(
      `SELECT fd.*, u.name as recorder_name, a.name AS airfield_name
       FROM flight_days fd LEFT JOIN users u ON fd.recorded_by = u.id
       LEFT JOIN airfields a ON a.id = fd.airfield_id
       WHERE fd.id = $1`, [id]
    ),
    pool.query(
      `SELECT v.name, fdv.tow_count
       FROM flight_day_vehicles fdv
       JOIN vehicles v ON fdv.vehicle_id = v.id
       WHERE fdv.flight_day_id = $1`, [id]
    ),
    pool.query(
      `SELECT p.name, p.note, p.billing_type, fdp.tow_count
       FROM flight_day_pilots fdp
       JOIN pilots p ON fdp.pilot_id = p.id
       WHERE fdp.flight_day_id = $1
       ORDER BY p.name`, [id]
    )
  ]);

  if (!fd.rows[0]) {
    return res.status(404).render('error', { title: '404', message: 'Lentopäivää ei löytynyt.' });
  }

  // User voi nähdä vain tänään kirjatun lentopäivän
  const fdDate = new Date(fd.rows[0].date).toISOString().split('T')[0];
  if (!isAdminReq(req) && fdDate !== todayStr()) {
    return res.redirect('/');
  }

  res.render('flight-days/show', {
    title: 'Lentopäivä',
    flightDay: fd.rows[0],
    vehicles: vehicles.rows,
    pilots: pilots.rows
  });
});

router.get('/:id/edit', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id);
  const isAdmin = isAdminReq(req);

  const [fd, fdVehicles, fdPilots] = await Promise.all([
    pool.query('SELECT * FROM flight_days WHERE id = $1', [id]),
    pool.query('SELECT vehicle_id, tow_count FROM flight_day_vehicles WHERE flight_day_id = $1', [id]),
    pool.query('SELECT pilot_id, tow_count FROM flight_day_pilots WHERE flight_day_id = $1', [id])
  ]);

  if (!fd.rows[0]) {
    return res.status(404).render('error', { title: '404', message: 'Lentopäivää ei löytynyt.' });
  }

  // User voi muokata vain tänään kirjattua lentopäivää
  const fdDate = new Date(fd.rows[0].date).toISOString().split('T')[0];
  if (!isAdmin && fdDate !== todayStr()) {
    return res.redirect('/');
  }

  const flightDay = fd.rows[0];
  flightDay.vehicleMap = {};
  fdVehicles.rows.forEach(v => { flightDay.vehicleMap[String(v.vehicle_id)] = v.tow_count; });
  flightDay.pilotIds = fdPilots.rows.map(p => p.pilot_id);
  flightDay.pilotTows = {};
  fdPilots.rows.forEach(p => { if (p.tow_count !== null) flightDay.pilotTows[String(p.pilot_id)] = p.tow_count; });
  const seasonError = await flightDayDateError(fdDate);
  if (seasonError) {
    return res.status(403).render('error', { title: 'Kausi suljettu', message: seasonError });
  }

  await renderForm(req, res, { title: 'Muokkaa lentopäivää', flightDay, errors: null, airfieldId: flightDay.airfield_id });
});

router.post('/:id',
  requireAuth,
  body('date').isDate().withMessage('Päivämäärä vaaditaan'),
  async (req, res) => {
    const id = parseInt(req.params.id);

    const validation = validationResult(req);
    if (!validation.isEmpty()) {
      return res.redirect(`/flight-days/${id}/edit`);
    }
    const current = await pool.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS d, airfield_id FROM flight_days WHERE id = $1`, [id]
    );
    if (!current.rows[0]) {
      return res.status(404).render('error', { title: '404', message: 'Lentopäivää ei löytynyt.' });
    }
    const seasonError = (await flightDayDateError(current.rows[0].d)) || (await flightDayDateError(req.body.date));
    if (seasonError) {
      return res.status(403).render('error', { title: 'Kausi suljettu', message: seasonError });
    }

    // User voi päivittää vain tänään kirjatun lentopäivän
    if (!isAdminReq(req) && current.rows[0].d !== todayStr()) {
      return res.redirect('/');
    }

    const currentAirfield = current.rows[0].airfield_id;
    const airfieldId = (await validAirfieldId(req.body.airfield_id, currentAirfield)) || currentAirfield;
    const dup = await duplicateError(req.body.date, airfieldId, id);
    if (dup) {
      const state = formStateFromBody(req.body);
      state.id = id;
      return renderForm(req, res, { title: 'Muokkaa lentopäivää', flightDay: state, errors: [dup], airfieldId });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { date, notes } = req.body;
      await client.query(
        'UPDATE flight_days SET date = $1, notes = $2, airfield_id = $3, updated_at = NOW() WHERE id = $4',
        [date, notes || null, airfieldId, id]
      );

      const postedVehicles = postedVehicleTows(req.body);
      if (isAdminReq(req)) {
        // Admin: pyyhi kaikki ja lisää uudet
        await client.query('DELETE FROM flight_day_vehicles WHERE flight_day_id = $1', [id]);
        for (const { vid, towCount } of postedVehicles) {
          if (towCount > 0) {
            await client.query(
              'INSERT INTO flight_day_vehicles (flight_day_id, vehicle_id, tow_count) VALUES ($1, $2, $3)',
              [id, vid, towCount]
            );
          }
        }
      } else {
        // User: päivitä vain postatut (kentän kiinteä ajoneuvo), älä koske muihin ajoneuvoihin
        for (const { vid, towCount } of postedVehicles) {
          await client.query('DELETE FROM flight_day_vehicles WHERE flight_day_id = $1 AND vehicle_id = $2', [id, vid]);
          if (towCount > 0) {
            await client.query(
              'INSERT INTO flight_day_vehicles (flight_day_id, vehicle_id, tow_count) VALUES ($1, $2, $3)',
              [id, vid, towCount]
            );
          }
        }
      }

      await client.query('DELETE FROM flight_day_pilots WHERE flight_day_id = $1', [id]);
      await savePilots(client, id, req.body);

      await client.query('COMMIT');
      await setUserDefaultAirfieldId(req.session.userId, airfieldId);
      res.redirect('/');
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('Flight day update error:', err);
      res.redirect(`/flight-days/${id}/edit`);
    } finally {
      client.release();
    }
  }
);

router.post('/:id/delete', requireAdmin, async (req, res) => {
  const current = await pool.query(`SELECT to_char(date, 'YYYY-MM-DD') AS d FROM flight_days WHERE id = $1`, [parseInt(req.params.id)]);
  if (current.rows[0]) {
    const seasonError = await flightDayDateError(current.rows[0].d);
    if (seasonError) return res.status(403).render('error', { title: 'Kausi suljettu', message: seasonError });
  }
  await pool.query('DELETE FROM flight_days WHERE id = $1', [parseInt(req.params.id)]);
  res.redirect('/flight-days');
});

module.exports = router;
