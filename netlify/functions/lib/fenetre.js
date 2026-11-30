// Planning ouvert « au fur et à mesure » : les clientes ne peuvent réserver
// que jusqu'à N mois à l'avance (réglage resa_fenetre_mois dans l'admin,
// 2 mois par défaut ; 0 = pas de limite).
const MOIS_DEFAUT = 2;

function aujourdhuiParis() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// Date limite 'AAAA-MM-JJ' (incluse) ou null si pas de limite
function dateLimite(valeurReglage, aujourdhui) {
  const n = valeurReglage === undefined || valeurReglage === null || valeurReglage === '' ? MOIS_DEFAUT : Number(valeurReglage);
  if (!(n > 0)) return null;
  const [y, m, d] = (aujourdhui || aujourdhuiParis()).split('-').map(Number);
  const cible = new Date(Date.UTC(y, m - 1 + n, 1));
  const dernierJour = new Date(Date.UTC(cible.getUTCFullYear(), cible.getUTCMonth() + 1, 0)).getUTCDate();
  cible.setUTCDate(Math.min(d, dernierJour));
  return cible.toISOString().slice(0, 10);
}

async function limiteReservation(db) {
  const r = await db.execute("SELECT value FROM settings WHERE key = 'resa_fenetre_mois'");
  return dateLimite(r.rows[0] ? r.rows[0].value : undefined);
}

module.exports = { dateLimite, limiteReservation, MOIS_DEFAUT };
