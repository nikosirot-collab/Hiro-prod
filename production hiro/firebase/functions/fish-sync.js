'use strict';
// Recalcul des découpes poisson (thon / saumon / aburi) quand un riz change — logique pure, sans Firebase : testable seule.
// Formats réels de Firestore : champs de semaine « AAAA-MM-JJ--magasin » pour le riz, « AAAA-MM-JJ--f--magasin--t|s|a » pour
// les découpes, « AAAA-MM-JJ--fo--magasin--t|s|a » (booléen) pour une découpe saisie à la main dans Prod.
//
// ATTENTION : le tableau FISH et la règle de gel sont des COPIES de hiro_prod.html (FISH, getFish, isFishLocked).
// test-fish.js compare cette copie au code de hiro_prod.html et échoue dès qu'elles divergent.

const SHOPS = ['dsm', 'mgt', 'paita', 'ville'];
const FIELDS = ['t', 's', 'a'];
const NC_OFFSET_MS = 11 * 3600 * 1000;   // Nouméa = UTC+11, pas d'heure d'été

// Mode normal uniquement (jamais le mode fête de MGT)
const FISH = {
  dsm: [{ r: 500, t: 150, s: 150, a: 50 }, { r: 750, t: 200, s: 200, a: 150 }, { r: 1000, t: 300, s: 300, a: 250 }, { r: 1250, t: 350, s: 350, a: 300 }, { r: 1500, t: 450, s: 450, a: 300 }, { r: 1750, t: 500, s: 500, a: 450 }, { r: 2000, t: 550, s: 550, a: 500 }],
  mgt: [{ r: 500, t: 150, s: 170, a: 70 }, { r: 750, t: 200, s: 220, a: 170 }, { r: 1000, t: 300, s: 320, a: 270 }, { r: 1250, t: 350, s: 370, a: 270 }, { r: 1500, t: 450, s: 470, a: 270 }, { r: 1750, t: 500, s: 520, a: 420 }, { r: 2000, t: 550, s: 570, a: 470 }],
  paita: [{ r: 500, t: 150, s: 150, a: 50 }, { r: 750, t: 200, s: 180, a: 200 }, { r: 1000, t: 200, s: 200, a: 250 }, { r: 1250, t: 235, s: 200, a: 250 }, { r: 1500, t: 400, s: 360, a: 250 }, { r: 1750, t: 500, s: 500, a: 400 }, { r: 2000, t: 550, s: 550, a: 450 }],
  ville: { t: 55, s: 75, a: 30 },
};

// Découpes pour un riz donné (null si pas de riz ou boutique inconnue) — même règle que getFish de hiro_prod.html
function getFish(shop, riz) {
  if (shop === 'ville') return riz > 0 ? { ...FISH.ville } : null;
  const rows = FISH[shop];
  if (!rows || !riz) return null;
  const sorted = [...rows].sort((a, b) => a.r - b.r);
  let row = sorted[0];
  for (const ro of sorted) { if (riz >= ro.r) row = ro; else break; }
  return { t: row.t, s: row.s, a: row.a };
}

// ── dates à Nouméa ──────────────────────────────────────────────────────────
const pad = (n) => String(n).padStart(2, '0');
const fmt = (dt) => `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const addDays = (s, n) => { const dt = parse(s); dt.setUTCDate(dt.getUTCDate() + n); return fmt(dt); };
const nc = (ms) => { const dt = new Date(ms + NC_OFFSET_MS); return { date: fmt(dt), hour: dt.getUTCHours(), minute: dt.getUTCMinutes(), dow: dt.getUTCDay() }; };

// Poisson figé (déjà coupé / livré) — même règle que isFishLocked de hiro_prod.html :
// - jour actuel ou passé ; - lendemain après 9 h 30 ; - lundi : dès samedi 9 h 30 ou dimanche
function isFishLocked(dStr, nowMs) {
  const n = nc(nowMs);
  const afterCutoff = n.hour > 9 || (n.hour === 9 && n.minute >= 30);
  if (dStr <= n.date) return true;
  if (dStr === addDays(n.date, 1) && afterCutoff) return true;
  if (parse(dStr).getUTCDay() === 1) {
    if (n.dow === 6 && afterCutoff) return true;
    if (n.dow === 0) return true;
  }
  return false;
}

// Riz modifiés entre deux versions du document de semaine : [{ day, shop }]
const RIZ_KEY = /^(\d{4}-\d{2}-\d{2})--(dsm|mgt|paita|ville)$/;
function changedRizKeys(before, after) {
  const b = before || {}, a = after || {}, out = [];
  for (const k of Object.keys(a)) {
    const m = RIZ_KEY.exec(k);
    if (m && a[k] !== b[k]) out.push({ day: m[1], shop: m[2] });
  }
  return out;
}

// Découpes à écrire. `data` = version la plus récente du document (relue dans la transaction) : le dernier riz l'emporte.
// Rien n'est écrit si : jour figé, riz absent ou à 0, découpe en override manuel, valeur déjà bonne.
function planFish(entries, data, nowMs) {
  const d = data || {}, out = [], seen = new Set();
  for (const { day, shop } of entries) {
    if (seen.has(day + shop)) continue;
    seen.add(day + shop);
    if (isFishLocked(day, nowMs)) continue;
    const riz = Number(d[`${day}--${shop}`]);
    const fd = getFish(shop, riz);
    if (!fd) continue;
    for (const f of FIELDS) {
      if (d[`${day}--fo--${shop}--${f}`] === true) continue;
      const key = `${day}--f--${shop}--${f}`;
      if (d[key] === fd[f]) continue;
      out.push({ day, shop, field: 'f_' + f, key, old: d[key], value: fd[f] });
    }
  }
  return out;
}

module.exports = { SHOPS, FIELDS, FISH, getFish, isFishLocked, changedRizKeys, planFish, nc };
