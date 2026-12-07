const { getDb } = require('./lib/turso');
const { isAdmin } = require('./lib/auth');
const { autorisee, CREATE_ATTENTE, MESSAGE_FERME } = require('./lib/carnet');
const { limiteReservation } = require('./lib/fenetre');
const formations = require('./lib/formations');

// Tables autorisées et leurs colonnes (anti-injection : rien d'autre n'est accepté)
const TABLES = {
  reservations: ['id','prenom','nom','telephone','email','message','prestation_nom','date','heure','duree_min','prix','acompte','statut','acompte_rembourse','acompte_paye','montant_paye','type_paiement','payment_method','payment_id','created_at','groupe_id','formation_session_id'],
  prestations: ['id','nom','prix','duree_min','actif','ordre','categorie','sous_categorie'],
  disponibilites: ['id','date','ferme','heure_debut','heure_fin'],
  indisponibilites: ['id','date','heure_debut','heure_fin','motif'],
  clients_bloques: ['id','email','telephone','raison','created_at'],
  clients: ['id','prenom','nom','telephone','email','notes','created_at','updated_at'],
  settings: ['key','value'],
  produits: ['id','nom','prix','cout','actif','ordre'],
  ventes_produits: ['id','produit_nom','prix','cout','quantite','date','reservation_id','prenom','nom','created_at'],
  // Coût matériel personnalisé par prestation (admin uniquement, jamais public)
  couts_materiel: ['nom','cout'],
  // Budget du mois (admin uniquement) : une ligne par mois "AAAA-MM", contenu en JSON
  budget_mois: ['mois','data'],
  // Clientes à ne plus relancer pour l'entretien (admin uniquement)
  relances_stop: ['cle','depuis'],
  // Liste d'attente (admin uniquement ; l'inscription publique passe par liste-attente.js)
  liste_attente: ['id','prenom','nom','email','telephone','prestation_nom','duree_min','creneaux_init','creneaux_trouves','dates_souhaitees','statut','email_envoye','prevenue_at','created_at'],
  // Nouvelles clientes en attente de réouverture (admin uniquement)
  attente_nouvelles: ['id','prenom','nom','email','telephone','created_at'],
  formations_sessions: ['id','formation_nom','prix','dates','heure_debut','heure_fin','places','ouvert','created_at']
};

const TABLES_AUTO = {
  // Produits vendus au salon (admin uniquement) : prix de vente + coût d'achat
  produits: 'CREATE TABLE IF NOT EXISTS produits (id INTEGER PRIMARY KEY AUTOINCREMENT, nom TEXT NOT NULL, prix REAL NOT NULL, cout REAL, actif INTEGER DEFAULT 1, ordre INTEGER DEFAULT 0)',
  ventes_produits: 'CREATE TABLE IF NOT EXISTS ventes_produits (id INTEGER PRIMARY KEY AUTOINCREMENT, produit_nom TEXT NOT NULL, prix REAL NOT NULL, cout REAL, quantite INTEGER DEFAULT 1, date TEXT NOT NULL, reservation_id INTEGER, prenom TEXT, nom TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)',
  couts_materiel: 'CREATE TABLE IF NOT EXISTS couts_materiel (nom TEXT PRIMARY KEY, cout REAL NOT NULL)',
  budget_mois: 'CREATE TABLE IF NOT EXISTS budget_mois (mois TEXT PRIMARY KEY, data TEXT NOT NULL)',
  relances_stop: 'CREATE TABLE IF NOT EXISTS relances_stop (cle TEXT PRIMARY KEY, depuis TEXT NOT NULL)',
  liste_attente: require('./lib/creneaux').CREATE_LISTE_ATTENTE,
  attente_nouvelles: CREATE_ATTENTE,
  formations_sessions: require('./lib/formations').CREATE_SESSIONS
};
const tablesPretes = {};
async function ensureTable(db, table) {
  if (!TABLES_AUTO[table] || tablesPretes[table]) return;
  await db.execute(TABLES_AUTO[table]);
  tablesPretes[table] = true;
}

const OPS = { eq: '=', neq: '!=', gte: '>=', lte: '<=', gt: '>', lt: '<' };

function checkTable(table) {
  if (!TABLES[table]) throw new Error('Table inconnue : ' + table);
  return TABLES[table];
}
function checkCols(table, obj) {
  const allowed = TABLES[table];
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new Error(`Colonne non autorisée : ${table}.${k}`);
  }
}

// Les noms de colonnes des filtres et du tri sont vérifiés : ils étaient insérés
// tels quels dans la requête SQL.
function buildWhere(filters, allowedCols) {
  if (!filters || !filters.length) return { sql: '', args: [] };
  const parts = [];
  const args = [];
  for (const f of filters) {
    if (!OPS[f.op]) throw new Error('Opérateur non autorisé : ' + f.op);
    if (!allowedCols.includes(f.col)) throw new Error('Filtre non autorisé : ' + f.col);
    parts.push(`${f.col} ${OPS[f.op]} ?`);
    args.push(f.value);
  }
  return { sql: 'WHERE ' + parts.join(' AND '), args };
}

function buildOrder(order, allowedCols) {
  if (!order || !order.length) return '';
  return ' ORDER BY ' + order.map(o => {
    if (!allowedCols.includes(o.col)) throw new Error('Tri non autorisé : ' + o.col);
    return `${o.col} ${o.ascending === false ? 'DESC' : 'ASC'}`;
  }).join(', ');
}


// ── SÉCURITÉ ──
// Sans session admin valide, seules les lectures nécessaires à la page de
// réservation publique sont permises, avec des colonnes limitées.
const SETTINGS_SECRETS = k => k === 'admin_password' || String(k).startsWith('auth_');
const PUBLIC_RESA_COLS = ['id', 'date', 'heure', 'duree_min', 'statut', 'acompte_paye', 'created_at'];
const PUBLIC_INSERT_RESA = ['prenom','nom','email','telephone','message','prestation_nom','date','heure','duree_min','prix','acompte','groupe_id'];

function pick(row, cols) { const o = {}; cols.forEach(c => { if (row[c] !== undefined) o[c] = row[c]; }); return o; }

async function publicRequest(db, body) {
  const { table, action, filters, order, limit, single, payload } = body;
  const cols = TABLES[table];

  if (action === 'select' && ['disponibilites', 'indisponibilites', 'prestations', 'settings', 'reservations', 'clients_bloques'].includes(table)) {
    if (table === 'clients_bloques') {
      const f = (filters || [])[0];
      if (!f || filters.length !== 1 || f.op !== 'eq' || !['email', 'telephone'].includes(f.col) || !f.value) {
        return json({ error: 'Non autorisé' }, 401);
      }
    }
    const { sql: whereSql, args } = buildWhere(filters, cols);
    let sql = `SELECT * FROM ${table} ${whereSql}` + buildOrder(order, cols);
    if (limit) sql += ' LIMIT ' + Number(limit);
    let rows = (await db.execute({ sql, args })).rows;
    if (table === 'settings') rows = rows.filter(r => !SETTINGS_SECRETS(r.key));
    if (table === 'clients_bloques') rows = rows.map(r => ({ id: r.id }));
    if (table === 'reservations') {
      const byId = (filters || []).length === 1 && filters[0].col === 'id' && filters[0].op === 'eq';
      rows = rows.map(r => pick(r, byId ? PUBLIC_RESA_COLS.concat(['prenom']) : PUBLIC_RESA_COLS));
    }
    return json({ data: single ? (rows[0] || null) : rows });
  }

  if (action === 'insert' && table === 'reservations') {
    const rows = Array.isArray(payload) ? payload : [payload];
    // Réservation d'une formation : tout vient de la session ouverte par le
    // salon (prix, date, horaires) ; pas de limite de planning ni de carnet.
    if (rows.length === 1 && rows[0] && rows[0].formation_session_id) {
      const f = await formations.ligneReservation(db, rows[0].formation_session_id);
      if (f.erreur) return json({ error: f.erreur }, 409);
      const base = pick(rows[0], ['prenom','nom','email','telephone','message']);
      const row = { ...base, ...f.ligne, statut: 'en_attente', acompte_paye: 0 };
      const keys = Object.keys(row);
      const r = (await db.execute({ sql: `INSERT INTO reservations (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')}) RETURNING *`, args: keys.map(k => row[k]) })).rows[0];
      const out = pick(r, PUBLIC_RESA_COLS.concat(['prenom']));
      return json({ data: single ? out : [out] });
    }
    // Fermeture aux nouvelles clientes : seules les clientes du carnet réservent
    const premiere = rows[0] || {};
    if (!(await autorisee(db, premiere.email, premiere.telephone))) {
      return json({ error: MESSAGE_FERME, code: 'nouvelles_clientes_fermees' }, 403);
    }
    // Planning pas encore ouvert au-delà du dernier mois ouvert
    const limite = await limiteReservation(db);
    if (limite && rows.some(r => r && String(r.date) > limite)) {
      return json({ error: "Cette date n'est pas encore ouverte à la réservation." }, 400);
    }
    const inserted = [];
    for (const raw of rows) {
      const row = pick(raw || {}, PUBLIC_INSERT_RESA);
      row.statut = 'en_attente';
      row.acompte_paye = 0;
      const keys = Object.keys(row);
      const sql = `INSERT INTO reservations (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')}) RETURNING *`;
      const r = (await db.execute({ sql, args: keys.map(k => row[k]) })).rows[0];
      inserted.push(pick(r, PUBLIC_RESA_COLS.concat(['prenom'])));
    }
    return json({ data: single ? inserted[0] : inserted });
  }

  return json({ error: 'Non autorisé' }, 401);
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  try {
    const body = JSON.parse(event.body);
    const { table, action, filters, order, limit, single, payload, onConflict } = body;
    const cols = checkTable(table);
    const db = getDb();
    // Formations : table des sessions + colonne formation_session_id
    if (table === 'formations_sessions' || table === 'reservations') await formations.ensure(db);

    if (!isAdmin(event)) return await publicRequest(db, body);

    await ensureTable(db, table);

    // Le mot de passe et les compteurs de connexion ne passent jamais par ici
    if (table === 'settings' && action !== 'select') {
      const rows = Array.isArray(payload) ? payload : [payload];
      if (rows.some(r => r && SETTINGS_SECRETS(r.key)) || action === 'delete' || action === 'update') {
        return json({ error: 'Non autorisé' }, 403);
      }
    }

    if (action === 'select') {
      const { sql: whereSql, args } = buildWhere(filters, cols);
      let sql = `SELECT * FROM ${table} ${whereSql}`;
      sql += buildOrder(order, cols);
      if (limit) sql += ' LIMIT ' + Number(limit);
      const res = await db.execute({ sql, args });
      let rows = res.rows;
      if (table === 'settings') rows = rows.filter(r => !SETTINGS_SECRETS(r.key));
      return json({ data: single ? (rows[0] || null) : rows });
    }

    if (action === 'insert') {
      const rows = Array.isArray(payload) ? payload : [payload];
      let inserted = [];
      for (const row of rows) {
        checkCols(table, row);
        const keys = Object.keys(row);
        const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')}) RETURNING *`;
        const res = await db.execute({ sql, args: keys.map(k => row[k]) });
        inserted.push(res.rows[0]);
      }
      return json({ data: single ? inserted[0] : inserted });
    }

    if (action === 'update') {
      checkCols(table, payload);
      const keys = Object.keys(payload);
      const { sql: whereSql, args: whereArgs } = buildWhere(filters, cols);
      const sql = `UPDATE ${table} SET ${keys.map(k => `${k} = ?`).join(',')} ${whereSql} RETURNING *`;
      const res = await db.execute({ sql, args: [...keys.map(k => payload[k]), ...whereArgs] });
      return json({ data: single ? (res.rows[0] || null) : res.rows });
    }

    if (action === 'upsert') {
      const rows = Array.isArray(payload) ? payload : [payload];
      let out = [];
      for (const row of rows) {
        checkCols(table, row);
        const keys = Object.keys(row);
        const conflictCol = onConflict || 'id';
        if (!cols.includes(conflictCol)) throw new Error('Colonne de conflit non autorisée.');
        const updateCols = keys.filter(k => k !== conflictCol);
        const sql = `INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})
          ON CONFLICT(${conflictCol}) DO UPDATE SET ${updateCols.map(k => `${k} = excluded.${k}`).join(',')}
          RETURNING *`;
        const res = await db.execute({ sql, args: keys.map(k => row[k]) });
        out.push(res.rows[0]);
      }
      return json({ data: out });
    }

    if (action === 'delete') {
      const { sql: whereSql, args } = buildWhere(filters, cols);
      const sql = `DELETE FROM ${table} ${whereSql} RETURNING *`;
      const res = await db.execute({ sql, args });
      return json({ data: res.rows });
    }

    return json({ error: 'Action inconnue : ' + action }, 400);
  } catch (err) {
    console.error('Erreur db.js:', err);
    return json({ error: err.message }, 500);
  }
};

function json(obj, statusCode = 200) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(obj)
  };
}
