// Fermeture aux nouvelles clientes (réglée dans l'admin, Disponibilités) :
// pendant la période choisie, seules les clientes déjà dans le carnet
// d'adresses (fiches clientes) peuvent réserver ou créer leur espace.
// Une cliente est reconnue par son email OU son téléphone.

const CREATE_ATTENTE = `CREATE TABLE IF NOT EXISTS attente_nouvelles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prenom TEXT, nom TEXT, email TEXT, telephone TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP)`;

function aujourdhui() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// { active, debut, fin } : active = la fermeture s'applique aujourd'hui
async function fermeture(db) {
  const r = await db.execute("SELECT key, value FROM settings WHERE key IN ('nc_ferme_actif','nc_ferme_debut','nc_ferme_fin')");
  const s = {};
  r.rows.forEach(x => { s[x.key] = x.value; });
  const allume = String(s.nc_ferme_actif) === 'true';
  const debut = s.nc_ferme_debut || '', fin = s.nc_ferme_fin || '';
  const auj = aujourdhui();
  const active = allume && (!debut || auj >= debut) && (!fin || auj <= fin);
  return { active, debut, fin };
}

// Variantes d'un numéro : 06 12 34 56 78 = +33 6 12 34 56 78 = 0033612345678
function variantesTel(tel) {
  let n = String(tel || '').replace(/[^\d+]/g, '');
  if (!n) return [];
  if (n.startsWith('+33')) n = '0' + n.slice(3);
  else if (n.startsWith('0033')) n = '0' + n.slice(4);
  else if (n.startsWith('33') && n.length === 11) n = '0' + n.slice(2);
  if (n.replace(/\D/g, '').length < 9) return [];
  const sans0 = n.startsWith('0') ? n.slice(1) : n;
  return [n, '+33' + sans0, '33' + sans0, '0033' + sans0];
}
const TEL_SQL = "replace(replace(replace(replace(replace(COALESCE(telephone,''),' ',''),'.',''),'-',''),'(',''),')','')";

async function estConnue(db, email, tel) {
  const e = String(email || '').trim().toLowerCase();
  const tels = variantesTel(tel);
  const conds = [], args = [];
  if (e) { conds.push('lower(trim(email)) = ?'); args.push(e); }
  if (tels.length) { conds.push(`${TEL_SQL} IN (${tels.map(() => '?').join(',')})`); args.push(...tels); }
  if (!conds.length) return false;
  const r = await db.execute({ sql: `SELECT 1 FROM clients WHERE ${conds.join(' OR ')} LIMIT 1`, args });
  if (r.rows.length) return true;
  // Sécurité : une cliente venue au salon (RDV confirmé ou payé) compte aussi
  const r2 = await db.execute({
    sql: `SELECT 1 FROM reservations WHERE (${conds.join(' OR ')})
          AND (statut = 'confirme' OR COALESCE(acompte_paye,0) = 1 OR COALESCE(montant_paye,0) > 0) LIMIT 1`,
    args
  });
  return r2.rows.length > 0;
}

// true si cette personne peut réserver / créer son compte aujourd'hui
async function autorisee(db, email, tel) {
  const f = await fermeture(db);
  if (!f.active) return true;
  return estConnue(db, email, tel);
}

const MESSAGE_FERME = "Pour le moment, le salon ne prend plus de nouvelles clientes. Inscrivez-vous sur la liste d'attente pour être informée dès que nous reprenons de nouvelles clientes.";

module.exports = { fermeture, estConnue, autorisee, CREATE_ATTENTE, MESSAGE_FERME };
