// Sessions de formation ouvertes à la réservation une à une depuis l'admin.
// Une réservation de formation = une ligne dans reservations (1er jour,
// formation_session_id renseigné). Prix, dates et horaires viennent toujours
// de la session (jamais du navigateur). Acompte : 50 %.

const CREATE_SESSIONS = `CREATE TABLE IF NOT EXISTS formations_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  formation_nom TEXT NOT NULL,
  prix REAL NOT NULL,
  dates TEXT NOT NULL,
  heure_debut TEXT DEFAULT '09:00',
  heure_fin TEXT DEFAULT '16:00',
  places INTEGER DEFAULT 1,
  ouvert INTEGER DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP)`;

const TAUX_ACOMPTE_FORMATION = 0.5;

let pret = false;
async function ensure(db) {
  if (pret) return;
  await db.execute(CREATE_SESSIONS);
  try { await db.execute('ALTER TABLE reservations ADD COLUMN formation_session_id INTEGER'); }
  catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; }
  pret = true;
}

function aujourdhui() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function datesDe(s) {
  try { const d = JSON.parse(s.dates || '[]'); return Array.isArray(d) ? d.filter(x => /^\d{4}-\d{2}-\d{2}$/.test(x)).sort() : []; }
  catch (e) { return []; }
}
function minutes(h) { const [a, b] = String(h || '0:0').split(':').map(Number); return a * 60 + (b || 0); }

const JOURS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const MOIS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
function libelleDates(dates) {
  return dates.map(d => {
    const [y, m, j] = d.split('-').map(Number);
    return `${JOURS[new Date(Date.UTC(y, m - 1, j)).getUTCDay()]} ${j} ${MOIS[m - 1]} ${y}`;
  }).join(' et ');
}
function nomReservation(s, dates) {
  return `Formation ${s.formation_nom} — ${libelleDates(dates)}`;
}

// Inscriptions qui comptent : payées (acompte ou totalité) ou confirmées par le salon
async function nbInscrites(db, id) {
  const r = await db.execute({
    sql: `SELECT COUNT(*) AS n FROM reservations WHERE formation_session_id = ? AND statut != 'annule'
          AND (statut = 'confirme' OR COALESCE(acompte_paye,0) = 1 OR COALESCE(montant_paye,0) > 0)`,
    args: [id]
  });
  return Number(r.rows[0].n) || 0;
}

async function sessionsOuvertes(db) {
  await ensure(db);
  const r = await db.execute('SELECT * FROM formations_sessions WHERE ouvert = 1 ORDER BY id');
  const auj = aujourdhui();
  const out = [];
  for (const s of r.rows) {
    const dates = datesDe(s);
    if (!dates.length || dates[0] <= auj) continue;
    const restantes = Math.max(0, (Number(s.places) || 1) - await nbInscrites(db, s.id));
    out.push({
      id: Number(s.id), formation_nom: s.formation_nom, prix: Number(s.prix), dates,
      dates_libelle: libelleDates(dates), heure_debut: s.heure_debut, heure_fin: s.heure_fin,
      duree_min: Math.max(0, minutes(s.heure_fin) - minutes(s.heure_debut)), places_restantes: restantes,
      acompte: Math.round(Number(s.prix) * TAUX_ACOMPTE_FORMATION)
    });
  }
  return out.sort((a, b) => a.dates[0].localeCompare(b.dates[0]));
}

// Réservation en ligne d'une formation : renvoie les champs officiels de la
// ligne à enregistrer, ou { erreur }.
async function ligneReservation(db, sessionId) {
  await ensure(db);
  const r = await db.execute({ sql: 'SELECT * FROM formations_sessions WHERE id = ?', args: [Number(sessionId) || 0] });
  const s = r.rows[0];
  if (!s || !Number(s.ouvert)) return { erreur: "Cette session de formation n'est plus ouverte à la réservation." };
  const dates = datesDe(s);
  if (!dates.length || dates[0] <= aujourdhui()) return { erreur: 'Cette session de formation est passée.' };
  if (await nbInscrites(db, s.id) >= (Number(s.places) || 1)) return { erreur: 'Cette session de formation est complète.' };
  const prix = Number(s.prix);
  return {
    ligne: {
      prestation_nom: nomReservation(s, dates),
      date: dates[0],
      heure: s.heure_debut || '09:00',
      duree_min: Math.max(15, minutes(s.heure_fin) - minutes(s.heure_debut)),
      prix,
      acompte: Math.round(prix * TAUX_ACOMPTE_FORMATION),
      formation_session_id: Number(s.id),
      groupe_id: null
    }
  };
}

// Vérification du prix au moment du paiement
async function prixFormationOk(db, row) {
  await ensure(db);
  const r = await db.execute({ sql: 'SELECT prix FROM formations_sessions WHERE id = ?', args: [Number(row.formation_session_id) || 0] });
  return !!r.rows[0] && Math.abs(Number(r.rows[0].prix) - Number(row.prix)) < 0.01;
}

module.exports = { ensure, sessionsOuvertes, ligneReservation, prixFormationOk, CREATE_SESSIONS, TAUX_ACOMPTE_FORMATION };
