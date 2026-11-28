const express = require('express');
const { body, validationResult } = require('express-validator');
const { requireAdmin } = require('../../middleware/auth');
const pool = require('../../db/pool');

const router = express.Router();

const LIST_SQL = `
  SELECT a.*,
         (SELECT COUNT(*) FROM flight_days fd WHERE fd.airfield_id = a.id)::int AS flight_day_count,
         (SELECT COUNT(*) FROM vehicles v WHERE v.airfield_id = a.id)::int AS vehicle_count,
         (SELECT COUNT(*) FROM expenses e WHERE e.airfield_id = a.id)::int AS expense_count
  FROM airfields a
  ORDER BY a.sort_order, a.id`;

async function renderList(res, errors) {
  const result = await pool.query(LIST_SQL);
  res.render('admin/airfields', { title: 'Lentopaikat', list: result.rows, errors });
}

const validators = [
  body('name').trim().notEmpty().withMessage('Nimi vaaditaan'),
  body('code').trim().customSanitizer(v => String(v || '').toUpperCase()).notEmpty().withMessage('Lyhenne vaaditaan')
    .isLength({ max: 10 }).withMessage('Lyhenne saa olla enintään 10 merkkiä'),
  body('sort_order').optional({ values: 'falsy' }).isInt().withMessage('Järjestyksen pitää olla kokonaisluku')
];

async function codeTaken(code, exceptId) {
  const r = await pool.query('SELECT 1 FROM airfields WHERE UPPER(code) = $1 AND id <> $2', [code, exceptId || 0]);
  return r.rows.length > 0;
}

router.get('/', requireAdmin, async (req, res) => {
  await renderList(res, null);
});

router.post('/', requireAdmin, validators, async (req, res) => {
  const errors = validationResult(req).array();
  const { name, code, sort_order } = req.body;
  if (!errors.length && await codeTaken(code)) errors.push({ msg: `Lyhenne ${code} on jo käytössä.` });
  if (errors.length) return renderList(res, errors);
  await pool.query(
    'INSERT INTO airfields (name, code, active, sort_order) VALUES ($1, $2, true, $3)',
    [name, code, parseInt(sort_order, 10) || 0]
  );
  res.redirect('/admin/airfields');
});

router.post('/:id', requireAdmin, validators, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (Number.isNaN(id)) return res.status(404).render('error', { title: '404', message: 'Lentopaikkaa ei löytynyt.' });
  const errors = validationResult(req).array();
  const { name, code, sort_order } = req.body;
  const active = req.body.active === 'on';
  if (!errors.length && await codeTaken(code, id)) errors.push({ msg: `Lyhenne ${code} on jo käytössä.` });
  if (!errors.length && !active) {
    const others = await pool.query('SELECT COUNT(*)::int AS c FROM airfields WHERE active = true AND id <> $1', [id]);
    if (others.rows[0].c === 0) errors.push({ msg: 'Vähintään yhden lentopaikan pitää olla käytössä.' });
  }
  if (errors.length) return renderList(res, errors);
  await pool.query(
    'UPDATE airfields SET name = $1, code = $2, active = $3, sort_order = $4 WHERE id = $5',
    [name, code, active, parseInt(sort_order, 10) || 0, id]
  );
  res.redirect('/admin/airfields');
});

// Poisto vain, jos lentopaikalla ei ole kirjauksia. Muuten sen voi ottaa pois käytöstä.
router.post('/:id/delete', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const r = await pool.query(`SELECT * FROM (${LIST_SQL}) l WHERE l.id = $1`, [id]);
  const a = r.rows[0];
  if (!a) return res.redirect('/admin/airfields');
  if (a.flight_day_count || a.vehicle_count || a.expense_count) {
    return renderList(res, [{ msg: `Lentopaikalla ${a.name} on kirjauksia, joten sitä ei voi poistaa. Ota se pois käytöstä.` }]);
  }
  const others = await pool.query('SELECT COUNT(*)::int AS c FROM airfields WHERE active = true AND id <> $1', [id]);
  if (a.active && others.rows[0].c === 0) {
    return renderList(res, [{ msg: 'Vähintään yhden lentopaikan pitää olla käytössä.' }]);
  }
  await pool.query('UPDATE users SET default_airfield_id = NULL WHERE default_airfield_id = $1', [id]);
  await pool.query('DELETE FROM airfields WHERE id = $1', [id]);
  res.redirect('/admin/airfields');
});

module.exports = router;
