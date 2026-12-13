import * as XLSX from 'xlsx';
import { normalizeCompatibleList } from './compatibility.js';
import type { Prisma, PrismaClient } from '@prisma/client';
import { buildSku, categoryPrefix, maxSequenceForPrefix } from './sku.js';
import { stokHareketiYaz, type StokHareketKaynagi } from '../lib/stokHareketi.js';

export type ImportResult = {
  created: number;
  updated: number;
  skipped: number;
  deleted?: number;
  stockZeroed?: number;
  categoriesCreated?: number;
  brandModelsCreated?: number;
  /** Bu yuklemede stogu degisen urunlerin ozeti (v1.24.0) */
  stokDegisimi?: StokDegisimOzeti;
  errors: string[];
};

/**
 * Excel yuklemesinin stok etkisi. Yanlis dosya yuklendiginde (eski tarihli
 * Bakiye sutunu) hemen fark edilsin diye yukleme sonucunda gosterilir.
 */
export type StokDegisimOzeti = {
  artanUrun: number;
  artanAdet: number;
  azalanUrun: number;
  azalanAdet: number;
  /** En buyuk dususler, buyukten kucuge (en fazla 20) */
  enBuyukDusus: Array<{ sku: string; name: string; depo: string; once: number; sonra: number }>;
};

function asString(value: unknown): string {
  if (value == null) return '';
  return String(value).trim();
}

function optionalString(value: unknown): string | null {
  const text = asString(value);
  if (!text || text === '0') return null;
  return text;
}

function asNumber(value: unknown, fallback = 0): number {
  if (value == null || value === '') return fallback;
  const parsed = Number(String(value).replace(',', '.'));
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Excel basliklarini esnek eslestir (StokKod/StokKodu, Marka, vb.) */
function normalizeHeaderKey(key: string): string {
  return key
    .trim()
    .toLocaleLowerCase('tr-TR')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ı/g, 'i')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9]/g, '');
}

function cell(row: Record<string, unknown>, ...aliases: string[]): unknown {
  const map = new Map<string, unknown>();
  for (const [key, value] of Object.entries(row)) {
    map.set(normalizeHeaderKey(key), value);
  }
  for (const alias of aliases) {
    const normalized = normalizeHeaderKey(alias);
    if (map.has(normalized)) return map.get(normalized);
  }
  for (const alias of aliases) {
    const normalized = normalizeHeaderKey(alias);
    for (const [key, value] of map) {
      if (key.startsWith(normalized) || normalized.startsWith(key)) {
        return value;
      }
    }
  }
  return undefined;
}

function hasCell(row: Record<string, unknown>, ...aliases: string[]): boolean {
  return cell(row, ...aliases) !== undefined;
}

function readRows<T extends Record<string, unknown>>(buffer: Buffer): T[] {
  const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: false });
  const sheetName = workbook.SheetNames[0];
  if (!sheetName) return [];
  return XLSX.utils.sheet_to_json<T>(workbook.Sheets[sheetName], { defval: '' });
}

function toBuffer(workbook: XLSX.WorkBook): Buffer {
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

type CustomerExcelRow = {
  CariKodu?: string | number;
  CariAdi?: string;
  YetkiliAdi?: string;
  Adres?: string;
  Ilce?: string;
  Il?: string;
  Email?: string;
  Gsm?: string | number;
  VergiDairesi?: string;
  VergiTcNo?: string | number;
  KrediLimiti?: string | number;
  Bakiye?: string | number;
};

/*
 * DISA AKTARMA SUTUN BASLIKLARI.
 *
 * Neden ayri sabit: json_to_sheet basliklari SATIRLARDAN turetir. Tablo
 * bosken turetecek satir olmadigi icin dosya TAMAMEN BOS iniyordu —
 * tek bir sutun basligi bile yoktu ve kullanici onu sablon olarak
 * kullanamiyordu (11 Eylul 2026, sifirlama sonrasi fark edildi).
 *
 * Listeler `header` secenegi olarak verilir; boylece:
 *   · tablo bosken bile baslik satiri iner,
 *   · sutun SIRASI nesne anahtar sirasina degil, bu listeye baglidir.
 *
 * SIRA VE YAZIM BIREBIR KORUNMALI: ice aktarma bu adlari ariyor
 * (bkz. cell() cagrilari) ve kullanicilarin elinde bu duzende dosyalar var.
 */
const MUSTERI_BASLIKLARI = [
  'CariKodu',
  'CariAdi',
  'YetkiliAdi',
  'Adres',
  'Ilce',
  'Il',
  'Email',
  'Gsm',
  'VergiDairesi',
  'VergiTcNo',
  'KrediLimiti',
  'Bakiye',
] as const;

const STOK_BASLIKLARI = [
  'Id',
  'StokKodu',
  'StokAdi',
  'Kategori',
  'Marka',
  'Model',
  'Gorunum',
  'Kalite',
  'Renk',
  'Aciklama',
  'Rmb',
  'AlisFiyati',
  'Satis1',
  'Satis2',
  'AlisAdedi',
  'SatisAdedi',
  'Bakiye',
  'Uyumlu',
  'GelenAdet',
] as const;

const FATURA_BASLIKLARI = [
  'FaturaNo',
  'Tip',
  'CariKodu',
  'CariAdi',
  'Tarih',
  'Odeme',
  'TutarTL',
  'TutarUSD',
  'Personel',
  'Aciklama',
  'Teslimat',
  'KaynakFatura',
] as const;

const KALEM_BASLIKLARI = [
  'FaturaNo',
  'StokKodu',
  'UrunAdi',
  'Miktar',
  'BirimFiyat',
  'Toplam',
] as const;

export async function exportCustomersExcel(prisma: PrismaClient): Promise<Buffer> {
  const customers = await prisma.customer.findMany({ orderBy: { code: 'asc' } });
  const rows = customers.map((c) => ({
    CariKodu: c.code,
    CariAdi: c.name,
    YetkiliAdi: c.contactPerson ?? '',
    Adres: c.address ?? '',
    Ilce: c.district ?? '',
    Il: c.city ?? '',
    Email: c.email ?? '',
    Gsm: c.phone ?? '',
    VergiDairesi: c.taxOffice ?? '',
    VergiTcNo: c.taxNumber ?? '',
    KrediLimiti: c.creditLimit,
    Bakiye: c.balance,
  }));

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.json_to_sheet(rows, { header: [...MUSTERI_BASLIKLARI] }),
    'Musteriler'
  );
  return toBuffer(workbook);
}

export async function importCustomersExcel(
  prisma: PrismaClient,
  buffer: Buffer
): Promise<ImportResult> {
  const rows = readRows<CustomerExcelRow>(buffer);
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const [index, row] of rows.entries()) {
    const code = asString(row.CariKodu);
    const name = asString(row.CariAdi);

    if (!code || !name) {
      skipped += 1;
      errors.push(`Satir ${index + 2}: CariKodu veya CariAdi bos.`);
      continue;
    }

    const data = {
      name,
      contactPerson: optionalString(row.YetkiliAdi),
      address: optionalString(row.Adres),
      district: optionalString(row.Ilce),
      city: optionalString(row.Il),
      email: optionalString(row.Email),
      phone: optionalString(row.Gsm),
      taxOffice: optionalString(row.VergiDairesi),
      taxNumber: optionalString(row.VergiTcNo),
      creditLimit: asNumber(row.KrediLimiti, 0),
    };

    try {
      const existing = await prisma.customer.findUnique({ where: { code } });
      if (existing) {
        await prisma.customer.update({ where: { code }, data });
        updated += 1;
      } else {
        await prisma.customer.create({ data: { code, ...data } });
        created += 1;
      }
    } catch (error) {
      skipped += 1;
      errors.push(
        `Satir ${index + 2} (${code}): ${
          error instanceof Error ? error.message : 'Kayit hatasi'
        }`
      );
    }
  }

  return { created, updated, skipped, errors };
}

const APPEARANCE_LABELS: Record<string, string> = {
  CITALI: 'Çıtalı',
  CITASIZ: 'Çıtasız',
};

const QUALITY_LABELS: Record<string, string> = {
  A_KALITE: 'A Kalite',
  A_PLUS: 'A Plus',
  ORJINAL: 'Orjinal',
  REVIZYON_ORJINAL: 'Revizyon Orjinal',
  SERVIS_ORJINAL: 'Servis Orjinal',
  OLED: 'OLED',
};

export function appearanceLabel(value: string | null | undefined): string {
  if (!value) return '';
  return APPEARANCE_LABELS[value] ?? value;
}

export function qualityLabel(value: string | null | undefined): string {
  if (!value) return '';
  return QUALITY_LABELS[value] ?? value;
}

function appearanceCodeFromLabel(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const trimmed = value.trim();
  const byCode = APPEARANCE_LABELS[trimmed];
  if (byCode) return trimmed;
  const entry = Object.entries(APPEARANCE_LABELS).find(([, label]) => label === trimmed);
  return entry?.[0] ?? trimmed;
}

function qualityCodeFromLabel(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const trimmed = value.trim();
  const byCode = QUALITY_LABELS[trimmed];
  if (byCode) return trimmed;
  const entry = Object.entries(QUALITY_LABELS).find(([, label]) => label === trimmed);
  return entry?.[0] ?? trimmed;
}

type ProductExcelRow = {
  Id?: string | number;
  StokKodu?: string | number;
  StokAdi?: string;
  Kategori?: string;
  Marka?: string;
  Model?: string;
  Gorunum?: string;
  Kalite?: string;
  Renk?: string;
  Aciklama?: string;
  Rmb?: string | number;
  AlisFiyati?: string | number;
  /** Eski tek fiyatlı şablonlar — yalnızca içeri aktarmada okunur, dışa verilmez */
  SatisFiyati?: string | number;
  /** Satış 1 (Toptan) — yoksa SatisFiyati kullanılır */
  Satis1?: string | number;
  /** Satış 2 (Perakende) — yoksa Satış 1 kopyalanır */
  Satis2?: string | number;
  /** Muadil model adları — virgülle ayrılmış serbest metin */
  Uyumlu?: string;
  AlisAdedi?: string | number;
  SatisAdedi?: string | number;
  Bakiye?: string | number;
  /** Eski şablon uyumu */
  Barkod?: string | number;
  SatisUsd?: string | number;
  MerkezDepo?: string | number;
  CinIadeDepo?: string | number;
  /** Yeni gelen adet — mevcut stoga EKLENIR (Bakiye gibi uzerine yazmaz) */
  GelenAdet?: string | number;
};

async function findOrCreateCategory(
  tx: Prisma.TransactionClient,
  rawName: string,
  cache: Map<string, number>,
  categoriesCreated: { count: number }
): Promise<number> {
  const name = rawName.trim();
  if (cache.has(name)) return cache.get(name)!;

  const existing = await tx.category.findUnique({ where: { name } });
  if (existing) {
    cache.set(name, existing.id);
    return existing.id;
  }

  const created = await tx.category.create({ data: { name } });
  cache.set(name, created.id);
  categoriesCreated.count += 1;
  return created.id;
}

function brandModelCacheKey(
  kind: 'MARKA' | 'MODEL',
  categoryId: number | null,
  name: string
) {
  return `${kind}:${categoryId ?? 0}:${name.toLocaleLowerCase('tr-TR')}`;
}

async function findOrCreateBrandModel(
  tx: Prisma.TransactionClient | PrismaClient,
  rawName: string,
  kind: 'MARKA' | 'MODEL',
  categoryId: number | null,
  cache: Map<string, number>,
  brandModelsCreated: { count: number }
): Promise<number> {
  const name = rawName.trim();
  if (!name) return 0;
  const key = brandModelCacheKey(kind, categoryId, name);
  if (cache.has(key)) return cache.get(key)!;

  const existing = await tx.brandModel.findFirst({
    where: { name, kind, categoryId },
  });
  if (existing) {
    cache.set(key, existing.id);
    return existing.id;
  }

  try {
    const created = await tx.brandModel.create({
      data: { name, kind, categoryId },
    });
    cache.set(key, created.id);
    brandModelsCreated.count += 1;
    return created.id;
  } catch {
    const raced = await tx.brandModel.findFirst({
      where: { name, kind, categoryId },
    });
    if (raced) {
      cache.set(key, raced.id);
      return raced.id;
    }
    // Kategori baglantisi olmadan da dene (eski kayitlar)
    const anyKind = await tx.brandModel.findFirst({
      where: { name, kind },
    });
    if (anyKind) {
      cache.set(key, anyKind.id);
      return anyKind.id;
    }
    throw new Error(`Marka/model olusturulamadi: ${name}`);
  }
}

/** Urunlerdeki marka/model metinlerinden tanim listesini doldurur */
export async function syncBrandModelsFromProducts(
  prisma: PrismaClient
): Promise<{ brandModelsCreated: number }> {
  const brandModelsCreated = { count: 0 };
  const cache = new Map<string, number>();

  const existing = await prisma.brandModel.findMany({
    select: { id: true, name: true, kind: true, categoryId: true },
  });
  for (const entry of existing) {
    cache.set(
      brandModelCacheKey(entry.kind, entry.categoryId, entry.name),
      entry.id
    );
  }

  const products = await prisma.product.findMany({
    where: {
      OR: [{ brand: { not: null } }, { model: { not: null } }],
    },
    select: { brand: true, model: true, categoryId: true },
  });

  for (const product of products) {
    const categoryId = product.categoryId ?? null;
    if (product.brand?.trim()) {
      await findOrCreateBrandModel(
        prisma,
        product.brand,
        'MARKA',
        categoryId,
        cache,
        brandModelsCreated
      );
    }
    if (product.model?.trim()) {
      await findOrCreateBrandModel(
        prisma,
        product.model,
        'MODEL',
        categoryId,
        cache,
        brandModelsCreated
      );
    }
  }

  return { brandModelsCreated: brandModelsCreated.count };
}

async function getDepotIds(prisma: PrismaClient) {
  const merkez = await prisma.branch.findFirst({
    where: { name: 'MERKEZ_DEPO' },
    select: { id: true },
  });
  const cinIade = await prisma.branch.findFirst({
    where: { name: { in: ['CIN_IADE_DEPO', 'ARIZALI_DEPO'] } },
    select: { id: true },
  });
  if (!merkez || !cinIade) {
    throw new Error('Depo kayitlari bulunamadi.');
  }
  return { merkezId: merkez.id, cinIadeId: cinIade.id };
}

/** Stogu verilen adede YAZAR; onceki adedi dondurur (yoksa 0) */
async function upsertStock(
  tx: Prisma.TransactionClient,
  productId: number,
  branchId: number,
  quantity: number
): Promise<number> {
  const existing = await tx.productStock.findUnique({
    where: { productId_branchId: { productId, branchId } },
  });
  const once = existing ? Number(existing.quantity) : 0;
  if (existing) {
    await tx.productStock.update({
      where: { productId_branchId: { productId, branchId } },
      data: { quantity },
    });
  } else {
    await tx.productStock.create({
      data: { productId, branchId, quantity },
    });
  }
  return once;
}

/**
 * Mevcut stoga adet EKLER (uzerine yazmaz).
 *
 * "Gelen Adet" sutunu icin kullanilir: kullanici yalnizca yeni gelen adedi
 * yazar, mevcut stogu bilmesi ve toplamasi gerekmez. Kayit yoksa dogrudan
 * gelen adet yazilir.
 */
async function addToStock(
  tx: Prisma.TransactionClient,
  productId: number,
  branchId: number,
  delta: number
): Promise<{ once: number; sonra: number }> {
  const existing = await tx.productStock.findUnique({
    where: { productId_branchId: { productId, branchId } },
  });
  const current = existing ? Number(existing.quantity) : 0;
  const next = current + delta;
  if (existing) {
    await tx.productStock.update({
      where: { productId_branchId: { productId, branchId } },
      data: { quantity: next },
    });
  } else {
    await tx.productStock.create({
      data: { productId, branchId, quantity: next },
    });
  }
  return { once: current, sonra: next };
}

/**
 * FIFO katmanlarini stok adediyle ESITLER.
 *
 * Excel yuklemesi stok adedini dogrudan yazar (fatura olusturmaz), ama
 * katmanlara dokunmaz. Esitlenmezse ikisi ayrisir:
 *
 *   Excel stogu ARTIRIRSA  -> katman olusmaz; sonraki satista maliyet
 *                             bulunamaz, stok deger raporu eksik cikar
 *   Excel stogu DUSURURSE  -> katmanlar oldugu gibi kalir; envanter
 *                             degeri gercekte olmayan mal uzerinden
 *                             sisik gorunur
 *
 * Bu yuzden Excel bir SAYIM gibi davranir: ne yazildiysa stok o olur ve
 * katmanlar ona uyar.
 *
 * Ayni kural elle stok girisi icin de gecerli: "Stok Karti Olustur"daki
 * baslangic adedi ve urun kartindaki stok duzenleme de fatura olusturmaz.
 * 12 Eylul 2026'da canlida 30'dan fazla urunde stok ile katman ayrismisti;
 * sebebi o iki ucun katmana hic dokunmamasiydi. Ikisi de artik buradan
 * gecer (index.ts, POST /api/products ve PUT /api/products/:id/stock).
 *
 *   stok katmandan FAZLA  -> fark kadar yeni katman acilir; maliyeti
 *                            Excel'deki AlisFiyati (kullanicinin girdigi)
 *   stok katmandan AZ     -> fazlalik EN YENI katmandan geriye dogru
 *                            dusulur; en eski (gercek) alislar korunur
 */
export async function katmanlariStogaEsitle(
  tx: Prisma.TransactionClient,
  productId: number,
  branchId: number,
  hedefStok: number,
  birimMaliyet: number
) {
  const lotlar = await tx.stockLot.findMany({
    where: { productId, branchId, quantity: { gt: 0 } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  const katmanToplami = lotlar.reduce((toplam, lot) => toplam + lot.quantity, 0);
  const fark = hedefStok - katmanToplami;

  // Kayan nokta artiklarini yok say
  if (Math.abs(fark) < 0.0001) return;

  if (fark > 0) {
    await tx.stockLot.create({
      data: {
        productId,
        branchId,
        quantity: fark,
        unitCost: Math.max(0, birimMaliyet),
        // Gercek bir alis kaydi degil, sayimdan gelen katman
        isOpening: true,
      },
    });
    return;
  }

  let dusulecek = -fark;
  for (const lot of [...lotlar].reverse()) {
    if (dusulecek <= 0) break;
    const azalt = Math.min(lot.quantity, dusulecek);
    await tx.stockLot.update({
      where: { id: lot.id },
      data: { quantity: { decrement: azalt } },
    });
    dusulecek -= azalt;
  }
}

/**
 * Eski Excel şeması rengi ayrı kolon yerine açıklamanın sonuna
 * `... | Renk: Black` biçiminde yazıyordu (v1.8.44'te kaldırıldı). Bu yüzden
 * canlı kayıtlarda `color` boş, renk bilgisi açıklamada kalmıştı: dışa
 * aktarımda Renk sütunu boş, Açıklama sütunu "Renk: Black" görünüyordu.
 * Dışa aktarım bu artığı okuyup doğru sütuna taşır; içe aktarımda Renk
 * sütunu zaten `color` alanına yazıldığı için bir tur indir/yükle ile veri
 * kalıcı olarak düzelir (aynı taşıma migration ile de yapılır).
 */
const LEGACY_COLOR_TAG = 'Renk:';

function legacyColorFromDescription(description: string | null): string {
  if (!description) return '';
  const at = description.lastIndexOf(LEGACY_COLOR_TAG);
  if (at < 0) return '';
  return description
    .slice(at + LEGACY_COLOR_TAG.length)
    .split('|')[0]
    .trim();
}

function stripLegacyColor(description: string | null): string {
  if (!description) return '';
  const at = description.lastIndexOf(LEGACY_COLOR_TAG);
  if (at < 0) return description;
  return description.slice(0, at).replace(/[\s|]+$/, '').trim();
}

/**
 * Stok listesini Excel'e aktarır.
 *
 * @param where  Ekrandaki filtrenin aynısı. Verilmezse tüm ürünler iner.
 *               Kullanıcı listede filtre uygulamışsa Excel de aynı satırları
 *               içermeli — aksi halde "40 ürün görüyorum ama 5000 satır indi"
 *               durumu oluşuyordu.
 *
 * Sıralama stok koduna göre değil ADA göre yapılır: Excel'i açan kişi ürünü
 * adıyla arıyor, kodla değil.
 */
export async function exportProductsExcel(
  prisma: PrismaClient,
  where: Prisma.ProductWhereInput = {}
): Promise<Buffer> {
  // Cop kutusundaki urunler dosyaya girmez; girseydi geri yuklemede
  // sessizce canlanirlardi.
  const aktifWhere: Prisma.ProductWhereInput = { AND: [where, { deletedAt: null }] };

  const [products, purchaseQtyRows, salesQtyRows] = await Promise.all([
    prisma.product.findMany({
      where: aktifWhere,
      orderBy: { name: 'asc' },
      include: {
        category: { select: { name: true } },
        stocks: { include: { branch: { select: { name: true } } } },
      },
    }),
    prisma.invoiceItem.groupBy({
      by: ['productId'],
      where: { invoice: { type: 'ALIS', deletedAt: null } },
      _sum: { quantity: true },
    }),
    prisma.invoiceItem.groupBy({
      by: ['productId'],
      where: { invoice: { type: 'SATIS', deletedAt: null } },
      _sum: { quantity: true },
    }),
  ]);

  const purchaseQty = new Map(
    purchaseQtyRows.map((row) => [row.productId, row._sum.quantity ?? 0])
  );
  const salesQty = new Map(
    salesQtyRows.map((row) => [row.productId, row._sum.quantity ?? 0])
  );

  const rows = products.map((p) => {
    const bakiye =
      p.stocks.find((s) => s.branch.name === 'MERKEZ_DEPO')?.quantity ?? 0;

    const legacyColor = legacyColorFromDescription(p.description);
    const color = p.color?.trim() || legacyColor;
    const description = legacyColor
      ? stripLegacyColor(p.description)
      : (p.description ?? '');

    return {
      Id: p.id,
      StokKodu: p.sku,
      StokAdi: p.name,
      Kategori: p.category?.name ?? '',
      Marka: p.brand ?? '',
      Model: p.model ?? '',
      Gorunum: appearanceLabel(p.appearance),
      Kalite: qualityLabel(p.quality),
      Renk: color,
      Aciklama: description,
      Rmb: p.rbmPrice,
      AlisFiyati: p.costPrice,
      /* Fiyat yalnızca Satis1 (toptan) ve Satis2 (perakende) olarak dışa verilir;
         eski tek sütunlu SatisFiyati içeri aktarmada hâlâ okunur. */
      Satis1: p.priceUsd > 0 ? p.priceUsd : p.priceTl,
      Satis2: p.priceUsd2 > 0 ? p.priceUsd2 : p.priceUsd > 0 ? p.priceUsd : p.priceTl,
      AlisAdedi: purchaseQty.get(p.id) ?? 0,
      SatisAdedi: salesQty.get(p.id) ?? 0,
      Bakiye: bakiye,
      /*
       * Muadil model adlari. Kullanici buraya "iPhone 17" yazinca, bu kartin
       * urunu stokta yokken iPhone 17'nin ayni parcasi onerilir. Eslesme
       * SIMETRIK: tek tarafa yazmak yeter.
       *
       * Yeri GelenAdet'in HEMEN SOLU: GelenAdet en sagda kalmali (bkz.
       * asagidaki not), Uyumlu ise elle doldurulan son sutun.
       */
      Uyumlu: p.compatibleWith ?? '',
      /*
       * En sagdaki sutun BILEREK BOS iner. Kullanici buraya yeni gelen
       * adedi yazar; ice aktarimda mevcut stoga EKLENIR (Bakiye gibi
       * uzerine yazmaz). Boylece "20 adet geldi" demek icin mevcut stogu
       * bilip toplamak gerekmez.
       */
      GelenAdet: '',
    };
  });

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.json_to_sheet(rows, { header: [...STOK_BASLIKLARI] }),
    'Stoklar'
  );
  return toBuffer(workbook);
}

/**
 * Urun adi karsilastirma anahtari: bosluk ve buyuk/kucuk harf farki sayilmaz.
 * Turkce i/I tuzagi: uc i'yi de I'ya indirip oyle buyutur; amac mukerreri
 * yakalamak, harf inceligi degil.
 */
export function urunAdiAnahtari(ad: string | null | undefined): string {
  return (ad ?? '').trim().replace(/\s+/g, ' ').replace(/[iİı]/g, 'I').toUpperCase();
}

type EslesecekSatir = {
  excelId: number;
  sku: string;
  name: string;
  color: string | null;
  quality: string | null;
  appearance: string | null;
};

type SatirKarari =
  | { karar: 'guncelle'; id: number; sku: string }
  | { karar: 'yeni' }
  | { karar: 'atla'; neden: string; tur: 'ad' | 'kimlik' };

/**
 * Excel satiri hangi urune yazilacak — on kontrol ve yukleme AYNI karari
 * kullanir.
 *
 *   1. Id tutuyorsa o urun; 2. yoksa StokKodu; 3. ikisi de yoksa yeni urun.
 *
 * Mukerrer urun korumasi (11 Aralik 2026 — "dosyada bir tane olan urun
 * sistemde iki tane oluyor"). Uc durumda satir YAZILMAZ, atlanir ve raporlanir:
 *   · yeni acilacak ama ayni adda urun var (renk/kalite/gorunum da
 *     celismiyorsa): ayni dosyanin ikinci kez yuklenmesi boyle ikizliyordu
 *   · Id bir urunu, StokKodu BASKA urunu gosteriyor ve ad da ayirt etmiyor:
 *     eskiden Id'nin gosterdigi urunun ustune yaziliyordu
 *   · ayni urune dosyada ikinci satir (kopyalanmis satir)
 * Ad ile eslesen urun GUNCELLENMEZ: kodsuz satirin Bakiye'si bos olabilir,
 * mevcut stogu sifirlardi.
 */
async function satirlariEslestir(
  prisma: PrismaClient,
  satirlar: EslesecekSatir[]
): Promise<SatirKarari[]> {
  const urunler = await prisma.product.findMany({
    select: {
      id: true, sku: true, name: true, color: true, quality: true,
      appearance: true, deletedAt: true,
    },
  });
  const kodAnahtari = (kod: string) => kod.trim().toUpperCase();
  const idIle = new Map(urunler.map((u) => [u.id, u]));
  const kodIle = new Map(urunler.map((u) => [kodAnahtari(u.sku), u]));

  type Kart = Pick<EslesecekSatir, 'name' | 'color' | 'quality' | 'appearance'> & {
    sku: string;
    /** Sistemde kayitli degil, bu dosyanin onceki satiri */
    dosyadan?: boolean;
  };
  const adIle = new Map<string, Kart[]>();
  const adaEkle = (k: Kart) => {
    const a = urunAdiAnahtari(k.name);
    const liste = adIle.get(a);
    if (liste) liste.push(k);
    else adIle.set(a, [k]);
  };
  for (const u of urunler) if (!u.deletedAt) adaEkle(u);

  // Ikisi de doluysa ve farkliysa gercekten farkli urundur
  const celisir = (a: string | null, b: string | null) =>
    Boolean(a?.trim() && b?.trim() && urunAdiAnahtari(a) !== urunAdiAnahtari(b));

  const yazilanIdler = new Set<number>();
  const yeniKodlar = new Set<string>();

  return satirlar.map((s): SatirKarari => {
    const idUrunu = idIle.get(s.excelId);
    const kodUrunu = s.sku ? kodIle.get(kodAnahtari(s.sku)) : undefined;
    let hedef = idUrunu ?? kodUrunu;

    if (idUrunu && kodUrunu && idUrunu.id !== kodUrunu.id) {
      const a = urunAdiAnahtari(s.name);
      const idTutar = urunAdiAnahtari(idUrunu.name) === a;
      const kodTutar = urunAdiAnahtari(kodUrunu.name) === a;
      if (idTutar === kodTutar) {
        return {
          karar: 'atla',
          tur: 'kimlik',
          neden: `${s.name}: Id (${idUrunu.sku}) ile StokKodu (${kodUrunu.sku}) farkli urunleri gosteriyor, atlandi.`,
        };
      }
      hedef = idTutar ? idUrunu : kodUrunu;
    }

    if (hedef) {
      if (yazilanIdler.has(hedef.id)) {
        return {
          karar: 'atla',
          tur: 'kimlik',
          neden: `${s.name}: ${hedef.sku} urunu dosyada ikinci kez geciyor, atlandi.`,
        };
      }
      yazilanIdler.add(hedef.id);
      return { karar: 'guncelle', id: hedef.id, sku: hedef.sku };
    }

    if (s.sku && yeniKodlar.has(kodAnahtari(s.sku))) {
      return {
        karar: 'atla',
        tur: 'kimlik',
        neden: `${s.name}: ${s.sku} kodu dosyada ikinci kez geciyor, atlandi.`,
      };
    }

    const ayni = adIle
      .get(urunAdiAnahtari(s.name))
      ?.find(
        (k) =>
          // Dosyada ikisinin de kendi kodu varsa kullanici bilerek ayirmistir
          !(k.dosyadan && k.sku && s.sku) &&
          !celisir(k.color, s.color) &&
          !celisir(k.quality, s.quality) &&
          !celisir(k.appearance, s.appearance)
      );
    if (ayni) {
      return {
        karar: 'atla',
        tur: 'ad',
        neden: `${s.name}: bu urun zaten var${ayni.sku ? ` (${ayni.sku})` : ''}, ikinci kez acilmadi.`,
      };
    }

    if (s.sku) yeniKodlar.add(kodAnahtari(s.sku));
    adaEkle({ ...s, dosyadan: true });
    return { karar: 'yeni' };
  });
}

/**
 * Stok Excel'i YUKLEMEDEN ONCE ne olacagini soyler.
 *
 * 9 ve 11 Eylul 2026'da ayni hata iki kez yasandi: sistemden indirilmemis
 * bir Excel yuklendi, Id ve StokKodu bos oldugu icin hicbir satir
 * eslesmedi ve program dosyadaki her satiri YENI URUN olarak acti — ikinci
 * seferinde 5387 urun ikinci kez. Yukleme silmez (v1.11.0 karari), ad
 * uzerinden eslestirme de yapmaz; bu iki kural dogru ama birlikte
 * "sessizce ikiye katlama" yolunu aciyor.
 *
 * Bu fonksiyon dosyayi importProductsExcel ile AYNI sekilde okur, ayni
 * karari (satirlariEslestir) uygular ve yalnizca SAYAR; veritabanina
 * yazmaz. Atlanacak satir varsa ekran yuklemeden once kullaniciya sorar.
 */
export type ExcelOnKontrol = {
  toplamSatir: number;
  /** Id ya da StokKodu ile mevcut bir urune baglanacak satirlar */
  guncellenecek: number;
  /** Hicbir kayda baglanmayan satirlar — yeni urun olarak ACILIR */
  yeniAcilacak: number;
  /** Ayni urun zaten oldugu icin ATLANACAK satirlar (yeniye dahil degil) */
  adiMevcutOlanYeni: number;
  /** Id/StokKodu celistigi ya da tekrarlandigi icin ATLANACAK satirlar */
  kimlikCakisan: number;
  /** Ornek atlama nedenleri (en fazla 5) */
  ornekler: string[];
  /** Dosyanin kendi icinde ayni adla birden fazla yazilmis satir sayisi */
  dosyaIciMukerrerAd: number;
  /** Gelen Adet dolu: stok ARTAR. Ayni dosya ikinci kez yuklenirse yine eklenir. */
  gelenAdetDolu: number;
  /** Hem Gelen Adet hem Bakiye dolu. Yukleme Bakiye'yi yok sayar, ekler. */
  bakiyeVeGelenBirlikte: number;
  /** Bakiye sutunu yok ve Gelen Adet de bos: mevcut stok korunur, sifirlanmaz. */
  bakiyeSutunuYok: number;
  /** Bakiye, merkez stoktan kucuk yazilmis. Yukleme stogu dusurur. */
  stokAzalacak: number;
};

export async function excelOnKontrol(
  prisma: PrismaClient,
  buffer: Buffer
): Promise<ExcelOnKontrol> {
  const rows = readRows<ProductExcelRow>(buffer);
  const satirlar = rows
    .map((row) => {
      const record = row as Record<string, unknown>;
      return {
        name: asString(cell(record, 'StokAdi', 'StokAd', 'UrunAdi', 'UrunAd')),
        sku: asString(cell(record, 'StokKodu', 'StokKod', 'SKU')),
        excelId: asNumber(cell(record, 'Id'), 0),
        color: optionalString(cell(record, 'Renk')),
        quality: qualityCodeFromLabel(optionalString(cell(record, 'Kalite'))),
        appearance: appearanceCodeFromLabel(
          optionalString(cell(record, 'Gorunum', 'Gorunun'))
        ),
        gelenAdet: asNumber(cell(record, 'GelenAdet', 'GelenAdedi'), 0),
        hasBakiye: hasCell(record, 'Bakiye', 'MerkezDepo'),
        bakiye: asNumber(cell(record, 'Bakiye', 'MerkezDepo'), 0),
      };
    })
    .filter((r) => r.name);

  const kararlar = await satirlariEslestir(prisma, satirlar);
  let guncellenecek = 0;
  let yeniAcilacak = 0;
  let adiMevcutOlanYeni = 0;
  let kimlikCakisan = 0;
  const ornekler: string[] = [];
  for (const k of kararlar) {
    if (k.karar === 'guncelle') guncellenecek += 1;
    else if (k.karar === 'yeni') yeniAcilacak += 1;
    else {
      if (k.tur === 'ad') adiMevcutOlanYeni += 1;
      else kimlikCakisan += 1;
      if (ornekler.length < 5) ornekler.push(k.neden);
    }
  }

  const dosyaAdSayaci = new Map<string, number>();
  for (const r of satirlar) {
    const anahtar = urunAdiAnahtari(r.name);
    dosyaAdSayaci.set(anahtar, (dosyaAdSayaci.get(anahtar) ?? 0) + 1);
  }
  let dosyaIciMukerrerAd = 0;
  for (const sayi of dosyaAdSayaci.values()) {
    if (sayi > 1) dosyaIciMukerrerAd += sayi - 1;
  }

  let gelenAdetDolu = 0;
  let bakiyeVeGelenBirlikte = 0;
  let bakiyeSutunuYok = 0;
  const azalacakAday: { id: number; bakiye: number }[] = [];
  for (let i = 0; i < kararlar.length; i += 1) {
    const satir = satirlar[i];
    const karar = kararlar[i];
    if (!satir || !karar) continue;
    if (satir.gelenAdet !== 0) gelenAdetDolu += 1;
    if (satir.gelenAdet !== 0 && satir.hasBakiye) bakiyeVeGelenBirlikte += 1;
    if (!satir.hasBakiye && satir.gelenAdet === 0 && karar.karar === 'guncelle') {
      bakiyeSutunuYok += 1;
    }
    if (karar.karar === 'guncelle' && satir.gelenAdet === 0 && satir.hasBakiye) {
      azalacakAday.push({ id: karar.id, bakiye: satir.bakiye });
    }
  }

  let stokAzalacak = 0;
  if (azalacakAday.length > 0) {
    const { merkezId } = await getDepotIds(prisma);
    const stoklar = await prisma.productStock.findMany({
      where: {
        branchId: merkezId,
        productId: { in: azalacakAday.map((a) => a.id) },
      },
      select: { productId: true, quantity: true },
    });
    const miktar = new Map(stoklar.map((s) => [s.productId, s.quantity]));
    for (const aday of azalacakAday) {
      const mevcut = miktar.get(aday.id) ?? 0;
      if (aday.bakiye < mevcut - 1e-6) stokAzalacak += 1;
    }
  }

  return {
    toplamSatir: satirlar.length,
    guncellenecek,
    yeniAcilacak,
    adiMevcutOlanYeni,
    kimlikCakisan,
    ornekler,
    dosyaIciMukerrerAd,
    gelenAdetDolu,
    bakiyeVeGelenBirlikte,
    bakiyeSutunuYok,
    stokAzalacak,
  };
}

/**
 * Uzun suren yuklemede ilerleme bildirimi. `asama` insan okur bir metin
 * ("dosya ayristiriliyor", "kayitlar yaziliyor"), islenen/toplam satir
 * sayisidir. Arka plan isi bunu ekrana tasir, log'a yazar.
 */
export type ImportProgress = (asama: string, islenen: number, toplam: number) => void;

export async function importProductsExcel(
  prisma: PrismaClient,
  buffer: Buffer,
  onProgress: ImportProgress = () => {},
  /** Stok izine yazilacak kisi ve dosya (v1.24.0) */
  kaynak: StokHareketKaynagi = { userName: 'Excel' }
): Promise<ImportResult> {
  onProgress('dosya okunuyor', 0, 0);
  const rows = readRows<ProductExcelRow>(buffer);
  onProgress('dosya ayristiriliyor', 0, rows.length);
  const { merkezId, cinIadeId } = await getDepotIds(prisma);
  let created = 0;
  let updated = 0;
  let skipped = 0;
  const errors: string[] = [];
  const categoryCache = new Map<string, number>();
  const brandModelCache = new Map<string, number>();
  const categoriesCreated = { count: 0 };
  const brandModelsCreated = { count: 0 };

  const [existingCategories, existingBrandModels] = await Promise.all([
    prisma.category.findMany({ select: { id: true, name: true } }),
    prisma.brandModel.findMany({
      select: { id: true, name: true, kind: true, categoryId: true },
    }),
  ]);
  for (const category of existingCategories) {
    categoryCache.set(category.name, category.id);
  }
  for (const entry of existingBrandModels) {
    brandModelCache.set(
      brandModelCacheKey(entry.kind, entry.categoryId, entry.name),
      entry.id
    );
  }

  type ParsedRow = {
    rowIndex: number;
    sku: string;
    /** Excel'deki Id sütunu — StokKodu boş satırlarda mevcut kaydı bulmak için */
    excelId: number;
    /** Kod Excel'de boştu, otomatik atandı */
    autoSku: boolean;
    /** StokKodu boş + veritabanındaki kod da boş → bu kayda kod yazılır */
    forcedExistingId: number | null;
    name: string;
    categoryName: string | null;
    hasCategory: boolean;
    brand: string | null;
    hasBrand: boolean;
    model: string | null;
    hasModel: boolean;
    quality: string | null;
    hasQuality: boolean;
    appearance: string | null;
    hasAppearance: boolean;
    color: string | null;
    hasColor: boolean;
    description: string | null;
    hasDescriptionUpdate: boolean;
    compatibleWith: string | null;
    hasCompatibleWith: boolean;
    rbmPrice: number | null;
    hasRmb: boolean;
    costPrice: number;
    priceTl: number;
    priceUsd: number;
    priceUsd2: number;
    barcodeRaw: string | null;
    hasBarcodeColumn: boolean;
    merkezQty: number;
    /** Bakiye / MerkezDepo sutunu dosyada var mi. Yoksa stok sifirlanmaz. */
    hasBakiyeColumn: boolean;
    /** Excel'de GelenAdet sutunu doldurulmus mu */
    hasGelenAdet: boolean;
    /** Mevcut stoga eklenecek adet */
    gelenAdet: number;
    cinIadeQty: number;
    hasCinIadeColumn: boolean;
  };

  let parsedRows: ParsedRow[] = [];

  for (const [index, row] of rows.entries()) {
    /*
     * Her 100 satirda bir olay dongusune donulur (16 Eylul 2026 canli
     * olayi): 5.440 satirlik ayristirma sunucuda 72 sn surdu ve bu
     * surede durum sorgulari cevapsiz kaldi; ekran "yuklenemedi" dedi.
     * Boylece durum ucu cevap verir ve ilerleme de gorunur.
     */
    if (index > 0 && index % 100 === 0) {
      onProgress('dosya ayristiriliyor', index, rows.length);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const record = row as Record<string, unknown>;
    const sku = asString(cell(record, 'StokKodu', 'StokKod', 'SKU'));
    const name = asString(cell(record, 'StokAdi', 'StokAd', 'UrunAdi', 'UrunAd'));

    /*
     * Eskiden StokKodu boş satır atlanıyordu; tam senkron da o ürünü
     * "Excel'de yok" sayıp siliyordu. Artık yalnızca ad zorunlu; kod boşsa
     * aşağıda otomatik atanır (varsa Id ile mevcut kayda bağlanır).
     */
    if (!name) {
      skipped += 1;
      errors.push(`Satir ${index + 2}: StokAdi bos.`);
      continue;
    }

    const salePrice = asNumber(cell(record, 'SatisFiyati', 'SatisFiyat'), 0);
    const saleUsd = asNumber(cell(record, 'SatisUsd'), 0);
    const sale1Raw = asNumber(cell(record, 'Satis1', 'SatisBir'), 0);
    const sale2Raw = asNumber(cell(record, 'Satis2', 'SatisIki'), 0);
    // Öncelik: Satis1 > SatisUsd > SatisFiyati
    const priceUsd =
      sale1Raw > 0 ? sale1Raw : saleUsd > 0 ? saleUsd : salePrice;
    // Satış 2 yoksa Satış 1 ile aynı
    const priceUsd2 = sale2Raw > 0 ? sale2Raw : priceUsd;
    const hasGorunum = hasCell(record, 'Gorunum', 'Gorunun');
    const hasRenk = hasCell(record, 'Renk');
    const gorunum = optionalString(cell(record, 'Gorunum', 'Gorunun'));
    const renk = optionalString(cell(record, 'Renk'));
    const hasDescriptionUpdate = hasCell(record, 'Aciklama', 'Aciklam');
    const description: string | null = optionalString(
      cell(record, 'Aciklama', 'Aciklam')
    );

    const hasUyumlu = hasCell(record, 'Uyumlu', 'UyumluModel', 'Muadil');
    const compatibleWith = normalizeCompatibleList(
      optionalString(cell(record, 'Uyumlu', 'UyumluModel', 'Muadil'))
    );

    const hasBrand = hasCell(record, 'Marka');
    const hasModel = hasCell(record, 'Model');
    const hasCategory = hasCell(record, 'Kategori');

    parsedRows.push({
      rowIndex: index,
      sku,
      excelId: asNumber(cell(record, 'Id'), 0),
      autoSku: false,
      forcedExistingId: null,
      name,
      categoryName: optionalString(cell(record, 'Kategori')),
      hasCategory,
      brand: optionalString(cell(record, 'Marka')),
      hasBrand,
      model: optionalString(cell(record, 'Model')),
      hasModel,
      quality: qualityCodeFromLabel(
        optionalString(cell(record, 'Kalite'))
      ),
      hasQuality: hasCell(record, 'Kalite'),
      appearance: appearanceCodeFromLabel(gorunum),
      hasAppearance: hasGorunum,
      color: renk,
      hasColor: hasRenk,
      description,
      hasDescriptionUpdate,
      compatibleWith,
      hasCompatibleWith: hasUyumlu,
      rbmPrice: hasCell(record, 'Rmb', 'Rm', 'RMB')
        ? asNumber(cell(record, 'Rmb', 'Rm', 'RMB'), 0)
        : null,
      hasRmb: hasCell(record, 'Rmb', 'Rm', 'RMB'),
      costPrice: asNumber(cell(record, 'AlisFiyati', 'AlisFiyat'), 0),
      priceTl: priceUsd,
      priceUsd,
      priceUsd2,
      barcodeRaw: optionalString(cell(record, 'Barkod')),
      hasBarcodeColumn: hasCell(record, 'Barkod'),
      /** Bakiye = MERKEZ_DEPO stok adedi */
      merkezQty: asNumber(cell(record, 'Bakiye', 'MerkezDepo'), 0),
      hasBakiyeColumn: hasCell(record, 'Bakiye', 'MerkezDepo'),
      hasGelenAdet: asNumber(cell(record, 'GelenAdet', 'GelenAdedi'), 0) !== 0,
      gelenAdet: asNumber(cell(record, 'GelenAdet', 'GelenAdedi'), 0),
      cinIadeQty: asNumber(cell(record, 'CinIadeDepo'), 0),
      hasCinIadeColumn: hasCell(record, 'CinIadeDepo'),
    });
  }

  /*
   * StokKodu boş satırlar için kod çözümü — kayıtları işlemeye başlamadan önce
   * tek sorguda yapılır:
   *   · Id mevcut bir ürünü gösteriyor ve o ürünün kodu doluysa → o kod kullanılır
   *     (kullanıcı Excel'de kodu silmişse mevcut kod korunur, tam senkron
   *     ürünü yanlışlıkla silmez).
   *   · Id mevcut ama veritabanındaki kod da boşsa → yeni kod üretilir ve
   *     doğrudan o kayda yazılır (yeni ürün oluşturulmaz).
   *   · Id yoksa → yeni ürün, yeni kod.
   */
  let autoSkuAssigned = 0;

  /*
   * OTOMATIK KOD URETIMI — kategori oneki + 5 hane ("EKR00001").
   *
   * Eskiden generateSku() kullaniliyordu: SK + zaman damgasi + rastgele
   * (SKMRN9SYQ1NNRN, 14-16 karakter). Cakisma olmasin diye boyle
   * yazilmisti ama okunmuyor, telefonda soylenmiyor, kagida yazilmiyor.
   * "Stok Karti Olustur" ekrani zaten yeni bicimi uretiyordu; yalnizca
   * Excel yuklemesi geride kalmisti. Artik ikisi ayni bicimi uretir ve
   * yukleme sonrasi renumberSkus calistirmak gerekmez.
   *
   * Sira numarasi HER SATIRDA VERITABANINA SORULMAZ: yeni kayitlar
   * henuz olusmadigi icin sorgu hep ayni numarayi dondurur ve butun
   * satirlar ayni kodu alip tekillik kisitina carpardi. Bunun yerine
   * sayaclar BIR KEZ tohumlanir, bellekte artar.
   *
   * Tohum iki kaynaktan gelir:
   *   1. Veritabanindaki mevcut kodlar
   *   2. DOSYADAKI dolu kodlar — kullanici elle "EKR00003" yazmis olabilir
   *
   * Boylece uretilen kod her zaman bilinen en buyugun ustundedir.
   *
   * Not: iki farkli kategori ayni oneke dusebilir ("Ekran" ve "Ekipman"
   * ikisi de EKR). Sayac onek basina tutuldugu icin kodlar yine tekildir;
   * yalnizca ayni seriyi paylasirlar.
   */
  const bilinenSkular = [
    ...(await prisma.product.findMany({ select: { sku: true } })).map((p) => p.sku),
    ...parsedRows.map((row) => row.sku).filter(Boolean),
  ];
  const skuSayaclari = new Map<string, number>();

  const sonrakiOtomatikKod = (kategoriAdi: string | null): string => {
    const onek = categoryPrefix(kategoriAdi);
    const mevcut =
      skuSayaclari.get(onek) ?? maxSequenceForPrefix(bilinenSkular, onek);
    const sonraki = mevcut + 1;
    skuSayaclari.set(onek, sonraki);
    return buildSku(onek, sonraki);
  };

  /*
   * EŞLEŞTİRME SIRASI — Excel'deki `Id` sütunu BİRİNCİL anahtardır.
   *
   *   1. Id sütunu doluysa ve o kayıt varsa  -> o ürün güncellenir
   *   2. Id yoksa/eşleşmiyorsa               -> StokKodu ile eşleştirilir
   *   3. İkisi de tutmuyorsa                 -> yeni ürün
   *
   * Neden Id önce: stok kodları yeniden üretilebiliyor. Kod eşleştirmesi
   * birincil olsaydı, kodlar değiştikten sonra elindeki eski Excel dosyaları
   * kullanılamaz hâle gelir, sistem 5278 ürünün hepsini "yeni ürün" sanıp
   * ikinci kez eklerdi. Id hiç değişmediği için eski dosyalar çalışmaya
   * devam eder.
   *
   * Id ile eşleşen satırda Excel'deki StokKodu yazılmaz; veritabanındaki
   * kod geçerli kalır. Kod BAŞKA bir ürününse satırın adına bakılır
   * (bkz. satirlariEslestir — mükerrer ürün koruması da oradadır). Kodları artık sistem üretiyor, Excel değil.
   */
  const kararlar = await satirlariEslestir(prisma, parsedRows);
  const yazilacaklar: ParsedRow[] = [];

  for (const [sira, row] of parsedRows.entries()) {
    const k = kararlar[sira];
    if (k.karar === 'atla') {
      skipped += 1;
      errors.push(`Satir ${row.rowIndex + 2} — ${k.neden}`);
      continue;
    }
    yazilacaklar.push(row);

    if (k.karar === 'guncelle') {
      row.forcedExistingId = k.id;
      if (k.sku.trim()) {
        row.sku = k.sku;
      } else {
        // Kaydın kodu boşmuş — şimdi doldurulur
        row.sku = sonrakiOtomatikKod(row.categoryName);
        row.autoSku = true;
        autoSkuAssigned += 1;
      }
      continue;
    }

    // Id tutmadı: StokKodu ile eşleşecek. Kod da boşsa yeni kod üretilir.
    if (!row.sku) {
      row.sku = sonrakiOtomatikKod(row.categoryName);
      row.autoSku = true;
      autoSkuAssigned += 1;
    }
  }

  parsedRows = yazilacaklar;

  const BATCH_SIZE = 50;
  const TX_TIMEOUT_MS = 120_000;

  /*
   * Stok degisimleri once batch'e ozel listeye yazilir; batch islemi
   * basariyla bitince genel listeye aktarilir. Geri alinan batch'in
   * degisimleri ozete girmez.
   */
  type StokDegisimi = { sku: string; name: string; depo: string; once: number; sonra: number };
  const stokDegisimleri: StokDegisimi[] = [];

  const importRow = async (
    tx: Prisma.TransactionClient,
    item: ParsedRow,
    existingBySku: Map<string, number>,
    degisimler: StokDegisimi[]
  ) => {
    const existingId = item.forcedExistingId ?? existingBySku.get(item.sku);
    let categoryId: number | null = null;
    if (item.hasCategory && item.categoryName) {
      categoryId = await findOrCreateCategory(
        tx,
        item.categoryName,
        categoryCache,
        categoriesCreated
      );
    } else if (item.hasCategory) {
      categoryId = null;
    } else if (existingId) {
      const existingProduct = await tx.product.findUnique({
        where: { id: existingId },
        select: { categoryId: true },
      });
      categoryId = existingProduct?.categoryId ?? null;
    }

    let brandModelId: number | null = null;
    if (item.hasBrand && item.brand) {
      await findOrCreateBrandModel(
        tx,
        item.brand,
        'MARKA',
        categoryId,
        brandModelCache,
        brandModelsCreated
      );
    }
    if (item.hasModel && item.model) {
      brandModelId = await findOrCreateBrandModel(
        tx,
        item.model,
        'MODEL',
        categoryId,
        brandModelCache,
        brandModelsCreated
      );
    } else if (item.hasModel) {
      brandModelId = null;
    }

    // Excel'de sutun varsa her zaman yaz (Marka/Model/Kategori bos gelse bile)
    const categoryUpdate = item.hasCategory ? { categoryId } : {};

    const detailUpdate = {
      ...(item.hasBrand ? { brand: item.brand } : {}),
      ...(item.hasModel ? { model: item.model, brandModelId } : {}),
      ...(item.hasQuality ? { quality: item.quality } : {}),
      ...(item.hasAppearance ? { appearance: item.appearance } : {}),
      ...(item.hasColor ? { color: item.color } : {}),
      ...(item.hasDescriptionUpdate
        ? { description: item.description || null }
        : {}),
      /*
       * Marka/Model ile ayni kural: sutun dosyada varsa hucre bos olsa bile
       * yazilir. Yani Uyumlu hucresini bosaltip yuklemek mevcut muadilligi
       * SILER; sutunu tamamen kaldirmak ise dokunmaz.
       */
      ...(item.hasCompatibleWith ? { compatibleWith: item.compatibleWith } : {}),
      ...(item.hasRmb ? { rbmPrice: item.rbmPrice ?? 0 } : {}),
    };

    const barcodeUpdate = item.hasBarcodeColumn
      ? { barcode: item.barcodeRaw }
      : {};

    const product = existingId
      ? await tx.product.update({
          where: { id: existingId },
          data: {
            // Kodsuz kayda otomatik kod yazılır
            ...(item.forcedExistingId ? { sku: item.sku } : {}),
            name: item.name,
            costPrice: item.costPrice,
            priceTl: item.priceTl,
            priceUsd: item.priceUsd,
            priceUsd2: item.priceUsd2,
            ...categoryUpdate,
            ...detailUpdate,
            ...barcodeUpdate,
          },
        })
      : await tx.product.create({
          data: {
            sku: item.sku,
            name: item.name,
            costPrice: item.costPrice,
            priceTl: item.priceTl,
            priceUsd: item.priceUsd,
            priceUsd2: item.priceUsd2,
            ...categoryUpdate,
            ...detailUpdate,
            ...barcodeUpdate,
          },
        });

    existingBySku.set(item.sku, product.id);
    /*
     * GelenAdet doluysa Bakiye yok sayilir ve adet EKLENIR.
     * Bakiye sutunu dosyada yoksa ve Gelen Adet de bosssa stoga dokunulmaz:
     * eksik sutun eskiden 0 sanilip stogu sifirliyordu.
     */
    let merkezStok: number | null = null;
    if (item.hasGelenAdet) {
      const { once, sonra } = await addToStock(tx, product.id, merkezId, item.gelenAdet);
      merkezStok = sonra;
      if (await stokHareketiYaz(tx, {
        productId: product.id, branchId: merkezId, tur: 'EXCEL_GELEN', once, sonra, kaynak,
      })) {
        degisimler.push({ sku: item.sku, name: item.name, depo: 'MERKEZ', once, sonra });
      }
    } else if (item.hasBakiyeColumn) {
      const once = await upsertStock(tx, product.id, merkezId, item.merkezQty);
      merkezStok = item.merkezQty;
      if (await stokHareketiYaz(tx, {
        productId: product.id, branchId: merkezId, tur: 'EXCEL_BAKIYE', once, sonra: item.merkezQty, kaynak,
      })) {
        degisimler.push({ sku: item.sku, name: item.name, depo: 'MERKEZ', once, sonra: item.merkezQty });
      }
    }

    /*
     * Stok yazildiysa FIFO katmanlari da ayni sayiya cekilir. Yazilmadiysa
     * katmanlar oldugu gibi kalir.
     */
    if (merkezStok !== null) {
      await katmanlariStogaEsitle(tx, product.id, merkezId, merkezStok, item.costPrice);
    }

    /*
     * Cin iade deposunda YALNIZCA gercekten iade edilmis mal durur.
     *
     * Onceden sutun varsa 0 bile olsa kayit aciliyordu; binlerce bos
     * satir birikiyor, depo listesi okunmaz hale geliyor ve her sorgu
     * bu satirlari da tariyordu. Artik 0 (veya eksi) yazilan urunun
     * kaydi ve katmani siliniyor.
     */
    if (item.hasCinIadeColumn) {
      if (item.cinIadeQty > 0) {
        const once = await upsertStock(tx, product.id, cinIadeId, item.cinIadeQty);
        if (await stokHareketiYaz(tx, {
          productId: product.id, branchId: cinIadeId, tur: 'EXCEL_CIN', once, sonra: item.cinIadeQty, kaynak,
        })) {
          degisimler.push({ sku: item.sku, name: item.name, depo: 'CIN_IADE', once, sonra: item.cinIadeQty });
        }
        await katmanlariStogaEsitle(
          tx,
          product.id,
          cinIadeId,
          item.cinIadeQty,
          item.costPrice
        );
      } else {
        const eski = await tx.productStock.findUnique({
          where: { productId_branchId: { productId: product.id, branchId: cinIadeId } },
          select: { quantity: true },
        });
        const once = eski ? Number(eski.quantity) : 0;
        if (await stokHareketiYaz(tx, {
          productId: product.id, branchId: cinIadeId, tur: 'EXCEL_CIN', once, sonra: 0, kaynak,
        })) {
          degisimler.push({ sku: item.sku, name: item.name, depo: 'CIN_IADE', once, sonra: 0 });
        }
        await tx.stockLot.deleteMany({
          where: { productId: product.id, branchId: cinIadeId },
        });
        await tx.productStock.deleteMany({
          where: { productId: product.id, branchId: cinIadeId },
        });
      }
    }

    return existingId ? 'updated' : 'created';
  };

  onProgress('kayitlar yaziliyor', 0, parsedRows.length);
  let batchSayac = { created: 0, updated: 0 };
  let batchDegisim: StokDegisimi[] = [];
  for (let offset = 0; offset < parsedRows.length; offset += BATCH_SIZE) {
    const batch = parsedRows.slice(offset, offset + BATCH_SIZE);
    onProgress('kayitlar yaziliyor', offset, parsedRows.length);

    try {
      await prisma.$transaction(
        async (tx) => {
          const skus = batch.map((item) => item.sku);
          const existingProducts = await tx.product.findMany({
            where: { sku: { in: skus } },
            select: { id: true, sku: true },
          });
          const existingBySku = new Map(existingProducts.map((p) => [p.sku, p.id]));

          batchSayac = { created: 0, updated: 0 };
          batchDegisim = [];
          for (const item of batch) {
            const result = await importRow(tx, item, existingBySku, batchDegisim);
            if (result === 'updated') batchSayac.updated += 1;
            else batchSayac.created += 1;
          }
        },
        { timeout: TX_TIMEOUT_MS }
      );
      // Islem basarili: sayaclar ve stok degisimleri ancak simdi kesinlesir
      created += batchSayac.created;
      updated += batchSayac.updated;
      stokDegisimleri.push(...batchDegisim);
    } catch {
      for (const item of batch) {
        try {
          const satirDegisim: StokDegisimi[] = [];
          const satirSonuc = await prisma.$transaction(
            async (tx) => {
              const existing = await tx.product.findUnique({
                where: { sku: item.sku },
                select: { id: true },
              });
              const existingBySku = new Map<string, number>();
              if (existing) existingBySku.set(item.sku, existing.id);
              return importRow(tx, item, existingBySku, satirDegisim);
            },
            { timeout: TX_TIMEOUT_MS }
          );
          if (satirSonuc === 'updated') updated += 1;
          else created += 1;
          stokDegisimleri.push(...satirDegisim);
        } catch (error) {
          skipped += 1;
          errors.push(
            `Satir ${item.rowIndex + 2} (${item.sku}): ${
              error instanceof Error ? error.message : 'Kayit hatasi'
            }`
          );
        }
      }
    }
  }

  if (autoSkuAssigned > 0) {
    errors.push(
      `${autoSkuAssigned} satirda StokKodu bos oldugu icin otomatik stok kodu atandi.`
    );
  }

  /*
   * SILME YOK.
   *
   * Eskiden "tam senkron" calisiyordu: Excel'de olmayan urunler faturasi
   * yoksa siliniyor, faturasi varsa stogu sifirlaniyordu. Musteri Excel'i
   * bosaltip yalnizca yeni gelenleri yazdiginda eski urunler kayboluyordu.
   *
   * Artik Excel yalnizca EKLER ve GUNCELLER. Bir urunu gercekten silmek
   * icin stok listesinden tek tek silinir — kasitsiz toplu silme olmaz.
   *
   * Sayaclar geriye donuk uyumluluk icin durur, her zaman 0'dir.
   */
  const deleted = 0;
  const stockZeroed = 0;

  // Urun alanlarindan tanim listesini senkronize et
  const synced = await syncBrandModelsFromProducts(prisma);

  return {
    created,
    updated,
    skipped,
    deleted,
    stockZeroed,
    categoriesCreated: categoriesCreated.count,
    brandModelsCreated: brandModelsCreated.count + synced.brandModelsCreated,
    stokDegisimi: stokDegisimOzeti(stokDegisimleri),
    errors,
  };
}

function stokDegisimOzeti(
  degisimler: Array<{ sku: string; name: string; depo: string; once: number; sonra: number }>
): StokDegisimOzeti {
  const ozet: StokDegisimOzeti = {
    artanUrun: 0,
    artanAdet: 0,
    azalanUrun: 0,
    azalanAdet: 0,
    enBuyukDusus: [],
  };
  for (const d of degisimler) {
    const fark = d.sonra - d.once;
    if (fark > 0) {
      ozet.artanUrun += 1;
      ozet.artanAdet += fark;
    } else if (fark < 0) {
      ozet.azalanUrun += 1;
      ozet.azalanAdet += -fark;
    }
  }
  ozet.enBuyukDusus = degisimler
    .filter((d) => d.sonra < d.once)
    .sort((a, b) => b.once - b.sonra - (a.once - a.sonra))
    .slice(0, 20);
  return ozet;
}

type InvoiceExcelRow = {
  FaturaNo?: string;
  Tip?: string;
  CariKodu?: string;
  CariAdi?: string;
  Tarih?: string;
  Odeme?: string;
  TutarTL?: string | number;
  TutarUSD?: string | number;
  Personel?: string;
  Aciklama?: string;
  Teslimat?: string;
  KaynakFatura?: string;
};

export async function exportInvoicesExcel(
  prisma: PrismaClient,
  typeFilter?: string
): Promise<Buffer> {
  const where =
    typeFilter && typeFilter !== 'ALL' ? { type: typeFilter } : {};

  const invoices = await prisma.invoice.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    include: {
      customer: { select: { code: true, name: true } },
      originalInvoice: { select: { invoiceNo: true } },
      items: {
        include: {
          product: { select: { sku: true, name: true } },
        },
      },
    },
  });

  const summaryRows = invoices.map((inv) => ({
    FaturaNo: inv.invoiceNo,
    Tip: inv.type,
    CariKodu: inv.customer.code,
    CariAdi: inv.customer.name,
    Tarih: inv.createdAt.toISOString().slice(0, 19).replace('T', ' '),
    Odeme: inv.paymentMethod,
    TutarTL: inv.totalAmountTl,
    TutarUSD: inv.totalAmountUsd,
    Personel: inv.processedBy ?? '',
    Aciklama: inv.orderNotes ?? '',
    Teslimat: inv.deliveryType,
    KaynakFatura: inv.originalInvoice?.invoiceNo ?? '',
  }));

  const lineRows = invoices.flatMap((inv) =>
    inv.items.map((item) => ({
      FaturaNo: inv.invoiceNo,
      StokKodu: item.product.sku,
      UrunAdi: item.product.name,
      Miktar: item.quantity,
      BirimFiyat: item.unitPrice,
      Toplam: item.totalPrice,
    }))
  );

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.json_to_sheet(summaryRows, { header: [...FATURA_BASLIKLARI] }),
    'Faturalar'
  );
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.json_to_sheet(lineRows, { header: [...KALEM_BASLIKLARI] }),
    'Kalemler'
  );
  return toBuffer(workbook);
}

export async function importInvoicesExcel(
  prisma: PrismaClient,
  buffer: Buffer
): Promise<ImportResult> {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheetName = workbook.SheetNames.includes('Faturalar')
    ? 'Faturalar'
    : workbook.SheetNames[0];
  if (!sheetName) {
    return { created: 0, updated: 0, skipped: 0, errors: ['Excel sayfasi bulunamadi.'] };
  }

  const rows = XLSX.utils.sheet_to_json<InvoiceExcelRow>(
    workbook.Sheets[sheetName],
    { defval: '' }
  );

  let updated = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const [index, row] of rows.entries()) {
    const invoiceNo = asString(row.FaturaNo);
    if (!invoiceNo) {
      skipped += 1;
      continue;
    }

    try {
      const existing = await prisma.invoice.findUnique({ where: { invoiceNo } });
      if (!existing) {
        skipped += 1;
        errors.push(`Satir ${index + 2}: ${invoiceNo} bulunamadi.`);
        continue;
      }

      await prisma.invoice.update({
        where: { invoiceNo },
        data: {
          ...(asString(row.Odeme) ? { paymentMethod: asString(row.Odeme) } : {}),
          processedBy: optionalString(row.Personel),
          orderNotes: optionalString(row.Aciklama),
          ...(asString(row.Teslimat) ? { deliveryType: asString(row.Teslimat) } : {}),
        },
      });
      updated += 1;
    } catch (error) {
      skipped += 1;
      errors.push(
        `Satir ${index + 2} (${invoiceNo}): ${
          error instanceof Error ? error.message : 'Guncelleme hatasi'
        }`
      );
    }
  }

  return { created: 0, updated, skipped, errors };
}
