'use strict';
const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldPath } = require('firebase-admin/firestore');
const webpush = require('web-push');
const { changePassword, verifyAuth, MAX_FAILS, WINDOW_MS } = require('./lib');
const { registerPush, sendTest } = require('./push');

initializeApp();
const db = getFirestore();

const ALLOWED_ORIGIN = 'https://nikosirot-collab.github.io';
const VAPID_PUBLIC = 'BH1jrYGo47bFhdzBcd2qnPLwb66L5cWzYYgzEoNAg24Z5TltsgVW2HakxXqE7Bw7-ifNkCPQgZFgFt3jAizimWs';
const VAPID_PRIVATE = defineSecret('VAPID_PRIVATE_KEY');     // coffre-fort Google : jamais dans le code
const VAPID_SUBJECT = 'mailto:niko.sirot@gmail.com';

// Compteurs d'essais : collection sans règle côté navigateur (refusée), accessible seulement ici
const limiter = (path) => {
  const ref = db.doc(path);
  return {
    checkLimit: async (now, max = MAX_FAILS) => {
      const s = await ref.get();
      const fails = ((s.exists && s.data().fails) || []).filter((t) => now - t < WINDOW_MS);
      if (fails.length >= max) return { blocked: true, retryInSec: Math.ceil((WINDOW_MS - (now - fails[0])) / 1000) };
      return { blocked: false };
    },
    recordFail: async (now) => {
      await db.runTransaction(async (tx) => {
        const s = await tx.get(ref);
        const fails = ((s.exists && s.data().fails) || []).filter((t) => now - t < WINDOW_MS);
        fails.push(now);
        tx.set(ref, { fails }, { merge: true });
      });
    },
    recordSuccess: async (now) => { await ref.set({ fails: [], lastOk: now }, { merge: true }); },
  };
};

const baseDeps = {
  now: () => Date.now(),
  getHash: async (path) => {
    const s = await db.doc(path).get();
    return s.exists ? (s.data().hash || null) : null;
  },
  setHash: async (path, hash) => { await db.doc(path).set({ hash }, { merge: true }); },
};

// Enveloppe commune : méthode, origine, erreurs
const handle = (fn) => async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'méthode non autorisée' });
  const origin = req.get('origin');
  if (origin && origin !== ALLOWED_ORIGIN) return res.status(403).json({ ok: false, error: 'origine non autorisée' });
  try {
    const r = await fn(req.body, req);
    return res.status(r.status).json(r.body);
  } catch (e) {
    console.error('erreur', e);
    return res.status(500).json({ ok: false, error: 'erreur serveur' });
  }
};
const opts = { region: 'australia-southeast1', cors: [ALLOWED_ORIGIN], maxInstances: 3, invoker: 'public' };

exports.changePassword = onRequest(opts, handle((body) =>
  changePassword(body, { ...baseDeps, ...limiter('hiro-auth-limits/change-password') })));

// Vérification d'accès : le navigateur n'a plus besoin de lire les hash de mots de passe.
// Compteur d'essais par cible ET par IP (une IP qui se trompe ne bloque pas les autres réseaux).
// La cible vient du navigateur : on ne l'utilise dans le chemin Firestore que si elle est connue
// (sinon un « / » ou un texte libre fabriquerait un chemin de document arbitraire).
// IP du client : Google ajoute la vraie adresse à la FIN de X-Forwarded-For ; ce qui précède est écrit par le client (falsifiable)
const clientIp = (req) => {
  const xff = String((req && req.get && req.get('x-forwarded-for')) || '').split(',').map((s) => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : String((req && req.ip) || 'inconnue');
};
const ipKey = (req, target) => 'verify-' + (['staff', 'order', 'home'].includes(target) ? target : 'invalide') + '-' +
  require('crypto').createHash('sha256').update(clientIp(req)).digest('hex').slice(0, 16);

exports.verifyAuth = onRequest(opts, handle((body, req) =>
  verifyAuth(body, { ...baseDeps, ...limiter('hiro-auth-limits/' + ipKey(req, body && body.target)) })));

// Abonnements aux notifications : collection privée (aucune règle navigateur => refusée)
const subs = db.collection('hiro-push');
const pushDeps = {
  ...baseDeps,
  ...limiter('hiro-auth-limits/push'),
  saveSubscription: async (id, data) => { await subs.doc(id).set(data, { merge: true }); },
  listSubscriptions: async (role) => {
    const q = await subs.where('role', '==', role).where('expired', '==', false).get();
    return q.docs.map((d) => ({ id: d.id, ...d.data() }));
  },
  markExpired: async (id) => { await subs.doc(id).set({ expired: true }, { merge: true }); },
  hasSubscription: async (id) => (await subs.doc(id).get()).exists,
  countSubscriptions: async (role) => (await subs.where('role', '==', role).where('expired', '==', false).count().get()).data().count,
  send: async (subscription, payload) => {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE.value());
    return webpush.sendNotification(subscription, payload, { TTL: 3600 });
  },
};

exports.pushRegister = onRequest(opts, handle((body) => registerPush(body, pushDeps)));
exports.pushTest = onRequest({ ...opts, secrets: [VAPID_PRIVATE] }, handle((body) => sendTest(body, pushDeps)));

// ═══════════════════════════════════════════════════════════════════════════
// Notifications d'événements (phase 1)
// ═══════════════════════════════════════════════════════════════════════════
const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const E = require('./events');
const F = require('./fish-sync');

// Envoie un message à tous les appareils abonnés à un rôle ; marque (sans supprimer) les abonnements périmés
async function notifyRole(msg) {
  const list = await pushDeps.listSubscriptions(msg.role);
  if (!list.length) { console.log('notification', msg.role, msg.tag, 'aucun appareil abonné à ce rôle'); return { sent: 0, failed: 0 }; }
  const payload = JSON.stringify({ title: msg.title, body: msg.body, url: msg.url, tag: msg.tag });
  let sent = 0, failed = 0;
  for (const s of list) {
    let host = ''; try { host = new URL(s.subscription.endpoint).hostname; } catch (e) { host = '?'; }
    try { const r = await pushDeps.send(s.subscription, payload); sent++; console.log('  appareil', String(s.id).slice(0, 6), host, 'enregistré le', s.createdAt ? new Date(s.createdAt + 11 * 3600000).toISOString().slice(0, 16) : '?', '=> statut', r && r.statusCode); }
    catch (e) { failed++; console.log('  appareil', String(s.id).slice(0, 6), host, '=> ÉCHEC statut', e && e.statusCode, String(e && e.body || e && e.message || '').slice(0, 120)); if (e && (e.statusCode === 404 || e.statusCode === 410)) await pushDeps.markExpired(s.id); }
  }
  console.log('notification', msg.role, msg.tag, 'envoyées:', sent, 'échecs:', failed);
  return { sent, failed };
}
const snapData = (s) => (s && s.exists ? s.data() : null);
// Les déclencheurs Firestore doivent être dans la région de la base (comme onOrderChange / onRizChange)
const trig = { region: 'us-central1', secrets: [VAPID_PRIVATE], maxInstances: 5, memory: '256MiB' };
const notifyColl = db.collection('hiro-notify');      // état interne (collection sans règle navigateur => refusée)

// Commande reçue (-> Access) ou validée (-> le magasin)
exports.notifyOrder = onDocumentWritten({ ...trig, document: 'hiro-orders/{docId}' }, async (event) => {
  const msgs = E.orderMessages(event.params.docId, snapData(event.data.before), snapData(event.data.after));
  for (const m of msgs) await notifyRole(m);
});

// Riz de la semaine en cours : on mémorise la modification, l'envoi se fait 2 min après la dernière saisie
exports.notifyRiz = onDocumentWritten({ ...trig, document: 'hiro-production/{docId}' }, async (event) => {
  const docId = event.params.docId, before = snapData(event.data.before), after = snapData(event.data.after), now = Date.now();
  const changes = E.rizChanges(docId, before, after, now);
  const fish = E.fishChanges(docId, before, after, now);
  const rolls = E.rollChanges(docId, before, after, now);
  if (!changes.length && !fish.length && !rolls.length) { if (docId === 'week_' + E.mondayOf(E.nc(now).date)) console.log('riz', docId, ': aucune modification de boules, de poisson ni de rolls'); return; }
  console.log('riz', docId, ': modifications détectées', JSON.stringify(changes), changes.length || !fish.length ? '' : '(poisson seul)', fish.length ? 'poisson ' + JSON.stringify(fish) : '', rolls.length ? 'rolls ' + JSON.stringify(rolls) : '');
  const shops = [...new Set(changes.concat(fish, rolls).map((c) => c.shop))];
  for (const shop of shops) {
    const rizList = changes.filter((c) => c.shop === shop), fishList = fish.filter((c) => c.shop === shop), rollList = rolls.filter((c) => c.shop === shop);
    const ref = notifyColl.doc('riz-' + shop);
    await db.runTransaction(async (tx) => {
      const pending = snapData(await tx.get(ref));
      // Le poisson seul ne déclenche rien : on le garde seulement s'il accompagne une saisie de riz déjà en attente (le riz ou les rolls, eux, déclenchent)
      if (!rizList.length && !rollList.length && !(pending && pending.dueAt != null)) return;
      const merged = E.mergePending(pending, rizList, now, fishList, rollList);
      tx.set(ref, { shop, changes: merged.changes, fish: merged.fish, rolls: merged.rolls, dueAt: merged.dueAt });
    });
  }
});

// Demande d'approbation d'un nouvel appareil (-> Prod)
exports.notifyApproval = onDocumentWritten({ ...trig, document: 'hiro-presence/{docId}' }, async (event) => {
  const msg = E.presenceMessage(snapData(event.data.before), snapData(event.data.after));
  if (msg) await notifyRole(msg);
});

// Découpes poisson : recalculées dès qu'un riz change (même si Prod est fermé). Le dernier riz l'emporte.
exports.syncFish = onDocumentWritten({ region: 'us-central1', maxInstances: 3, memory: '256MiB', document: 'hiro-production/{docId}' }, async (event) => {
  const docId = event.params.docId;
  if (!docId.startsWith('week_')) return;
  const entries = F.changedRizKeys(snapData(event.data.before), snapData(event.data.after));
  if (!entries.length) return;
  const ref = db.doc('hiro-production/' + docId);
  const done = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);                  // version la plus récente : override et riz relus ici
    if (!snap.exists) return [];
    const plan = F.planFish(entries, snap.data(), Date.now());
    if (!plan.length) return [];
    const args = []; plan.forEach((p) => args.push(new FieldPath(p.key), p.value));
    tx.update(ref, ...args);                         // uniquement ces champs, rien d'autre n'est touché
    return plan;
  });
  for (const p of done) await db.collection('hiro-history').add({ ts: new Date().toISOString(), page: 'fn', src: 'fn:recalcul-decoupes', day: p.day, shop: p.shop, field: p.field, old: p.old === undefined ? '' : String(p.old), new: String(p.value), locked: false });
  if (done.length) console.log('découpes recalculées', docId, JSON.stringify(done.map((p) => p.key + '=' + p.value)));
});

const sched = { region: 'australia-southeast1', timeZone: 'Pacific/Noumea', secrets: [VAPID_PRIVATE], memory: '256MiB', maxInstances: 1 };

// Envoie les résumés de riz dont la dernière saisie date de plus de 45 secondes.
// Lancée chaque minute ; s'il reste une saisie en attente, elle revérifie toutes les 5 secondes pendant la minute (sinon elle s'arrête tout de suite).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function flushDueRiz() {
  const now = Date.now();
  const due = await notifyColl.where('dueAt', '<=', now).get();
  if (due.size) console.log('résumés de riz à envoyer :', due.size);
  for (const doc of due.docs) {
    const data = await db.runTransaction(async (tx) => {
      const d = snapData(await tx.get(doc.ref));
      if (!d || d.dueAt == null || d.dueAt > now) return null;           // déjà traité ou repoussé par une nouvelle saisie
      tx.update(doc.ref, { dueAt: null, changes: {}, fish: {}, rolls: {}, lastFlush: now });  // update : remplace entièrement les listes
      return d;
    });
    if (!data) continue;
    const msg = E.digestMessage(data.shop, data.changes, data.fish, data.rolls);
    console.log('résumé riz', data.shop, JSON.stringify(data.changes), data.fish ? JSON.stringify(data.fish) : '', data.rolls ? JSON.stringify(data.rolls) : '', msg ? '=> notification' : '=> aucune (valeur finale = valeur de départ)');
    if (msg) await notifyRole(msg);
  }
  const waiting = await notifyColl.where('dueAt', '>', Date.now()).limit(1).get();   // reste-t-il une saisie qui attend son tour ?
  return !waiting.empty;
}
exports.flushRizNotifications = onSchedule({ ...sched, schedule: 'every 1 minutes', timeoutSeconds: 70 }, async () => {
  const end = Date.now() + 55000;
  while (await flushDueRiz() && Date.now() + 5000 < end) await sleep(5000);
});

// 13 h 30 (Nouméa), du lundi au vendredi : rappel aux magasins abonnés qui n'ont pas encore envoyé la commande du lendemain
exports.deadlineReminders = onSchedule({ ...sched, schedule: '30 13 * * 1-5' }, async () => {
  const now = Date.now();
  const subsSnap = await subs.where('expired', '==', false).get();
  const shopsWithSubs = [...new Set(subsSnap.docs.map((d) => d.data().role).filter((r) => E.SHOPS[r]))];
  if (!shopsWithSubs.length) return;
  const jo = snapData(await db.doc('hiro-config/jours-off').get()) || {};
  const today = E.nc(now).date, done = {};
  for (const shop of shopsWithSubs) {
    const date = E.deliveryDate(today, E.offDatesOf(jo, shop));
    const o = snapData(await db.doc(`hiro-orders/order_${date}_${shop}`).get());
    done[shop + '|' + date] = !!(o && o.ts);
  }
  for (const m of E.reminders(now, shopsWithSubs, jo, (shop, date) => done[shop + '|' + date])) await notifyRole(m);
});

// Jeudi 10 h (Nouméa) : rappel aux magasins abonnés qui n'ont pas encore saisi le riz de la semaine suivante.
// Lecture seule : aucune donnée n'est écrite ni modifiée.
exports.weeklyRizReminder = onSchedule({ ...sched, schedule: '0 10 * * 4' }, async () => {
  const now = Date.now();
  const subsSnap = await subs.where('expired', '==', false).get();
  const shopsWithSubs = [...new Set(subsSnap.docs.map((d) => d.data().role).filter((r) => E.SHOPS[r]))];
  if (!shopsWithSubs.length) return;
  const jo = snapData(await db.doc('hiro-config/jours-off').get()) || {};
  const week = snapData(await db.doc('hiro-production/week_' + E.nextWeekMonday(now)).get());
  for (const m of E.rizReminders(now, shopsWithSubs, jo, week)) await notifyRole(m);
});
