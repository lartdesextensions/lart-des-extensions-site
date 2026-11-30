// Espace cliente : création de compte (email + mot de passe), confirmation de
// l'adresse email, connexion, mot de passe oublié, et historique des rendez-vous
// avec « reprendre rendez-vous pour la même prestation ».
//
// Sécurité :
//  - mots de passe chiffrés (scrypt + sel), jamais stockés en clair ;
//  - l'adresse email doit être confirmée (lien reçu par email) avant de voir
//    l'historique : impossible de consulter les rendez-vous de quelqu'un
//    d'autre en créant un compte avec son adresse ;
//  - session signée côté serveur ; un changement de mot de passe déconnecte
//    toutes les sessions ;
//  - 5 mauvais mots de passe = compte bloqué 15 minutes.

const crypto = require('crypto');
const { getDb } = require('./lib/turso');
const { sendCompteEmail } = require('./lib/email');
const { chargerCatalogue, decouper } = require('./lib/catalogue');

const SITE = 'https://lartdesextensions.fr';
const SESSION_MS = 90 * 24 * 60 * 60 * 1000;   // 90 jours
const LIEN_VERIF_MS = 48 * 60 * 60 * 1000;     // 48 h
const LIEN_RESET_MS = 60 * 60 * 1000;          // 1 h
const ECHECS_MAX = 5;
const BLOCAGE_MS = 15 * 60 * 1000;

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
  if (!tablePrete) { await d.execute(CREATE); tablePrete = true; }
  return d;
}

function json(body, statusCode = 200) {
  return { statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(body) };
}
function txt(v, max) { return String(v == null ? '' : v).trim().slice(0, max); }
function emailOk(e) { return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e); }
function jeton() { return crypto.randomBytes(24).toString('hex'); }
function hashJeton(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }

function chiffrer(mdp, sel) {
  return new Promise((ok, ko) => crypto.scrypt(String(mdp), sel, 64, (err, key) => err ? ko(err) : ok(key.toString('hex'))));
}
async function mdpCorrect(mdp, compte) {
  const h = await chiffrer(mdp, compte.mdp_sel);
  const a = Buffer.from(h, 'hex'), b = Buffer.from(String(compte.mdp_hash), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function mdpValide(mdp) { return typeof mdp === 'string' && mdp.length >= 8 && mdp.length <= 200; }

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

function profil(c) {
  return { prenom: c.prenom || '', nom: c.nom || '', email: c.email, telephone: c.telephone || '' };
}

async function envoyerVerification(c, jetonClair) {
  const lien = `${SITE}/.netlify/functions/compte?verifier=${jetonClair}`;
  return sendCompteEmail(c.email, c.prenom, 'Confirmez votre adresse email', [
    'Merci d\'avoir créé votre espace cliente sur lartdesextensions.fr.',
    'Pour l\'activer et retrouver vos rendez-vous, confirmez votre adresse email (lien valable 48 heures) :'
  ], lien, 'Confirmer mon adresse email');
}

// ── Historique des rendez-vous ──
const JOURS_FR = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const MOIS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
function libelleDate(d) {
  const [y, m, j] = String(d).split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, j)).getUTCDay();
  return `${JOURS_FR[dow]} ${j} ${MOIS_FR[m - 1]} ${y}`;
}
function aujourdhui() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// « Nouvelle pose - 40 bandes classiques » + « Nouvelle pose - 6 bandes
// classiques (à l'unité) » s'affichent pour la cliente comme une seule ligne
// « Nouvelle pose - 46 bandes classiques » : elle voit son nombre total de
// bandes / mèches, jamais le détail du tarif à l'unité.
const UNITE_RE = /\s*\(à l'unité\)\s*$/i;
const QTE_RE = /^(.*?)\s+-\s+(\d+)(?:\s+(bandes? classiques?|bandes? injectées?|mèches?|bandes?))?\s*$/i;
function uniteNormalisee(u) {
  u = String(u || '').toLowerCase();
  if (/classique/.test(u)) return 'bandes classiques';
  if (/inject/.test(u)) return 'bandes injectées';
  if (/mèche/.test(u)) return 'mèches';
  if (/bande/.test(u)) return 'bandes';
  return '';
}
function regrouperBandes(noms) {
  const affichage = [], groupes = {}, ajustements = [];
  noms.forEach(nom => {
    const aLUnite = UNITE_RE.test(nom);
    const m = nom.replace(UNITE_RE, '').match(QTE_RE);
    if (!m) { affichage.push(nom); return; }
    const unite = uniteNormalisee(m[3]) || (/kératine/i.test(m[1]) ? 'mèches' : '');
    const cle = m[1].trim().toLowerCase() + '|' + unite;
    if (!groupes[cle]) {
      groupes[cle] = { prefixe: m[1].trim(), unite, total: 0, unites: 0, place: affichage.length };
      affichage.push(null);
    }
    groupes[cle].total += Number(m[2]);
    if (aLUnite) groupes[cle].unites += Number(m[2]);
  });
  Object.values(groupes).forEach(g => {
    const libelle = `${g.prefixe} - ${g.total}${g.unite ? ' ' + g.unite : ''}`;
    affichage[g.place] = libelle;
    if (g.unites) ajustements.push(`${g.total}${g.unite ? ' ' + g.unite : ''}`);
  });
  return { affichage, ajustements };
}

async function historique(d, email) {
  const res = await d.execute({
    sql: `SELECT id, prestation_nom, date, heure, duree_min, prix, statut, acompte_paye, montant_paye, message, groupe_id
          FROM reservations WHERE lower(trim(email)) = ? ORDER BY date DESC, heure ASC`,
    args: [email]
  });
  // Réservations en ligne jamais payées : ce ne sont pas de vrais rendez-vous
  const rows = res.rows.filter(r => !(r.statut === 'en_attente' && !Number(r.acompte_paye) && !(Number(r.montant_paye) > 0)));

  let catalogue = null;
  try { catalogue = await chargerCatalogue(); } catch (e) { console.error('Catalogue illisible :', e.message); }
  const durees = (catalogue && catalogue.__durees) || {};

  const groupes = {}, ordre = [];
  rows.forEach(r => {
    const k = r.groupe_id || ('id' + r.id);
    if (!groupes[k]) { groupes[k] = []; ordre.push(k); }
    groupes[k].push(r);
  });
  const auj = aujourdhui();
  return ordre.map(k => {
    const lignes = groupes[k].sort((a, b) => String(a.heure).localeCompare(String(b.heure)));
    const r0 = lignes[0];
    const noms = [];
    lignes.forEach(l => decouper(l.prestation_nom).forEach(p => noms.push(p.nom)));
    const { affichage, ajustements } = regrouperBandes(noms);
    // Panier pour « reprendre rendez-vous » : prix et durées actuels du site.
    // Les bandes / mèches facturées à l'unité ne sont jamais réservables en
    // ligne (tarif réservé au salon) : le nombre exact est ajusté au salon.
    const panier = [], indisponibles = [];
    noms.forEach(nom => {
      if (UNITE_RE.test(nom)) return;
      if (catalogue && Object.prototype.hasOwnProperty.call(catalogue, nom)) {
        panier.push({ nom, prix: catalogue[nom], duree_min: durees[nom] || 0 });
      } else {
        indisponibles.push(nom);
      }
    });
    const annule = lignes.every(l => l.statut === 'annule');
    const pasVenue = lignes.some(l => String(l.message || '').startsWith('[Pas venue]'));
    return {
      date: r0.date,
      date_libelle: libelleDate(r0.date),
      heure: r0.heure,
      prestations: affichage,
      ajustements,
      prix: lignes.reduce((s, l) => s + (Number(l.prix) || 0), 0),
      statut: pasVenue ? 'pas_venue' : (annule ? 'annule' : (r0.date >= auj ? 'a_venir' : 'passe')),
      panier,
      indisponibles
    };
  });
}

exports.handler = async function (event) {
  try {
    const d = await db();

    // Lien de confirmation reçu par email
    const q = event.queryStringParameters || {};
    if (event.httpMethod === 'GET' && q.verifier) {
      const r = await d.execute({ sql: 'SELECT * FROM comptes_clientes WHERE jeton_verif = ?', args: [hashJeton(q.verifier)] });
      const c = r.rows[0];
      let etat = 'lien_invalide';
      if (c && Number(c.jeton_verif_exp) > Date.now()) {
        await d.execute({ sql: 'UPDATE comptes_clientes SET verifie = 1, jeton_verif = NULL, jeton_verif_exp = NULL WHERE id = ?', args: [c.id] });
        etat = 'verifie';
      } else if (c && Number(c.verifie)) {
        etat = 'verifie';
      }
      return { statusCode: 302, headers: { Location: `/compte.html?etat=${etat}` }, body: '' };
    }

    if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method Not Allowed' };
    const b = JSON.parse(event.body || '{}');
    const action = b.action;

    if (action === 'inscription') {
      const email = txt(b.email, 120).toLowerCase();
      const prenom = txt(b.prenom, 60), nom = txt(b.nom, 60), telephone = txt(b.telephone, 30);
      if (!prenom || !nom || !email || !telephone) return json({ error: 'Merci de remplir prénom, nom, email et téléphone.' }, 400);
      if (!emailOk(email)) return json({ error: 'Adresse email invalide.' }, 400);
      if (!mdpValide(b.motdepasse)) return json({ error: 'Le mot de passe doit contenir au moins 8 caractères.' }, 400);

      const exist = (await d.execute({ sql: 'SELECT * FROM comptes_clientes WHERE email = ?', args: [email] })).rows[0];
      if (exist && Number(exist.verifie)) {
        return json({ error: 'Un compte existe déjà avec cette adresse. Connectez-vous, ou utilisez « Mot de passe oublié ».' }, 409);
      }
      const sel = crypto.randomBytes(16).toString('hex');
      const hash = await chiffrer(b.motdepasse, sel);
      const t = jeton();
      const exp = Date.now() + LIEN_VERIF_MS;
      if (exist) {
        await d.execute({
          sql: 'UPDATE comptes_clientes SET prenom = ?, nom = ?, telephone = ?, mdp_hash = ?, mdp_sel = ?, jeton_verif = ?, jeton_verif_exp = ? WHERE id = ?',
          args: [prenom, nom, telephone, hash, sel, hashJeton(t), exp, exist.id]
        });
      } else {
        await d.execute({
          sql: 'INSERT INTO comptes_clientes (email, prenom, nom, telephone, mdp_hash, mdp_sel, jeton_verif, jeton_verif_exp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          args: [email, prenom, nom, telephone, hash, sel, hashJeton(t), exp]
        });
      }
      const envoi = await envoyerVerification({ email, prenom }, t);
      if (!envoi.ok) return json({ error: "Le compte est créé, mais l'email de confirmation n'a pas pu partir. Contactez le salon au 07 80 96 38 23." }, 502);
      return json({ ok: true });
    }

    if (action === 'renvoyer') {
      const email = txt(b.email, 120).toLowerCase();
      const c = (await d.execute({ sql: 'SELECT * FROM comptes_clientes WHERE email = ?', args: [email] })).rows[0];
      if (c && !Number(c.verifie)) {
        const t = jeton();
        await d.execute({ sql: 'UPDATE comptes_clientes SET jeton_verif = ?, jeton_verif_exp = ? WHERE id = ?', args: [hashJeton(t), Date.now() + LIEN_VERIF_MS, c.id] });
        await envoyerVerification(c, t);
      }
      return json({ ok: true });
    }

    if (action === 'connexion') {
      const email = txt(b.email, 120).toLowerCase();
      const c = (await d.execute({ sql: 'SELECT * FROM comptes_clientes WHERE email = ?', args: [email] })).rows[0];
      const refus = json({ error: 'Email ou mot de passe incorrect.' }, 401);
      if (!c) return refus;
      if (Number(c.bloque_jusqua) > Date.now()) {
        return json({ error: 'Trop de tentatives. Réessayez dans quelques minutes, ou utilisez « Mot de passe oublié ».' }, 429);
      }
      if (!(await mdpCorrect(String(b.motdepasse || ''), c))) {
        const echecs = (Number(c.echecs) || 0) + 1;
        await d.execute({
          sql: 'UPDATE comptes_clientes SET echecs = ?, bloque_jusqua = ? WHERE id = ?',
          args: [echecs >= ECHECS_MAX ? 0 : echecs, echecs >= ECHECS_MAX ? Date.now() + BLOCAGE_MS : 0, c.id]
        });
        return refus;
      }
      await d.execute({ sql: 'UPDATE comptes_clientes SET echecs = 0, bloque_jusqua = 0 WHERE id = ?', args: [c.id] });
      if (!Number(c.verifie)) return json({ error: 'non_verifie' }, 403);
      return json({ ok: true, token: creerSession(c), profil: profil(c) });
    }

    if (action === 'oubli') {
      const email = txt(b.email, 120).toLowerCase();
      const c = (await d.execute({ sql: 'SELECT * FROM comptes_clientes WHERE email = ?', args: [email] })).rows[0];
      if (c) {
        const t = jeton();
        await d.execute({ sql: 'UPDATE comptes_clientes SET jeton_reset = ?, jeton_reset_exp = ? WHERE id = ?', args: [hashJeton(t), Date.now() + LIEN_RESET_MS, c.id] });
        await sendCompteEmail(c.email, c.prenom, 'Nouveau mot de passe', [
          'Vous avez demandé à changer le mot de passe de votre espace cliente.',
          'Cliquez sur le bouton ci-dessous pour en choisir un nouveau (lien valable 1 heure). Si vous n\'êtes pas à l\'origine de cette demande, ignorez simplement cet email.'
        ], `${SITE}/compte.html?reset=${t}`, 'Choisir un nouveau mot de passe');
      }
      // Même réponse que le compte existe ou non
      return json({ ok: true });
    }

    if (action === 'reinit') {
      if (!mdpValide(b.motdepasse)) return json({ error: 'Le mot de passe doit contenir au moins 8 caractères.' }, 400);
      const c = (await d.execute({ sql: 'SELECT * FROM comptes_clientes WHERE jeton_reset = ?', args: [hashJeton(b.jeton || '')] })).rows[0];
      if (!c || Number(c.jeton_reset_exp) < Date.now()) return json({ error: 'Ce lien a expiré. Refaites une demande de mot de passe oublié.' }, 400);
      const sel = crypto.randomBytes(16).toString('hex');
      const hash = await chiffrer(b.motdepasse, sel);
      // Le lien reçu par email prouve aussi l'adresse : le compte est confirmé.
      await d.execute({
        sql: 'UPDATE comptes_clientes SET mdp_hash = ?, mdp_sel = ?, jeton_reset = NULL, jeton_reset_exp = NULL, verifie = 1, version = version + 1, echecs = 0, bloque_jusqua = 0 WHERE id = ?',
        args: [hash, sel, c.id]
      });
      const c2 = (await d.execute({ sql: 'SELECT * FROM comptes_clientes WHERE id = ?', args: [c.id] })).rows[0];
      return json({ ok: true, token: creerSession(c2), profil: profil(c2) });
    }

    if (action === 'moi') {
      const c = await compteDeSession(event, d);
      if (!c) return json({ error: 'Session expirée, reconnectez-vous.' }, 401);
      return json({ ok: true, profil: profil(c), rdv: await historique(d, String(c.email).toLowerCase()) });
    }

    if (action === 'profil') {
      const c = await compteDeSession(event, d);
      if (!c) return json({ error: 'Session expirée, reconnectez-vous.' }, 401);
      const prenom = txt(b.prenom, 60) || c.prenom, nom = txt(b.nom, 60) || c.nom, telephone = txt(b.telephone, 30) || c.telephone;
      await d.execute({ sql: 'UPDATE comptes_clientes SET prenom = ?, nom = ?, telephone = ? WHERE id = ?', args: [prenom, nom, telephone, c.id] });
      return json({ ok: true, profil: { prenom, nom, email: c.email, telephone } });
    }

    return json({ error: 'Action inconnue' }, 400);
  } catch (err) {
    console.error('Erreur compte :', err);
    return json({ error: 'Une erreur est survenue. Réessayez dans un instant.' }, 500);
  }
};
