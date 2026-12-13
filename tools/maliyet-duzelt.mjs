#!/usr/bin/env node
/*
 * Gecmise donuk maliyet duzeltmesi (14 Aralik 2026) — SQL URETIR, veritabanina
 * kendisi baglanmaz.
 *
 *   node tools/maliyet-duzelt.mjs <oku-ciktisi.txt> <cikti.sql> <yedek_tablo_adi>
 *
 * Girdi: oku.sql sorgusunun "mysql -t" tablo ciktisi (SATIS, IADE ve
 * katmansiz ALIS satirlari). Cikti: tek tek UPDATE'ler + geri alma icin
 * yedek tablo. Uretilen dosya okunup kontrol edildikten sonra calistirilir.
 *
 * Uc duzeltme, bu sirayla:
 *
 *   A) Maliyeti BOS satis satiri (duzenlemede eklenen satirlar, v1.22.43
 *      oncesi): ayni urunun zamanca EN YAKIN maliyetli satisinin maliyeti;
 *      urunun baska satisi yoksa kart maliyeti (rapor zaten onu kullaniyor).
 *
 *   B) Iade satiri: iade aninda stoga girdigi katmanin maliyeti (kesin).
 *      Katman yoksa musterinin bu urunden iadeden onceki son satisi, o da
 *      yoksa en yakin satis, o da yoksa kart maliyeti.
 *
 *   C) Katmani acilmamis alis satiri: o alisin GERCEK maliyeti, ayni urunde
 *      alistan SONRAKI ilk satislara, alis adedi kadar dagitilir. Satisin
 *      hangi partiden dustugu kayitli olmadigi icin bu bir YAKLASIMDIR:
 *      toplam dogru, satir satir dagilim tahmini. Satilmamis kalan adet
 *      dagitilmaz (stokta duruyor).
 */
import { readFileSync, writeFileSync } from 'node:fs';

const [girdi, cikti, yedekTablo] = process.argv.slice(2);
if (!girdi || !cikti || !/^[a-z0-9_]+$/.test(yedekTablo ?? '')) {
  console.error('Kullanim: node tools/maliyet-duzelt.mjs <girdi.txt> <cikti.sql> <yedek_tablo_adi>');
  process.exit(1);
}

/* mysql -t tablosu: "| a | b |" satirlari, ilki baslik */
const satirlar = readFileSync(girdi, 'utf8')
  .split(/\r?\n/)
  .filter((s) => s.startsWith('|'))
  .map((s) => s.slice(1, -1).split('|').map((h) => h.trim()));
const baslik = satirlar.shift();
const kayitlar = satirlar
  .filter((s) => s.join() !== baslik.join())
  .map((s) => Object.fromEntries(baslik.map((b, i) => [b, s[i]])));

const yuvarla = (x) => Math.round(x * 1e6) / 1e6;
const sayi = (x) => (x === '' || x === 'NULL' ? null : Number(x));

const satislar = [];
const iadeler = [];
const alislar = [];
const kartMaliyeti = new Map();
for (const k of kayitlar) {
  const kayit = {
    id: Number(k.id),
    urun: Number(k.productId),
    adet: Number(k.quantity),
    maliyet: sayi(k.unitCost),
    t: k.t,
    musteri: Number(k.customerId),
    lot: sayi(k.lot),
    cin: k.cin === '1',
  };
  kartMaliyeti.set(kayit.urun, Number(k.costPrice));
  if (k.tur === 'SATIS') satislar.push(kayit);
  else if (k.tur === 'IADE') iadeler.push(kayit);
  else if (k.tur === 'ALIS') alislar.push(kayit);
}

const sirala = (a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : a.id - b.id);
satislar.sort(sirala);
iadeler.sort(sirala);
alislar.sort(sirala);

const urunSatislari = new Map();
for (const s of satislar) {
  if (!urunSatislari.has(s.urun)) urunSatislari.set(s.urun, []);
  urunSatislari.get(s.urun).push(s);
}

const ms = (t) => Date.parse(t.replace(' ', 'T') + 'Z');

/** Ayni urunde zamanca en yakin, maliyeti ORIJINAL olarak dolu satis */
function enYakinMaliyet(urun, t) {
  let enIyi = null;
  let fark = Infinity;
  for (const s of urunSatislari.get(urun) ?? []) {
    if (s.orijinal == null) continue;
    const f = Math.abs(ms(s.t) - ms(t));
    if (f < fark) {
      fark = f;
      enIyi = s.orijinal;
    }
  }
  return enIyi;
}

for (const s of satislar) s.orijinal = s.maliyet;

/* ---- A ---- */
const ozet = { A: { satir: 0, enYakin: 0, kart: 0 }, B: { satir: 0, lot: 0, musteri: 0, enYakin: 0, kart: 0 }, C: { alis: 0, dagitilan: 0, kalan: 0, satir: 0 } };
const degisen = new Map(); // id -> { eski, yeni, t, tur }

for (const s of satislar) {
  if (s.orijinal != null) continue;
  let yeni = enYakinMaliyet(s.urun, s.t);
  if (yeni != null) ozet.A.enYakin++;
  else {
    yeni = kartMaliyeti.get(s.urun) ?? 0;
    ozet.A.kart++;
  }
  ozet.A.satir++;
  s.maliyet = yuvarla(yeni);
  degisen.set(s.id, { eski: null, yeni: s.maliyet, t: s.t, tur: 'A', adet: s.adet, kart: kartMaliyeti.get(s.urun) ?? 0 });
}

/* ---- B ---- */
for (const r of iadeler) {
  let yeni = r.lot;
  if (yeni != null) ozet.B.lot++;
  if (yeni == null) {
    const onceki = (urunSatislari.get(r.urun) ?? []).filter(
      (s) => s.musteri === r.musteri && s.t <= r.t && s.maliyet != null
    );
    if (onceki.length) {
      yeni = onceki[onceki.length - 1].maliyet;
      ozet.B.musteri++;
    }
  }
  if (yeni == null) {
    yeni = enYakinMaliyet(r.urun, r.t);
    if (yeni != null) ozet.B.enYakin++;
  }
  if (yeni == null) {
    yeni = kartMaliyeti.get(r.urun) ?? 0;
    ozet.B.kart++;
  }
  yeni = yuvarla(yeni);
  if (r.maliyet != null && Math.abs(r.maliyet - yeni) < 1e-9) continue;
  ozet.B.satir++;
  degisen.set(r.id, { eski: r.maliyet, yeni, t: r.t, tur: r.cin ? 'B-cin' : 'B', adet: r.adet, kart: kartMaliyeti.get(r.urun) ?? 0 });
}

/* ---- C ---- */
const kalanAdet = new Map(satislar.map((s) => [s.id, s.adet]));
const ekMaliyet = new Map(); // satis id -> { adet, tutar } (yeni maliyetle kaplanan kisim)
for (const a of alislar) {
  ozet.C.alis++;
  let gereken = a.adet;
  for (const s of urunSatislari.get(a.urun) ?? []) {
    if (gereken <= 0) break;
    if (s.t < a.t) continue;
    const bos = kalanAdet.get(s.id);
    if (bos <= 0) continue;
    const al = Math.min(bos, gereken);
    kalanAdet.set(s.id, bos - al);
    gereken -= al;
    const e = ekMaliyet.get(s.id) ?? { adet: 0, tutar: 0 };
    e.adet += al;
    e.tutar += al * a.maliyet;
    ekMaliyet.set(s.id, e);
  }
  ozet.C.dagitilan += a.adet - gereken;
  ozet.C.kalan += gereken;
}
const satisById = new Map(satislar.map((s) => [s.id, s]));
for (const [id, e] of ekMaliyet) {
  const s = satisById.get(id);
  const yeni = yuvarla((s.maliyet * (s.adet - e.adet) + e.tutar) / s.adet);
  if (Math.abs(yeni - s.maliyet) < 1e-9) continue;
  ozet.C.satir++;
  const onceki = degisen.get(id);
  degisen.set(id, {
    eski: onceki ? onceki.eski : s.orijinal,
    yeni,
    t: s.t,
    tur: onceki ? 'A+C' : 'C',
    adet: s.adet,
    kart: kartMaliyeti.get(s.urun) ?? 0,
    oncekiYeni: s.maliyet,
  });
}

/* ---- Ozet: ay bazinda satis maliyeti farki (rapordaki eski degere gore) ---- */
const aylar = new Map();
for (const d of degisen.values()) {
  if (d.tur.startsWith('B')) continue;
  const ay = d.t.slice(0, 7);
  // Rapor bos maliyette kart maliyetini kullaniyordu
  const raporEski = d.eski ?? d.kart;
  aylar.set(ay, (aylar.get(ay) ?? 0) + d.adet * (d.yeni - raporEski));
}

/* ---- SQL ---- */
const idler = [...degisen.keys()].sort((a, b) => a - b);
const sql = [];
sql.push('-- maliyet-duzelt.mjs ciktisi. Geri alma:');
sql.push(`-- UPDATE InvoiceItem i JOIN ${yedekTablo} y ON y.id=i.id SET i.unitCost=y.unitCost;`);
sql.push('SET NAMES utf8mb4;');
sql.push(`CREATE TABLE ${yedekTablo} (id INT PRIMARY KEY, unitCost DOUBLE NULL, tur VARCHAR(8) NOT NULL);`);
for (let i = 0; i < idler.length; i += 500) {
  const parca = idler.slice(i, i + 500);
  sql.push(
    `INSERT INTO ${yedekTablo} (id, unitCost, tur) SELECT ii.id, ii.unitCost, CASE ii.id ${parca
      .map((id) => `WHEN ${id} THEN '${degisen.get(id).tur}'`)
      .join(' ')} END FROM InvoiceItem ii WHERE ii.id IN (${parca.join(',')});`
  );
}
sql.push('START TRANSACTION;');
for (const id of idler) {
  const d = degisen.get(id);
  const kosul = d.eski == null ? 'unitCost IS NULL' : `ABS(unitCost - ${d.eski}) < 0.000001`;
  // Kosul: arada biri satiri degistirdiyse dokunulmaz
  sql.push(`UPDATE InvoiceItem SET unitCost = ${d.yeni} WHERE id = ${id} AND ${kosul};`);
}
sql.push('COMMIT;');
sql.push(`SELECT tur, COUNT(*) satir FROM ${yedekTablo} GROUP BY tur;`);
writeFileSync(cikti, sql.join('\n') + '\n');

console.log(`Okunan: ${satislar.length} satis, ${iadeler.length} iade, ${alislar.length} katmansiz alis satiri`);
console.log(`A bos satis maliyeti: ${ozet.A.satir} satir (en yakin satis ${ozet.A.enYakin}, kart maliyeti ${ozet.A.kart})`);
console.log(`B iade maliyeti: ${ozet.B.satir} satir yazilacak (katman ${ozet.B.lot}, musterinin satisi ${ozet.B.musteri}, en yakin ${ozet.B.enYakin}, kart ${ozet.B.kart})`);
console.log(`C katmansiz alis: ${ozet.C.alis} alis satiri, ${ozet.C.dagitilan} adet satislara dagitildi, ${ozet.C.kalan} adet stokta (dagitilmadi), ${ozet.C.satir} satis satiri degisti`);
console.log(`Toplam degisen satir: ${idler.length}`);
console.log('Ay bazinda satis maliyeti farki (rapordaki eski degere gore, USD; + = maliyet artti, kar azaldi):');
for (const [ay, fark] of [...aylar].sort()) console.log(`  ${ay}: ${fark >= 0 ? '+' : ''}${fark.toFixed(2)}`);
