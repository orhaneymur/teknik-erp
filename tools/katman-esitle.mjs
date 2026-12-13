#!/usr/bin/env node
/*
 * Stok ile FIFO katmanlarini esitler (14 Aralik 2026) — SQL URETIR,
 * veritabanina kendisi baglanmaz.
 *
 *   node tools/katman-esitle.mjs <girdi.txt> <cikti.sql> <ek_ad> [--cop-sifirla]
 *
 * Girdi: q-katman2.sql sorgusunun "mysql -t" ciktisi (LOT ve katmansiz
 * ALIS satirlari). <ek_ad> yedek tablolarin sonekidir (or. 20261214).
 *
 * Kurallar:
 *   - Aktif kart, stok >= 0: katman toplami stoga cekilir.
 *       eksik -> fark kadar yeni acilis katmani. Maliyet: merkezde urunun
 *                katmani acilmamis SON alisinin gercek fiyati (katmansiz
 *                alis kaynakli eksiklerin cogu bu), yoksa kart maliyeti;
 *                Cin iade deposunda kart maliyeti.
 *       fazla -> EN YENI katmandan geriye dogru dusulur (Excel esitlemesiyle
 *                ayni kural; eski gercek alislar korunur).
 *   - Eksi stok: katmanlar 0'a cekilir (eksi stokta katman olmaz).
 *   - Copteki kart: --cop-sifirla verilirse stok ve katman 0; verilmezse
 *     dokunulmaz.
 *
 * Her UPDATE/INSERT, uretildigi andaki degeri kosul olarak tasir: arada
 * satis olduysa o satir uygulanmaz (sessizce atlanir, sonda sayilir).
 */
import { readFileSync, writeFileSync } from 'node:fs';

const [girdi, cikti, ek, ...bayraklar] = process.argv.slice(2);
const copSifirla = bayraklar.includes('--cop-sifirla');
if (!girdi || !cikti || !/^[0-9a-z_]+$/.test(ek ?? '')) {
  console.error('Kullanim: node tools/katman-esitle.mjs <girdi.txt> <cikti.sql> <ek_ad> [--cop-sifirla]');
  process.exit(1);
}

const satirlar = readFileSync(girdi, 'utf8')
  .split(/\r?\n/)
  .filter((s) => s.startsWith('|'))
  .map((s) => s.slice(1, -1).split('|').map((h) => h.trim()));
const baslik = satirlar.shift();
const kayitlar = satirlar
  .filter((s) => s.join() !== baslik.join())
  .map((s) => Object.fromEntries(baslik.map((b, i) => [b, s[i]])));

const CIN_DEPO_ADI = 'CIN_IADE_DEPO';
const YENI_KATMAN_ZAMANI = '2026-12-14 03:00:00.000';
const yuvarla = (x) => Math.round(x * 1e6) / 1e6;

/* Urun basina katmansiz son alis fiyati */
const sonAlis = new Map();
for (const k of kayitlar.filter((k) => k.tur === 'ALIS')) {
  const onceki = sonAlis.get(k.productId);
  if (!onceki || k.t > onceki.t) sonAlis.set(k.productId, { t: k.t, maliyet: Number(k.unitCost) });
}

/* Urun+depo gruplari */
const gruplar = new Map();
for (const k of kayitlar.filter((k) => k.tur === 'LOT')) {
  const anahtar = `${k.productId}-${k.branchId}`;
  if (!gruplar.has(anahtar)) {
    gruplar.set(anahtar, {
      urun: Number(k.productId),
      depo: Number(k.branchId),
      stok: Number(k.stok),
      cop: k.copte === '1',
      kart: Number(k.kart),
      lotlar: [],
    });
  }
  if (k.lotId && k.lotId !== 'NULL') {
    gruplar.get(anahtar).lotlar.push({ id: Number(k.lotId), kalan: Number(k.lotKalan), t: k.t });
  }
}

const sql = [];
const yedekLot = [];
const yedekStok = [];
const ozet = { eksik: 0, eksikAdet: 0, fazla: 0, fazlaAdet: 0, eksi: 0, cop: 0, copAtlandi: 0 };
const cinDepoIdleri = new Set(
  kayitlar.filter((k) => k.tur === 'LOT' && k.depo === CIN_DEPO_ADI).map((k) => Number(k.branchId))
);

for (const g of gruplar.values()) {
  g.lotlar.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.id - b.id));
  const toplam = yuvarla(g.lotlar.reduce((t, l) => t + l.kalan, 0));

  let hedef;
  if (g.cop) {
    if (!copSifirla) {
      ozet.copAtlandi++;
      continue;
    }
    ozet.cop++;
    hedef = 0;
    if (g.stok !== 0) {
      yedekStok.push([g.urun, g.depo]);
      sql.push(`UPDATE ProductStock SET quantity = 0 WHERE productId = ${g.urun} AND branchId = ${g.depo} AND quantity = ${g.stok};`);
    }
  } else if (g.stok < 0) {
    ozet.eksi++;
    hedef = 0;
  } else {
    hedef = g.stok;
  }

  const fark = yuvarla(hedef - toplam);
  if (Math.abs(fark) < 1e-4) continue;

  if (fark > 0) {
    ozet.eksik++;
    ozet.eksikAdet += fark;
    const cin = cinDepoIdleri.has(g.depo);
    const maliyet = !cin && sonAlis.has(String(g.urun)) ? sonAlis.get(String(g.urun)).maliyet : g.kart;
    // Stok uretildigi andaki degerdeyse eklenir
    sql.push(
      `INSERT INTO StockLot (productId, branchId, quantity, unitCost, isOpening, createdAt) ` +
        `SELECT ${g.urun}, ${g.depo}, ${fark}, ${yuvarla(maliyet)}, 1, '${YENI_KATMAN_ZAMANI}' FROM ProductStock ` +
        `WHERE productId = ${g.urun} AND branchId = ${g.depo} AND quantity = ${g.stok};`
    );
  } else {
    ozet.fazla++;
    ozet.fazlaAdet += -fark;
    let dusulecek = -fark;
    for (const l of [...g.lotlar].reverse()) {
      if (dusulecek <= 1e-9) break;
      const azalt = Math.min(l.kalan, dusulecek);
      yedekLot.push(l.id);
      sql.push(`UPDATE StockLot SET quantity = ${yuvarla(l.kalan - azalt)} WHERE id = ${l.id} AND ABS(quantity - ${l.kalan}) < 0.000001;`);
      dusulecek = yuvarla(dusulecek - azalt);
    }
  }
}

const cikis = [];
cikis.push('-- katman-esitle.mjs ciktisi. Geri alma (sirayla):');
cikis.push(`-- UPDATE StockLot l JOIN katman_yedek_${ek} y ON y.id=l.id SET l.quantity=y.quantity;`);
cikis.push(`-- DELETE FROM StockLot WHERE isOpening=1 AND createdAt='${YENI_KATMAN_ZAMANI}';`);
cikis.push(`-- UPDATE ProductStock s JOIN stok_yedek_${ek} y ON y.id=s.id SET s.quantity=y.quantity;`);
cikis.push('SET NAMES utf8mb4;');
cikis.push(`CREATE TABLE katman_yedek_${ek} AS SELECT * FROM StockLot WHERE id IN (${yedekLot.length ? yedekLot.join(',') : '0'});`);
cikis.push(
  `CREATE TABLE stok_yedek_${ek} AS SELECT * FROM ProductStock WHERE ${
    yedekStok.length ? yedekStok.map(([u, d]) => `(productId = ${u} AND branchId = ${d})`).join(' OR ') : '1 = 0'
  };`
);
cikis.push('START TRANSACTION;');
cikis.push(...sql);
cikis.push('COMMIT;');
cikis.push(
  `SELECT (SELECT COUNT(*) FROM StockLot WHERE isOpening=1 AND createdAt='${YENI_KATMAN_ZAMANI}') yeni_katman, ` +
    `(SELECT COUNT(*) FROM katman_yedek_${ek}) dusulen_katman, (SELECT COUNT(*) FROM stok_yedek_${ek}) sifirlanan_stok;`
);
writeFileSync(cikti, cikis.join('\n') + '\n');

console.log(`Grup: ${gruplar.size} (urun+depo)`);
console.log(`Katman eksik: ${ozet.eksik} grup, ${ozet.eksikAdet} adet yeni katman`);
console.log(`Katman fazla: ${ozet.fazla} grup, ${ozet.fazlaAdet} adet dusulecek (${yedekLot.length} katman satiri)`);
console.log(`Eksi stokta katman sifirlanan: ${ozet.eksi} grup`);
console.log(`Copteki kart: ${copSifirla ? `${ozet.cop} grup sifirlanacak (${yedekStok.length} stok satiri)` : `${ozet.copAtlandi} grup ATLANDI (--cop-sifirla yok)`}`);
console.log(`Uretilen komut: ${sql.length}`);
