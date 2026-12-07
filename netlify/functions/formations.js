// Public : sessions de formation ouvertes à la réservation (prestations.html)
const { getDb } = require('./lib/turso');
const { sessionsOuvertes } = require('./lib/formations');

exports.handler = async function () {
  try {
    const sessions = await sessionsOuvertes(getDb());
    return { statusCode: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify({ sessions }) };
  } catch (err) {
    console.error('Erreur formations :', err);
    return { statusCode: 500, body: JSON.stringify({ sessions: [], error: 'Indisponible' }) };
  }
};
