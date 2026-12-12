/**
 * Mükerrer ürün + fiş bakiyesi + iskontolu iade (11 Aralık 2026 şikâyetleri).
 * YALNIZCA yerel denemede:  SADECE=mukerrer npm test
 *
 *   1. Aynı adla ikinci stok kartı sessizce açılmaz (çift tıklama dahil);
 *      kullanıcı onaylarsa açılır.
 *   2. Fiş sonradan basıldığında "önceki/güncel bakiye" kayıt anındakiyle
 *      aynıdır — araya başka fiş ve tahsilat girse bile.
 *   3. İskontolu satılan malın iadesi iskontolu fiyatı önerir.
 */
import { prisma } from '../src/lib/prisma';

const API = process.env.TEST_API ?? 'http://127.0.0.1:3000';
let hata = 0;
function kontrol(baslik: string, kosul: boolean, ayrinti: unknown) {
  if (!kosul) hata += 1;
  console.log(`  ${kosul ? 'GECTI' : 'KALDI'}  ${baslik}  (${JSON.stringify(ayrinti)})`);
}

let jeton = '';
async function cagir(method: string, yol: string, govde?: unknown) {
  const r = await fetch(API + yol, {
    method,
    headers: {
      ...(govde ? { 'content-type': 'application/json' } : {}),
      ...(jeton ? { authorization: `Bearer ${jeton}` } : {}),
    },
    body: govde ? JSON.stringify(govde) : undefined,
  });
  const j = (await r.json().catch(() => ({}))) as any;
  return { durum: r.status, ...j };
}

const bekle = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  for (const [name, type] of [
    ['MERKEZ_DEPO', 'WAREHOUSE'],
    ['CIN_IADE_DEPO', 'WAREHOUSE'],
    ['Merkez Sube', 'STORE'],
  ] as const) {
    if (!(await prisma.branch.findFirst({ where: { name } }))) {
      await prisma.branch.create({ data: { name, type } });
    }
  }
  const sube = (await prisma.branch.findFirst({ where: { type: 'STORE' } }))!;
  const kasa =
    (await prisma.safe.findFirst({ where: { branchId: sube.id } })) ??
    (await prisma.safe.create({ data: { branchId: sube.id, name: 'Kasa', currency: 'USD' } }));

  const giris = await cagir('POST', '/api/auth/login', {
    username: process.env.ADMIN_USERNAME ?? 'admin',
    password: process.env.ADMIN_PASSWORD ?? 'test',
  });
  jeton = giris.data?.token ?? giris.token;

  console.log('\n1) Mükerrer ürün');
  const urun = { name: 'DENEME KAPAK ŞIK İNCE', costPrice: 10, priceUsd: 20 };
  const cift = await Promise.all([
    cagir('POST', '/api/products', urun),
    cagir('POST', '/api/products', urun),
  ]);
  kontrol(
    'çift tıklama tek kart açar',
    cift.map((c) => c.durum).sort().join() === '201,409',
    cift.map((c) => [c.durum, c.errors?.kod])
  );
  kontrol(
    'ikinci istek mevcut kartı gösterir',
    cift.some((c) => c.errors?.kod === 'MUKERRER_URUN' && c.errors.urunler.length === 1),
    cift.map((c) => c.message)
  );
  const farkliYazim = await cagir('POST', '/api/products', {
    ...urun,
    name: '  deneme   kapak şık ince ',
  });
  kontrol('büyük/küçük harf ve boşluk farkı da yakalanır', farkliYazim.durum === 409, farkliYazim.durum);
  const onayli = await cagir('POST', '/api/products', { ...urun, mukerrerOnay: true });
  kontrol('onaylanırsa açılır', onayli.durum === 201, onayli.data?.sku);
  const pid = (cift.find((c) => c.durum === 201) as any).data.id as number;
  const cop = await cagir('POST', '/api/products', { ...urun, name: 'COPTEKI URUN' });
  await prisma.product.update({ where: { id: cop.data.id }, data: { deletedAt: new Date() } });
  const copSonra = await cagir('POST', '/api/products', { ...urun, name: 'COPTEKI URUN' });
  kontrol('çöp kutusundaki ürün engellemez', copSonra.durum === 201, copSonra.durum);

  const ortak = { branchId: sube.id, safeId: kasa.id, paymentMethod: 'Cari', exchangeRate: 1 };
  const musteri = (code: string, balance = 0) =>
    prisma.customer.create({ data: { code, name: code, balance } });
  const kalem = (quantity: number, unitPrice: number, discountPercent = 0) => [
    { productId: pid, quantity, unitPrice, discountPercent },
  ];
  const fis = async (id: number) => {
    const d = (await cagir('GET', `/api/sales/invoices/${id}`)).data;
    return [d.balanceBefore, d.balanceAfter];
  };
  const bakiye = async (id: number) =>
    (await prisma.customer.findUnique({ where: { id } }))!.balance;

  console.log('\n2) Fiş bakiyesi (açılış bakiyesi 100 olan müşteri)');
  const m = await musteri('FB1', 100);
  const satis = await cagir('POST', '/api/sales/store', { ...ortak, customerId: m.id, items: kalem(2, 25) });
  kontrol('satış kayıt anı 100 → 150', satis.data.balanceBefore === 100 && satis.data.balanceAfter === 150, [satis.data.balanceBefore, satis.data.balanceAfter]);
  await bekle(1100);
  const iade = await cagir('POST', '/api/sales/return-discretionary', { ...ortak, customerId: m.id, items: kalem(1, 25) });
  kontrol('iade kayıt anı 150 → 125', iade.data.balanceBefore === 150 && iade.data.balanceAfter === 125, [iade.data.balanceBefore, iade.data.balanceAfter]);
  await bekle(1100);
  await cagir('POST', '/api/customers/payment', { customerId: m.id, safeId: kasa.id, amount: 125, type: 'GIRIS' });
  await bekle(1100);
  const nakit = await cagir('POST', '/api/sales/store', { ...ortak, paymentMethod: 'Nakit', customerId: m.id, items: kalem(1, 30) });
  kontrol('nakit satış bakiyeyi oynatmaz 0 → 0', nakit.data.balanceBefore === 0 && nakit.data.balanceAfter === 0, [nakit.data.balanceBefore, nakit.data.balanceAfter]);
  await bekle(1100);
  await cagir('POST', '/api/sales/store', { ...ortak, isPreOrder: true, customerId: m.id, items: kalem(1, 500) });
  kontrol('satış SONRADAN basılınca yine 100 → 150', (await fis(satis.data.id)).join() === '100,150', await fis(satis.data.id));
  kontrol('iade SONRADAN basılınca yine 150 → 125', (await fis(iade.data.id)).join() === '150,125', await fis(iade.data.id));
  await cagir('PUT', `/api/sales/invoices/${satis.data.id}`, {
    items: [{ id: satis.data.items[0].id, quantity: 3, unitPrice: 25 }],
  });
  kontrol('satış düzenlenince 100 → 175', (await fis(satis.data.id)).join() === '100,175', await fis(satis.data.id));

  const t = await musteri('FB2');
  const alis = await cagir('POST', '/api/purchases/store', { ...ortak, customerId: t.id, items: kalem(1, 50) });
  kontrol('alış kayıt anı 0 → -50', alis.data.balanceBefore === 0 && alis.data.balanceAfter === -50, [alis.data.balanceBefore, alis.data.balanceAfter]);
  kontrol('alış SONRADAN basılınca yine 0 → -50', (await fis(alis.data.id)).join() === '0,-50', await fis(alis.data.id));

  console.log('\n3) İskontolu satışın iadesi');
  const i = await musteri('FB3');
  await cagir('POST', '/api/sales/store', { ...ortak, customerId: i.id, items: kalem(1, 100, 10) });
  const oneri = (await cagir('GET', `/api/sales/returnable-item?customerId=${i.id}&productId=${pid}`)).data;
  kontrol('önerilen iade fiyatı 90', oneri.unitPrice === 90, oneri.unitPrice);
  await cagir('POST', '/api/sales/return-discretionary', { ...ortak, customerId: i.id, items: kalem(1, oneri.unitPrice) });
  kontrol('iade sonrası bakiye 0', (await bakiye(i.id)) === 0, await bakiye(i.id));

  console.log(hata ? `\n${hata} KONTROL KALDI` : '\nHEPSI GECTI');
  await prisma.$disconnect();
  process.exit(hata ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
