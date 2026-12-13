/**
 * v1.25.0 GIDERLER — YALNIZCA yerel denemede. Gercek uclar uzerinden
 * (14 Aralik 2026):
 *   1. Varsayilan kalemler; yeni kalem, ayni ad 409, ad degistirme, pasif
 *   2. Gider kaydi kasadan duser, cariye yazilmaz, kasa raporunda "Gider"
 *   3. Gecmis tarihli gider KENDI donemine girer (satis kirilimi)
 *   4. Doviz cikisi listede/toplamda gorunur, net kardan dusulmez
 *   5. Duzenleme kasayi dogru duzeltir (kasa degisimi dahil)
 *   6. Silme kasaya geri ekler, ikinci silme 404
 *   7. Kar raporunda bu ayin gideri ve net kar
 *   8. Odeme duzenlemede tutar artirma (5 -> 8) kasa ve cariyi 3 kadar isler
 *
 * Calistirma (yerel backend ayakta):
 *   DATABASE_URL=... npx tsx prisma/gider-test.ts
 */
import { prisma } from '../src/lib/prisma';

const API = process.env.TEST_API ?? 'http://127.0.0.1:3000';
const ADMIN_USER = process.env.ADMIN_USERNAME ?? 'admin';
const ADMIN_PASS = process.env.ADMIN_PASSWORD ?? 'test';

let hata = 0;
function kontrol(baslik: string, kosul: boolean, ayrinti: string) {
  if (kosul) console.log(`  GECTI  ${baslik}  (${ayrinti})`);
  else {
    hata += 1;
    console.error(`  KALDI  ${baslik}  (${ayrinti})`);
  }
}
const yakin = (a: number | undefined | null, b: number) => a != null && Math.abs(a - b) < 0.005;

async function main() {
  const magaza =
    (await prisma.branch.findFirst({ where: { type: 'STORE' } })) ??
    (await prisma.branch.create({ data: { name: 'Merkez Sube', type: 'STORE' } }));
  const ek = Date.now().toString().slice(-6);
  const kasaA = await prisma.safe.create({
    data: { branchId: magaza.id, name: `Gider Kasa A ${ek}`, currency: 'USD', balance: 1000 },
  });
  const kasaB = await prisma.safe.create({
    data: { branchId: magaza.id, name: `Gider Kasa B ${ek}`, currency: 'USD', balance: 1000 },
  });
  const bakiye = async (id: number) => (await prisma.safe.findUniqueOrThrow({ where: { id } })).balance;

  const giris = await fetch(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
  });
  const token = ((await giris.json()) as { data?: { token?: string } }).data?.token;
  if (!token) throw new Error('Giris basarisiz');
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const istek = async (yol: string, yontem = 'GET', govde?: unknown) => {
    const r = await fetch(`${API}${yol}`, {
      method: yontem,
      // Govdesiz istekte Content-Type gonderilmez (tarayicidaki axios gibi)
      headers: govde !== undefined ? H : { Authorization: H.Authorization },
      ...(govde !== undefined ? { body: JSON.stringify(govde) } : {}),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { durum: r.status, j: (await r.json()) as any };
  };

  // ---------- 1) Kalemler ----------
  const kalemler = (await istek('/api/expenses/categories')).j.data as Array<{
    id: number;
    name: string;
    netKardanDus: boolean;
  }>;
  const doviz = kalemler.find((k) => k.name === 'Döviz Çıkışı');
  const yemek = kalemler.find((k) => k.name === 'Yemek ve İçecek');
  kontrol(
    'varsayilan 11 kalem; Doviz Cikisi net kardan dusmez',
    kalemler.length >= 11 && doviz?.netKardanDus === false && yemek?.netKardanDus === true,
    `adet=${kalemler.length} doviz=${doviz?.netKardanDus}`
  );
  const yeni = await istek('/api/expenses/categories', 'POST', { name: `Reklam ${ek}` });
  const ayni = await istek('/api/expenses/categories', 'POST', { name: `Reklam ${ek}` });
  const adDegis = await istek(`/api/expenses/categories/${yeni.j.data?.id}`, 'PUT', {
    name: `Reklam Gideri ${ek}`,
    aktif: false,
  });
  kontrol(
    'kalem olustur 201, ayni ad 409, ad degisti ve pasif',
    yeni.durum === 201 && ayni.durum === 409 && adDegis.j.data?.name === `Reklam Gideri ${ek}` &&
      adDegis.j.data?.aktif === false,
    `${yeni.durum}/${ayni.durum} ${adDegis.j.data?.name} aktif=${adDegis.j.data?.aktif}`
  );

  // ---------- 2) Gider kaydi ----------
  const gecmisGun = '2026-11-03';
  const g1 = await istek('/api/expenses', 'POST', {
    categoryId: yemek!.id,
    amount: 20,
    amountTl: 1000,
    tryRate: 50,
    safeId: kasaA.id,
    description: 'kahvalti',
    date: gecmisGun,
  });
  const hareket = g1.j.data?.id
    ? await prisma.transaction.findFirst({ where: { expense: { id: g1.j.data.id } } })
    : null;
  kontrol(
    'gider kasadan duser (1000 -> 980), hareket carisiz ve "Gider · ..."',
    g1.durum === 201 && yakin(await bakiye(kasaA.id), 980) && hareket?.customerId === null &&
      hareket?.type === 'CIKIS' && hareket.description.startsWith('Gider · Yemek ve İçecek · kahvalti'),
    `durum=${g1.durum} kasa=${await bakiye(kasaA.id)} aciklama=${hareket?.description}`
  );
  kontrol(
    'gider ve kasa hareketi secilen gecmis tarihte',
    g1.j.data?.date?.startsWith('2026-11-0') && hareket?.createdAt.toISOString().startsWith('2026-11-0') === true,
    `gider=${g1.j.data?.date} hareket=${hareket?.createdAt.toISOString()}`
  );
  const kasaRaporu = await istek(`/api/reports/cash-flow?from=2026-11-01&to=2026-11-30&safeId=${kasaA.id}`);
  const raporSatiri = (kasaRaporu.j.data?.transactions ?? []).find(
    (t: { id: number }) => t.id === hareket?.id
  );
  kontrol('kasa raporunda kaynak "GIDER"', raporSatiri?.kaynak === 'GIDER', `kaynak=${raporSatiri?.kaynak}`);

  const eksik = await istek('/api/expenses', 'POST', { categoryId: yemek!.id, amount: 5 });
  const sifir = await istek('/api/expenses', 'POST', { categoryId: yemek!.id, amount: 0, safeId: kasaA.id });
  kontrol('kasasiz / sifir tutar 400', eksik.durum === 400 && sifir.durum === 400, `${eksik.durum}/${sifir.durum}`);

  // ---------- 3+4) Donem ve doviz ----------
  await istek('/api/expenses', 'POST', {
    categoryId: doviz!.id,
    amount: 500,
    safeId: kasaA.id,
    description: 'Çin ödemesi',
    date: gecmisGun,
  });
  const kasim = await istek('/api/reports/sales-breakdown?from=2026-11-01&to=2026-11-30');
  const aralik = await istek('/api/reports/sales-breakdown?from=2026-12-01&to=2026-12-31');
  const kg = kasim.j.data?.gider;
  kontrol(
    'Kasim kirilimi: gider 20 (doviz haric), doviz 500, netKar = kar - 20',
    yakin(kg?.toplam, 20) && yakin(kg?.karaDahilOlmayan, 500) &&
      yakin(kg?.netKar, (kasim.j.data?.toplam?.kar ?? 0) - 20),
    `toplam=${kg?.toplam} doviz=${kg?.karaDahilOlmayan} netKar=${kg?.netKar} kar=${kasim.j.data?.toplam?.kar}`
  );
  kontrol(
    'gecmis tarihli gider Aralik raporuna girmez',
    !(aralik.j.data?.gider?.kalemler ?? []).some((k: { ad: string }) => k.ad === 'Döviz Çıkışı') &&
      yakin(aralik.j.data?.gider?.karaDahilOlmayan, 0),
    `aralik doviz=${aralik.j.data?.gider?.karaDahilOlmayan}`
  );
  const liste = await istek('/api/expenses?from=2026-11-01&to=2026-11-30');
  kontrol(
    'gider listesi ve ozeti',
    liste.j.data?.kayitlar?.length === 2 && yakin(liste.j.data?.ozet?.toplam, 20),
    `kayit=${liste.j.data?.kayitlar?.length} toplam=${liste.j.data?.ozet?.toplam}`
  );

  // ---------- 5) Duzenleme ----------
  const d1 = await istek(`/api/expenses/${g1.j.data.id}`, 'PUT', {
    categoryId: yemek!.id,
    amount: 30,
    safeId: kasaB.id,
    description: 'kahvalti ve su',
  });
  const hareket2 = await prisma.transaction.findUnique({ where: { id: hareket!.id } });
  kontrol(
    'duzenleme: A kasasina 20 geri, B kasasindan 30 duser; hareket guncel; tarih korunur',
    d1.durum === 200 && yakin(await bakiye(kasaA.id), 500) && yakin(await bakiye(kasaB.id), 970) &&
      hareket2?.amount === 30 && hareket2.safeId === kasaB.id &&
      hareket2.createdAt.toISOString().startsWith('2026-11-0'),
    `A=${await bakiye(kasaA.id)} B=${await bakiye(kasaB.id)} hareket=${hareket2?.amount}/${hareket2?.safeId}`
  );

  // ---------- 6) Silme ----------
  const s1 = await istek(`/api/expenses/${g1.j.data.id}`, 'DELETE');
  const s2 = await istek(`/api/expenses/${g1.j.data.id}`, 'DELETE');
  const silinen = await prisma.expense.findUnique({ where: { id: g1.j.data.id } });
  const hareketVarMi = await prisma.transaction.findUnique({ where: { id: hareket!.id } });
  kontrol(
    'silme: B kasasina 30 geri, hareket silindi, kayit isaretli; ikinci silme 404',
    s1.durum === 200 && s2.durum === 404 && yakin(await bakiye(kasaB.id), 1000) && hareketVarMi === null &&
      silinen?.deletedAt != null,
    `${s1.durum}/${s2.durum} B=${await bakiye(kasaB.id)} hareket=${hareketVarMi?.id ?? 'yok'}`
  );

  // ---------- 7) Kar raporu: bu ay ----------
  await istek('/api/expenses', 'POST', { categoryId: yemek!.id, amount: 12.5, safeId: kasaB.id });
  const kar = await istek('/api/reports/profit');
  const ay = kar.j.data?.thisMonth;
  kontrol(
    'kar raporu: bu ayin gideri ve net kar',
    (ay?.gider ?? 0) >= 12.5 && yakin(ay?.netKar, (ay?.totalProfit ?? 0) - (ay?.gider ?? 0)),
    `gider=${ay?.gider} netKar=${ay?.netKar} kar=${ay?.totalProfit}`
  );

  // ---------- 8) Odeme: 5 -> 8 ----------
  const musteri = await prisma.customer.create({ data: { code: `G${ek}`, name: 'Gider Test Musteri', balance: 100 } });
  const odeme = await istek('/api/customers/payment', 'POST', {
    customerId: musteri.id,
    amount: 5,
    type: 'GIRIS',
    method: 'Nakit',
    safeId: kasaA.id,
  });
  const kasaOnce = await bakiye(kasaA.id);
  const artir = await istek(`/api/customers/payment/${odeme.j.data.id}`, 'PUT', {
    amount: 8,
    type: 'GIRIS',
    method: 'Nakit',
    safeId: kasaA.id,
    customerId: musteri.id,
  });
  const m2 = await prisma.customer.findUniqueOrThrow({ where: { id: musteri.id } });
  kontrol(
    'odeme 5 -> 8: kasa +3, cari 95 -> 92, fis no ayni',
    artir.durum === 200 && yakin((await bakiye(kasaA.id)) - kasaOnce, 3) && yakin(m2.balance, 92) &&
      artir.j.data?.receiptNo === odeme.j.data.receiptNo,
    `kasa farki=${(await bakiye(kasaA.id)) - kasaOnce} cari=${m2.balance}`
  );

  console.log(hata === 0 ? '\nTUM KONTROLLER GECTI' : `\n${hata} KONTROL KALDI`);
  await prisma.$disconnect();
  process.exit(hata === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
