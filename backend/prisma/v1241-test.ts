/**
 * v1.24.1 — YALNIZCA yerel denemede. Gercek uclar uzerinden (14 Aralik 2026):
 *   1. F8 maliyeti: urun aramasi FIFO sirasindaki ilk acik katmanin
 *      maliyetini dondurur; acik katman yoksa son katmani; hic yoksa kart
 *   2. Fisin ilk / son duzenlenme ani: yalnizca duzenleme ucunda yazilir,
 *      ilki bir kez, sonuncusu her kayitta
 *   3. Yeniden basilan tahsilat fisi, odemenin YAPILDIGI andaki bakiyeyi
 *      verir; sonraki fis ve odemeler rakami degistirmez
 *
 * Calistirma (yerel backend ayakta):
 *   DATABASE_URL=... npx tsx prisma/v1241-test.ts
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

async function main() {
  const merkez =
    (await prisma.branch.findFirst({ where: { name: 'MERKEZ_DEPO' } })) ??
    (await prisma.branch.create({ data: { name: 'MERKEZ_DEPO', type: 'WAREHOUSE' } }));
  if (!(await prisma.branch.findFirst({ where: { name: 'CIN_IADE_DEPO' } }))) {
    await prisma.branch.create({ data: { name: 'CIN_IADE_DEPO', type: 'WAREHOUSE' } });
  }
  const magaza =
    (await prisma.branch.findFirst({ where: { type: 'STORE' } })) ??
    (await prisma.branch.create({ data: { name: 'Merkez Sube', type: 'STORE' } }));
  const ek = Date.now().toString().slice(-6);
  const kasa = await prisma.safe.create({
    data: { branchId: magaza.id, name: `V1241 Kasa ${ek}`, currency: 'USD', balance: 1000 },
  });

  const giris = await fetch(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
  });
  const token = ((await giris.json()) as { data?: { token?: string } }).data?.token;
  if (!token) throw new Error('Giris basarisiz');
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  // ---------- 1) F8 maliyeti ----------
  const urun = async (ad: string, kart: number) => {
    const p = await prisma.product.create({
      data: { sku: `F8${ad}${ek}`, name: `F8 DENEME ${ad} ${ek}`, costPrice: kart, priceUsd: 20 },
    });
    await prisma.productStock.create({ data: { productId: p.id, branchId: merkez.id, quantity: 0 } });
    return p;
  };
  const lot = (productId: number, quantity: number, unitCost: number, dk: number) =>
    prisma.stockLot.create({
      data: {
        productId,
        branchId: merkez.id,
        quantity,
        unitCost,
        createdAt: new Date(Date.now() - dk * 60_000),
      },
    });
  const acik = await urun('ACIK', 4);
  await lot(acik.id, 0, 6, 30); // kapanmis eski katman
  await lot(acik.id, 5, 7, 20); // FIFO sirasindaki ilk acik
  await lot(acik.id, 3, 9, 10);
  const kapali = await urun('KAPALI', 4);
  await lot(kapali.id, 0, 6, 30);
  await lot(kapali.id, 0, 8, 10); // en son katman, kapali
  const katmansiz = await urun('YOK', 4);

  const ara = async () => {
    const r = await fetch(
      `${API}/api/sales/products?search=${encodeURIComponent(`F8 DENEME`)}&limit=50&page=1&context=sale&exchangeRate=40`,
      { headers: H }
    );
    const j = (await r.json()) as { data?: Array<{ id: number; costUsd: number; costPrice: number }> };
    return new Map((j.data ?? []).map((x) => [x.id, x]));
  };
  const sonuc = await ara();
  kontrol(
    'F8: ilk acik FIFO katmani (7), kart degil (4)',
    sonuc.get(acik.id)?.costUsd === 7,
    `costUsd=${sonuc.get(acik.id)?.costUsd}`
  );
  kontrol(
    'F8: acik katman yoksa son katman (8)',
    sonuc.get(kapali.id)?.costUsd === 8,
    `costUsd=${sonuc.get(kapali.id)?.costUsd}`
  );
  kontrol(
    'F8: katman hic yoksa kart maliyeti (4); costPrice alani kart olarak kalir',
    sonuc.get(katmansiz.id)?.costUsd === 4 && sonuc.get(acik.id)?.costPrice === 4,
    `costUsd=${sonuc.get(katmansiz.id)?.costUsd} costPrice=${sonuc.get(acik.id)?.costPrice}`
  );

  // ---------- 2) Ilk / son duzenleme ani ----------
  const musteri = await prisma.customer.create({
    data: { code: `V${ek}`, name: 'V1241 Musteri', balance: 500 },
  });
  const fisAc = (no: string) =>
    prisma.invoice.create({
      data: {
        invoiceNo: no,
        type: 'SATIS',
        customer: { connect: { id: musteri.id } },
        branch: { connect: { id: magaza.id } },
        safe: { connect: { id: kasa.id } },
        paymentMethod: 'Nakit',
        exchangeRate: 1,
        totalAmountTl: 20,
        totalAmountUsd: 20,
        items: {
          create: [{ product: { connect: { id: acik.id } }, quantity: 1, unitPrice: 20, totalPrice: 20, unitCost: 7 }],
        },
      },
    });
  const fis = await fisAc(`V1${ek}`);
  const dokunulmayan = await fisAc(`V2${ek}`);
  // Duzenleme olmayan guncelleme (cop / on siparis gibi) ilk duzenlemeyi yazmamali
  await prisma.invoice.update({ where: { id: dokunulmayan.id }, data: { orderNotes: 'sistem' } });

  const duzenle = async (not: string) => {
    const r = await fetch(`${API}/api/sales/invoices/${fis.id}`, {
      method: 'PUT',
      headers: H,
      body: JSON.stringify({ orderNotes: not }),
    });
    return r.status;
  };
  const d1 = await duzenle('ilk');
  const ilk = await prisma.invoice.findUniqueOrThrow({ where: { id: fis.id } });
  await new Promise((res) => setTimeout(res, 1100));
  const d2 = await duzenle('ikinci');
  const iki = await prisma.invoice.findUniqueOrThrow({ where: { id: fis.id } });
  const bos = await prisma.invoice.findUniqueOrThrow({ where: { id: dokunulmayan.id } });
  kontrol(
    'ilk duzenleme: ilk kayitta yazildi, ikinci kayitta degismedi',
    d1 === 200 && d2 === 200 && !!ilk.firstEditedAt &&
      iki.firstEditedAt?.getTime() === ilk.firstEditedAt.getTime(),
    `durum=${d1}/${d2} ilk=${ilk.firstEditedAt?.toISOString()} sonra=${iki.firstEditedAt?.toISOString()}`
  );
  kontrol(
    'son duzenleme: her kayitta ilerler',
    !!iki.lastEditedAt && !!ilk.lastEditedAt && iki.lastEditedAt > ilk.lastEditedAt,
    `${ilk.lastEditedAt?.toISOString()} -> ${iki.lastEditedAt?.toISOString()}`
  );
  kontrol(
    'duzenleme ekrani disindaki guncelleme alanlari bos birakir',
    bos.firstEditedAt === null && bos.lastEditedAt === null,
    `first=${bos.firstEditedAt} last=${bos.lastEditedAt}`
  );
  const detay = (await (
    await fetch(`${API}/api/sales/invoices/${fis.id}`, { headers: H })
  ).json()) as { data?: { firstEditedAt?: string } };
  kontrol(
    'fis detayi ilk duzenleme anini dondurur',
    !!detay.data?.firstEditedAt,
    `firstEditedAt=${detay.data?.firstEditedAt}`
  );

  // ---------- 3) Tahsilat fisi bakiyesi ----------
  const odemeYap = async (amount: number, type: 'GIRIS' | 'CIKIS') => {
    const r = await fetch(`${API}/api/customers/payment`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ customerId: musteri.id, amount, type, method: 'Nakit', safeId: kasa.id }),
    });
    const j = (await r.json()) as { data?: { id: number }; message?: string };
    if (!j.data?.id) throw new Error(`Odeme kaydedilemedi: ${j.message}`);
    return j.data.id;
  };
  const bakiyeAl = async (id: number) =>
    ((await (await fetch(`${API}/api/customers/payment/${id}/bakiye`, { headers: H })).json()) as {
      data?: { balanceBefore: number; balanceAfter: number };
    }).data;

  // Bakiye 500 iken 100 tahsilat -> 500 / 400
  const o1 = await odemeYap(100, 'GIRIS');
  const anlik = await bakiyeAl(o1);
  // Sonra: 200'luk cari satis (bakiye 600), 50 tahsilat (550), 30 odeme (580)
  await new Promise((res) => setTimeout(res, 50));
  await prisma.invoice.create({
    data: {
      invoiceNo: `V3${ek}`,
      type: 'SATIS',
      customer: { connect: { id: musteri.id } },
      branch: { connect: { id: magaza.id } },
      safe: { connect: { id: kasa.id } },
      paymentMethod: 'Cari',
      exchangeRate: 1,
      totalAmountTl: 200,
      totalAmountUsd: 200,
    },
  });
  await prisma.customer.update({ where: { id: musteri.id }, data: { balance: { increment: 200 } } });
  const o2 = await odemeYap(50, 'GIRIS');
  const o3 = await odemeYap(30, 'CIKIS');
  const guncel = (await prisma.customer.findUniqueOrThrow({ where: { id: musteri.id } })).balance;

  const sonra1 = await bakiyeAl(o1);
  const sonra2 = await bakiyeAl(o2);
  const sonra3 = await bakiyeAl(o3);
  kontrol(
    'tahsilat fisi: kayit aninda 500 -> 400',
    anlik?.balanceBefore === 500 && anlik.balanceAfter === 400,
    JSON.stringify(anlik)
  );
  kontrol(
    'yeniden basim: sonraki satis ve odemelere ragmen yine 500 -> 400',
    guncel === 580 && sonra1?.balanceBefore === 500 && sonra1.balanceAfter === 400,
    `guncel=${guncel} ${JSON.stringify(sonra1)}`
  );
  kontrol(
    'ara tahsilat 600 -> 550, son odeme (CIKIS) 550 -> 580',
    sonra2?.balanceBefore === 600 && sonra2.balanceAfter === 550 &&
      sonra3?.balanceBefore === 550 && sonra3.balanceAfter === 580,
    `${JSON.stringify(sonra2)} ${JSON.stringify(sonra3)}`
  );
  const yok = await fetch(`${API}/api/customers/payment/99999999/bakiye`, { headers: H });
  kontrol('olmayan kayit: 404', yok.status === 404, `durum=${yok.status}`);

  console.log(hata === 0 ? '\nTUM KONTROLLER GECTI' : `\n${hata} KONTROL KALDI`);
  await prisma.$disconnect();
  process.exit(hata === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
