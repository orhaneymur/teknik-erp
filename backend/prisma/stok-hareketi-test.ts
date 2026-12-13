/**
 * Fis disi stok degisikligi izi (v1.24.0) — YALNIZCA yerel denemede.
 *
 * Gercek uclar uzerinden (14 Aralik 2026):
 *   1. Yeni kart baslangic stogu, elle duzeltme, Excel Bakiye / Gelen Adet /
 *      Cin iade ve depo transferi birer StockMovement satiri yazar:
 *      tur, once, sonra, fark, kim, dosya
 *   2. Adet degismeyen islem satir yazmaz
 *   3. Kaynak deposuz transfer reddedilir (eskiden yoktan stok ekliyordu)
 *   4. Secret ile giren yonetici (veritabaninda karsiligi yok) stok
 *      degistirebilir; iz userId bos, ad dolu yazilir
 *   5. Excel sonucu stok degisim ozetini ve en buyuk dususleri dondurur
 *   6. Stok Hareketleri ucu kayitlari fis satirlariyla tarih sirasinda
 *      birlestirir, sayfalar arasinda tekrar/eksik yoktur; urun toplami
 *      kayitli ve kayitsiz farki ayirir
 *
 * Calistirma (yerel backend ayakta, bos veritabani):
 *   DATABASE_URL=... npx tsx prisma/stok-hareketi-test.ts
 */
import * as XLSX from 'xlsx';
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

function excelUret(satirlar: Record<string, unknown>[]): Buffer {
  const sayfa = XLSX.utils.json_to_sheet(satirlar);
  const kitap = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(kitap, sayfa, 'Stoklar');
  return XLSX.write(kitap, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

async function girisYap(kullanici: string, sifre: string) {
  const r = await fetch(`${API}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: kullanici, password: sifre }),
  });
  const token = ((await r.json()) as { data?: { token?: string } }).data?.token;
  if (!token) throw new Error(`Giris basarisiz: ${kullanici}`);
  return token;
}

type ExcelSonuc = {
  stokDegisimi?: {
    artanUrun: number;
    artanAdet: number;
    azalanUrun: number;
    azalanAdet: number;
    enBuyukDusus: Array<{ sku: string; once: number; sonra: number }>;
  };
};

async function excelYukle(token: string, dosyaAdi: string, satirlar: Record<string, unknown>[]) {
  const form = new FormData();
  form.append('file', new Blob([excelUret(satirlar)]), dosyaAdi);
  const r = await fetch(`${API}/api/products/import/excel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const j = (await r.json()) as { data?: { jobId?: string }; message?: string };
  if (!j.data?.jobId) throw new Error(`Excel baslamadi: ${j.message}`);
  for (let i = 0; i < 120; i += 1) {
    await new Promise((res) => setTimeout(res, 250));
    const d = (await (
      await fetch(`${API}/api/products/import/excel/durum/${j.data.jobId}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).json()) as { data?: { durum: string; sonuc: ExcelSonuc | null }; message?: string };
    if (d.data?.durum === 'bitti') return { jobId: j.data.jobId, sonuc: d.data.sonuc! };
    if (d.data?.durum === 'hata') throw new Error(`Excel hatasi: ${d.message}`);
  }
  throw new Error('Excel zaman asimi');
}

async function main() {
  const merkez =
    (await prisma.branch.findFirst({ where: { name: 'MERKEZ_DEPO' } })) ??
    (await prisma.branch.create({ data: { name: 'MERKEZ_DEPO', type: 'WAREHOUSE' } }));
  const cin =
    (await prisma.branch.findFirst({ where: { name: 'CIN_IADE_DEPO' } })) ??
    (await prisma.branch.create({ data: { name: 'CIN_IADE_DEPO', type: 'WAREHOUSE' } }));
  if (!(await prisma.branch.findFirst({ where: { type: 'STORE' } }))) {
    await prisma.branch.create({ data: { name: 'Merkez Sube', type: 'STORE' } });
  }

  const ek = Date.now().toString().slice(-6);
  // Gercek personel: duz metin sifre ilk giriste ozete cevrilir
  const personel = await prisma.user.create({
    data: { name: `stoktest${ek}`, email: `stoktest${ek}@yerel`, password: 'deneme123', role: 'admin' },
  });
  const token = await girisYap(personel.email, 'deneme123');
  const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const izler = async (productId: number) =>
    prisma.stockMovement.findMany({ where: { productId }, orderBy: { id: 'asc' } });
  const stok = async (productId: number, branchId: number) =>
    (await prisma.productStock.findUnique({
      where: { productId_branchId: { productId, branchId } },
    }))?.quantity ?? 0;

  // 1) Yeni kart, baslangic stogu 10
  const sku = `STK${ek}`;
  const ad = `STOK IZ DENEME ${ek}`;
  const yeni = await fetch(`${API}/api/products`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ sku, name: ad, costPrice: 3, priceUsd: 5, initialQuantity: 10 }),
  });
  const urunId = ((await yeni.json()) as { data?: { id: number } }).data?.id;
  if (!urunId) throw new Error(`Urun acilamadi: ${yeni.status}`);
  let z = await izler(urunId);
  kontrol(
    'yeni kart: YENI_KART 0 -> 10, kim yazildi',
    z.length === 1 && z[0].type === 'YENI_KART' && z[0].before === 0 && z[0].after === 10 &&
      z[0].userId === personel.id && z[0].userName === personel.name,
    JSON.stringify(z.map((m) => [m.type, m.before, m.after, m.userId, m.userName]))
  );

  // 2) Elle duzeltme 10 -> 7, sonra ayni adet tekrar (iz yazilmamali)
  const elle = (quantity: number, h = H) =>
    fetch(`${API}/api/products/${urunId}/stock`, {
      method: 'PUT',
      headers: h,
      body: JSON.stringify({ stocks: [{ branchId: merkez.id, quantity }] }),
    });
  await elle(7);
  await elle(7);
  z = await izler(urunId);
  kontrol(
    'elle: ELLE 10 -> 7, ayni adet tekrar iz yazmaz',
    z.length === 2 && z[1].type === 'ELLE' && z[1].before === 10 && z[1].after === 7 && z[1].delta === -3,
    `iz sayisi=${z.length}`
  );

  // 3) Excel Bakiye 180, sonra Bakiye 0 (EKR00357 senaryosu)
  const ortak = { StokKodu: sku, StokAdi: ad, Kategori: 'TEST', AlisFiyati: 3, Satis1: 5, Satis2: 6 };
  const e1 = await excelYukle(token, 'stok-11-aralik.xlsx', [{ ...ortak, Bakiye: 180 }]);
  const e2 = await excelYukle(token, 'sayim.xlsx', [{ ...ortak, Bakiye: 0 }]);
  z = await izler(urunId);
  const b1 = z[2];
  const b2 = z[3];
  kontrol(
    'excel bakiye: 7 -> 180, dosya adi ve yukleme no yazildi',
    b1?.type === 'EXCEL_BAKIYE' && b1.before === 7 && b1.after === 180 &&
      b1.source === 'stok-11-aralik.xlsx' && b1.sourceId === e1.jobId && b1.userId === personel.id,
    JSON.stringify(b1)
  );
  kontrol(
    'excel bakiye: 180 -> 0',
    b2?.type === 'EXCEL_BAKIYE' && b2.before === 180 && b2.after === 0 && b2.source === 'sayim.xlsx',
    JSON.stringify(b2)
  );
  const sd = e2.sonuc.stokDegisimi;
  kontrol(
    'excel sonucu: 1 urunde -180, en buyuk dusus listede',
    sd?.azalanUrun === 1 && sd.azalanAdet === 180 && sd.artanUrun === 0 &&
      sd.enBuyukDusus[0]?.sku === sku && sd.enBuyukDusus[0]?.once === 180,
    JSON.stringify(sd)
  );

  // 4) Excel Gelen Adet +5, sonra ayni Bakiye (5) — ikincisi iz yazmamali
  await excelYukle(token, 'gelen.xlsx', [{ ...ortak, GelenAdet: 5 }]);
  const e4 = await excelYukle(token, 'ayni.xlsx', [{ ...ortak, Bakiye: 5 }]);
  z = await izler(urunId);
  kontrol(
    'excel gelen adet: EXCEL_GELEN 0 -> 5; degismeyen bakiye iz yazmaz',
    z.length === 5 && z[4].type === 'EXCEL_GELEN' && z[4].before === 0 && z[4].after === 5 &&
      e4.sonuc.stokDegisimi?.artanUrun === 0 && e4.sonuc.stokDegisimi?.azalanUrun === 0,
    `iz sayisi=${z.length}, ozet=${JSON.stringify(e4.sonuc.stokDegisimi)}`
  );

  // 5) Excel Cin iade 3, sonra 0 (kayit silinir — iz yine yazilmali)
  await excelYukle(token, 'cin.xlsx', [{ ...ortak, CinIadeDepo: 3 }]);
  await excelYukle(token, 'cin0.xlsx', [{ ...ortak, CinIadeDepo: 0 }]);
  z = await izler(urunId);
  const c = z.filter((m) => m.type === 'EXCEL_CIN');
  kontrol(
    'excel cin iade: 0 -> 3 ve 3 -> 0, Cin deposuna yazildi',
    c.length === 2 && c[0].branchId === cin.id && c[0].after === 3 && c[1].before === 3 && c[1].after === 0,
    JSON.stringify(c.map((m) => [m.branchId, m.before, m.after]))
  );

  // 6) Transfer merkez -> Cin 2 adet
  const tr = await fetch(`${API}/api/products/stock-movement`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ productId: urunId, fromBranchId: merkez.id, toBranchId: cin.id, quantity: 2 }),
  });
  z = await izler(urunId);
  const tc = z.find((m) => m.type === 'TRANSFER_CIKIS');
  const tg = z.find((m) => m.type === 'TRANSFER_GIRIS');
  kontrol(
    'transfer: cikis 5 -> 3, giris 0 -> 2, iki satir ayni numarayla bagli',
    tr.status === 201 && tc?.before === 5 && tc.after === 3 && tg?.before === 0 && tg.after === 2 &&
      !!tc.sourceId && tc.sourceId === tg.sourceId,
    `durum=${tr.status} ${JSON.stringify([tc?.before, tc?.after, tg?.before, tg?.after, tc?.sourceId])}`
  );

  // 7) Kaynak deposuz transfer reddedilir, stok degismez
  const oncekiCin = await stok(urunId, cin.id);
  const red = await fetch(`${API}/api/products/stock-movement`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({ productId: urunId, toBranchId: cin.id, quantity: 50 }),
  });
  kontrol(
    'kaynak deposuz transfer: 400, stok ve iz degismez',
    red.status === 400 && (await stok(urunId, cin.id)) === oncekiCin && (await izler(urunId)).length === z.length,
    `durum=${red.status}`
  );

  // 8) Secret yonetici: userId bos, ad dolu, islem basarili
  const adminToken = await girisYap(ADMIN_USER, ADMIN_PASS);
  const adminCevap = await elle(4, { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` });
  z = await izler(urunId);
  const son = z[z.length - 1];
  kontrol(
    'secret yonetici: stok yazildi, iz userId bos ad dolu',
    adminCevap.status === 200 && son.type === 'ELLE' && son.before === 3 && son.after === 4 &&
      son.userId === null && son.userName.length > 0 && (await stok(urunId, merkez.id)) === 4,
    `durum=${adminCevap.status} ${JSON.stringify([son.before, son.after, son.userId, son.userName])}`
  );

  // 9) Stok Hareketleri: bir satis fisi ekle, birlesik liste ve sayfalar
  const musteri = await prisma.customer.create({ data: { code: `STK${ek}`, name: 'Stok Iz Musteri' } });
  const magaza = await prisma.branch.findFirstOrThrow({ where: { type: 'STORE' } });
  await prisma.invoice.create({
    data: {
      invoiceNo: `STK${ek}`,
      type: 'SATIS',
      customer: { connect: { id: musteri.id } },
      branch: { connect: { id: magaza.id } },
      safe: { create: { branchId: magaza.id, name: `Stok Iz Kasasi ${ek}`, currency: 'USD', balance: 0 } },
      paymentMethod: 'Nakit',
      exchangeRate: 1,
      totalAmountTl: 5,
      totalAmountUsd: 5,
      createdAt: new Date(Date.now() - 60_000),
      items: {
        create: [
          { product: { connect: { id: urunId } }, quantity: 1, unitPrice: 5, totalPrice: 5, unitCost: 3 },
        ],
      },
    },
  });
  type Satir = { id: number; kind: string; createdAt: string; stokHareketi?: { tur: string } };
  const sayfa = async (page: number, limit: number) =>
    (await (
      await fetch(`${API}/api/reports/stock-history?productId=${urunId}&page=${page}&limit=${limit}`, {
        headers: H,
      })
    ).json()) as {
      data: Satir[];
      totalCount: number;
      urunToplam: { mevcut: number; giris: number; cikis: number; kirilim: Record<string, number> };
    };
  const tum = await sayfa(1, 100);
  const izSayisi = (await izler(urunId)).length;
  const sirali = tum.data.every(
    (r, i) => i === 0 || new Date(tum.data[i - 1].createdAt) >= new Date(r.createdAt)
  );
  kontrol(
    'stok hareketleri: fis + iz birlikte, toplam dogru, tarih sirasinda',
    tum.totalCount === izSayisi + 1 && tum.data.length === izSayisi + 1 &&
      tum.data.filter((r) => r.kind === 'FIS').length === 1 && sirali,
    `toplam=${tum.totalCount} iz=${izSayisi} sirali=${sirali}`
  );
  const kimlikler: number[] = [];
  for (let p = 1; p <= Math.ceil(tum.totalCount / 3); p += 1) {
    kimlikler.push(...(await sayfa(p, 3)).data.map((r) => r.id));
  }
  kontrol(
    'stok hareketleri: 3erli sayfalar tum listeyi tekrarsiz verir',
    kimlikler.length === tum.totalCount && new Set(kimlikler).size === tum.totalCount &&
      kimlikler.join() === tum.data.map((r) => r.id).join(),
    `${kimlikler.length} satir`
  );

  /*
   * Urun toplami: tum degisiklikler kayitli oldugu icin kayitsiz fark 0.
   * Fisin stoga etkisi bu testte elle yazilmadi (fis veritabanina dogrudan
   * eklendi), bu yuzden satis 1 adet "kayitsiz giris" olarak gorunmeli:
   * gercekte satis stogu dusururdu, burada dusurmedi.
   */
  const k = tum.urunToplam.kirilim;
  kontrol(
    'urun toplami: kayitli giris/dusum izlerden, kalan fark kayitsiz',
    // Merkez: giris 10 (kart) + 173 (7->180) + 5 (gelen) + 1 (3->4); dusum 3 + 180 + 2 (transfer)
    tum.urunToplam.mevcut === 4 && k.kayitliGiris === 189 && k.kayitliDusum === 185 &&
      k.kayitsizGiris === 1 && k.kayitsizDusum === 0 &&
      tum.urunToplam.giris - tum.urunToplam.cikis === tum.urunToplam.mevcut,
    JSON.stringify({ mevcut: tum.urunToplam.mevcut, ...k })
  );

  // Musteri suzgecinde iz satiri gosterilmez
  const suzgec = (await (
    await fetch(`${API}/api/reports/stock-history?productId=${urunId}&customerId=${musteri.id}`, { headers: H })
  ).json()) as { data: Satir[]; totalCount: number };
  kontrol(
    'musteri suzgeci: yalnizca fis satiri',
    suzgec.totalCount === 1 && suzgec.data.every((r) => r.kind === 'FIS'),
    `toplam=${suzgec.totalCount}`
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
