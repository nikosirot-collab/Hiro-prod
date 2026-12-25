'use strict';
// Tests locaux du recalcul des découpes (node test-fish.js) : aucune connexion à Firebase, dates fixées.
// Compare aussi la copie du tableau et de la règle de gel avec le code réel de hiro_prod.html.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const F = require('./fish-sync');
const ok = (n) => console.log('  OK  ' + n);
const at = (y, m, d, h, mi) => Date.UTC(y, m - 1, d, h, mi) - 11 * 3600 * 1000;      // heure de Nouméa -> instant

// ── Parité avec hiro_prod.html (le fichier réel, tel qu'il est dans le dépôt) ──
const html = fs.readFileSync(path.join(__dirname, '..', '..', 'hiro_prod.html'), 'utf8');
const slice = (from, to) => { const i = html.indexOf(from); assert.ok(i >= 0, 'introuvable dans hiro_prod.html : ' + from); const j = html.indexOf(to, i); assert.ok(j > i, 'fin introuvable : ' + to); return html.slice(i, j); };
const prodFishSrc = slice('const FISH = {', 'const RTBL');
const prodGetFishSrc = slice('function getFish(shop, riz, isFete)', 'function getRolls');
const prodLockSrc = slice('function isFishLocked(dStr){', '\n}\n') + '\n}';
const prod = new Function(prodFishSrc + '\n' + prodGetFishSrc + '\nreturn { FISH, getFish };')();
for (const shop of ['dsm', 'mgt', 'paita', 'ville']) {
  for (let riz = 0; riz <= 2600; riz += 10) {
    const a = F.getFish(shop, riz), b = prod.getFish(shop, riz, false);
    assert.deepStrictEqual(a, b, `découpes différentes de hiro_prod : ${shop} riz ${riz}`);
  }
}
ok('tableau des découpes identique à hiro_prod.html (4 boutiques, riz de 0 à 2600, mode normal)');

// Règle de gel : même résultat que isFishLocked de hiro_prod.html, sur une grille d'instants et de jours cibles
function prodLocked(dStr, nowMs) {
  const RealDate = Date;
  class FakeDate extends RealDate { constructor(...a) { if (a.length === 0) super(nowMs); else super(...a); } }
  const ds = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  // fuseau de la machine neutralisé : on lit ncNow via getTimezoneOffset(), donc on force UTC
  return new Function('Date', 'ds', prodLockSrc + '\nreturn isFishLocked;')(FakeDate, ds)(dStr);
}
const savedTZ = process.env.TZ; process.env.TZ = 'UTC';
let nb = 0;
for (let jour = 14; jour <= 31; jour++) {
  for (const [h, mi] of [[0, 5], [8, 59], [9, 29], [9, 30], [9, 31], [14, 0], [23, 59]]) {
    const now = at(2026, 12, jour, h, mi);
    for (let k = -2; k <= 10; k++) {
      const target = F.nc(now + (k * 86400000)).date;
      assert.strictEqual(F.isFishLocked(target, now), prodLocked(target, now), `gel différent de hiro_prod : le ${jour}/12 à ${h}:${mi}, jour cible ${target}`);
      nb++;
    }
  }
}
process.env.TZ = savedTZ;
ok(`règle de gel identique à hiro_prod.html (${nb} combinaisons, dont 9 h 29 / 9 h 30, samedi, dimanche, lundi)`);

// ── Cas du 23/12 : DSM passe le 26/12 de 1750 à 1500 (jour libre), découpes restées sur la ligne 1750 ──
const NOW = at(2026, 12, 23, 8, 33);
const before = { '2026-12-26--dsm': 1750, '2026-12-26--f--dsm--t': 500, '2026-12-26--f--dsm--s': 500, '2026-12-26--f--dsm--a': 450 };
const after = { ...before, '2026-12-26--dsm': 1500 };
const entries = F.changedRizKeys(before, after);
assert.deepStrictEqual(entries, [{ day: '2026-12-26', shop: 'dsm' }]);
let plan = F.planFish(entries, after, NOW);
assert.deepStrictEqual(plan.map((p) => [p.field, p.old, p.value]), [['f_t', 500, 450], ['f_s', 500, 450], ['f_a', 450, 300]]);
assert.strictEqual(plan[0].key, '2026-12-26--f--dsm--t');
ok('cas du 23/12 : riz 1750 -> 1500 recalcule 450 / 450 / 300');

// ── Le dernier riz l'emporte : on se base sur la version la plus récente du document ──
const newer = { ...after, '2026-12-26--dsm': 2000 };
plan = F.planFish(entries, newer, NOW);
assert.deepStrictEqual(plan.map((p) => p.value), [550, 550, 500]); ok('deux modifications de suite : la plus récente remplace la précédente');

// ── Garde-fous ──
const ov = { ...after, '2026-12-26--fo--dsm--t': true };
assert.deepStrictEqual(F.planFish(entries, ov, NOW).map((p) => p.field), ['f_s', 'f_a']); ok('découpe en override manuel (thon) : non touchée, les autres suivent le riz');
assert.deepStrictEqual(F.planFish(entries, { ...after, '2026-12-26--fo--dsm--t': false }, NOW).length, 3); ok('marque d\'override à false : la découpe suit le riz');
assert.strictEqual(F.planFish(entries, after, at(2026, 12, 25, 10, 0)).length, 0); ok('jour figé (lendemain après 9 h 30) : aucune écriture');
assert.strictEqual(F.planFish(entries, after, at(2026, 12, 26, 7, 0)).length, 0); ok('jour actuel : aucune écriture');
assert.strictEqual(F.planFish(entries, after, at(2026, 12, 25, 9, 0)).length, 3); ok('lendemain avant 9 h 30 : on écrit');
assert.strictEqual(F.planFish(entries, { ...after, '2026-12-26--dsm': 0 }, NOW).length, 0); assert.strictEqual(F.planFish(entries, { '2026-12-26--f--dsm--t': 500 }, NOW).length, 0); ok('riz à 0 ou absent : aucune écriture');
const same = { '2026-12-26--dsm': 1500, '2026-12-26--f--dsm--t': 450, '2026-12-26--f--dsm--s': 450, '2026-12-26--f--dsm--a': 300 };
assert.strictEqual(F.planFish([{ day: '2026-12-26', shop: 'dsm' }], same, NOW).length, 0); ok('découpes déjà bonnes : aucune écriture (pas de boucle)');
assert.strictEqual(F.planFish([{ day: '2026-12-26', shop: 'dsm' }, { day: '2026-12-26', shop: 'dsm' }], after, NOW).length, 3); ok('même jour et même boutique en double : traité une seule fois');

// ── Détection des changements de riz ──
assert.deepStrictEqual(F.changedRizKeys(before, before), []); ok('aucun riz modifié : rien à faire');
assert.deepStrictEqual(F.changedRizKeys({}, { '2026-12-27--mgt': 500 }), [{ day: '2026-12-27', shop: 'mgt' }]); assert.deepStrictEqual(F.changedRizKeys(null, { '2026-12-27--paita': 750 }), [{ day: '2026-12-27', shop: 'paita' }]); ok('nouveau riz (document vide ou absent avant) : détecté');
const noRizChange = { ...before, '2026-12-26--f--dsm--t': 450, '2026-12-26--marm_prevu': 12, '2026-12-26--asia': 100, '2026-12-26--r--mgt': 80, '2026-12-26--rolls_prevu_dsm': 80, '2026-12-26--fo--dsm--t': true };
assert.deepStrictEqual(F.changedRizKeys(before, noRizChange), []); ok('changement de découpes, rolls, asia, marmites ou override seul : ne déclenche rien (pas de boucle)');
assert.deepStrictEqual(F.changedRizKeys(before, { ...before, '2026-12-26--evenement': 100 }), []); ok('événement et Asia : ignorés (pas de découpes)');

// ── Boutique Ville : valeurs fixes dès qu'il y a du riz ──
assert.deepStrictEqual(F.planFish([{ day: '2026-12-29', shop: 'ville' }], { '2026-12-29--ville': 200 }, NOW).map((p) => [p.field, p.value]), [['f_t', 55], ['f_s', 75], ['f_a', 30]]); ok('Ville : 55 / 75 / 30');
console.log('\nTous les tests passent.');
