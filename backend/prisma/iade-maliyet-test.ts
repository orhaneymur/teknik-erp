/**
 * Iade maliyeti ve kar raporu — YALNIZCA yerel denemede kullanilir.
 *
 * Kontroller (14 Aralik 2026), gercek uclar uzerinden:
 *   1. Iade satiri, stoga girdigi katmanin maliyetini tasir (unitCost)
 *   2. Iade fisi duzenlenince katman da izler: adet degisimi, Cin/merkez
 *      depo degisimi, yeni satir (eskiden stok degisiyor, katman degismiyordu)
 *   3. Kar raporu normal iadeyi kardan duser, Cin iadesini (karar
 *      gelene kadar) dusmez; Satis Kirilimi ayni rakami verir
 *
 * Calistirma (yerel backend ayakta):
 *   DATABASE_URL=... npx tsx prisma/iade-maliyet-test.ts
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
const yakin = (a: number, b: number, tol = 0.005) => Math.abs(a - b) < tol;

async function main() {
  // Temiz baslangic: kar raporu tum zamanlari toplar
  await prisma.stockLot.deleteMany();
  await prisma.transaction.deleteMany();
  await prisma.invoiceItem.deleteMany();
  await prisma.invoice.deleteMany();

  const merkez =
    (await prisma.branch.findFirst({ where: { name: 'MERKEZ_DEPO' } })) ??
    (await prisma.branch.create({ data: { name: 'MERKEZ_DEPO', type: 'WAREHOUSE' } }));
  const cin =
    (await prisma.branch.findFirst({ where: { name: 'CIN_IADE_DEPO' } })) ??
    (await prisma.branch.create({ data: { name: 'CIN_IADE_DEPO', type: 'WAREHOUSE' } }));
  const magaza =
    (await prisma.branch.findFirst({ where: { type: 'STORE' } })) ??
    (await prisma.branch.create({ data: { name: 'Merkez Sube', type: 'STORE' } }));
  const kasa = await prisma.safe.create({
    data: { branchId: magaza.id, name: 'Iade Test Kasasi', currency: 'USD', balance: 500 },
  });
  const ek = Date.now().toString().slice(-6);
  const musteri = await prisma.customer.create({
    data: { code: `IMT${ek}`, name: 'Iade Maliyet Denemesi', balance: 0 },
  });
  const urun = await prisma.product.create({
    data: { sku: `IMT${ek}`, name: 'IADE MALIYET URUNU', costPrice: 4, priceUsd: 10, priceUsd2: 12 },
  });
  await prisma.productStock.create({ data: { productId: urun.id, branchId: merkez.id, quantity: 20 } });
  await prisma.stockLot.create({
    data: { productId: urun.id, branchId: merkez.id, quantity: 20, unitCost: 6.5, isOpening: true },
  });

  const giris = await fetch(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
  });
  const token = ((await giris.json()) as { data?: { token?: string } }).data?.token;
  if (!token) throw new Error('Giris basarisiz');
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const stok = async (branchId: number) =>
    (
      await prisma.productStock.findUnique({
        where: { productId_branchId: { productId: urun.id, branchId } },
      })
    )?.quantity ?? 0;
  const katman = async (branchId: number) =>
    (
      await prisma.stockLot.findMany({
        where: { productId: urun.id, branchId, quantity: { gt: 0 } },
      })
    ).reduce((t, l) => t + l.quantity, 0);

  console.log('\n[1] Satis 5 x 10 $ ve iade 2 x 10 $');
  const satis = (await (
    await fetch(`${API}/api/sales/store`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({
        customerId: musteri.id, branchId: magaza.id, safeId: kasa.id, paymentMethod: 'Cari', exchangeRate: 1,
        items: [{ productId: urun.id, quantity: 5, unitPrice: 10 }],
      }),
    })
  ).json()) as { success: boolean; message?: string };
  if (!satis.success) throw new Error(`Satis basarisiz: ${satis.message}`);

  const iade = (await (
    await fetch(`${API}/api/sales/return-discretionary`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({
        customerId: musteri.id, branchId: magaza.id, safeId: kasa.id, paymentMethod: 'Cari', exchangeRate: 1,
        items: [{ productId: urun.id, quantity: 2, unitPrice: 10 }],
      }),
    })
  ).json()) as { success: boolean; message?: string; data?: { id: number } };
  if (!iade.success) throw new Error(`Iade basarisiz: ${iade.message}`);
  const iadeFis = await prisma.invoice.findFirstOrThrow({
    where: { type: 'IADE', customerId: musteri.id },
    include: { items: true },
  });
  const iadeKalem = iadeFis.items[0];
  kontrol('iade satirinin maliyeti 6,50', iadeKalem.unitCost != null && yakin(iadeKalem.unitCost, 6.5), `unitCost=${iadeKalem.unitCost}`);
  kontrol('merkez stok 17, katman 17', (await stok(merkez.id)) === 17 && (await katman(merkez.id)) === 17,
    `stok=${await stok(merkez.id)} katman=${await katman(merkez.id)}`);

  const duzenle = async (govde: object) => {
    const r = (await (
      await fetch(`${API}/api/sales/invoices/${iadeFis.id}`, { method: 'PUT', headers: H, body: JSON.stringify(govde) })
    ).json()) as { success: boolean; message?: string };
    if (!r.success) throw new Error(`Duzenleme basarisiz: ${r.message}`);
  };

  console.log('\n[2] Iade adedi 2 -> 3');
  await duzenle({ items: [{ id: iadeKalem.id, quantity: 3 }] });
  kontrol('merkez stok 18, katman 18', (await stok(merkez.id)) === 18 && (await katman(merkez.id)) === 18,
    `stok=${await stok(merkez.id)} katman=${await katman(merkez.id)}`);

  console.log('\n[3] Iade satiri Cin iadesine cevrildi');
  await duzenle({ items: [{ id: iadeKalem.id, isChinaReturn: true }] });
  kontrol('merkez stok 15, katman 15', (await stok(merkez.id)) === 15 && (await katman(merkez.id)) === 15,
    `stok=${await stok(merkez.id)} katman=${await katman(merkez.id)}`);
  kontrol('Cin deposu stok 3, katman 3', (await stok(cin.id)) === 3 && (await katman(cin.id)) === 3,
    `stok=${await stok(cin.id)} katman=${await katman(cin.id)}`);

  console.log('\n[4] Iadeye yeni normal satir: 1 x 10 $');
  await duzenle({ items: [{ productId: urun.id, quantity: 1, unitPrice: 10, isChinaReturn: false }] });
  const yeniKalem = await prisma.invoiceItem.findFirst({
    where: { invoiceId: iadeFis.id, id: { not: iadeKalem.id } },
  });
  kontrol('yeni iade satirinin maliyeti 6,50', yeniKalem?.unitCost != null && yakin(yeniKalem.unitCost, 6.5), `unitCost=${yeniKalem?.unitCost}`);
  kontrol('merkez stok 16, katman 16', (await stok(merkez.id)) === 16 && (await katman(merkez.id)) === 16,
    `stok=${await stok(merkez.id)} katman=${await katman(merkez.id)}`);

  console.log('\n[5] Kar raporu: satis 5x(10-6,5)=17,5; normal iade 1x(10-6,5)=3,5 duser; Cin iadesi dusmez');
  const kar = (await (await fetch(`${API}/api/reports/profit`, { headers: H })).json()) as {
    data: { allTime: { totalRevenue: number; totalProfit: number; itemCount: number } };
  };
  kontrol('ciro 50 - 10 = 40', yakin(kar.data.allTime.totalRevenue, 40), `ciro=${kar.data.allTime.totalRevenue}`);
  kontrol('net kar 17,5 - 3,5 = 14', yakin(kar.data.allTime.totalProfit, 14), `kar=${kar.data.allTime.totalProfit}`);
  kontrol('satis kalemi sayisi 1', kar.data.allTime.itemCount === 1, `itemCount=${kar.data.allTime.itemCount}`);

  const kirilim = (await (await fetch(`${API}/api/reports/sales-breakdown`, { headers: H })).json()) as {
    data: {
      toplam: { kar: number; brutKar: number; iadeKari: number; iade: number };
      urunler: Array<{ id: number; kar: number }>;
      cinIade: { tutar: number; karaDahil: boolean };
    };
  };
  const t = kirilim.data.toplam;
  kontrol('kirilim net kar 14', yakin(t.kar, 14), `kar=${t.kar} brut=${t.brutKar} iadeKari=${t.iadeKari}`);
  kontrol('kirilim iade toplami 40 (Cin dahil)', yakin(t.iade, 40), `iade=${t.iade}`);
  kontrol('Cin iadesi 30 $, kara dahil degil', yakin(kirilim.data.cinIade.tutar, 30) && kirilim.data.cinIade.karaDahil === false,
    `tutar=${kirilim.data.cinIade.tutar} karaDahil=${kirilim.data.cinIade.karaDahil}`);
  const urunSatiri = kirilim.data.urunler.find((u) => u.id === urun.id);
  kontrol('urun satiri net kar 14', urunSatiri != null && yakin(urunSatiri.kar, 14), `kar=${urunSatiri?.kar}`);

  console.log(hata ? `\n${hata} KONTROL KALDI` : '\nTUMU GECTI');
  await prisma.$disconnect();
  process.exit(hata ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
