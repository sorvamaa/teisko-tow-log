const pool = require('./pool');

const SEASON_COLS = `*, to_char(start_date, 'YYYY-MM-DD') AS start_str, to_char(end_date, 'YYYY-MM-DD') AS end_str`;

async function getAllSeasons(db = pool) {
  const r = await db.query(`SELECT ${SEASON_COLS} FROM seasons ORDER BY start_date DESC`);
  return r.rows;
}

async function getSeason(id, db = pool) {
  const r = await db.query(`SELECT ${SEASON_COLS} FROM seasons WHERE id = $1`, [id]);
  return r.rows[0] || null;
}

async function getOpenSeason(db = pool) {
  const r = await db.query(`SELECT ${SEASON_COLS} FROM seasons WHERE end_date IS NULL LIMIT 1`);
  return r.rows[0] || null;
}

// Kausi, jolle annettu päivämäärä (YYYY-MM-DD) kuuluu
async function getSeasonForDate(date, db = pool) {
  const r = await db.query(
    `SELECT ${SEASON_COLS} FROM seasons
     WHERE $1::date >= start_date AND (end_date IS NULL OR $1::date <= end_date)
     ORDER BY start_date DESC LIMIT 1`,
    [date]
  );
  return r.rows[0] || null;
}

// Palauttaa virheilmoituksen, jos lentopäivää ei saa kirjata tälle päivälle
async function flightDayDateError(date, db = pool) {
  const season = await getSeasonForDate(date, db);
  if (!season) return 'Päivämäärä ei kuulu millekään kaudelle.';
  if (season.end_date) return `${season.name} on suljettu. Suljetulle kaudelle ei voi kirjata tai muokata lentopäiviä.`;
  return null;
}

const fmtDate = (s) => {
  const [y, m, d] = s.split('-');
  return `${parseInt(d, 10)}.${parseInt(m, 10)}.`;
};

// Kauden maksutilanne pilotti kerrallaan
async function computeBalances(season, db = pool) {
  const priceDaily = parseFloat(season.price_daily);
  const priceSeason = parseFloat(season.price_season);
  const pricePerTow = parseFloat(season.price_per_tow);

  const [flights, payments, exemptions, airfieldRows] = await Promise.all([
    db.query(
      `SELECT p.id AS pilot_id, p.name, p.billing_type, to_char(fd.date, 'YYYY-MM-DD') AS date,
              fd.airfield_id, COALESCE(fdp.tow_count, 0) AS tow_count
       FROM flight_day_pilots fdp
       JOIN flight_days fd ON fd.id = fdp.flight_day_id
       JOIN pilots p ON p.id = fdp.pilot_id
       WHERE fd.date >= $1 AND ($2::date IS NULL OR fd.date <= $2)
       ORDER BY fd.date`,
      [season.start_str, season.end_str]
    ),
    db.query(
      `SELECT pm.id, pm.pilot_id, p.name, p.billing_type, pm.type, pm.amount, to_char(pm.date, 'YYYY-MM-DD') AS date
       FROM payments pm JOIN pilots p ON p.id = pm.pilot_id
       WHERE pm.season_id = $1`,
      [season.id]
    ),
    db.query('SELECT pilot_id, reason FROM season_exemptions WHERE season_id = $1', [season.id]),
    db.query('SELECT id, name, code, active, sort_order FROM airfields ORDER BY sort_order, id')
  ]);
  const airfields = airfieldRows.rows;
  const codeOf = new Map(airfields.map(a => [a.id, a.code]));
  const orderOf = new Map(airfields.map((a, i) => [a.id, i]));

  const exemptMap = new Map(exemptions.rows.map(e => [e.pilot_id, e.reason]));
  const byPilot = new Map();
  const get = (row) => {
    if (!byPilot.has(row.pilot_id)) {
      byPilot.set(row.pilot_id, {
        pilotId: row.pilot_id, name: row.name, billingType: row.billing_type,
        dates: [], dateFields: new Map(), tows: 0, towsByAirfield: {},
        dailyPaid: 0, dailyCount: 0, seasonPass: null, perTowPaid: 0, totalPaid: 0
      });
    }
    return byPilot.get(row.pilot_id);
  };

  // Lentopäivät lasketaan päivämäärinä: sama päivä molemmilla kentillä on yksi lentopäivä.
  flights.rows.forEach(f => {
    const b = get(f);
    if (!b.dateFields.has(f.date)) b.dateFields.set(f.date, new Set());
    b.dateFields.get(f.date).add(f.airfield_id);
    const t = parseInt(f.tow_count, 10);
    b.tows += t;
    b.towsByAirfield[f.airfield_id] = (b.towsByAirfield[f.airfield_id] || 0) + t;
  });
  payments.rows.forEach(p => {
    const b = get(p);
    const amt = parseFloat(p.amount);
    b.totalPaid += amt;
    if (p.type === 'season') b.seasonPass = p.date;
    else if (p.type === 'daily') { b.dailyPaid += amt; b.dailyCount++; }
    else b.perTowPaid += amt;
  });

  const byOrder = (x, y) => (orderOf.get(x) ?? 999) - (orderOf.get(y) ?? 999);
  const usedAirfieldIds = new Set();
  const rows = [...byPilot.values()].map(b => {
    b.dates = [...b.dateFields.keys()].sort();
    b.days = b.dates.length;
    // Jakopaino kentittäin (luku 5.1): päivä molemmilla kentillä = puolet kummallekin
    b.daysByAirfield = {};
    b.dayCountByAirfield = {};
    b.dateFields.forEach(set => {
      set.forEach(id => {
        b.daysByAirfield[id] = (b.daysByAirfield[id] || 0) + 1 / set.size;
        b.dayCountByAirfield[id] = (b.dayCountByAirfield[id] || 0) + 1;
      });
    });
    b.airfieldIds = Object.keys(b.dayCountByAirfield).map(Number).sort(byOrder);
    b.airfieldIds.forEach(id => usedAirfieldIds.add(id));
    b.multiField = b.airfieldIds.length > 1;
    b.dayCountLabel = b.airfieldIds.map(id => `${codeOf.get(id)} ${b.dayCountByAirfield[id]}`).join(', ');
    b.exempt = exemptMap.has(b.pilotId);
    b.exemptReason = exemptMap.get(b.pilotId) || null;
    b.owed = 0;
    b.due = 0;
    b.suggestSeasonPass = false;
    b.unpaidDays = 0;

    if (b.billingType === 'per_tow') {
      b.due = b.tows * pricePerTow;
      b.owed = b.exempt ? 0 : Math.max(0, b.due - b.totalPaid);
    } else if (b.seasonPass || b.exempt) {
      b.owed = 0;
    } else {
      b.due = b.days * priceDaily;
      b.owed = Math.max(0, b.due - b.dailyPaid);
      b.unpaidDays = Math.max(0, b.days - b.dailyCount);
      b.suggestSeasonPass = b.owed >= priceSeason;
    }

    if (b.exempt) b.status = 'exempt';
    else if (b.owed > 0) b.status = 'owes';
    else if (b.days === 0 && b.billingType !== 'per_tow') b.status = 'no_flights';
    else b.status = 'ok';

    b.dateLabels = b.dates.map(d => {
      if (!b.multiField) return fmtDate(d);
      const codes = [...b.dateFields.get(d)].sort(byOrder).map(id => codeOf.get(id));
      return `${fmtDate(d)} ${codes.join('+')}`;
    });
    delete b.dateFields;
    return b;
  });

  rows.sort((a, b) => (b.owed - a.owed) || a.name.localeCompare(b.name, 'fi'));

  const totalOwed = rows.reduce((s, r) => s + r.owed, 0);
  const totalOwedWithPasses = rows.reduce((s, r) => s + (r.suggestSeasonPass ? priceSeason : r.owed), 0);
  return {
    rows, totalOwed, totalOwedWithPasses, priceDaily, priceSeason, pricePerTow,
    payments: payments.rows, airfields, usedAirfieldIds
  };
}

// Rajaa maksutilanteen rivit pilotteihin, jotka ovat lentäneet annetulla kentällä.
// Pilotin velka pysyy kokonaisena (velka on pilotin, ei kentän).
function filterBalancesByAirfield(balances, airfieldId) {
  if (!airfieldId) return balances;
  const rows = balances.rows.filter(r => r.airfieldIds.includes(airfieldId));
  return {
    ...balances,
    rows,
    totalOwed: rows.reduce((s, r) => s + r.owed, 0),
    totalOwedWithPasses: rows.reduce((s, r) => s + (r.suggestSeasonPass ? balances.priceSeason : r.owed), 0)
  };
}

// Jakaa kauden maksut kentille laskennallisesti (vaatimusmäärittely 1.2, luku 5).
// Päivämaksut ja kausikortit jaetaan pilotin lentopäivien suhteessa, hinausmaksut
// hinausmäärien suhteessa (jos hinauksia ei ole kirjattu, lentopäivien suhteessa).
// Osuudet pyöristetään senttiin ja pyöristysero lisätään suurimmalle osuudelle.
// Maksut, joita ei voi kohdistaa (ei lentopäiviä), menevät kohdistamattomiin.
function allocateIncome(balances) {
  const orderOf = new Map(balances.airfields.map((a, i) => [a.id, i]));
  const byPilot = new Map(balances.rows.map(r => [r.pilotId, r]));
  const emptyBucket = () => ({ cents: 0, byType: {} });
  const fields = new Map();
  const unallocated = emptyBucket();
  const add = (bucket, type, cents) => {
    bucket.cents += cents;
    bucket.byType[type] = (bucket.byType[type] || 0) + cents;
  };
  const positive = (obj) => Object.keys(obj || {}).map(Number).filter(id => obj[id] > 0);

  balances.payments.forEach(p => {
    const cents = Math.round(parseFloat(p.amount) * 100);
    const r = byPilot.get(p.pilot_id);
    let weights = {};
    if (r) {
      weights = (p.type === 'per_tow' && positive(r.towsByAirfield).length) ? r.towsByAirfield : r.daysByAirfield;
    }
    const ids = positive(weights).sort((x, y) => (orderOf.get(x) ?? 999) - (orderOf.get(y) ?? 999));
    const total = ids.reduce((s, id) => s + weights[id], 0);
    if (!total) { add(unallocated, p.type, cents); return; }

    const shares = ids.map(id => Math.round(cents * weights[id] / total));
    let largest = 0;
    ids.forEach((id, i) => { if (weights[id] > weights[ids[largest]]) largest = i; });
    shares[largest] += cents - shares.reduce((s, c) => s + c, 0);
    ids.forEach((id, i) => {
      if (!fields.has(id)) fields.set(id, emptyBucket());
      add(fields.get(id), p.type, shares[i]);
    });
  });

  const toEur = (b) => ({
    total: b.cents / 100,
    byType: Object.fromEntries(Object.entries(b.byType).map(([k, v]) => [k, v / 100]))
  });
  const byAirfield = new Map([...fields.entries()].map(([id, b]) => [id, toEur(b)]));
  return { byAirfield, unallocated: toEur(unallocated) };
}

const eur = (n) => `${Number.isInteger(n) ? n : n.toFixed(2).replace('.', ',')} €`;

function messageFor(row, season) {
  const first = row.name.split(' ')[0];
  const lines = [];
  if (row.billingType === 'per_tow') {
    lines.push(`Hei! Hinauskirjanpidon mukaan kaudella ${season.name.replace(/^Kausi\s*/i, '')} hinauksia on kirjattu ${row.tows} kpl (${eur(parseFloat(season.price_per_tow))}/hinaus), yhteensä ${eur(row.due)}.`);
    if (row.totalPaid > 0) lines.push(`Maksettu ${eur(row.totalPaid)}, joten avoinna on ${eur(row.owed)}.`);
    else lines.push(`Avoinna on ${eur(row.owed)}.`);
  } else {
    const paidPart = row.dailyCount > 0 ? `, joista ${row.dailyCount} on maksettu` : '';
    lines.push(`Hei ${first}! Hinauskirjanpidon mukaan sinulla on kaudelta ${season.name.replace(/^Kausi\s*/i, '')} ${row.days} lentopäivää (${row.dateLabels.join(', ')})${paidPart}.`);
    lines.push(`Päivämaksuina avoinna on ${eur(row.owed)} (${row.unpaidDays} × ${eur(parseFloat(season.price_daily))}).`);
    if (row.suggestSeasonPass) lines.push(`Kausikortti ${eur(parseFloat(season.price_season))} kattaa kaikki kauden lentopäivät, joten se on edullisempi vaihtoehto.`);
  }
  if (season.payment_instructions) lines.push(season.payment_instructions.trim());
  lines.push('Kiitos!');
  return lines.join('\n');
}

function summaryMessage(rows, season) {
  const owing = rows.filter(r => r.status === 'owes');
  const lines = [`Hinaukset – ${season.name}: avoimet maksut`];
  owing.forEach(r => {
    const alt = r.suggestSeasonPass ? ` (tai kausikortti ${eur(parseFloat(season.price_season))})` : '';
    lines.push(`• ${r.name}: ${eur(r.owed)}${alt}`);
  });
  if (season.payment_instructions) lines.push('', season.payment_instructions.trim());
  return lines.join('\n');
}

// Kauden pilottiyhteenveto kausiraporttiin (laskettu computeBalances-riveistä)
function pilotSummary(rows) {
  const byName = (a, b) => a.name.localeCompare(b.name, 'fi');
  const normal = rows.filter(r => r.billingType !== 'per_tow');
  const flown = normal.filter(r => r.days > 0);
  const perTow = rows.filter(r => r.billingType === 'per_tow').sort(byName);
  const seasonPass = normal.filter(r => r.seasonPass && !r.exempt).sort(byName);
  const daily = normal.filter(r => r.dailyCount > 0 && !r.exempt).sort(byName);
  const exempt = rows.filter(r => r.exempt).sort(byName);

  // Mahdolliset kirjausvirheet: maksu ilman vastaavaa lentopäivää
  const checks = [];
  normal.forEach(r => {
    if (r.seasonPass && r.days === 0) checks.push({ name: r.name, text: 'kausikortti maksettu, ei kirjattuja lentopäiviä' });
    if (r.dailyCount > r.days) checks.push({ name: r.name, text: `päivämaksuja ${r.dailyCount}, lentopäiviä ${r.days}` });
    if (r.seasonPass && r.dailyCount > 0) checks.push({ name: r.name, text: `kausikortin lisäksi ${r.dailyCount} päivämaksua` });
  });
  checks.sort(byName);

  return {
    pilotsFlown: flown.length,
    perTow: perTow.map(r => ({ name: r.name, days: r.days, tows: r.tows, paid: r.totalPaid })),
    seasonPass: {
      count: seasonPass.length,
      total: seasonPass.reduce((s, r) => s + r.totalPaid - r.dailyPaid - r.perTowPaid, 0),
      flown: seasonPass.filter(r => r.days > 0).length,
      names: seasonPass.map(r => r.name)
    },
    daily: {
      count: daily.reduce((s, r) => s + r.dailyCount, 0),
      total: daily.reduce((s, r) => s + r.dailyPaid, 0),
      pilots: daily.length,
      list: daily.map(r => ({ name: r.name, count: r.dailyCount, days: r.days }))
    },
    exempt: exempt.map(r => ({ name: r.name, days: r.days, reason: r.exemptReason })),
    checks
  };
}

module.exports = {
  getAllSeasons, getSeason, getOpenSeason, getSeasonForDate, flightDayDateError,
  computeBalances, filterBalancesByAirfield, allocateIncome, pilotSummary, messageFor, summaryMessage, eur
};
