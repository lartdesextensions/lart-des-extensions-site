// Comptes clientes : table, session signée (partagé entre compte.js et le paiement)
const crypto = require('crypto');
const { getDb } = require('./turso');

const SESSION_MS = 90 * 24 * 60 * 60 * 1000;   // 90 jours

const CREATE = `CREATE TABLE IF NOT EXISTS comptes_clientes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  prenom TEXT, nom TEXT, telephone TEXT,
  mdp_hash TEXT NOT NULL, mdp_sel TEXT NOT NULL,
  verifie INTEGER DEFAULT 0,
  jeton_verif TEXT, jeton_verif_exp INTEGER,
  jeton_reset TEXT, jeton_reset_exp INTEGER,
  version INTEGER DEFAULT 1,
  echecs INTEGER DEFAULT 0, bloque_jusqua INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP)`;
let tablePrete = false;
async function db() {
  const d = getDb();
  if (!tablePrete) {
    await d.execute(CREATE);
    // Référence du client chez Stripe (aucune donnée de carte n'est stockée ici)
    try { await d.execute('ALTER TABLE comptes_clientes ADD COLUMN stripe_customer_id TEXT'); }
    catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; }
    tablePrete = true;
  }
  return d;
}

// ── Session signée ──
function secret() {
  const base = process.env.ADMIN_SESSION_SECRET || process.env.TURSO_AUTH_TOKEN || '';
  if (!base) throw new Error('Secret de session manquant');
  return crypto.createHash('sha256').update('lart-cliente-session:' + base).digest();
}
function b64(buf) { return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'); }
function creerSession(compte) {
  const payload = b64(JSON.stringify({ id: Number(compte.id), v: Number(compte.version) || 1, exp: Date.now() + SESSION_MS }));
  return payload + '.' + b64(crypto.createHmac('sha256', secret()).update(payload).digest());
}
async function compteDeSession(event, d) {
  const h = event.headers || {};
  const auth = h.authorization || h.Authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const attendu = b64(crypto.createHmac('sha256', secret()).update(payload).digest());
  const a = Buffer.from(sig || ''), b = Buffer.from(attendu);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let p;
  try { p = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString()); } catch (e) { return null; }
  if (!p || Date.now() > p.exp) return null;
  const r = await d.execute({ sql: 'SELECT * FROM comptes_clientes WHERE id = ?', args: [p.id] });
  const c = r.rows[0];
  if (!c || Number(c.version) !== Number(p.v) || !Number(c.verifie)) return null;
  return c;
}

module.exports = { db, creerSession, compteDeSession };
