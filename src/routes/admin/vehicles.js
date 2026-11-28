const express = require('express');
const { body, validationResult } = require('express-validator');
const { requireAdmin } = require('../../middleware/auth');
const pool = require('../../db/pool');
const { getAllAirfields } = require('../../db/airfields');

const router = express.Router();

const LIST_SQL = `SELECT v.*, a.name AS airfield_name, a.code AS airfield_code
                  FROM vehicles v LEFT JOIN airfields a ON a.id = v.airfield_id
                  ORDER BY v.active DESC, (v.airfield_id IS NULL), a.sort_order, v.name`;

async function renderList(res, errors) {
  const [result, airfields] = await Promise.all([pool.query(LIST_SQL), getAllAirfields()]);
  res.render('admin/vehicles', { title: 'Ajoneuvot', vehicles: result.rows, allAirfields: airfields, errors });
}

// Lomakkeen arvo: lentopaikan id tai tyhjä = satunnainen ajoneuvo (kaikki kentät)
async function parseAirfield(value) {
  const id = parseInt(value, 10);
  if (Number.isNaN(id)) return null;
  const r = await pool.query('SELECT id FROM airfields WHERE id = $1', [id]);
  return r.rows[0] ? id : null;
}

router.get('/', requireAdmin, async (req, res) => {
  await renderList(res, null);
});

router.post('/',
  requireAdmin,
  body('name').trim().notEmpty().withMessage('Nimi vaaditaan'),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return renderList(res, errors.array());
    await pool.query('INSERT INTO vehicles (name, airfield_id) VALUES ($1, $2)',
      [req.body.name, await parseAirfield(req.body.airfield_id)]);
    res.redirect('/admin/vehicles');
  }
);

router.post('/:id',
  requireAdmin,
  body('name').trim().notEmpty().withMessage('Nimi vaaditaan'),
  async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return renderList(res, errors.array());
    const { name, active } = req.body;
    await pool.query(
      'UPDATE vehicles SET name = $1, active = $2, airfield_id = $3 WHERE id = $4',
      [name, active === 'on', await parseAirfield(req.body.airfield_id), parseInt(req.params.id, 10)]
    );
    res.redirect('/admin/vehicles');
  }
);

module.exports = router;
