const Stripe = require('stripe');
const { getDb } = require('./lib/turso');
const { verifierPrix } = require('./lib/catalogue');
const { db: dbClientes, compteDeSession } = require('./lib/cliente');

// Cliente connectée à son espace : on la relie à un « client » Stripe pour
// qu'elle puisse enregistrer sa carte CHEZ STRIPE et la retrouver ensuite en
// un clic. Le site ne garde que la référence Stripe (cus_...), jamais la carte.
async function clientStripe(stripe, event) {
  try {
    const d = await dbClientes();
    const c = await compteDeSession(event, d);
    if (!c) return null;
    if (c.stripe_customer_id) return c.stripe_customer_id;
    const cus = await stripe.customers.create({
      email: c.email,
      name: `${c.prenom || ''} ${c.nom || ''}`.trim() || undefined,
      phone: c.telephone || undefined,
      metadata: { compte_cliente: String(c.id) }
    });
    await d.execute({ sql: 'UPDATE comptes_clientes SET stripe_customer_id = ? WHERE id = ?', args: [cus.id, c.id] });
    return cus.id;
  } catch (e) {
    // Sans compte (ou en cas de souci), le paiement fonctionne comme avant
    console.error('Client Stripe non relié :', e.message);
    return null;
  }
}

// Le diagnostic au salon se paie en totalité à la réservation ; les autres
// prestations gardent un acompte de 35 %.
function acompteReservation(nom, prix) {
  const parts = String(nom || '').split(' + ');
  let entier = 0, trouve = false;
  for (const part of parts) {
    if (/^\s*diagnostic au salon/i.test(part)) {
      trouve = true;
      const m = part.match(/\((\d+(?:[.,]\d+)?)\s*€\)/);
      entier += m ? parseFloat(m[1].replace(',', '.')) : (parts.length === 1 ? Number(prix) : 50);
    }
  }
  if (!trouve) return Math.round(Number(prix) * 0.35);
  entier = Math.min(entier, Number(prix));
  return Math.round(entier + (Number(prix) - entier) * 0.35);
}

exports.handler = async function (event) {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method Not Allowed' };
  }

  try {
    const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
    const { reservationId, paymentType, customerEmail, siteUrl } = JSON.parse(event.body);

    if (!reservationId) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Paramètres manquants.' }) };
    }

    // Le montant n'est JAMAIS repris du navigateur : il est recalculé depuis la base.
    const type = paymentType === 'total' ? 'total' : 'acompte';
    const db = getDb();
    const lookup = await db.execute({
      sql: 'SELECT * FROM reservations WHERE id = ?',
      args: [reservationId]
    });
    const reservation = lookup.rows[0];
    if (!reservation) {
      return { statusCode: 404, body: JSON.stringify({ error: 'Réservation introuvable.' }) };
    }

    // Plusieurs prestations dans le même RDV (même groupe_id) : on additionne
    // toutes les lignes du groupe pour le total et l'acompte.
    let rows = [reservation];
    if (reservation.groupe_id) {
      const grp = await db.execute({
        sql: "SELECT prix, prestation_nom FROM reservations WHERE groupe_id = ? AND statut != 'annule'",
        args: [reservation.groupe_id]
      });
      if (grp.rows && grp.rows.length) rows = grp.rows;
    }

    const prix = rows.reduce((s, r) => s + (Number(r.prix) || 0), 0);
    if (!prix || prix <= 0) {
      return { statusCode: 400, body: JSON.stringify({ error: 'Prix de la prestation invalide.' }) };
    }

    // Le prix enregistré doit correspondre à la grille officielle (prestations.html) :
    // empêche une cliente de modifier le prix dans son navigateur avant de payer.
    const verif = await verifierPrix(rows);
    if (!verif.ok) {
      console.error('Prix refusé (réservation ' + reservationId + ') :', verif.raison);
      return { statusCode: 400, body: JSON.stringify({ error: "Le montant de la réservation ne correspond pas à nos tarifs. Merci de recommencer depuis la page Prestations ou de contacter le salon." }) };
    }
    let acompte;
    if (rows.length > 1) {
      const entier = rows
        .filter(r => /^\s*diagnostic au salon/i.test(String(r.prestation_nom || '')))
        .reduce((s, r) => s + (Number(r.prix) || 0), 0);
      acompte = Math.round(entier + (prix - entier) * 0.35);
    } else if (reservation.formation_session_id) {
      // Formations : acompte de 50 %
      acompte = Math.round(prix * require('./lib/formations').TAUX_ACOMPTE_FORMATION);
    } else {
      acompte = acompteReservation(reservation.prestation_nom, prix);
    }
    const nomComplet = rows.map(r => r.prestation_nom).join(' + ');
    const amount = type === 'total' ? prix : acompte;

    const libelle = type === 'total'
      ? `Prestation — ${nomComplet}`
      : `Acompte réservation — ${nomComplet}`;

    const base = siteUrl || process.env.URL || '';

    const customer = await clientStripe(stripe, event);
    const params = {
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'eur',
          product_data: { name: libelle },
          unit_amount: Math.round(amount * 100)
        },
        quantity: 1
      }],
      metadata: { reservationId: String(reservationId), paymentType: type },
      success_url: `${base}/reservation.html?payment=success&provider=stripe&rdv=${reservationId}`,
      cancel_url: `${base}/reservation.html?payment=cancel&rdv=${reservationId}`
    };
    let session;
    if (customer) {
      try {
        session = await stripe.checkout.sessions.create({
          ...params, customer, saved_payment_method_options: { payment_method_save: 'enabled' }
        });
      } catch (e) {
        // Jamais bloquer un paiement à cause de la carte enregistrée
        console.error('Carte enregistrée indisponible, paiement classique :', e.message);
      }
    }
    if (!session) {
      session = await stripe.checkout.sessions.create({ ...params, customer_email: customerEmail || undefined });
    }

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: session.url })
    };
  } catch (err) {
    console.error('Erreur create-checkout:', err);
    return { statusCode: 500, body: JSON.stringify({ error: err.message }) };
  }
};
