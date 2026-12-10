// Calcul des créneaux libres côté serveur, avec exactement les mêmes règles que
// le calendrier de reservation.html (horaires de la semaine, fermetures et
// ouvertures exceptionnelles, réservations payées, blocages horaires).
// Utilisé par la liste d'attente.

const crypto = require('crypto');

function timeToMin(t) {
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + (m || 0);
}
function isTrue(v) {
  return v === true || v === 1 || v === '1' || v === 'true';
}
function isWeekdayClosed(map, dow) {
  const v = map[`hours_${dow}_ferme`];
  if (v === undefined) return dow === 0;
  return isTrue(v);
}
function findAvail(list, dateStr) {
  const rows = (list || []).filter(a => a.date === dateStr);
  return rows.find(a => isTrue(a.ferme)) || rows[0];
}
function isDayClosed(weekly, dow, avail) {
  if (avail && isTrue(avail.ferme)) return true;
  if (isWeekdayClosed(weekly, dow)) return !(avail && avail.heure_debut && avail.heure_fin);
  return false;
}

// Créneaux « sans trou » (même règle sur le site et pour la liste d'attente) :
//  - un horaire toutes les heures à partir de l'ouverture ;
//  - + les horaires qui collent à un rendez-vous / une pause (juste après, ou
//    finissant pile au début du suivant) : mis en avant avec l'étoile ;
//  - un horaire qui laisserait un trou de moins d'1 h avant ou après un autre
//    rendez-vous n'est pas proposé ;
//  - longues prestations (plus de 3h30) : seulement à l'ouverture (en priorité)
//    ou en finissant pile à la fermeture, ou collées à un rendez-vous.
const PAS_CRENEAUX = 60, TROU_MIN = 60, LONGUE_PRESTATION = 210;
function creneauxSansTrou(startMin, endMin, occupations, dureeMin) {
  const occ = occupations.map(b => ({ s: timeToMin(b.heure), e: timeToMin(b.heure) + (Number(b.duree_min) || 0) }))
    .filter(o => o.e > o.s);
  const longue = dureeMin > LONGUE_PRESTATION;
  const candidats = new Set();
  if (longue) {
    candidats.add(startMin);
    candidats.add(endMin - dureeMin);
  } else {
    for (let t = startMin; t + dureeMin <= endMin; t += PAS_CRENEAUX) candidats.add(t);
  }
  occ.forEach(o => { candidats.add(o.e); candidats.add(o.s - dureeMin); });
  const out = [];
  Array.from(candidats).sort((a, b) => a - b).forEach(s => {
    const e = s + dureeMin;
    if (s < startMin || e > endMin) return;
    if (occ.some(o => s < o.e && e > o.s)) return;
    const avant = occ.filter(o => o.e <= s).reduce((m, o) => Math.max(m, o.e), -Infinity);
    const apres = occ.filter(o => o.s >= e).reduce((m, o) => Math.min(m, o.s), Infinity);
    const trouAvant = s - avant, trouApres = apres - e;
    if ((trouAvant > 0 && trouAvant < TROU_MIN) || (trouApres > 0 && trouApres < TROU_MIN)) return;
    const colle = trouAvant === 0 || trouApres === 0;
    out.push({ min: s, recommended: colle || (longue && s === startMin) });
  });
  return out;
}

function computeDaySlots(dow, weekly, avail, bookings, dureeMin) {
  let startMin = 9 * 60, endMin = 17 * 60;
  const defStart = weekly[`hours_${dow}_start`];
  const defEnd = weekly[`hours_${dow}_end`];
  if (defStart) startMin = timeToMin(defStart);
  if (defEnd) endMin = timeToMin(defEnd);
  if (avail && avail.heure_debut) startMin = timeToMin(avail.heure_debut);
  if (avail && avail.heure_fin) endMin = timeToMin(avail.heure_fin);

  return creneauxSansTrou(startMin, endMin, bookings, Number(dureeMin) || 60)
    .map(c => `${String(Math.floor(c.min / 60)).padStart(2, '0')}:${String(c.min % 60).padStart(2, '0')}`);
}

// Date du jour à Paris au format AAAA-MM-JJ (+ décalage en jours)
function dateParis(decalageJours) {
  const d = new Date(Date.now() + (decalageJours || 0) * 86400000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

// Renvoie { 'AAAA-MM-JJ': ['10:00', '10:30', ...] } pour chaque jour qui a au
// moins un créneau libre pour cette durée, de demain jusqu'à `jours` jours.
async function creneauxLibres(db, dureeMin, jours) {
  jours = jours || 60;
  const debut = dateParis(1);
  const fin = dateParis(jours);

  const [settings, dispos, rdvs, blocages] = await Promise.all([
    db.execute('SELECT key, value FROM settings'),
    db.execute({ sql: 'SELECT * FROM disponibilites WHERE date >= ? AND date <= ?', args: [debut, fin] }),
    db.execute({ sql: "SELECT date, heure, duree_min, statut, acompte_paye, montant_paye FROM reservations WHERE date >= ? AND date <= ? AND statut != 'annule'", args: [debut, fin] }),
    db.execute({ sql: 'SELECT date, heure_debut, heure_fin FROM indisponibilites WHERE date >= ? AND date <= ?', args: [debut, fin] })
  ]);

  const weekly = {};
  settings.rows.forEach(s => { weekly[s.key] = s.value; });
  // Jours pas encore ouverts à la réservation : jamais proposés (liste d'attente comprise)
  const limite = require('./fenetre').dateLimite(weekly.resa_fenetre_mois);

  const occupe = {};
  rdvs.rows.forEach(r => {
    // Réservation non payée : ne bloque jamais le créneau (même règle que le site)
    if (r.statut === 'en_attente' && !isTrue(r.acompte_paye) && !(Number(r.montant_paye) > 0)) return;
    (occupe[r.date] = occupe[r.date] || []).push({ heure: r.heure, duree_min: Number(r.duree_min) || 0 });
  });
  blocages.rows.forEach(b => {
    (occupe[b.date] = occupe[b.date] || []).push({ heure: b.heure_debut, duree_min: timeToMin(b.heure_fin) - timeToMin(b.heure_debut) });
  });

  const out = {};
  for (let i = 1; i <= jours; i++) {
    const dateStr = dateParis(i);
    if (limite && dateStr > limite) break;
    const [y, m, d] = dateStr.split('-').map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const avail = findAvail(dispos.rows, dateStr);
    if (isDayClosed(weekly, dow, avail)) continue;
    const libres = computeDaySlots(dow, weekly, avail, occupe[dateStr] || [], Number(dureeMin) || 60);
    if (libres.length) out[dateStr] = libres;
  }
  // Dernier jour réellement ouvert : les jours qui s'ouvrent ensuite au fil du
  // temps ne doivent pas passer pour des « places libérées » (liste d'attente)
  const finFenetre = dateParis(jours);
  Object.defineProperty(out, '__fin', { value: limite && limite < finFenetre ? limite : finFenetre, enumerable: false });
  return out;
}

const CREATE_LISTE_ATTENTE = `CREATE TABLE IF NOT EXISTS liste_attente (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prenom TEXT NOT NULL, nom TEXT, email TEXT NOT NULL, telephone TEXT,
  prestation_nom TEXT, duree_min INTEGER NOT NULL,
  creneaux_init TEXT, creneaux_trouves TEXT, dates_souhaitees TEXT,
  statut TEXT DEFAULT 'en_attente', email_envoye INTEGER DEFAULT 0,
  prevenue_at TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`;

// Ajoute la colonne des dates choisies aux bases créées avant cette option
let colonnesPretes = false;
async function preparerListeAttente(db) {
  if (colonnesPretes) return;
  await db.execute(CREATE_LISTE_ATTENTE);
  try {
    await db.execute('ALTER TABLE liste_attente ADD COLUMN dates_souhaitees TEXT');
  } catch (e) {
    if (!/duplicate column/i.test(String(e.message))) throw e;
  }
  colonnesPretes = true;
}

function lireJson(v, defaut) {
  try { return JSON.parse(v) || defaut; } catch (e) { return defaut; }
}

// Dates choisies par la cliente ; null = toutes les dates l'intéressent
function datesSouhaitees(entree) {
  const d = lireJson(entree.dates_souhaitees, null);
  return Array.isArray(d) && d.length ? d : null;
}

// Photo du planning : les jours déjà connus comme libres pour cette cliente
function photoPlanning(maintenant, fenetre) {
  return JSON.stringify({ v: 2, fin: maintenant.__fin || dateParis(fenetre), jours: Object.keys(maintenant).sort() });
}

// Jours devenus libres depuis la dernière photo (limités aux dates choisies).
// Sans date choisie, les jours ajoutés au bout du calendrier ne comptent pas
// (sinon chaque nouveau jour déclencherait une fausse alerte).
function joursLiberes(entree, maintenant) {
  const ref = lireJson(entree.creneaux_init, {});
  const deja = new Set(ref.jours || []);
  const choisies = datesSouhaitees(entree);
  const fin = ref.fin || '9999-12-31';
  return Object.keys(maintenant)
    .filter(d => !deja.has(d) && (choisies ? choisies.includes(d) : d <= fin))
    .sort();
}

// Lien de désinscription : signé pour qu'on ne puisse pas désinscrire quelqu'un d'autre
function jetonStop(id, email) {
  const base = process.env.ADMIN_SESSION_SECRET || process.env.TURSO_AUTH_TOKEN || '';
  return crypto.createHmac('sha256', 'liste-attente-stop:' + base)
    .update(id + ':' + String(email).toLowerCase()).digest('hex').slice(0, 32);
}

module.exports = {
  creneauxLibres, joursLiberes, photoPlanning, datesSouhaitees, lireJson,
  preparerListeAttente, jetonStop, CREATE_LISTE_ATTENTE, dateParis
};
