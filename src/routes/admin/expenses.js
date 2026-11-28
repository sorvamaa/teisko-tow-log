const express = require('express');
const { body, validationResult } = require('express-validator');
const { requireAdmin } = require('../../middleware/auth');
const pool = require('../../db/pool');
const { getAllAirfields } = require('../../db/airfields');

const router = express.Router();

const LIST_SQL = `SELECT e.id, to_char(e.date, 'YYYY-MM-DD') AS date_str, e.date, e.amount,
                         e.purchased_by, e.description, e.note, e.recorded_by, e.created_at,
                         e.airfield_id, a.code AS airfield_code
                  FROM expenses e LEFT JOIN airfields a ON a.id = e.airfield_id
                  ORDER BY e.date DESC, e.created_at DESC`;

async function renderList(res, errors) {
  const [result, allAirfields] = await Promise.all([pool.query(LIST_SQL), getAllAirfields()]);
  res.render('admin/expenses', { title: 'Kulut', expenses: result.rows, allAirfields, errors });
}

// Lomakkeen arvo: lentopaikan id tai tyhjä = yhteinen kulu
async function parseAirfield(value) {
  const id = parseInt(value, 10);
  if (Number.isNaN(id)) return null;
  const r = await pool.query('SELECT id FROM airfields WHERE id = $1', [id]);
  return r.rows[0] ? id : null;
}

const expenseValidators = [
  body('date').isDate().withMessage('Päivämäärä vaaditaan'),
  body('amount').isFloat({ min: 0.01 }).withMessage('Summa vaaditaan'),
  body('purchased_by').trim().notEmpty().withMessage('Hankkija vaaditaan'),
  body('description').trim().notEmpty().withMessage('Kuvaus vaaditaan')
];

router.get('/', requireAdmin, async (req, res) => {
  await renderList(res, null);
});

router.post('/', requireAdmin, expenseValidators, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return renderList(res, errors.array());
  }

  const { date, amount, purchased_by, description, note } = req.body;
  await pool.query(
    `INSERT INTO expenses (date, amount, purchased_by, description, note, recorded_by, airfield_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [date, amount, purchased_by, description, note || null, req.session.userId, await parseAirfield(req.body.airfield_id)]
  );
  res.redirect('/admin/expenses');
});

router.post('/:id', requireAdmin, expenseValidators, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (Number.isNaN(id)) {
    return res.status(404).render('error', { title: '404', message: 'Kulua ei löytynyt.' });
  }

  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return renderList(res, errors.array());
  }

  const { date, amount, purchased_by, description, note } = req.body;
  await pool.query(
    `UPDATE expenses
     SET date = $1, amount = $2, purchased_by = $3, description = $4, note = $5, airfield_id = $6
     WHERE id = $7`,
    [date, amount, purchased_by, description, note || null, await parseAirfield(req.body.airfield_id), id]
  );
  res.redirect('/admin/expenses');
});

router.post('/:id/delete', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (Number.isNaN(id)) {
    return res.status(404).render('error', { title: '404', message: 'Kulua ei löytynyt.' });
  }
  await pool.query('DELETE FROM expenses WHERE id = $1', [id]);
  res.redirect('/admin/expenses');
});

module.exports = router;
