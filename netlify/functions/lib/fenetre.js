// Planning ouvert par mois entiers : N mois = le mois en cours + les N-1
// suivants, en entier (3 en novembre = jusqu'au 31 janvier ; le 1er décembre,
// tout février s'ouvre). Réglage resa_fenetre_mois dans l'admin, 3 par défaut,
// 0 = pas de limite.
const MOIS_DEFAUT = 3;

function aujourdhuiParis() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// Date limite 'AAAA-MM-JJ' (incluse) ou null si pas de limite
function dateLimite(valeurReglage, aujourdhui) {
  const n = valeurReglage === undefined || valeurReglage === null || valeurReglage === '' ? MOIS_DEFAUT : Number(valeurReglage);
  if (!(n > 0)) return null;
  const [y, m] = (aujourdhui || aujourdhuiParis()).split('-').map(Number);
  // Dernier jour du mois (en cours + n - 1)
  return new Date(Date.UTC(y, m - 1 + n, 0)).toISOString().slice(0, 10);
}

async function limiteReservation(db) {
  const r = await db.execute("SELECT value FROM settings WHERE key = 'resa_fenetre_mois'");
  return dateLimite(r.rows[0] ? r.rows[0].value : undefined);
}

module.exports = { dateLimite, limiteReservation, MOIS_DEFAUT };
