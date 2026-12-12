/**
 * Excel yüklemesi mükerrer ürün AÇMAMALI (müşteri şikâyeti, 11 Aralık 2026):
 * "dosyada bir tane olan ürün sistemde iki tane oluyor, hepsinde değil".
 * YALNIZCA yerel denemede:  SADECE=excel-mukerrer npm test
 */
import * as XLSX from 'xlsx';
import { prisma } from '../src/lib/prisma';
import {
  excelOnKontrol,
  exportProductsExcel,
  importProductsExcel,
} from '../src/utils/excelExchange';

const API = process.env.TEST_API ?? 'http://127.0.0.1:3000';
let hata = 0;
function kontrol(baslik: string, kosul: boolean, ayrinti: unknown) {
  if (!kosul) hata += 1;
  console.log(`  ${kosul ? 'GECTI' : 'KALDI'}  ${baslik}  (${JSON.stringify(ayrinti)})`);
}
const yaz = (r: object[]) => {
  const w = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(w, XLSX.utils.json_to_sheet(r), 'Stoklar');
  return XLSX.write(w, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
};
const oku = (b: Buffer) => {
  const w = XLSX.read(b);
  return XLSX.utils.sheet_to_json<any>(w.Sheets[w.SheetNames[0]], { defval: '' });
};
const satir = (StokAdi: string, o: object = {}) => ({
  Id: '', StokKodu: '', StokAdi, Kategori: 'EKRAN', Renk: '', Kalite: '',
  AlisFiyati: 1, Satis1: 2, Satis2: 2, Bakiye: 5, ...o,
});
const bosalt = async () => {
  for (const t of ['StockLot', 'ProductStock', 'Product']) {
    await prisma.$executeRawUnsafe(`DELETE FROM ${t}`);
  }
};
const adlar = async () =>
  (await prisma.product.findMany({ orderBy: { id: 'asc' } })).map((p) => p.name);
const stok = async (ad: string) =>
  (await prisma.productStock.findMany({ where: { product: { name: ad }, branch: { name: 'MERKEZ_DEPO' } } }))
    .map((s) => s.quantity);

async function main() {
  for (const name of ['MERKEZ_DEPO', 'CIN_IADE_DEPO']) {
    if (!(await prisma.branch.findFirst({ where: { name } }))) {
      await prisma.branch.create({ data: { name, type: 'WAREHOUSE' } });
    }
  }

  console.log('\n1) Yeni satır eklenmiş dosya İKİ KEZ yüklenir');
  await bosalt();
  await importProductsExcel(prisma, yaz(['ESKİ 1', 'ESKİ 2'].map((a) => satir(a))));
  const inen = oku(await exportProductsExcel(prisma));
  const dosya = yaz([...inen, satir('YENİ İPH 1', { Bakiye: '' }), satir('YENİ 2')]);
  const ilk = await importProductsExcel(prisma, dosya);
  kontrol('ilk yükleme 2 yeni açar', ilk.created === 2 && ilk.updated === 2, ilk);
  await prisma.productStock.updateMany({
    where: { product: { name: 'YENİ İPH 1' }, branch: { name: 'MERKEZ_DEPO' } },
    data: { quantity: 40 },
  });
  const on = await excelOnKontrol(prisma, dosya);
  kontrol('ön kontrol: 2 atlanacak, yeni yok', on.adiMevcutOlanYeni === 2 && on.yeniAcilacak === 0, on);
  const iki = await importProductsExcel(prisma, dosya);
  kontrol('ikinci yükleme yeni AÇMAZ, 2 satır atlar', iki.created === 0 && iki.updated === 2 && iki.skipped === 2, iki);
  kontrol('toplam 4 ürün', (await adlar()).length === 4, await adlar());
  kontrol('atlanan ürünün stoğu bozulmadı (40)', (await stok('YENİ İPH 1')).join() === '40', await stok('YENİ İPH 1'));

  console.log('\n2) Renk/kalite farklıysa ayrı üründür');
  await bosalt();
  const r = await importProductsExcel(prisma, yaz([
    satir('KAPAK', { Renk: 'Black' }), satir('KAPAK', { Renk: 'White' }), satir('KAPAK', { Renk: 'black' }),
  ]));
  kontrol('Black + White açılır, ikinci black atlanır', r.created === 2 && r.skipped === 1, r);

  console.log('\n3) Id başka, StokKodu başka ürünü gösteriyor');
  await bosalt();
  await importProductsExcel(prisma, yaz(['A', 'B', 'C'].map((x) => satir(`URUN ${x}`))));
  const l = oku(await exportProductsExcel(prisma));
  await importProductsExcel(prisma, yaz([{ ...l[2], Id: l[0].Id, Bakiye: 99 }]));
  kontrol('A ezilmedi, C çiftlenmedi', (await adlar()).join() === 'URUN A,URUN B,URUN C', await adlar());
  kontrol('doğru ürün (C) güncellendi', (await stok('URUN C')).join() === '99', await stok('URUN C'));
  const bel = await importProductsExcel(prisma, yaz([{ ...l[2], Id: l[0].Id, StokAdi: 'BAMBASKA' }]));
  kontrol('ad da ayırt etmiyorsa atlanır', bel.skipped === 1 && !(await adlar()).includes('BAMBASKA'), bel.errors);

  console.log('\n4) Kopyalanmış satır (aynı Id iki kez)');
  const kop = await importProductsExcel(prisma, yaz([l[0], { ...l[0], StokAdi: 'KOPYA' }]));
  kontrol('ilk ürün ezilmez', kop.skipped === 1 && (await adlar()).includes('URUN A'), await adlar());

  console.log('\n5) Eski kodlu dosya: kod bilinmiyor ama Id tutuyor (11 Eylül kuralı)');
  const eski = await importProductsExcel(prisma, yaz(l.map((x) => ({ ...x, StokKodu: `ESKI${x.Id}` }))));
  kontrol('hepsi güncellenir, yeni açılmaz', eski.updated === 3 && eski.created === 0, eski);

  console.log('\n6) Aynı anda iki yükleme');
  await bosalt();
  const g = (await (await fetch(`${API}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: process.env.ADMIN_USERNAME ?? 'admin', password: process.env.ADMIN_PASSWORD ?? 'test' }),
  })).json()) as any;
  const jeton = g.data?.token ?? g.token;
  const buyuk = yaz(Array.from({ length: 300 }, (_, i) => satir(`ESZ ${i}`)));
  const gonder = async () => {
    const f = new FormData();
    f.append('file', new Blob([new Uint8Array(buyuk)]), 'a.xlsx');
    return (await fetch(`${API}/api/products/import/excel`, { method: 'POST', headers: { authorization: `Bearer ${jeton}` }, body: f })).status;
  };
  const kodlar = await Promise.all([gonder(), gonder(), gonder()]);
  kontrol('yalnızca biri kabul edilir', kodlar.filter((k) => k === 409).length === 2, kodlar);
  for (let i = 0; i < 60 && (await prisma.product.count()) < 300; i += 1) {
    await new Promise((c) => setTimeout(c, 500));
  }
  kontrol('300 ürün, çift yok', new Set(await adlar()).size === 300 && (await adlar()).length === 300, (await adlar()).length);

  console.log(hata ? `\n${hata} KONTROL KALDI` : '\nHEPSI GECTI');
  await prisma.$disconnect();
  process.exit(hata ? 1 : 0);
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
