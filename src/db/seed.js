const pool = require('./pool');
const bcrypt = require('bcrypt');

async function seed() {
  try {
    const passwordHash = await bcrypt.hash('admin123', 12);
    await pool.query(
      `INSERT INTO users (name, username, password_hash, role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (username) DO NOTHING`,
      ['Admin', 'admin', passwordHash, 'admin']
    );

    // Lada on Teiskon kiinteä ajoneuvo, muut satunnaisia (kaikki kentät)
    const vehicles = [['Lada', true], ['Markon Tojota', false], ['Extremen Golf', false]];
    for (const [name, fixed] of vehicles) {
      await pool.query(
        `INSERT INTO vehicles (name, airfield_id)
         SELECT $1::varchar, CASE WHEN $2::boolean THEN (SELECT id FROM airfields ORDER BY sort_order, id LIMIT 1) END
         WHERE NOT EXISTS (SELECT 1 FROM vehicles WHERE name = $1::varchar)`,
        [name, fixed]
      );
    }

    console.log('Seed-data lisätty onnistuneesti.');
    console.log('Admin-tunnus: admin / admin123');
  } catch (err) {
    console.error('Seed epäonnistui:', err);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

seed();
