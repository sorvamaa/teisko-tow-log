const pool = require('./pool');

const ORDER = 'ORDER BY sort_order, id';

async function getAllAirfields(db = pool) {
  const r = await db.query(`SELECT * FROM airfields ${ORDER}`);
  return r.rows;
}

async function getActiveAirfields(db = pool) {
  const r = await db.query(`SELECT * FROM airfields WHERE active = true ${ORDER}`);
  return r.rows;
}

// Käyttäjän oletuskenttä: edellisellä kerralla valittu, jos se on yhä käytössä
async function getUserDefaultAirfieldId(userId, activeAirfields, db = pool) {
  const r = await db.query('SELECT default_airfield_id FROM users WHERE id = $1', [userId]);
  const id = r.rows[0] ? r.rows[0].default_airfield_id : null;
  if (id && activeAirfields.some(a => a.id === id)) return id;
  return activeAirfields[0] ? activeAirfields[0].id : null;
}

async function setUserDefaultAirfieldId(userId, airfieldId, db = pool) {
  await db.query('UPDATE users SET default_airfield_id = $1 WHERE id = $2', [airfieldId, userId]);
}

// Lataa käytössä olevat lentopaikat näkymiä varten. Kun käytössä on vain yksi kenttä,
// multiAirfield = false ja kenttävalinnat piilotetaan.
async function loadAirfields(req, res, next) {
  res.locals.airfields = [];
  res.locals.multiAirfield = false;
  if (!req.session.userId) return next();
  const active = await getActiveAirfields();
  res.locals.airfields = active;
  res.locals.multiAirfield = active.length > 1;
  next();
}

module.exports = {
  getAllAirfields, getActiveAirfields, getUserDefaultAirfieldId, setUserDefaultAirfieldId, loadAirfields
};
