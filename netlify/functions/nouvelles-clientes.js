// Public : vérifie si une personne peut réserver pendant la fermeture aux
// nouvelles clientes, et inscrit les nouvelles clientes sur la liste d'attente
// de réouverture.
const { getDb } = require('./lib/turso');
const { fermeture, autorisee, CREATE_ATTENTE, MESSAGE_FERME } = require('./lib/carnet');

function json(body, statusCode = 200) {
  return { statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) };
}
function txt(v, max) { return String(v == null ? '' : v).trim().slice(0, max); }

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method Not Allowed' };
  try {
    const db = getDb();
    const b = JSON.parse(event.body || '{}');

    if (b.action === 'verifier') {
      const f = await fermeture(db);
      if (!f.active) return json({ autorise: true });
      const ok = await autorisee(db, txt(b.email, 120), txt(b.telephone, 30));
      return json(ok ? { autorise: true } : { autorise: false, message: MESSAGE_FERME });
    }

    if (b.action === 'inscrire') {
      const prenom = txt(b.prenom, 60), nom = txt(b.nom, 60);
      const email = txt(b.email, 120).toLowerCase(), telephone = txt(b.telephone, 30);
      if (!prenom || !email) return json({ error: 'Merci d\'indiquer au moins votre prénom et votre email.' }, 400);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'Adresse email invalide.' }, 400);
      await db.execute(CREATE_ATTENTE);
      const deja = await db.execute({ sql: 'SELECT id FROM attente_nouvelles WHERE lower(email) = ? LIMIT 1', args: [email] });
      if (!deja.rows.length) {
        await db.execute({ sql: 'INSERT INTO attente_nouvelles (prenom, nom, email, telephone) VALUES (?, ?, ?, ?)', args: [prenom, nom, email, telephone] });
      }
      return json({ ok: true });
    }

    return json({ error: 'Action inconnue' }, 400);
  } catch (err) {
    console.error('Erreur nouvelles-clientes :', err);
    return json({ error: 'Une erreur est survenue. Réessayez dans un instant.' }, 500);
  }
};
