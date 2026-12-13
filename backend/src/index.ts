import 'dotenv/config';
import { haremBaslat, haremDurum } from './lib/haremKuru.js';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import jwt from '@fastify/jwt';
import bcrypt from 'bcrypt';
import Fastify from 'fastify';
import type { Prisma } from '@prisma/client';
import { prisma } from './lib/prisma.js';
import {
  appearanceLabel,
  exportCustomersExcel,
  exportInvoicesExcel,
  excelOnKontrol,
  urunAdiAnahtari,
  exportProductsExcel,
  importCustomersExcel,
  importInvoicesExcel,
  importProductsExcel,
  katmanlariStogaEsitle,
  qualityLabel,
  syncBrandModelsFromProducts,
} from './utils/excelExchange.js';
import type { ImportResult } from './utils/excelExchange.js';
import {
  compatWords,
  isCompatibleMatch,
  normalizeCompatibleList,
  parseCompatibleList,
  sharedWordCount,
} from './utils/compatibility.js';
import { foldSearchText } from './utils/textSearch.js';
import {
  gecerliRolMu,
  rolCoz,
  rolMatrisi,
  ROLLER,
  yetkiliMi,
  yolYetkisi,
  type Rol,
} from './lib/yetki.js';
import {
  buildInvoiceCreatedAt,
  gecerliGunMetni,
  mergeInvoiceDate,
  formatTimestampInvoiceNo,
  getIstanbulYear,
  roundMoney,
} from './utils/datetime.js';
import { categoryPrefix, nextSkuForCategory } from './utils/sku.js';
import { IC_AG_ARALIKLARI, istemciIp } from './lib/istemciIp.js';
import { stokHareketiYaz, type StokHareketKaynagi } from './lib/stokHareketi.js';

const PORT = Number(process.env.PORT) || 3000;
const APP_VERSION = process.env.APP_VERSION ?? 'dev';

type StoreItem = {
  productId: number;
  quantity: number;
  unitPrice: number;
  discountPercent?: number;
  isChinaReturn?: boolean;
  sourceInvoiceItemId?: number;
};

const ACTIVE_INVOICE_FILTER = { deletedAt: null } as const;

/**
 * SATIS RAKAMINA GIREN fisler: silinmemis VE teslim edilmis.
 *
 * Teslim bekleyen on siparis (isPreOrder=true) kayitta stok, cari ve kasa
 * degistirmez; satis degildir. Tamamlaninca isPreOrder=false olur ve fis
 * kendi tarihine yazilir. 15 Eylul 2026'ya kadar anasayfa "bugun satis",
 * Kar-Zarar ve personel cirosu on siparisleri kayit aninda sayiyordu;
 * Satis Kirilimi saymiyordu — iki ekran ayni gun icin farkli rakam
 * veriyordu (musteri sordu). Satis toplayan her sorgu bunu kullanir.
 */
const SATIS_RAKAMI_FILTER = { deletedAt: null, isPreOrder: false } as const;

/**
 * Satir tutari: iskonto uygulanmis `totalPrice` varsa o, yoksa
 * miktar x birim fiyat (eski kayitlarda totalPrice bos olabilir).
 * Kar-Zarar raporu eskiden miktar x birim fiyat aliyordu — iskontolu
 * satislarda ciro ve kar oldugundan yuksek cikiyordu.
 */
function satirTutari(item: {
  totalPrice: number | null;
  quantity: number;
  unitPrice: number;
}): number {
  return item.totalPrice && item.totalPrice > 0
    ? item.totalPrice
    : item.quantity * item.unitPrice;
}

/**
 * Cop kutusundaki urunler hicbir listede gorunmez.
 *
 * Fatura kalemleri urune ISARET ETMEYE devam eder — gizlenen urunun
 * gecmis faturasi ve raporu aynen okunur. Bu filtre yalnizca URUN
 * LISTELERINDE kullanilir.
 */
const AKTIF_URUN_FILTRESI = { deletedAt: null } as const;

type AuthUserPayload = {
  sub: string;
  name: string;
  role: string;
};

/*
 * trustProxy yalnizca ic ag atlamalarina (traefik, frontend nginx) guvenir.
 * "true" verilseydi X-Forwarded-For'un en solu alinirdi ve basligi yazan
 * herkes giris sinirini atlatirdi. Ayrinti: lib/istemciIp.ts
 */
const app = Fastify({ logger: true, trustProxy: IC_AG_ARALIKLARI });

/** onRequest sonrası doldurulur — maliyet gizleme ve denetim için */
type IstekKimlik = AuthUserPayload & { rol: Rol };
declare module 'fastify' {
  interface FastifyRequest {
    kimlik?: IstekKimlik;
  }
}

/** Ortak fiş no: YYMMDDHHmmss — çakışırsa sonraki saniyeye kayar */
async function generateTimestampInvoiceNo(
  tx: Prisma.TransactionClient | typeof prisma
): Promise<string> {
  const now = new Date();
  for (let offset = 0; offset < 120; offset += 1) {
    const candidate = formatTimestampInvoiceNo(now, offset);
    const existing = await tx.invoice.findUnique({
      where: { invoiceNo: candidate },
      select: { id: true },
    });
    if (!existing) return candidate;
  }
  return `${formatTimestampInvoiceNo(now)}${String(Date.now() % 100).padStart(2, '0')}`;
}

async function generateInvoiceNo(
  tx: Prisma.TransactionClient
): Promise<string> {
  return generateTimestampInvoiceNo(tx);
}

/**
 * Cari tahsilat/tediye fiş no — FATURA serisinden tamamen bağımsızdır.
 * Format: ÖDM-YYYY-0001, yıl başında 1'den başlar.
 */
const PAYMENT_RECEIPT_PREFIX = 'ÖDM';

async function generatePaymentReceiptNo(
  tx: Prisma.TransactionClient
): Promise<string> {
  const prefix = `${PAYMENT_RECEIPT_PREFIX}-${getIstanbulYear()}-`;
  const used = await tx.transaction.count({
    where: { receiptNo: { startsWith: prefix } },
  });

  // count sadece başlangıç noktasıdır; silinen/boşluklu seriler için ileri taranır
  for (let seq = used + 1; seq <= used + 1000; seq += 1) {
    const candidate = `${prefix}${String(seq).padStart(4, '0')}`;
    const existing = await tx.transaction.findFirst({
      where: { receiptNo: candidate },
      select: { id: true },
    });
    if (!existing) return candidate;
  }

  return `${prefix}${Date.now().toString().slice(-6)}`;
}

async function previewNextInvoiceNo(): Promise<string> {
  return formatTimestampInvoiceNo();
}

async function generatePurchaseInvoiceNo(
  tx: Prisma.TransactionClient
): Promise<string> {
  return generateTimestampInvoiceNo(tx);
}

async function previewNextPurchaseInvoiceNo(): Promise<string> {
  return formatTimestampInvoiceNo();
}

function calcLineTotalUsd(item: StoreItem): number {
  const discount = item.discountPercent ?? 0;
  const base = item.quantity * item.unitPrice;
  return base * (1 - discount / 100);
}

function calcLineTotalTl(item: StoreItem): number {
  const discount = Number(item.discountPercent) || 0;
  const base = (Number(item.quantity) || 0) * (Number(item.unitPrice) || 0);
  return roundMoney(base * (1 - discount / 100));
}

/** Alış katmanının birim maliyeti: indirim düşülmüş net fiyat. Liste fiyatı değil. */
function netAlisBirimMaliyet(unitPrice: number, discountPercent: number): number {
  const indirim = Number(discountPercent) || 0;
  return roundMoney(Math.max(0, Number(unitPrice) || 0) * (1 - indirim / 100));
}

function normalizeStoreItem(item: StoreItem): StoreItem {
  return {
    productId: Number(item.productId),
    quantity: Math.max(0, Math.trunc(Number(item.quantity) || 0)),
    unitPrice: Number(item.unitPrice) || 0,
    discountPercent: Number(item.discountPercent) || 0,
  };
}

function isCashLikePayment(method: string): boolean {
  return method === 'Nakit' || method === 'EFT/Havale' || method === 'Kart';
}

async function generateReturnInvoiceNo(
  tx: Prisma.TransactionClient
): Promise<string> {
  return generateTimestampInvoiceNo(tx);
}

const DEPOT_NAMES = {
  MERKEZ: 'MERKEZ_DEPO',
  CIN_IADE: 'CIN_IADE_DEPO',
} as const;

const DEPOT_LOOKUP: Record<keyof typeof DEPOT_NAMES, string[]> = {
  MERKEZ: ['MERKEZ_DEPO'],
  CIN_IADE: ['CIN_IADE_DEPO', 'ARIZALI_DEPO'],
};

async function getDepotBranchId(
  tx: Prisma.TransactionClient,
  depot: keyof typeof DEPOT_NAMES
): Promise<number> {
  const branch = await tx.branch.findFirst({
    where: { name: { in: DEPOT_LOOKUP[depot] } },
    select: { id: true },
  });
  if (!branch) {
    throw new Error(`${DEPOT_NAMES[depot]} şubesi bulunamadı.`);
  }
  return branch.id;
}

async function ensureDepots() {
  const merkez = await prisma.branch.findFirst({
    where: { name: 'MERKEZ_DEPO' },
    select: { id: true },
  });
  if (!merkez) {
    await prisma.branch.create({
      data: { name: 'MERKEZ_DEPO', type: 'WAREHOUSE' },
    });
  }

  const cinIade = await prisma.branch.findFirst({
    where: { name: 'CIN_IADE_DEPO' },
    select: { id: true },
  });
  const legacyArizali = await prisma.branch.findFirst({
    where: { name: 'ARIZALI_DEPO' },
    select: { id: true },
  });

  if (!cinIade && legacyArizali) {
    await prisma.branch.update({
      where: { id: legacyArizali.id },
      data: { name: 'CIN_IADE_DEPO' },
    });
  } else if (!cinIade) {
    await prisma.branch.create({
      data: { name: 'CIN_IADE_DEPO', type: 'WAREHOUSE' },
    });
  }
}

async function incrementStock(
  tx: Prisma.TransactionClient,
  productId: number,
  branchId: number,
  quantity: number
) {
  const existing = await tx.productStock.findUnique({
    where: { productId_branchId: { productId, branchId } },
  });

  if (existing) {
    await tx.productStock.update({
      where: { productId_branchId: { productId, branchId } },
      data: { quantity: { increment: quantity } },
    });
  } else {
    await tx.productStock.create({
      data: { productId, branchId, quantity },
    });
  }
}

async function adjustStockQuantity(
  tx: Prisma.TransactionClient,
  productId: number,
  branchId: number,
  delta: number
) {
  if (!delta) return;

  const stockKey = {
    productId_branchId: { productId, branchId },
  };
  const stock = await tx.productStock.findUnique({ where: stockKey });

  if (stock) {
    await tx.productStock.update({
      where: stockKey,
      data: { quantity: { increment: delta } },
    });
  } else {
    await tx.productStock.create({
      data: { productId, branchId, quantity: delta },
    });
  }
}

/**
 * Bir satis satirinin maliyeti.
 *
 * Once satis aninda DONDURULAN deger (unitCost) kullanilir. null ise
 * kayit bu alan eklenmeden once olusmustur; o zaman urunun guncel
 * varsayilan maliyetine duseriz — eski davranis, ama yalnizca eski
 * kayitlar icin.
 */
function satirMaliyeti(item: {
  unitCost?: number | null;
  product?: { costPrice: number } | null;
}): number {
  if (item.unitCost != null) return item.unitCost;
  return item.product?.costPrice ?? 0;
}

/*
 * Cin iadesi kara dahil mi? (14 Aralik 2026)
 *
 * Normal iade: mal stoga geri girer, satisin kari geri alinir -> kardan
 * duser (iade tutari - iade maliyeti). Cin iadesinde mal arizali, Cin iade
 * deposuna gider; kara etkisi tedarikcinin parayi/malı geri verip
 * vermedigine bagli. Musteri tedarikciyle gorusup bildirecek; o zamana
 * kadar Cin iadesi kari ETKILEMEZ (eski davranis), raporda ayri gorunur.
 */
const CIN_IADESI_KARA_DAHIL = false;

/** Bu iade satiri kar hesabinda geri dusulur mu? */
function kardanDusulenIade(item: { isChinaReturn: boolean }): boolean {
  return CIN_IADESI_KARA_DAHIL || !item.isChinaReturn;
}

/* ------------------------------------------------------------------ */
/* FIFO stok katmanlari                                                */
/* ------------------------------------------------------------------ */

/**
 * Her alis kendi birim maliyetiyle bir KATMAN acar; satis en ESKI
 * katmandan tuketir.
 *
 * Neden: onceden urunun tek bir costPrice alani vardi ve her alis onu
 * son alis fiyatina esitliyordu. Stokta 1 adet 1,00 dolarlik mal
 * dururken 1,20'ye alim yapilinca eldeki eski malin maliyeti de 1,20
 * oluyor, 3 adetlik satis 3,60 gorunuyordu — gercegi 3,40 iken.
 *
 * Katman kaydi SILINMEZ, yalnizca miktari azalir; boylece hangi malin
 * kaca alindigi izi kalir.
 */
async function lotEkle(
  tx: Prisma.TransactionClient,
  params: {
    productId: number;
    branchId: number;
    quantity: number;
    unitCost: number;
    sourceInvoiceItemId?: number | null;
    isOpening?: boolean;
    /** Acilis katmanlarinin sirasi bozulmasin diye tarih verilebilir */
    createdAt?: Date;
  }
) {
  if (params.quantity <= 0) return;

  await tx.stockLot.create({
    data: {
      productId: params.productId,
      branchId: params.branchId,
      quantity: params.quantity,
      unitCost: roundMoney(Math.max(0, params.unitCost)),
      sourceInvoiceItemId: params.sourceInvoiceItemId ?? null,
      isOpening: params.isOpening ?? false,
      ...(params.createdAt ? { createdAt: params.createdAt } : {}),
    },
  });
}

/**
 * Satista katmanlari en eskiden baslayarak tuketir ve TUKETILEN
 * miktarin agirlikli birim maliyetini dondurur.
 *
 * Stok yetmezse (stoksuz satis — piyasadan alip satma) kalan miktar en
 * son katmanin maliyetinden sayilir; hic katman yoksa urun kartindaki
 * varsayilan maliyet kullanilir.
 */
async function lotTuket(
  tx: Prisma.TransactionClient,
  params: {
    productId: number;
    branchId: number;
    quantity: number;
    /** Katman yoksa kullanilacak deger — Product.costPrice */
    varsayilanMaliyet: number;
  }
): Promise<number> {
  const { productId, branchId, quantity, varsayilanMaliyet } = params;
  if (quantity <= 0) return 0;

  const lotlar = await tx.stockLot.findMany({
    where: { productId, branchId, quantity: { gt: 0 } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  let kalan = quantity;
  let toplamMaliyet = 0;
  let sonKullanilanMaliyet: number | null = null;

  for (const lot of lotlar) {
    if (kalan <= 0) break;

    const alinan = Math.min(lot.quantity, kalan);
    toplamMaliyet += alinan * lot.unitCost;
    sonKullanilanMaliyet = lot.unitCost;
    kalan -= alinan;

    await tx.stockLot.update({
      where: { id: lot.id },
      data: { quantity: { decrement: alinan } },
    });
  }

  if (kalan > 0) {
    /*
     * Katman yetmedi: stoksuz satis. Kullanici bunu sik yapiyor —
     * stokta olmayan urunu piyasadan alip satiyor. Kalan miktari en son
     * bilinen maliyetten sayiyoruz ki kar raporu sifir maliyetle
     * sismesin.
     */
    const dolgu = sonKullanilanMaliyet ?? varsayilanMaliyet;
    toplamMaliyet += kalan * dolgu;
  }

  /*
   * DIKKAT: birim maliyet 2 basamaga YUVARLANMAZ.
   *
   * 1,00 + 1,20 + 1,20 = 3,40 dolarlik uc adetlik satista birim maliyet
   * 1,13333... cikar. Iki basamaga yuvarlanirsa 1,13 olur ve uc adet
   * 3,39 eder — bir kurus kaybolur. Kalem sayisi arttikca bu fark
   * buyur, kar raporu sessizce kayar.
   *
   * Alti basamak tutuyoruz; ekranda gosterim zaten iki basamaga
   * yuvarlaniyor, ama HESAP tam kaliyor.
   */
  return Math.round((toplamMaliyet / quantity) * 1e6) / 1e6;
}

/**
 * Bir alis kaleminin actigi katmani geri alir (fatura silme/duzenleme).
 *
 * Katmandan mal satilmissa (quantity azalmissa) tamami geri alinamaz;
 * o durumda kalan kadari dusulur. Eksik kalan miktar zaten satilmis
 * demektir, stok sayisi ayrica duzeltilir.
 */
async function lotKaldir(
  tx: Prisma.TransactionClient,
  sourceInvoiceItemId: number
) {
  const lotlar = await tx.stockLot.findMany({ where: { sourceInvoiceItemId } });
  for (const lot of lotlar) {
    await tx.stockLot.delete({ where: { id: lot.id } });
  }
}

/**
 * Satis iadesinde mal geri gelir: yeni bir katman acilir.
 *
 * Maliyet olarak, iade edilen satis kaleminin DONDURULMUS maliyeti
 * kullanilir (unitCost). Boylece mal kaca cikmissa o fiyatla geri
 * girer; iade kar raporunu bozmaz.
 */
async function lotIadeIleGeriKoy(
  tx: Prisma.TransactionClient,
  params: {
    productId: number;
    branchId: number;
    quantity: number;
    /** Maliyet buradan okunur — iade edilen SATIS kalemi */
    maliyetKaynagiKalemId?: number | null;
    /** Katman buna baglanir — iade/satis kalemi; fatura silinince
     *  katman bu id uzerinden bulunup kaldirilir */
    katmanKalemId?: number | null;
    /** Kalem baglantisi yoksa bu musterinin son alisindan maliyet bulunur */
    customerId?: number | null;
    varsayilanMaliyet: number;
  }
): Promise<number> {
  let maliyet: number | null = null;

  // 1) Iade dogrudan bir satis kalemine baglanmissa maliyeti oradan
  if (params.maliyetKaynagiKalemId) {
    const kaynak = await tx.invoiceItem.findUnique({
      where: { id: params.maliyetKaynagiKalemId },
      select: { unitCost: true },
    });
    if (kaynak?.unitCost != null) maliyet = kaynak.unitCost;
  }

  /*
   * 2) Bagli degilse (serbest iade ucu fatura kalemi gondermiyor):
   *    musterinin BU URUNDEN en son aldigi satisin maliyetini bul.
   *
   * Neden onemli: mal 3,00 maliyetle cikip 1,00 ile geri girerse
   * envanter degeri eksilir ve o mal tekrar satildiginda kar sisik
   * gorunur. Iade, mal hangi maliyetle cikmissa o maliyetle geri
   * girmeli.
   */
  if (maliyet === null && params.customerId) {
    const sonSatis = await tx.invoiceItem.findFirst({
      where: {
        productId: params.productId,
        unitCost: { not: null },
        invoice: { type: 'SATIS', customerId: params.customerId, ...ACTIVE_INVOICE_FILTER },
      },
      orderBy: { id: 'desc' },
      select: { unitCost: true },
    });
    if (sonSatis?.unitCost != null) maliyet = sonSatis.unitCost;
  }

  // 3) Hicbiri yoksa urunun varsayilan maliyeti
  if (maliyet === null) maliyet = params.varsayilanMaliyet;

  await lotEkle(tx, {
    productId: params.productId,
    branchId: params.branchId,
    quantity: params.quantity,
    unitCost: maliyet,
    sourceInvoiceItemId: params.katmanKalemId ?? null,
  });
  // Iade satirina da yazilir: kar raporu iadeyi bu maliyetle geri dusur
  return maliyet;
}

/** Bir urunun bir depodaki katmanlarinin toplam degeri */
async function lotStokDegeri(
  tx: Prisma.TransactionClient | typeof prisma,
  productId: number,
  branchId: number
): Promise<number> {
  const lotlar = await tx.stockLot.findMany({
    where: { productId, branchId, quantity: { gt: 0 } },
    select: { quantity: true, unitCost: true },
  });
  return lotlar.reduce((toplam, l) => toplam + l.quantity * l.unitCost, 0);
}

async function applyInvoiceStockDelta(
  tx: Prisma.TransactionClient,
  invoiceType: string,
  isPreOrder: boolean,
  productId: number,
  branchId: number,
  qtyDelta: number
) {
  if (!qtyDelta) return;

  if (invoiceType === 'SATIS') {
    if (isPreOrder) return;
    await adjustStockQuantity(tx, productId, branchId, -qtyDelta);
  } else if (invoiceType === 'ALIS' || invoiceType === 'IADE') {
    await adjustStockQuantity(tx, productId, branchId, qtyDelta);
  }
}

/**
 * Satış kaleminin adedi değişince FIFO da aynı fark kadar gider.
 * Artan adet eski katmandan tüketilir, birim maliyet yeniden tartılır.
 * Azalan adet, satırda donmuş maliyetle geri konur.
 * Değişmediyse null döner; çağıran mevcut unitCost'u olduğu gibi bırakır.
 */
async function satisAdetFarkiKatmani(
  tx: Prisma.TransactionClient,
  params: {
    productId: number;
    branchId: number;
    eskiAdet: number;
    yeniAdet: number;
    eskiBirimMaliyet: number | null;
    varsayilanMaliyet: number;
  }
): Promise<number | null> {
  const delta = params.yeniAdet - params.eskiAdet;
  if (delta === 0) return null;

  if (delta > 0) {
    const ek = await lotTuket(tx, {
      productId: params.productId,
      branchId: params.branchId,
      quantity: delta,
      varsayilanMaliyet: params.varsayilanMaliyet,
    });
    const eski = params.eskiBirimMaliyet ?? params.varsayilanMaliyet;
    return (
      Math.round(((eski * params.eskiAdet + ek * delta) / params.yeniAdet) * 1e6) / 1e6
    );
  }

  await lotEkle(tx, {
    productId: params.productId,
    branchId: params.branchId,
    quantity: -delta,
    unitCost: params.eskiBirimMaliyet ?? params.varsayilanMaliyet,
  });
  return null;
}

/**
 * Alış kalemi düzenlenince onun açtığı katmanın kalanı ve birim maliyeti
 * yeni adet / net fiyata çekilir. Katmandan satış olduysa satılan adedin
 * altına inilemez.
 */
/**
 * Iade kalemi duzenlenince (adet ya da Cin/merkez deposu) onun actigi
 * katman da ayni yere ve adede cekilir. Katmandan mal satilmissa
 * satilan kismin altina inilmez; kalan sifirin altina dusmez.
 * Katman hic yoksa (eski kayit) yeni adetle acilir.
 */
async function iadeKatmaniniGuncelle(
  tx: Prisma.TransactionClient,
  params: {
    productId: number;
    kalemId: number;
    eskiAdet: number;
    yeniAdet: number;
    yeniDepoId: number;
    birimMaliyet: number | null;
    customerId: number;
  }
) {
  const lot = await tx.stockLot.findFirst({
    where: { sourceInvoiceItemId: params.kalemId },
    orderBy: { id: 'asc' },
  });

  if (!lot) {
    const urun = await tx.product.findUnique({
      where: { id: params.productId },
      select: { costPrice: true },
    });
    const maliyet =
      params.birimMaliyet ??
      (await lotIadeIleGeriKoy(tx, {
        productId: params.productId,
        branchId: params.yeniDepoId,
        quantity: params.yeniAdet,
        katmanKalemId: params.kalemId,
        customerId: params.customerId,
        varsayilanMaliyet: urun?.costPrice ?? 0,
      }));
    if (params.birimMaliyet != null) {
      await lotEkle(tx, {
        productId: params.productId,
        branchId: params.yeniDepoId,
        quantity: params.yeniAdet,
        unitCost: maliyet,
        sourceInvoiceItemId: params.kalemId,
      });
    } else {
      await tx.invoiceItem.update({
        where: { id: params.kalemId },
        data: { unitCost: maliyet },
      });
    }
    return;
  }

  const satilmis = Math.max(0, params.eskiAdet - lot.quantity);
  await tx.stockLot.update({
    where: { id: lot.id },
    data: {
      branchId: params.yeniDepoId,
      quantity: Math.max(0, params.yeniAdet - satilmis),
    },
  });
}

async function alisKatmaniniGuncelle(
  tx: Prisma.TransactionClient,
  params: {
    productId: number;
    branchId: number;
    kalemId: number;
    eskiAdet: number;
    yeniAdet: number;
    birimMaliyet: number;
  }
) {
  const lot = await tx.stockLot.findFirst({
    where: { sourceInvoiceItemId: params.kalemId },
    orderBy: { id: 'asc' },
  });

  if (!lot) {
    await lotEkle(tx, {
      productId: params.productId,
      branchId: params.branchId,
      quantity: params.yeniAdet,
      unitCost: params.birimMaliyet,
      sourceInvoiceItemId: params.kalemId,
    });
    return;
  }

  const satilmis = Math.max(0, params.eskiAdet - lot.quantity);
  const kalan = params.yeniAdet - satilmis;
  if (kalan < 0) {
    throw new Error('Bu alış kaleminden satış yapılmış; adet, satılandan az olamaz.');
  }

  await tx.stockLot.update({
    where: { id: lot.id },
    data: {
      quantity: kalan,
      unitCost: roundMoney(Math.max(0, params.birimMaliyet)),
    },
  });
}

async function applyInvoiceFinancialDelta(
  tx: Prisma.TransactionClient,
  params: {
    invoiceType: string;
    /** Ön sipariş: cari ve kasa KESİNLİKLE etkilenmez (stok düşümüyle birlikte tamamlanınca işlenir) */
    isPreOrder?: boolean;
    paymentMethod: string;
    customerId: number;
    safeId: number;
    amountDelta: number;
  }
) {
  const { invoiceType, isPreOrder, paymentMethod, customerId, safeId, amountDelta } =
    params;
  if (!amountDelta) return;
  if (isPreOrder) return;

  if (invoiceType === 'SATIS') {
    if (paymentMethod === 'Cari') {
      await tx.customer.update({
        where: { id: customerId },
        data: { balance: { increment: amountDelta } },
      });
    } else if (isCashLikePayment(paymentMethod)) {
      await tx.safe.update({
        where: { id: safeId },
        data: { balance: { increment: amountDelta } },
      });
    }
  } else if (invoiceType === 'ALIS') {
    if (paymentMethod === 'Cari') {
      await tx.customer.update({
        where: { id: customerId },
        data: { balance: { decrement: amountDelta } },
      });
    } else if (isCashLikePayment(paymentMethod)) {
      await tx.safe.update({
        where: { id: safeId },
        data: { balance: { decrement: amountDelta } },
      });
    }
  } else if (invoiceType === 'IADE') {
    // Açık (Cari): müşteri bakiyesinden düş
    // Kapalı (nakit vb.): kasadan para çıkışı
    if (paymentMethod === 'Cari') {
      await tx.customer.update({
        where: { id: customerId },
        data: { balance: { decrement: amountDelta } },
      });
    } else if (isCashLikePayment(paymentMethod)) {
      await tx.safe.update({
        where: { id: safeId },
        data: { balance: { decrement: amountDelta } },
      });
    }
  }
}

type InvoiceWithItems = {
  id: number;
  invoiceNo: string;
  type: string;
  customerId: number;
  safeId: number;
  isPreOrder: boolean;
  paymentMethod: string;
  totalAmountTl: number;
  deletedAt: Date | null;
  items: Array<{
    id: number;
    productId: number;
    quantity: number;
    isChinaReturn: boolean;
  }>;
};

async function assertInvoiceCanTrash(
  tx: Prisma.TransactionClient,
  invoice: InvoiceWithItems
) {
  if (invoice.deletedAt) {
    throw new Error('Bu fatura zaten silinmiş işlemler listesinde.');
  }

  for (const item of invoice.items) {
    const linkedReturns = await tx.invoiceItem.count({
      where: {
        sourceInvoiceItemId: item.id,
        invoice: ACTIVE_INVOICE_FILTER,
      },
    });
    if (linkedReturns > 0) {
      throw new Error(
        'Bu faturadan yapılmış aktif iade kaydı var; önce iadeleri silin.'
      );
    }
  }

  if (invoice.type === 'SATIS') {
    const linkedReturnInvoices = await tx.invoice.count({
      where: {
        originalInvoiceId: invoice.id,
        ...ACTIVE_INVOICE_FILTER,
      },
    });
    if (linkedReturnInvoices > 0) {
      throw new Error(
        'Bu faturaya bağlı aktif iade fişi var; önce iadeleri silin.'
      );
    }
  }
}

async function reverseInvoiceEffects(
  tx: Prisma.TransactionClient,
  invoice: InvoiceWithItems
) {
  const merkezDepoId = await getDepotBranchId(tx, 'MERKEZ');
  const cinIadeDepoId = await getDepotBranchId(tx, 'CIN_IADE');

  for (const item of invoice.items) {
    const urun = await tx.product.findUnique({
      where: { id: item.productId },
      select: { costPrice: true },
    });

    if (invoice.type === 'SATIS') {
      await applyInvoiceStockDelta(
        tx,
        invoice.type,
        invoice.isPreOrder,
        item.productId,
        merkezDepoId,
        -item.quantity
      );

      /*
       * Satis silindi: mal geri geliyor. Katman, satirin DONDURULMUS
       * maliyetiyle geri konur — mal hangi maliyetle cikmissa o
       * maliyetle geri girsin, stok degeri sismesin.
       * On siparis stoktan hic dusmemisti, katman da tuketilmemisti.
       */
      if (!invoice.isPreOrder) {
        await lotIadeIleGeriKoy(tx, {
          productId: item.productId,
          branchId: merkezDepoId,
          quantity: item.quantity,
          maliyetKaynagiKalemId: item.id,
          varsayilanMaliyet: urun?.costPrice ?? 0,
        });
      }
    } else if (invoice.type === 'ALIS') {
      await applyInvoiceStockDelta(
        tx,
        invoice.type,
        false,
        item.productId,
        merkezDepoId,
        -item.quantity
      );

      // Alis silindi: o alisin actigi katman kaldirilir
      await lotKaldir(tx, item.id);
    } else if (invoice.type === 'IADE') {
      const stockBranchId = item.isChinaReturn ? cinIadeDepoId : merkezDepoId;
      await adjustStockQuantity(
        tx,
        item.productId,
        stockBranchId,
        -item.quantity
      );

      // Iade silindi: iadeyle geri konan katman kaldirilir
      await lotKaldir(tx, item.id);
    }
  }

  await applyInvoiceFinancialDelta(tx, {
    invoiceType: invoice.type,
    isPreOrder: invoice.isPreOrder,
    paymentMethod: invoice.paymentMethod,
    customerId: invoice.customerId,
    safeId: invoice.safeId,
    amountDelta: -invoice.totalAmountTl,
  });

  // Ön siparişte kayıt anında kasa hareketi oluşmadığı için ters kayıt da açılmaz
  if (invoice.isPreOrder) return;

  if (invoice.type === 'SATIS' && isCashLikePayment(invoice.paymentMethod)) {
    await tx.transaction.create({
      data: {
        safeId: invoice.safeId,
        customerId: invoice.customerId,
        type: 'CIKIS',
        amount: invoice.totalAmountTl,
        description: `${invoice.invoiceNo} fiş iptali`,
      },
    });
  } else if (invoice.type === 'ALIS' && isCashLikePayment(invoice.paymentMethod)) {
    await tx.transaction.create({
      data: {
        safeId: invoice.safeId,
        customerId: invoice.customerId,
        type: 'GIRIS',
        amount: invoice.totalAmountTl,
        description: `${invoice.invoiceNo} alış iptali`,
      },
    });
  } else if (invoice.type === 'IADE' && isCashLikePayment(invoice.paymentMethod)) {
    await tx.transaction.create({
      data: {
        safeId: invoice.safeId,
        customerId: invoice.customerId,
        type: 'GIRIS',
        amount: invoice.totalAmountTl,
        description: `${invoice.invoiceNo} iade iptali (kasa iadesi)`,
      },
    });
  }
}

type InvoiceFinancialSnapshot = {
  invoiceType: string;
  isPreOrder: boolean;
  paymentMethod: string;
  customerId: number;
  safeId: number;
  totalAmountTl: number;
};

/**
 * Bir faturanin KASAYA net etkisi (+ giris, - cikis). Cari odeme, on
 * siparis ve kasa disi yollar 0 doner. applyInvoiceFinancialDelta'nin
 * kasa dalini aynen izler; ikisi ayrisirsa hareket listesi yalan soyler.
 */
function invoiceSafeEffect(s: InvoiceFinancialSnapshot): number {
  if (s.isPreOrder || !isCashLikePayment(s.paymentMethod)) return 0;
  if (s.invoiceType === 'SATIS') return s.totalAmountTl;
  if (s.invoiceType === 'ALIS' || s.invoiceType === 'IADE') return -s.totalAmountTl;
  return 0;
}

async function reconcileInvoiceFinancials(
  tx: Prisma.TransactionClient,
  before: InvoiceFinancialSnapshot,
  after: InvoiceFinancialSnapshot,
  invoiceNo: string
) {
  await applyInvoiceFinancialDelta(tx, {
    invoiceType: before.invoiceType,
    isPreOrder: before.isPreOrder,
    paymentMethod: before.paymentMethod,
    customerId: before.customerId,
    safeId: before.safeId,
    amountDelta: -before.totalAmountTl,
  });
  await applyInvoiceFinancialDelta(tx, {
    invoiceType: after.invoiceType,
    isPreOrder: after.isPreOrder,
    paymentMethod: after.paymentMethod,
    customerId: after.customerId,
    safeId: after.safeId,
    amountDelta: after.totalAmountTl,
  });

  /*
   * 15 Eylul 2026: kasa bakiyesi degisiyor ama HAREKET yazilmiyordu.
   * Canlida bakiye ile hareket toplami 1.191 $ ayrismisti — "tekrar
   * Kaydet ayni fisi gunceller" (v1.21.2) akisinda personel fise kalem
   * ekleyip yeniden kaydedince bakiye artiyor, listede ilk tutar kaliyordu.
   * Artik kasa etkisinin FARKI tek bir hareket olarak yazilir; kasa
   * degistiyse eskisine ters, yenisine duz kayit girer.
   */
  const onceki = invoiceSafeEffect(before);
  const sonraki = invoiceSafeEffect(after);
  const hareket = async (safeId: number, customerId: number, fark: number) => {
    const tutar = roundMoney(Math.abs(fark));
    if (tutar < 0.005) return;
    await tx.transaction.create({
      data: {
        safeId,
        customerId,
        type: fark > 0 ? 'GIRIS' : 'CIKIS',
        amount: tutar,
        description: `${invoiceNo} düzenleme farkı (${after.paymentMethod})`,
      },
    });
  };
  if (before.safeId === after.safeId) {
    await hareket(after.safeId, after.customerId, sonraki - onceki);
  } else {
    await hareket(before.safeId, before.customerId, -onceki);
    await hareket(after.safeId, after.customerId, sonraki);
  }

  /*
   * 17 Eylul 2026: fisin MUSTERISI degisince fisin eski kasa hareketleri
   * (satis tahsilati vb.) eski musterinin etiketinde kaliyordu; cari
   * mutabakatinda Genel Musteri -6.241 / yeni musteri +6.203 diye
   * gorunuyordu. Bakiye etkilenmez (nakit fis bakiyeye dokunmaz), ama
   * ekstre ve raporlar yanlis musteride gosterir. Etiket fisi izler.
   */
  if (before.customerId !== after.customerId) {
    await tx.transaction.updateMany({
      where: { receiptNo: null, description: { startsWith: `${invoiceNo} ` } },
      data: { customerId: after.customerId },
    });
  }
}

/**
 * Fisin basildigi "Önceki bakiye / Güncel bakiye".
 *
 * Guncel bakiyeden geriye gidilir: bu fisten SONRAKI cari hareketler
 * cikarilir. Boylece fis ne zaman, hangi ekrandan basilirsa basilsin ayni
 * rakami gosterir (11 Aralik 2026: kayit anindaki cikti ile anasayfadan
 * yeniden baski farkli bakiye yaziyordu). Geriye gidildigi icin acilis
 * bakiyesi olan musterilerde de dogrudur. Siralama ekstre gibi tarihe gore.
 */
async function fisBakiyesi(inv: {
  id: number;
  type: string;
  customerId: number;
  isPreOrder: boolean;
  paymentMethod: string;
  totalAmountTl: number;
  createdAt: Date;
}): Promise<{ balanceBefore: number; balanceAfter: number }> {
  const etki = (f: Pick<typeof inv, 'type' | 'isPreOrder' | 'paymentMethod' | 'totalAmountTl'>) =>
    f.isPreOrder || f.paymentMethod !== 'Cari'
      ? 0
      : f.type === 'SATIS'
        ? f.totalAmountTl
        : -f.totalAmountTl;

  const [musteri, sonrakiFisler, sonrakiOdemeler] = await Promise.all([
    prisma.customer.findUnique({
      where: { id: inv.customerId },
      select: { balance: true },
    }),
    prisma.invoice.findMany({
      where: {
        customerId: inv.customerId,
        id: { not: inv.id },
        ...ACTIVE_INVOICE_FILTER,
        OR: [
          { createdAt: { gt: inv.createdAt } },
          { createdAt: inv.createdAt, id: { gt: inv.id } },
        ],
      },
      select: { type: true, isPreOrder: true, paymentMethod: true, totalAmountTl: true },
    }),
    prisma.transaction.findMany({
      where: { customerId: inv.customerId, createdAt: { gt: inv.createdAt } },
      select: { type: true, amount: true, receiptNo: true, description: true },
    }),
  ]);

  let sonra = musteri?.balance ?? 0;
  for (const f of sonrakiFisler) sonra -= etki(f);
  for (const o of sonrakiOdemeler) {
    // Fisin kendi kasa hareketi cariye dokunmaz (ekstredeki ayni olcut)
    if (!o.receiptNo && /^\d{12}\b/.test(o.description)) continue;
    sonra -= o.type === 'CIKIS' ? o.amount : -o.amount;
  }
  return {
    balanceBefore: roundMoney(sonra - etki(inv)),
    balanceAfter: roundMoney(sonra),
  };
}

/**
 * Tahsilat / odeme fisinin basildigi "Önceki bakiye / Güncel bakiye"
 * (v1.24.1). Odeme listesinden yeniden basilan fis BUGUNUN bakiyesini
 * basiyordu (Orhan, 11 Aralik). fisBakiyesi ile ayni yontem: guncel
 * bakiyeden geriye gidilir, bu hareketten SONRAKI fis ve odemeler cikarilir.
 */
async function odemeBakiyesi(odeme: {
  id: number;
  customerId: number;
  type: string;
  amount: number;
  createdAt: Date;
}): Promise<{ balanceBefore: number; balanceAfter: number }> {
  const fisEtkisi = (f: { type: string; isPreOrder: boolean; paymentMethod: string; totalAmountTl: number }) =>
    f.isPreOrder || f.paymentMethod !== 'Cari'
      ? 0
      : f.type === 'SATIS'
        ? f.totalAmountTl
        : -f.totalAmountTl;
  // GIRIS: musteri odedi, borcu azalir; CIKIS: biz odedik, borcu artar
  const odemeEtkisi = (o: { type: string; amount: number }) =>
    o.type === 'CIKIS' ? o.amount : -o.amount;

  const [musteri, sonrakiFisler, sonrakiOdemeler] = await Promise.all([
    prisma.customer.findUnique({ where: { id: odeme.customerId }, select: { balance: true } }),
    prisma.invoice.findMany({
      where: {
        customerId: odeme.customerId,
        ...ACTIVE_INVOICE_FILTER,
        createdAt: { gt: odeme.createdAt },
      },
      select: { type: true, isPreOrder: true, paymentMethod: true, totalAmountTl: true },
    }),
    prisma.transaction.findMany({
      where: {
        customerId: odeme.customerId,
        id: { not: odeme.id },
        OR: [
          { createdAt: { gt: odeme.createdAt } },
          { createdAt: odeme.createdAt, id: { gt: odeme.id } },
        ],
      },
      select: { type: true, amount: true, receiptNo: true, description: true },
    }),
  ]);

  let sonra = musteri?.balance ?? 0;
  for (const f of sonrakiFisler) sonra -= fisEtkisi(f);
  for (const o of sonrakiOdemeler) {
    // Fisin kendi kasa hareketi cariye dokunmaz (ekstredeki ayni olcut)
    if (!o.receiptNo && /^\d{12}\b/.test(o.description)) continue;
    sonra -= odemeEtkisi(o);
  }
  return {
    balanceBefore: roundMoney(sonra - odemeEtkisi(odeme)),
    balanceAfter: roundMoney(sonra),
  };
}

async function getReturnedQtyMap(
  sourceItemIds: number[]
): Promise<Map<number, number>> {
  if (sourceItemIds.length === 0) return new Map();

  const grouped = await prisma.invoiceItem.groupBy({
    by: ['sourceInvoiceItemId'],
    where: {
      sourceInvoiceItemId: { in: sourceItemIds },
      invoice: ACTIVE_INVOICE_FILTER,
    },
    _sum: { quantity: true },
  });

  const map = new Map<number, number>();
  for (const row of grouped) {
    if (row.sourceInvoiceItemId != null) {
      map.set(row.sourceInvoiceItemId, row._sum.quantity ?? 0);
    }
  }
  return map;
}

async function enrichInvoiceItemsWithReturnable<
  T extends { id: number; quantity: number },
>(items: T[]) {
  const returnedMap = await getReturnedQtyMap(items.map((item) => item.id));
  return items.map((item) => {
    const returnedQty = returnedMap.get(item.id) ?? 0;
    const returnableQty = Math.max(0, item.quantity - returnedQty);
    return { ...item, returnedQty, returnableQty };
  });
}

function isWithinReturnWindow(soldAt: Date): boolean {
  const cutoff = new Date();
  cutoff.setMonth(cutoff.getMonth() - 6);
  return soldAt >= cutoff;
}

type ReturnableItemLookup =
  | { status: 'ok'; invoiceId: number; invoiceNo: string; soldAt: string; exchangeRate: number; sourceInvoiceItemId: number; unitPrice: number; returnableQty: number; product: { id: number; sku: string; barcode: string | null; name: string } }
  | { status: 'never_purchased' }
  | { status: 'too_old'; lastPurchaseDate: string }
  | { status: 'fully_returned'; lastPurchaseDate: string };

async function findReturnableInvoiceItem(
  customerId: number,
  productId: number
): Promise<ReturnableItemLookup> {
  // Teslim edilmemis on siparis iade edilemez: mal daha cikmadi
  const items = await prisma.invoiceItem.findMany({
    where: {
      productId,
      invoice: { customerId, type: 'SATIS', ...SATIS_RAKAMI_FILTER },
    },
    orderBy: { invoice: { createdAt: 'desc' } },
    include: {
      invoice: {
        select: {
          id: true,
          invoiceNo: true,
          createdAt: true,
          exchangeRate: true,
        },
      },
      product: {
        // marka/model — iade ekranı fiş adını bunlara göre sadeleştirir
        select: {
          id: true,
          sku: true,
          barcode: true,
          name: true,
          brand: true,
          model: true,
        },
      },
    },
  });

  if (items.length === 0) {
    return { status: 'never_purchased' };
  }

  const returnedMap = await getReturnedQtyMap(items.map((item) => item.id));
  const mostRecent = items[0];
  const mostRecentDate = mostRecent.invoice.createdAt;

  for (const item of items) {
    if (!isWithinReturnWindow(item.invoice.createdAt)) continue;

    const returnedQty = returnedMap.get(item.id) ?? 0;
    const returnableQty = Math.max(0, item.quantity - returnedQty);
    const rate =
      toFloat(item.invoice.exchangeRate) > 0
        ? toFloat(item.invoice.exchangeRate)
        : 1;
    return {
      status: 'ok',
      invoiceId: item.invoice.id,
      invoiceNo: item.invoice.invoiceNo,
      soldAt: item.invoice.createdAt.toISOString(),
      exchangeRate: rate,
      sourceInvoiceItemId: item.id,
      // ISKONTO DUSULMUS fiyat: 100 $'lik mali %10 iskontoyla alan 90 $ borclanir,
      // iadede de 90 $ dusulur. Liste fiyati onerilince bakiye eksiye iniyordu.
      unitPrice: roundMoney(
        toFloat(item.unitPrice) * (1 - toFloat(item.discountPercent) / 100)
      ),
      returnableQty,
      product: item.product,
    };
  }

  if (!isWithinReturnWindow(mostRecentDate)) {
    return {
      status: 'too_old',
      lastPurchaseDate: mostRecentDate.toISOString(),
    };
  }

  return {
    status: 'fully_returned',
    lastPurchaseDate: mostRecentDate.toISOString(),
  };
}

async function getRecentSoldProducts(
  limit: number,
  customerId: number | null,
  rate: number
) {
  const items = await prisma.invoiceItem.findMany({
    where: {
      invoice: {
        type: 'SATIS',
        ...ACTIVE_INVOICE_FILTER,
        ...(customerId ? { customerId } : {}),
      },
    },
    orderBy: { invoice: { createdAt: 'desc' } },
    take: limit * 5,
    select: {
      productId: true,
      unitPrice: true,
      product: {
        select: {
          id: true,
          sku: true,
          barcode: true,
          name: true,
          costPrice: true,
          priceTl: true,
          priceUsd: true,
        },
      },
    },
  });

  const seen = new Set<number>();
  const results: Array<{
    id: number;
    sku: string;
    barcode: string | null;
    name: string;
    costPrice: number;
    costUsd: number;
    priceTl: number;
    priceUsd: number;
    lastSoldPrice: number;
    lastSoldPriceUsd: number;
    stocks: [];
    merkezDepoQuantity: number;
  }> = [];

  const sonSatilanMaliyetleri = await fifoMaliyetHaritasi([
    ...new Set(items.map((item) => item.productId)),
  ]);
  for (const item of items) {
    if (seen.has(item.productId)) continue;
    seen.add(item.productId);

    const product = item.product;
    const lastSoldPrice = toFloat(item.unitPrice);
    const priceUsd = toFloat(product.priceUsd);
    const lastSoldPriceUsd =
      lastSoldPrice > priceUsd * 4 ? lastSoldPrice / rate : lastSoldPrice;

    results.push({
      id: product.id,
      sku: product.sku,
      barcode: product.barcode,
      name: product.name,
      costPrice: toFloat(product.costPrice),
      // Maliyet zaten dolar; eskiden bir de kura bolunuyordu (v1.24.1)
      costUsd: sonSatilanMaliyetleri.get(product.id) ?? toFloat(product.costPrice),
      priceTl: toFloat(product.priceTl),
      priceUsd,
      lastSoldPrice,
      lastSoldPriceUsd,
      stocks: [],
      merkezDepoQuantity: 0,
    });

    if (results.length >= limit) break;
  }

  return results;
}

function toPartyPriceUsd(
  partyPriceTl: number | null,
  priceUsd: number,
  rate: number
): number | null {
  if (partyPriceTl == null) return null;
  return partyPriceTl > priceUsd * 4 ? partyPriceTl / rate : partyPriceTl;
}

async function getLastPartyPriceMap(
  productIds: number[],
  customerId: number,
  invoiceType: 'SATIS' | 'ALIS'
): Promise<Map<number, number>> {
  if (productIds.length === 0) return new Map();

  const items = await prisma.invoiceItem.findMany({
    where: {
      productId: { in: productIds },
      invoice: { customerId, type: invoiceType, ...ACTIVE_INVOICE_FILTER },
    },
    orderBy: { invoice: { createdAt: 'desc' } },
    select: { productId: true, unitPrice: true },
  });

  const map = new Map<number, number>();
  for (const item of items) {
    if (!map.has(item.productId)) {
      map.set(item.productId, toFloat(item.unitPrice));
    }
  }
  return map;
}

const PRODUCT_SEARCH_SELECT = {
  id: true,
  sku: true,
  barcode: true,
  name: true,
  // İstemci yerel filtresi sunucuyla aynı alanlarda eşleşsin diye döner
  brand: true,
  model: true,
  color: true,
  appearance: true,
  quality: true,
  costPrice: true,
  priceTl: true,
  priceUsd: true,
  // Satis 2 (perakende) — satis ekraninda fiyat kademesi secilebilsin diye doner
  priceUsd2: true,
  // Fis siralamasi icin (EKR -> BAT -> digerleri): ekran kategori adindan
  // oneki turetir, sunucudaki f2KategoriSirasi ile ayni kural
  category: { select: { name: true } },
  stocks: {
    where: { branch: { name: DEPOT_NAMES.MERKEZ } },
    select: {
      quantity: true,
      branch: { select: { id: true, name: true } },
    },
  },
} as const;

type ProductSearchRow = {
  id: number;
  sku: string;
  barcode: string | null;
  name: string;
  brand: string | null;
  model: string | null;
  color: string | null;
  appearance: string | null;
  quality: string | null;
  costPrice: number;
  priceTl: number;
  priceUsd: number;
  priceUsd2: number;
  category: { name: string } | null;
  stocks: Array<{
    quantity: unknown;
    branch: { id: number; name: string };
  }>;
};

/**
 * F8 "Maliyet" sutunu icin urun basina GERCEK maliyet (v1.24.1).
 *
 * Eskiden yeni fiste urun kartindaki elle girilmis rakam gorunuyordu; alis
 * yapilinca o rakam degismedigi icin F8 yanlis maliyet gosteriyordu (Orhan,
 * 11 Aralik). Artik satisin TUKETECEGI maliyet doner:
 *   1. Merkez depoda FIFO sirasindaki ilk acik katman (satis bunu tuketir)
 *   2. Acik katman yoksa (stoksuz satis) en son katmanin maliyeti
 *   3. Hic katman yoksa haritada yer almaz; cagiran kart maliyetine duser
 * Birden fazla adet satilirsa sonraki katmanlar farkli olabilir; burada
 * ilk adedin maliyeti gosterilir, fis kaydedilince gercek ortalama yazilir.
 */
async function fifoMaliyetHaritasi(productIds: number[]): Promise<Map<number, number>> {
  const sonuc = new Map<number, number>();
  if (productIds.length === 0) return sonuc;
  const lotlar = await prisma.stockLot.findMany({
    where: {
      productId: { in: productIds },
      branch: { name: DEPOT_NAMES.MERKEZ },
      unitCost: { gt: 0 },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: { productId: true, quantity: true, unitCost: true },
  });
  const sonKatman = new Map<number, number>();
  for (const lot of lotlar) {
    sonKatman.set(lot.productId, lot.unitCost);
    if (lot.quantity > 0 && !sonuc.has(lot.productId)) {
      sonuc.set(lot.productId, lot.unitCost);
    }
  }
  for (const [productId, maliyet] of sonKatman) {
    if (!sonuc.has(productId)) sonuc.set(productId, maliyet);
  }
  return sonuc;
}

function mapProductSearchExtras(
  product: ProductSearchRow,
  lastPartyPriceTl: number | null,
  rate: number,
  /** fifoMaliyetHaritasi'ndan; yoksa kart maliyeti */
  fifoMaliyet?: number
) {
  const costUsd = fifoMaliyet ?? toFloat(product.costPrice);
  const priceUsd =
    toFloat(product.priceUsd) > 0 ? toFloat(product.priceUsd) : toFloat(product.priceTl);
  const lastPartyPriceUsd = toPartyPriceUsd(lastPartyPriceTl, priceUsd, rate);
  const lastSoldPrice =
    lastPartyPriceTl != null && lastPartyPriceUsd != null ? lastPartyPriceTl : null;
  const lastSoldPriceUsd = lastPartyPriceUsd;

  const stocks = product.stocks.map((stock) => ({
    branchId: stock.branch.id,
    branchName: stock.branch.name,
    quantity: toFloat(stock.quantity),
  }));

  return {
    id: product.id,
    sku: product.sku,
    barcode: product.barcode,
    name: product.name,
    brand: product.brand,
    model: product.model,
    color: product.color,
    appearance: product.appearance,
    quality: product.quality,
    costPrice: toFloat(product.costPrice),
    costUsd,
    priceTl: priceUsd,
    priceUsd,
    // Satış 2 (perakende). Tanımlı değilse Satış 1 ile aynı kabul edilir.
    priceUsd2:
      toFloat(product.priceUsd2) > 0 ? toFloat(product.priceUsd2) : priceUsd,
    lastPartyPriceTl,
    lastPartyPriceUsd,
    lastSoldPrice,
    lastSoldPriceUsd,
    stocks,
    merkezDepoQuantity: stocks[0]?.quantity ?? 0,
    category: product.category ? { name: product.category.name } : null,
  };
}

type ProductRankRow = {
  id: number;
  name: string;
  sku: string;
  barcode: string | null;
  brand: string | null;
  model: string | null;
  color: string | null;
  appearance: string | null;
  quality: string | null;
  category: { name: string } | null;
};

const PRODUCT_RANK_SELECT = {
  id: true,
  name: true,
  sku: true,
  barcode: true,
  brand: true,
  model: true,
  color: true,
  appearance: true,
  quality: true,
  category: { select: { name: true } },
} as const;

/**
 * F2 listesinde kategori sirasi — musteri istegi (15 Eylul 2026):
 * "Ekran hep en ustte, sonra batarya, sonra diger kategoriler; her kategori
 * kendi icinde alfabetik." Onek kategori adindan turetilir (sku.ts ile
 * ayni kural), boylece "EKRAN & LCD" de "Ekranlar" da EKR'ye duser.
 * Listede olmayan kategoriler alfabetik, kategorisiz urun en sonda.
 */
const F2_KATEGORI_ONCELIGI = ['EKR', 'BAT'];

function f2KategoriSirasi(row: ProductRankRow): string {
  const ad = row.category?.name?.trim();
  if (!ad) return '~~~'; // kategorisiz: her harften sonra
  const onek = categoryPrefix(ad);
  const oncelik = F2_KATEGORI_ONCELIGI.indexOf(onek);
  // "0EKR", "1BAT" sabit siradakiler; digerleri "9" + ad ile alfabetik
  return oncelik >= 0 ? `${oncelik}${onek}` : `9${foldSearchText(ad)}`;
}

/** Kelime sınırında eşleşme — "8" ifadesi "18" içinde sayılmaz */
function hasWordBoundary(haystack: string, needle: string): boolean {
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    const before = at === 0 ? '' : haystack[at - 1];
    const afterIdx = at + needle.length;
    const after = afterIdx >= haystack.length ? '' : haystack[afterIdx];
    const isEdge = (ch: string) => ch === '' || !/[a-z0-9]/.test(ch);
    if (isEdge(before) && isEdge(after)) return true;
    from = at + 1;
  }
}

/**
 * Kelime BAŞINDA eşleşme — kullanıcı kelimeyi kısaltarak yazar ("kap" → "KAPAK").
 * `hasWordBoundary` bunu kaçırır (sonrası harf), `includes` ise fazla cömerttir
 * ("8" → "N980" ortasında). Aradaki doğru kademe budur.
 */
function hasWordPrefix(haystack: string, needle: string): boolean {
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    const before = at === 0 ? '' : haystack[at - 1];
    if (before === '' || !/[a-z0-9]/.test(before)) return true;
    from = at + 1;
  }
}

/**
 * Relevans puanı. Önceki sürümde sıralama yalnızca `name asc` idi; bu yüzden
 * "Note 8" aramasında alfabetik olarak önce gelen "NOTE 10..." kayıtları
 * listenin başına, gerçek "NOTE 8" kayıtları 50. sıralara düşüyordu.
 */
function scoreProductMatch(
  row: ProductRankRow,
  phrase: string,
  words: string[]
): number {
  const name = foldSearchText(row.name);
  const sku = foldSearchText(row.sku);
  const barcode = foldSearchText(row.barcode);

  if (sku === phrase || barcode === phrase) return 1000;
  if (name === phrase) return 950;
  if (sku.startsWith(phrase) || barcode.startsWith(phrase)) return 900;

  if (name.startsWith(phrase)) return 850;
  if (hasWordBoundary(name, phrase)) return 800;
  if (name.includes(phrase)) return 750;

  if (words.every((word) => hasWordBoundary(name, word))) return 700;
  // "note 8 kap" → "NOTE 8 ARKA KAPAK": her parça bir kelimenin başında
  if (words.every((word) => hasWordPrefix(name, word))) return 680;

  if (sku.includes(phrase) || barcode.includes(phrase)) return 600;

  /*
   * Tüm parçalar adın içinde geçiyor ama en az biri kelime ORTASINDA.
   * "note 8 kap" aramasında "SAMSUNG N980 NOTE 20 ARKA KAPAK" buraya düşer
   * ("8" yalnızca "N980" içinde geçiyor); gerçek NOTE 8 kayıtlarının önüne
   * geçmemesi için kelime başı isabet sayısı kadar küçük bir prim alır.
   */
  if (words.every((word) => name.includes(word))) {
    const prefixHits = words.filter((word) => hasWordPrefix(name, word)).length;
    return 450 + prefixHits;
  }

  const attrs = foldSearchText(
    [row.brand, row.model, row.color, row.appearance, row.quality]
      .filter(Boolean)
      .join(' ')
  );
  const nameAndAttrs = `${name} ${attrs}`;
  if (words.every((word) => nameAndAttrs.includes(word))) return 400;

  // Yalnızca stok kodu / barkod / açıklama üzerinden dolaylı eşleşme
  return 100;
}

/**
 * Aynı relevans kademesindeki sıralama anahtarı — marka alfabetik.
 * Marka alanı boş ürünlerde ürün adının ilk kelimesi marka yerine geçer
 * (adlar "INFINIX ...", "SAMSUNG ..." biçiminde markayla başlıyor).
 */

function rankProductCandidates(
  rows: ProductRankRow[],
  search: string
): ProductRankRow[] {
  const phrase = foldSearchText(search);
  const words = phrase.split(/\s+/).filter(Boolean);

  /*
   * Siralama (15 Eylul 2026, musteri istegi):
   *   1. kategori — ekran, batarya, digerleri alfabetik, kategorisiz sonda
   *   2. isabet kademesi — adin/kodun icinde gecen (>= 600) once, yalnizca
   *      kelime ortasinda / nitelikte / aciklamada gecen (< 600) sonra.
   *      Ince puan farki artik siralamaya girmez: "Note 8" aramasinda N980
   *      yine altta kalir ama ayni kademedekiler alfabetik dizilir.
   *   3. ad — DOGAL sira: IPH-8 < IPH-11 < IPH-12 (duz alfabetik 11'i 8'in
   *      onune koyuyordu)
   *   4. id — kararli sayfalama
   */
  return rows
    .map((row) => ({
      row,
      kademe: scoreProductMatch(row, phrase, words) >= 600 ? 0 : 1,
      kategori: f2KategoriSirasi(row),
    }))
    .sort((a, b) => {
      if (a.kategori !== b.kategori) return a.kategori < b.kategori ? -1 : 1;
      if (a.kademe !== b.kademe) return a.kademe - b.kademe;
      const byName = a.row.name.localeCompare(b.row.name, 'tr', { numeric: true });
      return byName !== 0 ? byName : a.row.id - b.row.id;
    })
    .map((entry) => entry.row);
}

/** Relevans sıralaması için belleğe alınacak azami aday satır sayısı */
const RANK_CANDIDATE_CAP = 5000;

async function searchProductsForF2(options: {
  search?: string;
  page: number;
  limit: number;
  customerId: number | null;
  context: 'sales' | 'purchase' | 'return';
  rate: number;
  prioritizeProductId?: number | null;
}) {
  const { search, page, limit, customerId, context, rate, prioritizeProductId } = options;
  const trimmedSearch = search?.trim() ?? '';
  const where: Prisma.ProductWhereInput = trimmedSearch
    ? { AND: [buildProductSearchWhere(trimmedSearch), AKTIF_URUN_FILTRESI] }
    : { ...AKTIF_URUN_FILTRESI };
  const invoiceType = context === 'purchase' ? 'ALIS' : 'SATIS';

  /*
   * ARAMALI DURUM — relevansa göre sırala.
   * Veritabanı tarafında `name asc` sıralaması "Note 8" aramasında "NOTE 10..."
   * kayıtlarını başa taşıyordu. Adaylar hafif alanlarla çekilir, bellekte
   * puanlanır, yalnızca ilgili sayfanın tam verisi ikinci sorguda alınır.
   */
  if (trimmedSearch) {
    const candidates = await prisma.product.findMany({
      where,
      select: PRODUCT_RANK_SELECT,
      orderBy: { id: 'asc' },
      take: RANK_CANDIDATE_CAP + 1,
    });

    const truncated = candidates.length > RANK_CANDIDATE_CAP;
    const pool = truncated ? candidates.slice(0, RANK_CANDIDATE_CAP) : candidates;
    const totalCount = truncated
      ? await prisma.product.count({ where })
      : pool.length;

    const ranked = rankProductCandidates(pool, trimmedSearch);
    const pageRows = ranked.slice((page - 1) * limit, (page - 1) * limit + limit);
    const pageIds = pageRows.map((row) => row.id);

    if (pageIds.length === 0) {
      return { data: [], totalCount, page, limit };
    }

    const full = await prisma.product.findMany({
      where: { id: { in: pageIds } },
      select: PRODUCT_SEARCH_SELECT,
    });
    const byId = new Map(full.map((product) => [product.id, product]));
    // Sıra relevans dizisinden gelir; `in` sorgusunun döndürdüğü sıra önemsizdir
    const orderedProducts = pageIds.flatMap((id) => {
      const product = byId.get(id);
      return product ? [product] : [];
    });

    const searchPartyPriceMap =
      customerId && !Number.isNaN(customerId)
        ? await getLastPartyPriceMap(pageIds, customerId, invoiceType)
        : new Map<number, number>();

    const aramaMaliyetleri = await fifoMaliyetHaritasi(pageIds);
    return {
      data: orderedProducts.map((product) =>
        mapProductSearchExtras(
          product,
          searchPartyPriceMap.get(product.id) ?? null,
          rate,
          aramaMaliyetleri.get(product.id)
        )
      ),
      totalCount,
      page,
      limit,
    };
  }

  /**
   * Sabitlenen ürün yalnızca 1. sayfada, listenin başında yer alır ve orada bir
   * satır tüketir. Sonraki sayfaların bu kaymayı telafi etmesi gerekir; aksi
   * halde her sayfa geçişinde bir ürün atlanıyordu.
   */
  const hasPinnedSlot = Boolean(
    !trimmedSearch && prioritizeProductId && prioritizeProductId > 0
  );

  let pinnedProduct: ProductSearchRow | null = null;
  if (page === 1 && hasPinnedSlot) {
    pinnedProduct = await prisma.product.findUnique({
      where: { id: prioritizeProductId! },
      select: PRODUCT_SEARCH_SELECT,
    });
  }

  const listWhere: Prisma.ProductWhereInput = hasPinnedSlot
    ? { AND: [where, { id: { not: prioritizeProductId! } }] }
    : where;

  const listTake = pinnedProduct ? Math.max(0, limit - 1) : limit;
  const skip = hasPinnedSlot
    ? Math.max(0, (page - 1) * limit - 1)
    : (page - 1) * limit;

  const [products, totalCount] = await Promise.all([
    prisma.product.findMany({
      where: listWhere,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: listTake,
      skip,
      select: PRODUCT_SEARCH_SELECT,
    }),
    prisma.product.count({ where }),
  ]);

  const allProducts = pinnedProduct ? [pinnedProduct, ...products] : products;

  const partyPriceMap =
    customerId && !Number.isNaN(customerId)
      ? await getLastPartyPriceMap(
          allProducts.map((product) => product.id),
          customerId,
          invoiceType
        )
      : new Map<number, number>();

  const listeMaliyetleri = await fifoMaliyetHaritasi(allProducts.map((product) => product.id));
  const data = allProducts.map((product) =>
    mapProductSearchExtras(
      product,
      partyPriceMap.get(product.id) ?? null,
      rate,
      listeMaliyetleri.get(product.id)
    )
  );

  return { data, totalCount, page, limit };
}

function normalizeSearchTerm(search: string): string {
  return search.trim().toLocaleLowerCase('tr-TR');
}

/** Aranabilir ürün kolonları — yerel (istemci) filtre ile aynı küme */
const PRODUCT_SEARCH_FIELDS = [
  'name',
  'sku',
  'barcode',
  'brand',
  'model',
  'color',
  'appearance',
  'quality',
  'description',
] as const;

/**
 * Çok kelimeli aramada KISA parçaların (ör. "8") stok kodu / barkod / açıklama
 * içindeki rakamlara denk gelip alakasız ürün getirmesini engeller.
 * "Note 8" araması, stok kodu 3015385 olan "NOTE 10" ürününü getiriyordu.
 */
const SHORT_TOKEN_FIELDS = ['name', 'brand', 'model'] as const;
const SHORT_TOKEN_MAX_LEN = 2;

/** Tek kelime için kolonlar arası OR — tr-TR küçük/büyük varyantları denenir */
function buildProductWordFilter(
  word: string,
  scope: readonly string[] = PRODUCT_SEARCH_FIELDS
): Prisma.ProductWhereInput {
  // MySQL Prisma sağlayıcısı mode: 'insensitive' desteklemez.
  // utf8mb4 collation + tr-TR normalize edilmiş terim ile çok yönlü arama yapılır.
  const terms = [
    ...new Set([
      word,
      word.toLocaleLowerCase('tr-TR'),
      word.toLocaleUpperCase('tr-TR'),
    ]),
  ];

  return {
    OR: terms.flatMap((term) =>
      scope.map(
        (field) => ({ [field]: { contains: term } }) as Prisma.ProductWhereInput
      )
    ),
  };
}

/**
 * Çok kelimeli arama: kelimeler AND'lenir, her kelime kolonlar arasında OR'lanır.
 * "samsung 128" → adı "Samsung" + modeli "128GB" olan ürünü de bulur.
 * Tek parça `contains` kullanılan eski sürümde bu tür kayıtlar hiç listelenmiyordu.
 */
const MAX_SEARCH_WORDS = 5;

/**
 * Stok listesi filtrelerini tek yerden kurar.
 *
 * Hem ekrandaki liste (`GET /api/products`) hem de Excel çıktısı
 * (`GET /api/products/export/excel`) bu fonksiyonu kullanır. Amaç: kullanıcı
 * ekranda ne filtrelediyse Excel'de birebir onu indirsin. İki yerde ayrı ayrı
 * yazılsaydı zamanla ayrışır ve "ekranda 40 ürün var ama Excel'de 5000 satır
 * indi" durumu oluşurdu.
 *
 * Serbest metin araması ile kolon filtreleri birlikte (AND) çalışır. Filtre
 * değerleri açılır listeden geldiği için tam eşleşme aranır; MySQL varsayılan
 * collation'ı büyük/küçük harfe duyarsızdır.
 */
function buildProductListWhere(query: {
  search?: string;
  categoryId?: string | number;
  brand?: string;
  model?: string;
  color?: string;
  appearance?: string;
  /** 'MERKEZ' | 'CIN_IADE' — yalnizca o depoda STOGU OLANLAR */
  depot?: string;
}): Prisma.ProductWhereInput {
  const filters: Prisma.ProductWhereInput[] = [];

  if (query.search?.trim()) filters.push(buildProductSearchWhere(query.search));

  const categoryIdNum = Number(query.categoryId);
  if (Number.isFinite(categoryIdNum) && categoryIdNum > 0) {
    filters.push({ categoryId: categoryIdNum });
  }
  if (query.brand?.trim()) filters.push({ brand: query.brand.trim() });
  if (query.model?.trim()) filters.push({ model: query.model.trim() });
  if (query.color?.trim()) filters.push({ color: query.color.trim() });
  if (query.appearance?.trim()) {
    filters.push({ appearance: query.appearance.trim() });
  }

  /*
   * Depo suzgeci: secilen depoda GERCEKTEN stogu olan urunler.
   *
   * "Cin Iade Deposu" secildiginde Cin'e gonderilecek mallarin tamami tek
   * listede cikar — eskiden bunu gormek icin urun urun bakmak
   * gerekiyordu. quantity > 0 sarti onemli: sifir kayitlar listeyi
   * doldurmasin.
   */
  const depotKey = query.depot?.trim().toUpperCase();
  if (depotKey === 'MERKEZ' || depotKey === 'CIN_IADE') {
    filters.push({
      stocks: {
        some: {
          quantity: { gt: 0 },
          branch: { name: { in: DEPOT_LOOKUP[depotKey] } },
        },
      },
    });
  }

  // Cop kutusundakiler hicbir listede gorunmez
  filters.push(AKTIF_URUN_FILTRESI);

  return { AND: filters };
}

function buildProductSearchWhere(search: string): Prisma.ProductWhereInput {
  const trimmed = search.trim();
  if (!trimmed) return {};

  const words = trimmed.split(/\s+/).filter(Boolean).slice(0, MAX_SEARCH_WORDS);
  if (words.length === 0) return {};
  // Tek kelimede tam kapsam korunur — 2 haneli stok kodu araması da çalışsın
  if (words.length === 1) return buildProductWordFilter(words[0]);

  // Kelimeler AND — ayrıca tam ifadeyi tek parça arayan OR dalı korunur
  return {
    OR: [
      {
        AND: words.map((word) =>
          buildProductWordFilter(
            word,
            word.length <= SHORT_TOKEN_MAX_LEN
              ? SHORT_TOKEN_FIELDS
              : PRODUCT_SEARCH_FIELDS
          )
        ),
      },
      buildProductWordFilter(trimmed),
    ],
  };
}

function toFloat(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Fatura tutarı — öncelik USD; eski kayıtlar için TL/kur dönüşümü */
function invoiceUsdAmount(invoice: {
  totalAmountUsd?: number | null;
  totalAmountTl?: number | null;
  exchangeRate?: number | null;
}): number {
  const usd = toFloat(invoice.totalAmountUsd);
  if (usd > 0) return roundMoney(usd);
  const tl = toFloat(invoice.totalAmountTl);
  const rate = toFloat(invoice.exchangeRate) > 0 ? toFloat(invoice.exchangeRate) : 1;
  return roundMoney(tl / rate);
}

const DEFAULT_LIST_TAKE = 50;
const MAX_LIST_TAKE = 500;

function parseListPageQuery(query: {
  page?: string;
  limit?: string;
  take?: string;
  skip?: string;
}) {
  const limitRaw = Number(query.limit ?? query.take);
  const limit =
    Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(Math.floor(limitRaw), MAX_LIST_TAKE)
      : DEFAULT_LIST_TAKE;

  let page = Number(query.page);
  if (!Number.isFinite(page) || page < 1) {
    const skipRaw = Number(query.skip);
    if (Number.isFinite(skipRaw) && skipRaw >= 0) {
      page = Math.floor(skipRaw / limit) + 1;
    } else {
      page = 1;
    }
  }

  page = Math.floor(page);
  const skip = (page - 1) * limit;

  return { limit, page, skip };
}

function buildListResponse<T>(
  data: T[],
  totalCount: number,
  limit: number,
  page: number
) {
  return {
    success: true,
    data,
    totalCount,
    limit,
    page,
    message: 'OK',
  };
}

function buildCustomerSearchWhere(search: string): Prisma.CustomerWhereInput {
  const trimmed = search.trim();
  if (!trimmed) return {};

  const normalized = normalizeSearchTerm(trimmed);
  const terms = [...new Set([trimmed, normalized])];

  return {
    OR: terms.flatMap((term) => [
      { name: { contains: term } },
      { code: { contains: term } },
    ]),
  };
}

const FALLBACK_USD = 46.39;
const FALLBACK_EUR = 53.628;
const TCMB_URL = 'https://www.tcmb.gov.tr/kurlar/today.xml';
const RATES_CACHE_MS = 15 * 60 * 1000;
const FALLBACK_CACHE_MS = 60 * 1000;

type CachedRates = {
  usd: number;
  eur: number;
  source: string;
  updatedAt: string;
  fetchedAt: number;
};

let ratesCache: CachedRates | null = null;

function parseTcmbForexSelling(xml: string, currencyCode: string): number | null {
  const blockMatch = xml.match(
    new RegExp(
      `<Currency[^>]*Kod="${currencyCode}"[\\s\\S]*?</Currency>`,
      'i'
    )
  );
  if (!blockMatch) return null;
  const sellingMatch = blockMatch[0].match(
    /<ForexSelling>([\d.,]+)<\/ForexSelling>/i
  );
  if (!sellingMatch) return null;
  const normalized = sellingMatch[1].includes(',')
    ? sellingMatch[1].replace(/\./g, '').replace(',', '.')
    : sellingMatch[1];
  const value = Number.parseFloat(normalized);
  return Number.isFinite(value) && value > 0 ? value : null;
}

async function fetchFrankfurterTryRates(): Promise<{ usd: number; eur: number } | null> {
  try {
    const [usdRes, eurRes] = await Promise.all([
      fetch('https://api.frankfurter.app/latest?from=USD&to=TRY', {
        signal: AbortSignal.timeout(10000),
      }),
      fetch('https://api.frankfurter.app/latest?from=EUR&to=TRY', {
        signal: AbortSignal.timeout(10000),
      }),
    ]);
    if (!usdRes.ok || !eurRes.ok) return null;
    const usdJson = (await usdRes.json()) as { rates?: { TRY?: number } };
    const eurJson = (await eurRes.json()) as { rates?: { TRY?: number } };
    const usd = usdJson.rates?.TRY;
    const eur = eurJson.rates?.TRY;
    if (!usd || !eur || usd <= 0 || eur <= 0) return null;
    return { usd, eur };
  } catch (err) {
    console.warn(
      '[exchange-rates] Frankfurter failed:',
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

async function fetchTcmbRates(): Promise<CachedRates> {
  const now = Date.now();
  if (ratesCache) {
    const age = now - ratesCache.fetchedAt;
    const ttl =
      ratesCache.source === 'varsayılan' ? FALLBACK_CACHE_MS : RATES_CACHE_MS;
    if (age < ttl) return ratesCache;
  }

  try {
    const response = await fetch(TCMB_URL, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; AkgunTeknik-ERP/1.5)',
        Accept: 'application/xml,text/xml,*/*',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`TCMB HTTP ${response.status}`);

    const xml = await response.text();
    const usd = parseTcmbForexSelling(xml, 'USD');
    const eur = parseTcmbForexSelling(xml, 'EUR');

    if (!usd || !eur) throw new Error('TCMB parse hatası');

    ratesCache = {
      usd,
      eur,
      source: 'TCMB',
      updatedAt: new Date().toISOString(),
      fetchedAt: now,
    };
    return ratesCache;
  } catch (tcmbErr) {
    console.warn(
      '[exchange-rates] TCMB failed:',
      tcmbErr instanceof Error ? tcmbErr.message : tcmbErr
    );

    const frank = await fetchFrankfurterTryRates();
    if (frank) {
      ratesCache = {
        usd: frank.usd,
        eur: frank.eur,
        source: 'ECB',
        updatedAt: new Date().toISOString(),
        fetchedAt: now,
      };
      return ratesCache;
    }

    ratesCache = {
      usd: FALLBACK_USD,
      eur: FALLBACK_EUR,
      source: 'varsayılan',
      updatedAt: new Date().toISOString(),
      fetchedAt: now,
    };
    return ratesCache;
  }
}

async function buildAnalyticsReport() {
  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const startOfYear = new Date(now.getFullYear(), 0, 1);

  const salesInvoices = await prisma.invoice.findMany({
    where: {
      type: 'SATIS',
      userId: { not: null },
      createdAt: { gte: startOfYear },
      ...SATIS_RAKAMI_FILTER,
    },
    select: {
      userId: true,
      totalAmountUsd: true,
      totalAmountTl: true,
      exchangeRate: true,
      createdAt: true,
      user: { select: { id: true, name: true } },
    },
  });

  type TurnoverEntry = {
    userId: number;
    userName: string;
    daily: number;
    monthly: number;
    yearly: number;
  };

  const turnoverMap = new Map<number, TurnoverEntry>();

  for (const invoice of salesInvoices) {
    if (!invoice.userId || !invoice.user) continue;

    const entry =
      turnoverMap.get(invoice.userId) ??
      ({
        userId: invoice.userId,
        userName: invoice.user.name,
        daily: 0,
        monthly: 0,
        yearly: 0,
      } satisfies TurnoverEntry);

    entry.yearly += invoiceUsdAmount(invoice);
    if (invoice.createdAt >= startOfMonth) entry.monthly += invoiceUsdAmount(invoice);
    if (invoice.createdAt >= startOfDay) entry.daily += invoiceUsdAmount(invoice);
    turnoverMap.set(invoice.userId, entry);
  }

  const staffTurnover = Array.from(turnoverMap.values()).sort((a, b) =>
    a.userName.localeCompare(b.userName, 'tr')
  );

  const sevenDaysAgo = new Date(startOfDay);
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);
  // Haftalik karsilastirma icin bir onceki 7 gun de cekilir
  const fourteenDaysAgo = new Date(startOfDay);
  fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 13);
  const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1);
  const thirtyDaysAgo = new Date(now);
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const [chartSales, chartPurchases, topProductRows, topCustomerInvoices, lowStockRows] =
    await Promise.all([
      prisma.invoice.findMany({
        where: { type: 'SATIS', createdAt: { gte: fourteenDaysAgo }, ...SATIS_RAKAMI_FILTER },
        select: { totalAmountUsd: true, totalAmountTl: true, exchangeRate: true, createdAt: true },
      }),
      prisma.invoice.findMany({
        where: { type: 'SATIS', createdAt: { gte: sixMonthsAgo }, ...SATIS_RAKAMI_FILTER },
        select: { totalAmountUsd: true, totalAmountTl: true, exchangeRate: true, createdAt: true },
      }),
      prisma.invoiceItem.findMany({
        where: {
          invoice: { type: 'SATIS', createdAt: { gte: thirtyDaysAgo }, ...SATIS_RAKAMI_FILTER },
        },
        select: {
          quantity: true,
          product: { select: { id: true, sku: true, name: true } },
        },
      }),
      prisma.invoice.findMany({
        where: {
          type: 'SATIS',
          createdAt: { gte: thirtyDaysAgo },
          ...SATIS_RAKAMI_FILTER,
        },
        select: {
          totalAmountUsd: true,
          totalAmountTl: true,
          exchangeRate: true,
          customer: { select: { id: true, code: true, name: true } },
        },
      }),
      prisma.branch
        .findFirst({ where: { name: 'MERKEZ_DEPO' }, select: { id: true } })
        .then(async (branch) => {
          if (!branch) return [];
          return prisma.productStock.findMany({
            where: { branchId: branch.id, quantity: { lte: 5 } },
            include: {
              product: { select: { id: true, sku: true, name: true } },
            },
            orderBy: { quantity: 'asc' },
            take: 15,
          });
        }),
    ]);

  /*
   * Gun anahtari YEREL saatle (TZ=Europe/Istanbul). Eskiden toISOString()
   * kullaniliyordu, o UTC verir: yerel 00:00 UTC'de bir onceki gun 21:00'e
   * duser, anahtar dizisi "dun"de bitiyordu ve bugunun satislari hicbir
   * kovaya girmiyordu — anasayfadaki "Bugun satis" aslinda DUNU gosteriyordu
   * (musteri bildirdi, 15 Eylul 2026). Gece 00:00-03:00 arasi satislar da
   * onceki gune yaziliyordu.
   */
  const yerelGunAnahtari = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

  const dailySalesMap = new Map<string, number>();
  for (let i = 0; i < 14; i += 1) {
    const d = new Date(fourteenDaysAgo);
    d.setDate(d.getDate() + i);
    dailySalesMap.set(yerelGunAnahtari(d), 0);
  }
  for (const inv of chartSales) {
    const key = yerelGunAnahtari(inv.createdAt);
    if (dailySalesMap.has(key)) {
      dailySalesMap.set(key, (dailySalesMap.get(key) ?? 0) + invoiceUsdAmount(inv));
    }
  }
  // Son 7 gun grafige, onceki 7 gun yalnizca haftalik karsilastirmaya
  const ondortGun = Array.from(dailySalesMap.values());
  const weeklySales = {
    thisWeek: ondortGun.slice(7).reduce((t, v) => t + v, 0),
    lastWeek: ondortGun.slice(0, 7).reduce((t, v) => t + v, 0),
  };
  for (const key of Array.from(dailySalesMap.keys()).slice(0, 7)) {
    dailySalesMap.delete(key);
  }
  const dailySales = Array.from(dailySalesMap.entries()).map(([date, total]) => ({
    date,
    label: new Date(`${date}T12:00:00`).toLocaleDateString('tr-TR', {
      weekday: 'short',
      day: 'numeric',
    }),
    total,
  }));

  const monthlySalesMap = new Map<string, number>();
  for (let i = 0; i < 6; i += 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - (5 - i), 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    monthlySalesMap.set(key, 0);
  }
  for (const inv of chartPurchases) {
    const key = `${inv.createdAt.getFullYear()}-${String(inv.createdAt.getMonth() + 1).padStart(2, '0')}`;
    if (monthlySalesMap.has(key)) {
      monthlySalesMap.set(
        key,
        (monthlySalesMap.get(key) ?? 0) + invoiceUsdAmount(inv)
      );
    }
  }
  const monthlySales = Array.from(monthlySalesMap.entries()).map(
    ([month, total]) => ({
      month,
      label: new Date(`${month}-01T12:00:00`).toLocaleDateString('tr-TR', {
        month: 'short',
        year: '2-digit',
      }),
      total,
    })
  );

  type ProductAgg = {
    productId: number;
    sku: string;
    name: string;
    quantity: number;
  };
  const productQtyMap = new Map<number, ProductAgg>();
  for (const row of topProductRows) {
    const existing = productQtyMap.get(row.product.id);
    if (existing) {
      existing.quantity += row.quantity;
    } else {
      productQtyMap.set(row.product.id, {
        productId: row.product.id,
        sku: row.product.sku,
        name: row.product.name,
        quantity: row.quantity,
      });
    }
  }
  const allProductsBySales = Array.from(productQtyMap.values()).sort(
    (a, b) => b.quantity - a.quantity
  );
  const topProducts = allProductsBySales.slice(0, 10).map((row) => ({
    name: row.name,
    quantity: row.quantity,
    sku: row.sku,
    productId: row.productId,
  }));
  const bottomProducts = [...allProductsBySales]
    .sort((a, b) => a.quantity - b.quantity)
    .slice(0, 10)
    .map((row) => ({
      name: row.name,
      quantity: row.quantity,
      sku: row.sku,
      productId: row.productId,
    }));

  type CustomerAgg = {
    customerId: number;
    code: string;
    name: string;
    amount: number;
    invoiceCount: number;
  };
  const customerSalesMap = new Map<number, CustomerAgg>();
  for (const inv of topCustomerInvoices) {
    const existing = customerSalesMap.get(inv.customer.id);
    const amount = invoiceUsdAmount(inv);
    if (existing) {
      existing.amount += amount;
      existing.invoiceCount += 1;
    } else {
      customerSalesMap.set(inv.customer.id, {
        customerId: inv.customer.id,
        code: inv.customer.code,
        name: inv.customer.name,
        amount,
        invoiceCount: 1,
      });
    }
  }
  const topCustomers = Array.from(customerSalesMap.values())
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 10);

  const lowStock = lowStockRows.map((row) => ({
    id: row.product.id,
    sku: row.product.sku,
    name: row.product.name,
    quantity: row.quantity,
  }));

  return {
    staffTurnover,
    charts: {
      dailySales,
      weeklySales,
      monthlySales,
      topProducts,
      bottomProducts,
      topCustomers,
      staffComparison: staffTurnover.map((s) => ({
        name: s.userName,
        monthly: s.monthly,
      })),
    },
    lowStock,
  };
}

app.register(cors, { origin: true });

app.get('/api/version', async () => ({
  success: true,
  data: {
    version: APP_VERSION,
    allowNegativeStock: true,
  },
  message: 'API version',
}));

// Kubernetes readiness/liveness probe'u burayı kullanır. İş verisine bakmaz —
// yalnızca veritabanı bağlantısını doğrular. Yeni açılan boş bir müşteride de
// başarılı döner, aksi halde pod hiç Ready olmaz.
app.get('/api/health', async (_request, reply) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return {
      success: true,
      data: { tenant: TENANT_ID, version: APP_VERSION, database: 'up' },
      message: 'OK',
    };
  } catch {
    return reply.status(503).send({
      success: false,
      data: { tenant: TENANT_ID, version: APP_VERSION, database: 'down' },
      message: 'Veritabanına ulaşılamıyor.',
    });
  }
});

// ── Tenant (müşteri) kimliği ───────────────────────────────────────────────
// SaaS modelinde her müşteri kendi namespace'inde çalışır; bu değerler
// Helm chart'ın oluşturduğu Secret/ConfigMap'ten env olarak gelir.
const TENANT_ID = process.env.TENANT_ID ?? 'local';
const TENANT_NAME = process.env.TENANT_NAME ?? 'TeknikERP';

// JWT secret müşteri başına farklı olmalı — aynı secret paylaşılırsa
// bir müşteride alınan token diğerinde de geçerli olur.
const JWT_SECRET = process.env.JWT_SECRET ?? '';

if (!JWT_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    console.error(
      `[${TENANT_ID}] HATA: JWT_SECRET tanımlı değil. ` +
        'Canlı ortamda müşteriye özel secret zorunludur (openssl rand -hex 32).'
    );
    process.exit(1);
  }
  console.warn('[dev] JWT_SECRET yok — geçici geliştirme secret\'i kullanılıyor.');
}

app.register(jwt, { secret: JWT_SECRET || 'teknikerp-dev-secret-degistirin' });
app.register(rateLimit, { global: false });

/**
 * Kimlik dogrulamasi GEREKTIRMEYEN uclar.
 *
 * Bu listenin disindaki her /api ucu gecerli bir jeton ister. Liste
 * bilerek kisa: her yeni acik uc, disaridan okunabilen bir veri demek.
 *
 *   /api/health   Kubernetes canlilik/hazirlik yoklamasi buraya gider.
 *                 Kilitlenirse pod'lar saglıksiz sayilir ve surekli
 *                 yeniden baslar — yani KESINTI olur.
 *   /api/version  Dagitim betigi (k8s/deploy-production.sh) surumun
 *                 gectigini bununla dogruluyor. Yalnizca surum metni
 *                 doner, veri sizdirmaz.
 *   /api/auth/*   Giris ucu ile oturum kontrolu; ikisi de kendi
 *                 yanitini kendi uretir.
 *
 *   /api/public/fiyat-listesi
 *                 Musterinin kendi musterilerine gonderdigi fiyat
 *                 listesi sitesini besler. BILEREK aciktir: linki
 *                 alan herkes gorebilmeli (karar: 8 Eylul 2026).
 *                 Ucun sorgusu yalnizca marka, kategori, model,
 *                 kalite, gorunum, renk, stok kodu ve iki satis
 *                 fiyatini secer. Maliyet (costPrice), RMB fiyati,
 *                 stok adedi, musteri ve fatura verisi sorgunun
 *                 icinde HIC YOKTUR — sizdiracak alan birakilmadi.
 */
const KIMLIKSIZ_UCLAR = new Set([
  'GET /api/health',
  'GET /api/version',
  'POST /api/auth/login',
  'GET /api/auth/me',
  'GET /api/public/fiyat-listesi',
]);

/**
 * TUM /api uclarini jetonla korur.
 *
 * Neden gerekti: 7 Eylul 2026'da fark edildi ki 62 ucun HICBIRINDE
 * kimlik kontrolu yoktu. Giris ekrani yalnizca ARAYUZU kilitliyordu;
 * tarayici /api'ye ayni adresten gittigi icin nginx istekleri dogrudan
 * backend'e iletiyordu. Yani adresi bilen herkes
 * https://<musteri>/api/customers ile 181 musterinin adini, adresini,
 * telefonunu ve vergi numarasini indirebiliyordu. Fatura ve stok uclari
 * da ayni sekilde aciktı.
 *
 * Kanca kok seviyesindedir; hangi sirayla tanimlandigina bakmaksizin
 * butun uclara uygulanir. Yeni bir uc eklendiginde ek bir is gerekmez —
 * varsayilan KAPALI'dir.
 */
app.addHook('onRequest', async (request, reply) => {
  // Yalnizca API korunur; baska yol backend tarafindan sunulmuyor
  const yol = request.url.split('?')[0];
  if (!yol.startsWith('/api/')) return;

  // Tarayicinin CORS on istegi jeton tasimaz
  if (request.method === 'OPTIONS') return;

  if (KIMLIKSIZ_UCLAR.has(`${request.method} ${yol}`)) return;

  let payload: AuthUserPayload;
  try {
    payload = await request.jwtVerify<AuthUserPayload>();
  } catch {
    return reply.status(401).send({
      success: false,
      message: 'Oturum gerekli. Lütfen tekrar giriş yapın.',
      errors: null,
    });
  }

  /*
   * Pasife alınan personelin jetonu 7 gün geçerli kalıyordu. Her istekte
   * DB'den isActive okunur; secret admin (sub sayı değil) atlanır.
   */
  const personelId = Number(payload.sub);
  if (Number.isFinite(personelId) && personelId > 0) {
    const personel = await prisma.user.findUnique({
      where: { id: personelId },
      select: { isActive: true, role: true, name: true },
    });
    if (!personel || personel.isActive === false) {
      return reply.status(401).send({
        success: false,
        message: 'Oturum sona erdi. Kullanıcı pasife alınmış olabilir.',
        errors: null,
      });
    }
    payload = {
      sub: String(personelId),
      name: personel.name,
      role: rolCoz(personel.role),
    };
  }

  /*
   * ROL KONTROLU — tek zorlama noktasi.
   *
   * Ekranda dugmeyi gizlemek koruma DEGILDIR: 7 Eylul 2026'da 62 ucun
   * hicbirinde kimlik kontrolu olmadigi, adresi bilen herkesin
   * /api/customers'i indirebildigi boyle ortaya cikti. Yetki de ayni
   * yerde, istek govdeye girmeden kesilir.
   *
   * Tabloda karsiligi olmayan yol yalnizca yoneticiye acik: yeni bir uc
   * eklenip yetki tablosuna yazilmazsa sessizce herkese acilmaz.
   */
  const rol = rolCoz(payload.role);
  request.kimlik = { ...payload, rol };
  const gereken = yolYetkisi(request.method, yol);

  if (!gereken) {
    if (rol !== 'admin') {
      app.log.warn(
        `[yetki] tabloda olmayan yol, yonetici disina kapali: ${request.method} ${yol} (rol=${rol})`
      );
      return reply.status(403).send({
        success: false,
        message: 'Bu işlem için yetkiniz yok.',
        errors: null,
      });
    }
    return;
  }

  if (!yetkiliMi(rol, gereken.alan, gereken.yetki)) {
    return reply.status(403).send({
      success: false,
      message: `Bu işlem için yetkiniz yok (${gereken.alan} / ${gereken.yetki}).`,
      errors: null,
    });
  }
});

/**
 * Maliyet alanını yanıt gövdesinden siler. Satış personeli ürün listesi
 * ve fiş detayında costPrice / unitCost görüyordu (denetim I / I2).
 */
function maliyetAlanlariniSil(deger: unknown): unknown {
  if (Array.isArray(deger)) return deger.map(maliyetAlanlariniSil);
  if (!deger || typeof deger !== 'object') return deger;
  const kaynak = deger as Record<string, unknown>;
  const hedef: Record<string, unknown> = {};
  for (const [anahtar, deger2] of Object.entries(kaynak)) {
    if (
      anahtar === 'costPrice' ||
      anahtar === 'unitCost' ||
      anahtar === 'rbmPrice' ||
      anahtar === 'costUsd' ||
      anahtar === 'stockValue'
    ) {
      continue;
    }
    hedef[anahtar] = maliyetAlanlariniSil(deger2);
  }
  return hedef;
}

app.addHook('onSend', async (request, reply, payload) => {
  const rol = request.kimlik?.rol;
  if (!rol || yetkiliMi(rol, 'maliyet', 'oku')) return payload;
  if (typeof payload !== 'string') return payload;
  const tip = reply.getHeader('content-type');
  const tipMetin = Array.isArray(tip) ? tip[0] : tip;
  if (typeof tipMetin === 'string' && !tipMetin.includes('application/json')) {
    return payload;
  }
  try {
    const parsed = JSON.parse(payload);
    return JSON.stringify(maliyetAlanlariniSil(parsed));
  } catch {
    return payload;
  }
});
app.register(multipart, { limits: { fileSize: 50 * 1024 * 1024 } });

// Yönetici girişi de müşteri başına farklı. ADMIN_PASSWORD_HASH tercih edilir
// (bcrypt); yoksa düz ADMIN_PASSWORD kabul edilir ve açılışta hash'lenir.
const ADMIN_USERNAME = process.env.ADMIN_USERNAME?.trim() || 'admin';
const ADMIN_BCRYPT_HASH =
  process.env.ADMIN_PASSWORD_HASH?.trim() ||
  (process.env.ADMIN_PASSWORD
    ? bcrypt.hashSync(process.env.ADMIN_PASSWORD, 10)
    : '');

if (!ADMIN_BCRYPT_HASH && process.env.NODE_ENV === 'production') {
  console.error(
    `[${TENANT_ID}] HATA: ADMIN_PASSWORD_HASH (veya ADMIN_PASSWORD) tanımlı değil.`
  );
  process.exit(1);
}

async function issueAuthToken(
  reply: { jwtSign: (payload: AuthUserPayload, options?: { expiresIn: string }) => Promise<string> },
  user: AuthUserPayload
) {
  const token = await reply.jwtSign(user, { expiresIn: '7d' });
  return token;
}

/** İşlem geçmişi — tablo vardı, hiç yazılmıyordu (denetim R). */
async function denetimYaz(params: {
  userId?: number | null;
  userName: string;
  userRole: string;
  action: string;
  entity?: string | null;
  entityId?: string | null;
  summary: string;
  ip?: string | null;
  oncesi?: string | null;
  sonrasi?: string | null;
}) {
  try {
    await prisma.auditLog.create({
      data: {
        userId: params.userId ?? null,
        userName: params.userName,
        userRole: params.userRole,
        action: params.action,
        entity: params.entity ?? null,
        entityId: params.entityId ?? null,
        summary: params.summary,
        ip: params.ip ?? null,
        oncesi: params.oncesi ?? null,
        sonrasi: params.sonrasi ?? null,
      },
    });
  } catch (err) {
    app.log.warn({ err }, '[denetim] yazılamadı');
  }
}

function istektenKimlik(request: {
  kimlik?: IstekKimlik;
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
}) {
  const k = request.kimlik;
  const userId = k ? Number(k.sub) : NaN;
  return {
    userId: Number.isFinite(userId) && userId > 0 ? userId : null,
    userName: k?.name ?? 'bilinmiyor',
    userRole: k?.rol ?? 'bilinmiyor',
    ip: istemciIp(request),
  };
}

/**
 * Stok izine (StockMovement) yazilacak kisi. Kullanici kimligi
 * veritabaninda yoksa (secret ile giren yonetici) userId bos birakilir;
 * yoksa yabanci anahtar hatasi stok degisikligini de geri alirdi.
 */
async function stokKaynagi(
  request: Parameters<typeof istektenKimlik>[0],
  ek: { source?: string | null; sourceId?: string | null } = {}
): Promise<StokHareketKaynagi> {
  const kim = istektenKimlik(request);
  let userId = kim.userId;
  if (userId) {
    const var_ = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!var_) userId = null;
  }
  return { userId, userName: kim.userName, source: ek.source ?? null, sourceId: ek.sourceId ?? null };
}

app.post<{ Body: { username: string; password: string } }>(
  '/api/auth/login',
  {
    config: {
      rateLimit: {
        max: 10,
        timeWindow: '1 minute',
        // Varsayilan anahtar request.ip; Cloudflare'dan gelende bu
        // Cloudflare'in adresi olur ve kullanicilar birbirini kilitler.
        keyGenerator: (request) => istemciIp(request),
      },
    },
  },
  async (request, reply) => {
    const { username, password } = request.body ?? {};
    const trimmedUsername = username?.trim();

    if (!trimmedUsername || !password) {
      return reply.status(400).send({
        success: false,
        message: 'Kullanıcı adı ve şifre zorunludur.',
        errors: null,
      });
    }

    const girisIp = istemciIp(request);

    if (trimmedUsername === ADMIN_USERNAME && ADMIN_BCRYPT_HASH) {
      if (bcrypt.compareSync(password, ADMIN_BCRYPT_HASH)) {
        const token = await issueAuthToken(reply, {
          sub: ADMIN_USERNAME,
          name: TENANT_NAME,
          role: 'admin',
        });
        await denetimYaz({
          userName: TENANT_NAME,
          userRole: 'admin',
          action: 'GIRIS',
          summary: `Yönetici girişi (${ADMIN_USERNAME})`,
          ip: girisIp,
        });
        return {
          success: true,
          data: {
            token,
            user: {
              username: ADMIN_USERNAME,
              name: TENANT_NAME,
              role: 'admin',
            },
          },
          message: 'Giriş başarılı.',
        };
      }
    }

    const dbUser = await prisma.user.findFirst({
      where: {
        OR: [{ email: trimmedUsername }, { name: trimmedUsername }],
      },
    });

    /*
     * PASIF KULLANICI GIRMEZ. Isten ayrilan personelin kaydi silinmiyor
     * (gecmis faturalar ona isaret ediyor), bu yuzden tek kapi burasi.
     * Sifre dogru olsa bile reddedilir; mesaj "hatali sifre" degil ki
     * personel neden giremedigini anlasin.
     */
    if (dbUser && dbUser.isActive === false) {
      return reply.status(403).send({
        success: false,
        message: 'Bu kullanıcı pasife alınmış. Yöneticinize başvurun.',
        errors: null,
      });
    }

    if (dbUser) {
      const stored = dbUser.password;
      let validPassword = false;
      /*
       * bcrypt özeti ile giriş (stored === password) KAPALI.
       * Özet $2 ile başlıyorsa yalnız compare. Eski düz metin kayıt
       * bir kez kabul edilip hash'lenir — hash metnini şifre sanmak
       * artık işe yaramaz.
       */
      if (stored.startsWith('$2')) {
        validPassword = bcrypt.compareSync(password, stored);
      } else if (stored === password) {
        validPassword = true;
        await prisma.user.update({
          where: { id: dbUser.id },
          data: { password: bcrypt.hashSync(password, 10) },
        });
      }

      if (validPassword) {
        const rol = rolCoz(dbUser.role);
        const token = await issueAuthToken(reply, {
          sub: String(dbUser.id),
          name: dbUser.name,
          role: rol,
        });
        await denetimYaz({
          userId: dbUser.id,
          userName: dbUser.name,
          userRole: rol,
          action: 'GIRIS',
          summary: `Personel girişi (${dbUser.email})`,
          ip: girisIp,
        });
        return {
          success: true,
          data: {
            token,
            user: {
              username: dbUser.email,
              name: dbUser.name,
              role: rol,
            },
          },
          message: 'Giriş başarılı.',
        };
      }
    }

    return reply.status(401).send({
      success: false,
      message: 'Kullanıcı adı veya şifre hatalı.',
      errors: null,
    });
  }
);

app.get('/api/auth/me', async (request, reply) => {
  try {
    let payload = await request.jwtVerify<AuthUserPayload>();
    const personelId = Number(payload.sub);
    if (Number.isFinite(personelId) && personelId > 0) {
      const personel = await prisma.user.findUnique({
        where: { id: personelId },
        select: { isActive: true, role: true, name: true, email: true },
      });
      if (!personel || personel.isActive === false) {
        return reply.status(401).send({
          success: false,
          message: 'Oturum sona erdi. Kullanıcı pasife alınmış olabilir.',
          errors: null,
        });
      }
      payload = {
        sub: personel.email,
        name: personel.name,
        role: rolCoz(personel.role),
      };
    }
    const rol = rolCoz(payload.role);
    /*
     * YETKI MATRISI SUNUCUDAN GIDER. Arayuz kendi kopyasini tutmaz:
     * iki kopya olursa biri eskir ve ekran "yapabilirsin" derken sunucu
     * 403 doner. Ekran yalnizca burada yazani uygular.
     */
    return {
      success: true,
      data: {
        username: payload.sub,
        name: payload.name,
        role: rol,
        roleLabel: ROLLER.find((r) => r.kod === rol)?.ad ?? rol,
        yetkiler: rolMatrisi(rol),
      },
      message: 'Oturum geçerli.',
    };
  } catch {
    return reply.status(401).send({
      success: false,
      message: 'Geçersiz veya süresi dolmuş oturum.',
      errors: null,
    });
  }
});

/**
 * Fis uzerine TL karsiligi yazmak icin kullanilan USD satis kuru.
 *
 * Fatura veya tahsilat KAYDEDILIRKEN bir kez okunur ve kayda yazilir; boylece
 * ayni fis aylar sonra yeniden yazdirildiginda da kesildigi gunun rakamini
 * gosterir. fetchTcmbRates() zaten onbellekli ve uc kademeli (TCMB -> ECB ->
 * varsayilan), bu yuzden her zaman bir sayi doner.
 *
 * DIKKAT: prisma.$transaction ICINDE CAGIRILMAZ. Ag istegi 15 saniyeye kadar
 * surebilir ve o sure boyunca satir kilitleri acik kalir.
 */
/*
 * KUR FARKI — Harem'den gelen SATIS kurunun uzerine eklenen tutar (TL).
 *
 * Deger chart'tan gelir: tenant.kurFarki -> KUR_FARKI ortam degiskeni.
 * Musteri bazinda degistirilebilir, bunun icin surum cikmaz.
 *
 * VARSAYILAN 0.10 — Orhan, 12 Aralik 2026 (11 Eylul 2026'daki 0.20
 * kararinin yerine). Ortam degiskeni gelmezse de bu rakam uygulanir;
 * update-all-tenants.sh `--reuse-values` kullandigi icin yeni chart
 * varsayilanlari her zaman podlara ulasmiyor ve ayarin yolda kaybolmasi
 * sessizce eski marja donmeye yol acardi.
 *
 * Marj istemeyen musteri ACIKCA `kurFarki: 0` yazar.
 */
const VARSAYILAN_KUR_FARKI = 0.1;

const KUR_FARKI = (() => {
  const ham = Number.parseFloat(process.env.KUR_FARKI ?? '');
  return Number.isFinite(ham) && ham >= 0 ? ham : VARSAYILAN_KUR_FARKI;
})();

type CozulmusKur = {
  usd: number;
  eur: number;
  /** Kullaniciya gosterilecek kaynak yazisi */
  source: string;
  updatedAt: string;
  /** Kur guvenilir degil (eski Harem / TCMB / sabit) — arayuz uyari gostermeli */
  uyari: string | null;
  /**
   * Uyari degil, bilgi: neden yedek kaynaktayiz. Truncgil kullanilirken
   * dolar (uyari null); arayuz yalnizca ustune gelince gosterir.
   */
  bilgi: string | null;
};

function farkEkle(deger: number): number {
  return Math.round((deger + KUR_FARKI) * 10000) / 10000;
}

function farkYazisi(): string {
  if (KUR_FARKI <= 0) return '';
  return ` +${KUR_FARKI.toFixed(2).replace('.', ',')}`;
}

/*
 * YEDEK CANLI KAYNAK: Truncgil (finans.truncgil.com) — Kapalicarsi tipi
 * piyasa kuru, dakikada bir guncellenir, anahtar istemez. Harem'e cok yakin
 * (29 Ekim 2026 00:20: Harem 49,8910 / Truncgil 49,8569).
 *
 * Yalnizca Harem bayatken kullanilir. Iki koruma:
 *  - Truncgil'in kendi zaman damgasi TRUNCGIL_TAZE_MS'den eskiyse alinmaz
 *    (o da takilmissa bayat kuru "taze" diye gostermeyelim).
 *  - Son Harem kurundan YEDEK_SAPMA_SINIRI'ndan fazla sapiyorsa alinmaz
 *    (bozuk veri fise basilmasin).
 */
const TRUNCGIL_URL = 'https://finans.truncgil.com/v4/today.json';
const TRUNCGIL_ONBELLEK_MS = 60 * 1000;
const TRUNCGIL_TAZE_MS = 30 * 60 * 1000;
const YEDEK_SAPMA_SINIRI = 0.05;

type YedekKur = { usd: number; eur: number; kaynakTarihi: number; alindiAt: number };
let truncgilOnbellek: YedekKur | null = null;
let truncgilIstek: Promise<YedekKur | null> | null = null;

/** "2026-10-29 00:20:01" — Istanbul saati (UTC+3, yaz saati yok). */
function truncgilTarihi(deger: unknown): number | null {
  if (typeof deger !== 'string') return null;
  const t = Date.parse(`${deger.trim().replace(' ', 'T')}+03:00`);
  return Number.isFinite(t) ? t : null;
}

async function truncgilGetir(): Promise<YedekKur | null> {
  try {
    const yanit = await fetch(TRUNCGIL_URL, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TeknikERP)' },
      signal: AbortSignal.timeout(8000),
    });
    if (!yanit.ok) throw new Error(`HTTP ${yanit.status}`);
    const govde = (await yanit.json()) as {
      Update_Date?: unknown;
      USD?: { Selling?: unknown };
      EUR?: { Selling?: unknown };
    };
    const usd = Number(govde.USD?.Selling);
    const eur = Number(govde.EUR?.Selling);
    const kaynakTarihi = truncgilTarihi(govde.Update_Date);
    if (!(usd > 0) || !(eur > 0) || kaynakTarihi === null) {
      throw new Error('beklenmeyen bicim');
    }
    truncgilOnbellek = { usd, eur, kaynakTarihi, alindiAt: Date.now() };
    return truncgilOnbellek;
  } catch (err) {
    console.warn('[kur] Truncgil alinamadi:', err instanceof Error ? err.message : err);
    return null;
  }
}

/** Kullanilabilir yedek kur ya da null. Ayni anda tek istek gider. */
async function yedekKur(sonHaremUsd: number | null): Promise<YedekKur | null> {
  let kur = truncgilOnbellek;
  if (!kur || Date.now() - kur.alindiAt > TRUNCGIL_ONBELLEK_MS) {
    truncgilIstek ??= truncgilGetir().finally(() => {
      truncgilIstek = null;
    });
    kur = (await truncgilIstek) ?? truncgilOnbellek;
  }
  if (!kur) return null;
  if (Date.now() - kur.kaynakTarihi > TRUNCGIL_TAZE_MS) return null;
  if (sonHaremUsd && Math.abs(kur.usd - sonHaremUsd) / sonHaremUsd > YEDEK_SAPMA_SINIRI) {
    console.warn(
      `[kur] Truncgil reddedildi: ${kur.usd} son Harem kurundan (${sonHaremUsd}) cok uzak`
    );
    return null;
  }
  return kur;
}

/**
 * Uygulamanin KULLANDIGI kur — hem fisteki TL karsiligi hem TL tahsilatin
 * dolara cevrilmesi buradan gecer.
 *
 * Sira (karar 29 Ekim 2026, Orhan — "duzgun cekemiyorsan baska yerden
 * cekelim"; 11 Eylul'deki "son Harem kurunda kal" kararinin yerine):
 *   1. Harem, taze ise.
 *   2. Harem bayat ya da hic yoksa Truncgil (canli yedek). Kaynak yazisi
 *      "Truncgil" der — gecis gizlenmez. UYARI YOK (v1.22.41, 7 Aralik
 *      2026, Orhan): Harem'in Cloudflare 522 kopukluklari sik ve bizim
 *      elimizde degil; Truncgil taze (<30 dk) ve son Harem'den %5 icinde
 *      olmadan zaten kullanilmiyor, fark binde birin altinda. Sari uyari
 *      yalnizca 3. ve 4. adimda (gercekten guvenilmez kur).
 *   3. Truncgil de yoksa son bilinen Harem kuru (bayat, uyarili).
 *   4. Hic Harem verisi de yoksa TCMB -> ECB -> sabit.
 * Harem geri gelince bir sonraki istekte kendiliginden ona donulur.
 */
async function cozulmusKur(): Promise<CozulmusKur> {
  const harem = haremDurum();
  const dakika = harem.yasSn != null ? Math.floor(harem.yasSn / 60) : null;

  if (harem.veriVar && harem.usd && !harem.bayat) {
    return {
      usd: farkEkle(harem.usd),
      eur: harem.eur ? farkEkle(harem.eur) : 0,
      source: `Harem${farkYazisi()}`,
      updatedAt: new Date(Date.now() - (harem.yasSn ?? 0) * 1000).toISOString(),
      uyari: null,
      bilgi: null,
    };
  }

  const haremNeden = harem.veriVar
    ? `Harem kuru ${dakika ?? '?'} dakikadır gelmiyor`
    : 'Harem kuru alınamadı';

  const yedek = await yedekKur(harem.usd);
  if (yedek) {
    return {
      usd: farkEkle(yedek.usd),
      eur: farkEkle(yedek.eur),
      source: `Truncgil${farkYazisi()}`,
      updatedAt: new Date(yedek.kaynakTarihi).toISOString(),
      uyari: null,
      bilgi: `${haremNeden}, Truncgil kuru kullanılıyor.`,
    };
  }

  if (harem.veriVar && harem.usd) {
    return {
      usd: farkEkle(harem.usd),
      eur: harem.eur ? farkEkle(harem.eur) : 0,
      source: `Harem${farkYazisi()}`,
      updatedAt: new Date(Date.now() - (harem.yasSn ?? 0) * 1000).toISOString(),
      uyari: `${haremNeden}, yedek kaynak da alınamadı — kur ESKİ.`,
      bilgi: null,
    };
  }

  // Hic canli veri yok — TCMB ile basla, ama bunu gizleme.
  const tcmb = await fetchTcmbRates();
  return {
    usd: farkEkle(tcmb.usd),
    eur: farkEkle(tcmb.eur),
    source: `${tcmb.source}${farkYazisi()}`,
    updatedAt: tcmb.updatedAt,
    uyari: `${haremNeden}, Truncgil de alınamadı; ${tcmb.source} kuru kullanılıyor.`,
    bilgi: null,
  };
}

const RECEIPT_RATE_TIMEOUT_MS = 1500;

async function receiptTryRate(): Promise<number | null> {
  /*
   * SATISI BEKLETME.
   *
   * Harem kuru bellekte durur, aninda doner. Ama hic Harem verisi yoksa
   * cozulmusKur() TCMB'ye gider ve orasi yavas olabilir (TCMB 15 sn,
   * ardindan ECB 10 sn zaman asimi). Fis uzerindeki TL satiri bir
   * kolaylik; satisin kendisini geciktirmeye degmez.
   *
   * Bu yuzden en fazla 1,5 saniye beklenir. Istek IPTAL EDILMEZ, arka
   * planda surup onbellegi isitir. Sure dolarsa fise TL satiri basilmaz.
   */
  let zamanlayici: ReturnType<typeof setTimeout> | undefined;
  const zamanAsimi = new Promise<null>((resolve) => {
    zamanlayici = setTimeout(() => resolve(null), RECEIPT_RATE_TIMEOUT_MS);
  });

  const istek = cozulmusKur().then(
    (kur) => (kur.usd > 0 ? kur.usd : null),
    () => null
  );

  try {
    return await Promise.race([istek, zamanAsimi]);
  } finally {
    if (zamanlayici) clearTimeout(zamanlayici);
  }
}

app.get('/api/exchange-rates', async () => {
  /*
   * Bu ucun donduğu kur SADECE gosterim degildir: TL ile girilen tahsilat
   * bu kurdan dolara cevrilip cariye yazilir (frontend amountToStoredUsd).
   * Bu yuzden `uyari` alani bos degilse arayuz bunu kullaniciya gostermek
   * zorundadir — bayat kurla para islemi yapildigi gizlenmemeli.
   */
  const kur = await cozulmusKur();
  const harem = haremDurum();
  return {
    success: true,
    data: {
      usd: kur.usd,
      eur: kur.eur,
      source: kur.source,
      updatedAt: kur.updatedAt,
      uyari: kur.uyari,
      bilgi: kur.bilgi,
      // Teshis icin: "kur gelmiyor" denince ilk bakilacak yer
      harem: {
        bagli: harem.bagli,
        yasSn: harem.yasSn,
        tazelemeSayisi: harem.tazelemeSayisi,
        sonTazelemeNedeni: harem.sonTazelemeNedeni,
      },
    },
    message: 'Exchange rates retrieved successfully.',
  };
});

app.get('/api/sales/dashboard', async () => {
  const [safes, recentInvoices, recentPayments, analytics, bugun] = await Promise.all([
    prisma.safe.findMany({
      select: {
        id: true,
        name: true,
        currency: true,
        balance: true,
        branch: { select: { id: true, name: true } },
      },
      orderBy: { name: 'asc' },
    }),
    prisma.invoice.findMany({
      take: 10,
      where: ACTIVE_INVOICE_FILTER,
      /*
       * YALNIZCA BURADA son degisiklik sirasi: duzenlenen fis en uste
       * cikar (musteri istegi, 16 Eylul 2026). Fatura listesi, ekstre ve
       * raporlar olusturulma tarihine gore kalir.
       */
      orderBy: { updatedAt: 'desc' },
      include: {
        // city: ana sayfada müşteri adının yanında şehir gösterilir —
        // aynı isimli müşterileri ayırt etmeyi kolaylaştırıyor
        customer: { select: { id: true, code: true, name: true, city: true } },
      },
    }),
    prisma.transaction.findMany({
      take: 10,
      orderBy: { createdAt: 'desc' },
      include: {
        safe: { select: { id: true, name: true, currency: true } },
        customer: { select: { id: true, code: true, name: true, city: true } },
      },
    }),
    buildAnalyticsReport(),
    // Bugun (yerel 00:00'dan itibaren) kac fis kesildi, kac adet urun satildi
    (async () => {
      const now = new Date();
      const gunBasi = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const [fis, kalemler] = await Promise.all([
        prisma.invoice.count({
          where: { type: 'SATIS', createdAt: { gte: gunBasi }, ...SATIS_RAKAMI_FILTER },
        }),
        prisma.invoiceItem.aggregate({
          _sum: { quantity: true },
          where: {
            invoice: { type: 'SATIS', createdAt: { gte: gunBasi }, ...SATIS_RAKAMI_FILTER },
          },
        }),
      ]);
      return { fisSayisi: fis, urunAdedi: kalemler._sum.quantity ?? 0 };
    })(),
  ]);

  return {
    success: true,
    data: {
      safeBalances: safes,
      recentInvoices,
      recentPayments,
      bugun,
      insights: {
        dailySales: analytics.charts.dailySales,
        weeklySales: analytics.charts.weeklySales,
        monthlySales: analytics.charts.monthlySales,
        topProducts: analytics.charts.topProducts,
        topCustomers: analytics.charts.topCustomers,
        lowStock: analytics.lowStock.slice(0, 8),
      },
    },
    message: 'Dashboard data retrieved successfully.',
  };
});

app.get('/api/reports/analytics', async () => {
  // Kasa toplami karti anasayfadan Isletme Ozeti'ne tasindi (16 Kasim 2026)
  const [data, safeBalances] = await Promise.all([
    buildAnalyticsReport(),
    prisma.safe.findMany({
      select: { id: true, name: true, balance: true },
      orderBy: { name: 'asc' },
    }),
  ]);
  return {
    success: true,
    data: { ...data, safeBalances },
    message: 'Analytics report retrieved successfully.',
  };
});

app.get<{ Querystring: { customerId?: string; productId?: string } }>(
  '/api/sales/returnable-item',
  async (request, reply) => {
    const customerId = Number(request.query.customerId);
    const productId = Number(request.query.productId);

    if (!Number.isFinite(customerId) || customerId <= 0) {
      return reply.status(400).send({
        success: false,
        message: 'Geçerli müşteri seçin.',
        errors: null,
      });
    }

    if (!Number.isFinite(productId) || productId <= 0) {
      return reply.status(400).send({
        success: false,
        message: 'Geçerli ürün seçin.',
        errors: null,
      });
    }

    const match = await findReturnableInvoiceItem(customerId, productId);

    return {
      success: true,
      data: match,
      message: 'Returnable item lookup completed.',
    };
  }
);

app.get<{ Querystring: { type?: string } }>(
  '/api/sales/invoices/export/excel',
  async (request, reply) => {
    const buffer = await exportInvoicesExcel(prisma, request.query.type);
    reply.header(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    reply.header(
      'Content-Disposition',
      'attachment; filename="faturalar.xlsx"'
    );
    return buffer;
  }
);

app.post('/api/sales/invoices/import/excel', async (request, reply) => {
  const upload = await request.file();
  if (!upload) {
    return reply.status(400).send({
      success: false,
      message: 'Excel dosyası gerekli.',
      errors: null,
    });
  }

  const buffer = await upload.toBuffer();
  const result = await importInvoicesExcel(prisma, buffer);

  return {
    success: true,
    data: result,
    message: `${result.updated} fatura güncellendi.`,
  };
});

app.get<{
  Querystring: {
    type?: string;
    customerId?: string;
    preOrder?: string;
    customerSearch?: string;
    productSearch?: string;
  };
}>(
  '/api/sales/invoices',
  async (request) => {
    const { type, customerId, preOrder, customerSearch, productSearch } = request.query;

    const where: Prisma.InvoiceWhereInput = { ...ACTIVE_INVOICE_FILTER };
    if (type && type !== 'ALL') {
      where.type = type;
    }
    if (preOrder === 'true' || preOrder === '1') {
      where.isPreOrder = true;
      where.type = 'SATIS';
    }
    if (customerId) {
      const parsedCustomerId = Number(customerId);
      if (Number.isFinite(parsedCustomerId) && parsedCustomerId > 0) {
        where.customerId = parsedCustomerId;
      }
    }

    const customerQuery = customerSearch?.trim();
    if (customerQuery) {
      where.customer = {
        OR: [
          { name: { contains: customerQuery } },
          { code: { contains: customerQuery } },
        ],
      };
    }

    const productQuery = productSearch?.trim();
    if (productQuery) {
      where.items = {
        some: {
          product: {
            OR: [
              { name: { contains: productQuery } },
              { sku: { contains: productQuery } },
              { barcode: { contains: productQuery } },
            ],
          },
        },
      };
    }

    const invoices = await prisma.invoice.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 1000,
      include: {
        customer: { select: { id: true, code: true, name: true } },
        user: { select: { id: true, name: true } },
        branch: { select: { id: true, name: true } },
      },
    });

    return {
      success: true,
      data: invoices,
      message: 'Invoices retrieved successfully.',
    };
  }
);

app.get('/api/sales/invoices/trash', async () => {
  const invoices = await prisma.invoice.findMany({
    where: { deletedAt: { not: null } },
    orderBy: { deletedAt: 'desc' },
    take: 1000,
    include: {
      customer: { select: { id: true, code: true, name: true } },
      branch: { select: { id: true, name: true } },
    },
  });

  return {
    success: true,
    data: invoices,
    message: 'Deleted invoices retrieved successfully.',
  };
});

app.post<{ Params: { id: string } }>(
  '/api/sales/invoices/:id/trash',
  async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return reply.status(400).send({
        success: false,
        message: 'Geçersiz fatura id.',
        errors: null,
      });
    }

    try {
      const trashed = await prisma.$transaction(async (tx) => {
        const invoice = await tx.invoice.findUnique({
          where: { id },
          include: { items: true },
        });

        if (!invoice) {
          throw new Error('Fatura bulunamadı.');
        }

        await assertInvoiceCanTrash(tx, invoice);
        /*
         * İki kez basılırsa ikisi de "silinmemiş" görüp stoku iki kez
         * geri koyuyordu. Satır kilitlenir: deletedAt yazan tek istek
         * etkileri geri alır, diğeri daha stoka dokunmadan durur.
         */
        const claimed = await tx.invoice.updateMany({
          where: { id, deletedAt: null },
          data: { deletedAt: new Date() },
        });
        if (claimed.count !== 1) {
          throw new Error('Bu fatura zaten silinmiş işlemler listesinde.');
        }
        await reverseInvoiceEffects(tx, invoice);

        return tx.invoice.update({
          where: { id },
          data: { deletedAt: new Date() },
          include: {
            customer: { select: { id: true, code: true, name: true } },
            branch: { select: { id: true, name: true } },
          },
        });
      });

      const kim = istektenKimlik(request);
      await denetimYaz({
        ...kim,
        action: 'FATURA_SIL',
        entity: 'Invoice',
        entityId: String(trashed.id),
        summary: `${trashed.invoiceNo} çöpe alındı (${trashed.type})`,
      });

      return {
        success: true,
        data: trashed,
        message: 'Fatura silinen işlemlere taşındı. Stok ve cari etkileri geri alındı.',
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Fatura silinemedi.';
      return reply.status(500).send({
        success: false,
        message,
        errors: null,
      });
    }
  }
);

app.delete<{ Params: { id: string } }>(
  '/api/sales/invoices/:id/permanent',
  async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return reply.status(400).send({
        success: false,
        message: 'Geçersiz fatura id.',
        errors: null,
      });
    }

    try {
      const invoice = await prisma.invoice.findUnique({ where: { id } });
      if (!invoice) {
        return reply.status(404).send({
          success: false,
          message: 'Fatura bulunamadı.',
          errors: null,
        });
      }
      if (!invoice.deletedAt) {
        return reply.status(400).send({
          success: false,
          message: 'Kalıcı silme yalnızca silinen işlemler listesindeki faturalar için yapılabilir.',
          errors: null,
        });
      }

      await prisma.invoice.delete({ where: { id } });

      return {
        success: true,
        data: { id },
        message: 'Fatura kalıcı olarak silindi.',
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Fatura kalıcı silinemedi.';
      return reply.status(500).send({
        success: false,
        message,
        errors: null,
      });
    }
  }
);

app.get<{ Params: { id: string } }>('/api/sales/invoices/:id', async (request, reply) => {
  const id = Number(request.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz fatura id.',
      errors: null,
    });
  }

  const invoice = await prisma.invoice.findUnique({
    where: { id },
    include: {
      customer: {
        select: {
          id: true,
          code: true,
          name: true,
          balance: true,
        },
      },
      user: { select: { id: true, name: true } },
      branch: { select: { id: true, name: true } },
      safe: { select: { id: true, name: true } },
      originalInvoice: { select: { id: true, invoiceNo: true, type: true } },
      items: {
        include: {
          product: {
            select: {
              id: true,
              sku: true,
              barcode: true,
              name: true,
              // marka/model — fatura düzenleme ve fiş ekranı adı sadeleştirir
              brand: true,
              model: true,
              // fis siralamasi (kategori onceligi) icin
              category: { select: { name: true } },
              priceTl: true,
              priceUsd: true,
              /*
               * costPrice: duzenleme ekraninin F8 "Maliyet" sutunu icin.
               * Eksikti; ekran maliyeti bulamayinca SATIS FIYATINA
               * dusuyordu ve fiste maliyet 40 iken 46 gorunuyordu
               * (musteri bildirdi, 16 Eylul 2026). Kalemin kendi
               * unitCost'u zaten donuyor; ekran once onu kullanir.
               */
              costPrice: true,
            },
          },
        },
      },
    },
  });

  if (!invoice) {
    return reply.status(404).send({
      success: false,
      message: 'Fatura bulunamadı.',
      errors: null,
    });
  }

  const items = await enrichInvoiceItemsWithReturnable(invoice.items);

  return {
    success: true,
    data: { ...invoice, items, ...(await fisBakiyesi(invoice)) },
    message: 'Invoice detail retrieved successfully.',
  };
});

app.put<{
  Params: { id: string };
  Body: {
    paymentMethod?: string;
    paymentType?: string | null;
    processedBy?: string | null;
    orderNotes?: string | null;
    deliveryType?: string;
    shippingCompany?: string | null;
    trackingNumber?: string | null;
    dueDate?: string | null;
    invoiceDate?: string | null;
    exchangeRate?: number;
    isPreOrder?: boolean;
    customerId?: number;
    removeItemIds?: number[];
    items?: Array<{
      id?: number;
      productId?: number;
      quantity?: number;
      unitPrice?: number;
      discountPercent?: number;
      /** Yalnizca IADE: satir CIN_IADE_DEPO'ya mi girsin */
      isChinaReturn?: boolean;
    }>;
  };
}>('/api/sales/invoices/:id', async (request, reply) => {
  const id = Number(request.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz fatura id.',
      errors: null,
    });
  }

  const body = request.body ?? {};

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.invoice.findUnique({
        where: { id },
        include: { items: true },
      });

      if (!existing) {
        throw new Error('Fatura bulunamadı.');
      }
      if (existing.deletedAt) {
        throw new Error('Silinmiş fatura düzenlenemez.');
      }

      const merkezDepoId = await getDepotBranchId(tx, 'MERKEZ');
      // Yalnizca iade faturasinda gerekir; satis/alis duzenlemesi bu
      // sorguyu bosuna atmasin.
      const cinIadeDepoId =
        existing.type === 'IADE'
          ? await getDepotBranchId(tx, 'CIN_IADE')
          : merkezDepoId;
      const returnedMap = await getReturnedQtyMap(existing.items.map((item) => item.id));

      /*
       * Iade satiri hangi depoya isler?
       *
       * Iade olustururken satir bazli "Cin iade" tiki CIN_IADE_DEPO'yu
       * seciyordu (bkz. /api/sales/return). Duzenleme ise bunu gormuyor,
       * her degisikligi MERKEZ_DEPO'ya yaziyordu: arizali bir parcanin
       * adedini degistirmek onu satilabilir stoga ekliyordu.
       */
      const depotForReturnItem = (isChinaReturn: boolean) =>
        existing.type === 'IADE' && isChinaReturn ? cinIadeDepoId : merkezDepoId;

      const nextIsPreOrder =
        body.isPreOrder !== undefined ? body.isPreOrder : existing.isPreOrder;
      const nextCustomerId =
        body.customerId !== undefined ? Number(body.customerId) : existing.customerId;
      const nextPaymentMethod =
        body.paymentMethod !== undefined ? body.paymentMethod : existing.paymentMethod;
      const nextSafeId = existing.safeId;
      const nextRate =
        body.exchangeRate !== undefined && body.exchangeRate > 0
          ? Number(body.exchangeRate)
          : existing.exchangeRate;

      if (
        body.customerId !== undefined &&
        (!Number.isFinite(nextCustomerId) || nextCustomerId <= 0)
      ) {
        throw new Error('Geçersiz müşteri.');
      }

      if (
        existing.type === 'SATIS' &&
        body.isPreOrder !== undefined &&
        body.isPreOrder !== existing.isPreOrder
      ) {
        /*
         * On siparis bayragi degisti: stokla birlikte FIFO katmanlari da
         * ayni yone gitmeli.
         *   on siparise cevir  -> mal geri gelir, katman geri konur
         *   siparisi tamamla   -> mal cikar, katman tuketilir ve satirin
         *                         maliyeti o anda dondurulur
         */
        /*
         * Urun maliyetleri TEK sorguda okunur. Kalem basina findUnique
         * atmak, kalabalik fiste islemi gereksiz yere uzatiyordu.
         */
        const varsayilanMaliyetler = new Map(
          (
            await tx.product.findMany({
              where: {
                id: { in: [...new Set(existing.items.map((i) => i.productId))] },
              },
              select: { id: true, costPrice: true },
            })
          ).map((p) => [p.id, p.costPrice] as const)
        );

        for (const item of existing.items) {
          const varsayilanMaliyet = varsayilanMaliyetler.get(item.productId) ?? 0;

          if (body.isPreOrder) {
            await adjustStockQuantity(tx, item.productId, merkezDepoId, item.quantity);
            await lotIadeIleGeriKoy(tx, {
              productId: item.productId,
              branchId: merkezDepoId,
              quantity: item.quantity,
              // Kendi dondurulmus maliyetiyle geri koyulur
              maliyetKaynagiKalemId: item.id,
              katmanKalemId: item.id,
              varsayilanMaliyet,
            });
          } else {
            await adjustStockQuantity(tx, item.productId, merkezDepoId, -item.quantity);
            const birimMaliyet = await lotTuket(tx, {
              productId: item.productId,
              branchId: merkezDepoId,
              quantity: item.quantity,
              varsayilanMaliyet,
            });
            await tx.invoiceItem.update({
              where: { id: item.id },
              data: { unitCost: birimMaliyet },
            });
          }
        }
      }

      if (body.removeItemIds?.length || body.items?.length) {
        const itemMap = new Map(existing.items.map((item) => [item.id, item]));

        if (body.removeItemIds?.length) {
          const uniqueRemoves = [
            ...new Set(
              body.removeItemIds
                .map((raw) => Number(raw))
                .filter((itemId) => Number.isFinite(itemId) && itemId > 0)
            ),
          ];

          for (const itemId of uniqueRemoves) {
            const current = itemMap.get(itemId);
            if (!current) {
              throw new Error(`Silinecek kalem #${itemId} bulunamadı.`);
            }

            const returnedQty = returnedMap.get(itemId) ?? 0;
            if (returnedQty > 0) {
              throw new Error(
                `${current.id} numaralı satırda ${returnedQty} adet iade kaydı var; satır silinemez.`
              );
            }

            await applyInvoiceStockDelta(
              tx,
              existing.type,
              nextIsPreOrder,
              current.productId,
              depotForReturnItem(current.isChinaReturn),
              -current.quantity
            );

            if (existing.type === 'SATIS' && !nextIsPreOrder) {
              const urun = await tx.product.findUnique({
                where: { id: current.productId },
                select: { costPrice: true },
              });
              await lotEkle(tx, {
                productId: current.productId,
                branchId: merkezDepoId,
                quantity: current.quantity,
                unitCost: current.unitCost ?? urun?.costPrice ?? 0,
              });
            } else if (existing.type === 'ALIS' || existing.type === 'IADE') {
              await lotKaldir(tx, current.id);
            }

            await tx.invoiceItem.delete({ where: { id: itemId } });
            itemMap.delete(itemId);
          }
        }

        for (const patch of body.items ?? []) {
          if (!patch.id) continue;

          const current = itemMap.get(patch.id);
          if (!current) {
            throw new Error(`Fatura kalemi #${patch.id} bulunamadı.`);
          }

          const nextQty =
            patch.quantity !== undefined ? Number(patch.quantity) : current.quantity;
          const nextUnitPrice =
            patch.unitPrice !== undefined ? Number(patch.unitPrice) : current.unitPrice;
          const nextDiscount =
            patch.discountPercent !== undefined
              ? Number(patch.discountPercent)
              : current.discountPercent;

          if (!Number.isFinite(nextQty) || nextQty <= 0) {
            throw new Error('Adet sıfırdan büyük olmalı.');
          }
          if (!Number.isFinite(nextUnitPrice) || nextUnitPrice < 0) {
            throw new Error('Birim fiyat geçersiz.');
          }

          const returnedQty = returnedMap.get(current.id) ?? 0;
          if (nextQty < returnedQty) {
            throw new Error(
              `${current.id} numaralı satırda iade edilen ${returnedQty} adetten az olamaz.`
            );
          }

          const nextChinaReturn =
            patch.isChinaReturn !== undefined
              ? Boolean(patch.isChinaReturn)
              : current.isChinaReturn;

          let yeniBirimMaliyet: number | null = null;
          if (existing.type === 'SATIS' && !nextIsPreOrder && nextQty !== current.quantity) {
            const urun = await tx.product.findUnique({
              where: { id: current.productId },
              select: { costPrice: true },
            });
            yeniBirimMaliyet = await satisAdetFarkiKatmani(tx, {
              productId: current.productId,
              branchId: merkezDepoId,
              eskiAdet: current.quantity,
              yeniAdet: nextQty,
              eskiBirimMaliyet: current.unitCost,
              varsayilanMaliyet: urun?.costPrice ?? 0,
            });
          } else if (
            existing.type === 'ALIS' &&
            (nextQty !== current.quantity ||
              nextUnitPrice !== current.unitPrice ||
              nextDiscount !== current.discountPercent)
          ) {
            await alisKatmaniniGuncelle(tx, {
              productId: current.productId,
              branchId: merkezDepoId,
              kalemId: current.id,
              eskiAdet: current.quantity,
              yeniAdet: nextQty,
              birimMaliyet: netAlisBirimMaliyet(nextUnitPrice, nextDiscount),
            });
          }

          if (existing.type === 'IADE' && nextChinaReturn !== current.isChinaReturn) {
            /*
             * Depo degisti: eski depodan TUM eski miktar geri alinir, yeni
             * depoya YENI miktar konur. Fark hesabiyla yapilamaz, cunku iki
             * ayri depo soz konusu.
             */
            await adjustStockQuantity(
              tx,
              current.productId,
              depotForReturnItem(current.isChinaReturn),
              -current.quantity
            );
            await adjustStockQuantity(
              tx,
              current.productId,
              depotForReturnItem(nextChinaReturn),
              nextQty
            );
          } else {
            const qtyDelta = nextQty - current.quantity;
            await applyInvoiceStockDelta(
              tx,
              existing.type,
              nextIsPreOrder,
              current.productId,
              depotForReturnItem(nextChinaReturn),
              qtyDelta
            );
          }

          if (
            existing.type === 'IADE' &&
            (nextQty !== current.quantity || nextChinaReturn !== current.isChinaReturn)
          ) {
            await iadeKatmaniniGuncelle(tx, {
              productId: current.productId,
              kalemId: current.id,
              eskiAdet: current.quantity,
              yeniAdet: nextQty,
              yeniDepoId: depotForReturnItem(nextChinaReturn),
              birimMaliyet: current.unitCost,
              customerId: nextCustomerId,
            });
          }

          const lineTotal = roundMoney(
            calcLineTotalTl({
              productId: current.productId,
              quantity: nextQty,
              unitPrice: nextUnitPrice,
              discountPercent: nextDiscount,
            })
          );

          await tx.invoiceItem.update({
            where: { id: current.id },
            data: {
              quantity: nextQty,
              unitPrice: roundMoney(nextUnitPrice),
              discountPercent: nextDiscount,
              totalPrice: lineTotal,
              ...(yeniBirimMaliyet != null ? { unitCost: yeniBirimMaliyet } : {}),
              ...(existing.type === 'IADE' ? { isChinaReturn: nextChinaReturn } : {}),
            },
          });

          /*
           * Alis faturasi duzenlenirken de urun fiyatlarina DOKUNULMAZ.
           * Burada eskiden costPrice ve priceUsd yeni birim fiyata
           * esitleniyordu; alis ucundakiyle ayni hataydi. Satis fiyatini
           * yalnizca kullanici belirler, maliyeti FIFO katmani tasir.
           */
        }

        for (const patch of body.items ?? []) {
          if (patch.id) continue;

          const productId = Number(patch.productId);
          if (!Number.isFinite(productId) || productId <= 0) {
            throw new Error('Yeni kalem için geçerli ürün seçin.');
          }

          const nextQty = Number(patch.quantity);
          const nextUnitPrice = Number(patch.unitPrice);
          const nextDiscount =
            patch.discountPercent !== undefined ? Number(patch.discountPercent) : 0;

          if (!Number.isFinite(nextQty) || nextQty <= 0) {
            throw new Error('Yeni kalem adedi sıfırdan büyük olmalı.');
          }
          if (!Number.isFinite(nextUnitPrice) || nextUnitPrice < 0) {
            throw new Error('Yeni kalem birim fiyatı geçersiz.');
          }

          const product = await tx.product.findUnique({ where: { id: productId } });
          if (!product) {
            throw new Error('Ürün bulunamadı.');
          }

          const lineTotal = roundMoney(
            calcLineTotalTl({
              productId,
              quantity: nextQty,
              unitPrice: nextUnitPrice,
              discountPercent: nextDiscount,
            })
          );

          const newChinaReturn =
            existing.type === 'IADE' ? Boolean(patch.isChinaReturn) : false;

          const yeniKalem = await tx.invoiceItem.create({
            data: {
              invoiceId: id,
              productId,
              quantity: nextQty,
              unitPrice: roundMoney(nextUnitPrice),
              discountPercent: nextDiscount,
              totalPrice: lineTotal,
              isChinaReturn: newChinaReturn,
            },
          });

          await applyInvoiceStockDelta(
            tx,
            existing.type,
            nextIsPreOrder,
            productId,
            depotForReturnItem(newChinaReturn),
            nextQty
          );

          if (existing.type === 'SATIS' && !nextIsPreOrder) {
            const birim = await lotTuket(tx, {
              productId,
              branchId: merkezDepoId,
              quantity: nextQty,
              varsayilanMaliyet: product.costPrice,
            });
            await tx.invoiceItem.update({
              where: { id: yeniKalem.id },
              data: { unitCost: birim },
            });
          } else if (existing.type === 'ALIS') {
            await lotEkle(tx, {
              productId,
              branchId: merkezDepoId,
              quantity: nextQty,
              unitCost: netAlisBirimMaliyet(nextUnitPrice, nextDiscount),
              sourceInvoiceItemId: yeniKalem.id,
            });
          } else if (existing.type === 'IADE') {
            /*
             * Duzenlemede eklenen iade satiri da katman acar ve maliyetini
             * tasir. Eskiden stok artiyor, katman acilmiyordu (alis ve
             * satistaki v1.22.43 hatasinin iade karsiligi).
             */
            const iadeMaliyeti = await lotIadeIleGeriKoy(tx, {
              productId,
              branchId: depotForReturnItem(newChinaReturn),
              quantity: nextQty,
              katmanKalemId: yeniKalem.id,
              customerId: nextCustomerId,
              varsayilanMaliyet: product.costPrice,
            });
            await tx.invoiceItem.update({
              where: { id: yeniKalem.id },
              data: { unitCost: iadeMaliyeti },
            });
          }
        }
      }

      const refreshedItems = await tx.invoiceItem.findMany({ where: { invoiceId: id } });
      const totalAmountTl = roundMoney(
        refreshedItems.reduce(
          (sum, item) =>
            sum +
            calcLineTotalTl({
              productId: item.productId,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              discountPercent: item.discountPercent,
            }),
          0
        )
      );
      const totalAmountUsd = roundMoney(totalAmountTl / nextRate);

      const financialChanged =
        body.customerId !== undefined ||
        body.paymentMethod !== undefined ||
        body.items !== undefined ||
        body.exchangeRate !== undefined ||
        body.isPreOrder !== undefined;

      if (financialChanged) {
        const beforeFinancial: InvoiceFinancialSnapshot = {
          invoiceType: existing.type,
          isPreOrder: existing.isPreOrder,
          paymentMethod: existing.paymentMethod,
          customerId: existing.customerId,
          safeId: existing.safeId,
          totalAmountTl: existing.totalAmountTl,
        };
        const afterFinancial: InvoiceFinancialSnapshot = {
          invoiceType: existing.type,
          isPreOrder: nextIsPreOrder,
          paymentMethod: nextPaymentMethod,
          customerId: nextCustomerId,
          safeId: nextSafeId,
          totalAmountTl,
        };

        /*
         * isPreOrder da mutabakat tetikleyicisidir: ön siparişte mali kayıt
         * yoktur, satışa dönüşünce eklenir; satıştan ön siparişe alınırsa geri alınır.
         */
        if (
          beforeFinancial.customerId !== afterFinancial.customerId ||
          beforeFinancial.paymentMethod !== afterFinancial.paymentMethod ||
          beforeFinancial.isPreOrder !== afterFinancial.isPreOrder ||
          beforeFinancial.totalAmountTl !== afterFinancial.totalAmountTl
        ) {
          await reconcileInvoiceFinancials(tx, beforeFinancial, afterFinancial, existing.invoiceNo);
        }
      }

      const matchedUser =
        body.processedBy !== undefined && body.processedBy
          ? await tx.user.findFirst({ where: { name: body.processedBy } })
          : null;

      const duzenlemeAni = new Date();
      return tx.invoice.update({
        where: { id },
        data: {
          // Ilk duzenleme bir kez yazilir, son duzenleme her kayitta (v1.24.1)
          firstEditedAt: existing.firstEditedAt ?? duzenlemeAni,
          lastEditedAt: duzenlemeAni,
          ...(body.paymentMethod !== undefined ? { paymentMethod: body.paymentMethod } : {}),
          ...(body.paymentType !== undefined ? { paymentType: body.paymentType } : {}),
          ...(body.processedBy !== undefined
            ? {
                processedBy: body.processedBy,
                userId: matchedUser?.id ?? null,
              }
            : {}),
          ...(body.orderNotes !== undefined ? { orderNotes: body.orderNotes } : {}),
          ...(body.deliveryType !== undefined ? { deliveryType: body.deliveryType } : {}),
          ...(body.shippingCompany !== undefined
            ? { shippingCompany: body.shippingCompany }
            : {}),
          ...(body.trackingNumber !== undefined
            ? { trackingNumber: body.trackingNumber }
            : {}),
          ...(body.dueDate !== undefined
            ? { dueDate: body.dueDate ? new Date(body.dueDate) : null }
            : {}),
          ...(body.invoiceDate !== undefined
            ? {
                // Tarih degismediyse kayit ellenmez; degistiyse faturanin
                // KENDI saati korunur. Boylece duzenleme, fisi ekstrede
                // yerinden oynatmaz.
                createdAt: body.invoiceDate
                  ? mergeInvoiceDate(existing.createdAt, body.invoiceDate)
                  : existing.createdAt,
              }
            : {}),
          ...(body.exchangeRate !== undefined ? { exchangeRate: nextRate } : {}),
          ...(body.isPreOrder !== undefined ? { isPreOrder: body.isPreOrder } : {}),
          ...(body.customerId !== undefined ? { customerId: nextCustomerId } : {}),
          totalAmountTl,
          totalAmountUsd,
        },
        include: {
          customer: { select: { id: true, code: true, name: true } },
          branch: { select: { id: true, name: true } },
          user: { select: { id: true, name: true } },
          safe: { select: { id: true, name: true } },
          items: {
            include: {
              product: {
                select: { id: true, sku: true, name: true, barcode: true },
              },
            },
          },
        },
      });
    });

    const items = await enrichInvoiceItemsWithReturnable(updated.items);

    return {
      success: true,
      data: { ...updated, items, ...(await fisBakiyesi(updated)) },
      message: 'Fatura güncellendi.',
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Fatura güncellenemedi.';
    return reply.status(500).send({
      success: false,
      message,
      errors: null,
    });
  }
});

app.post<{ Params: { id: string } }>(
  '/api/sales/invoices/:id/fulfill',
  async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return reply.status(400).send({
        success: false,
        message: 'Geçersiz fatura id.',
        errors: null,
      });
    }

    try {
      const invoice = await prisma.$transaction(async (tx) => {
        const existing = await tx.invoice.findUnique({
          where: { id },
          include: { items: true },
        });

        if (!existing) {
          throw new Error('Fatura bulunamadı.');
        }
        if (existing.type !== 'SATIS' || !existing.isPreOrder) {
          throw new Error('Yalnızca ön sipariş satış faturaları tamamlanabilir.');
        }
        if (existing.deletedAt) {
          throw new Error('Silinmiş ön sipariş tamamlanamaz.');
        }

        /*
         * İki kez "stok düş" ya da silindikten sonra tamamlama, stoku
         * ikinci kez düşürüyordu. Önce satır kilitlenir; kazanan tek
         * istek stoğa dokunur.
         */
        const claimed = await tx.invoice.updateMany({
          where: { id, type: 'SATIS', isPreOrder: true, deletedAt: null },
          data: { isPreOrder: false },
        });
        if (claimed.count !== 1) {
          throw new Error('Bu ön sipariş zaten tamamlanmış veya silinmiş.');
        }

        const merkezDepoId = await getDepotBranchId(tx, 'MERKEZ');

        /*
         * Stokla birlikte FIFO katmani da tuketilir ve satirin maliyeti o
         * anda dondurulur — duzenleme ucundaki (on siparis -> satis)
         * donusumle ayni kural. 15 Eylul 2026'ya kadar burada yalnizca stok
         * dusuyordu: tamamlanan on siparisler kar raporunda MALIYETSIZ
         * gorunuyor, urunlerde stok ile katman ayrisiyordu.
         */
        /*
         * Urun maliyetleri TEK sorguda okunur. Kalem basina findUnique
         * atmak, kalabalik fiste islemi gereksiz yere uzatiyordu.
         */
        const varsayilanMaliyetler = new Map(
          (
            await tx.product.findMany({
              where: {
                id: { in: [...new Set(existing.items.map((i) => i.productId))] },
              },
              select: { id: true, costPrice: true },
            })
          ).map((p) => [p.id, p.costPrice] as const)
        );

        for (const item of existing.items) {
          await adjustStockQuantity(
            tx,
            item.productId,
            merkezDepoId,
            -item.quantity
          );
          const varsayilanMaliyet = varsayilanMaliyetler.get(item.productId) ?? 0;
          const birimMaliyet = await lotTuket(tx, {
            productId: item.productId,
            branchId: merkezDepoId,
            quantity: item.quantity,
            varsayilanMaliyet,
          });
          await tx.invoiceItem.update({
            where: { id: item.id },
            data: { unitCost: birimMaliyet },
          });
        }

        /*
         * Mali etki ön sipariş aşamasında hiç işlenmediği için burada, sipariş
         * gerçek satışa dönüşürken tek seferde işlenir (cari veya kasa).
         */
        await applyInvoiceFinancialDelta(tx, {
          invoiceType: existing.type,
          isPreOrder: false,
          paymentMethod: existing.paymentMethod,
          customerId: existing.customerId,
          safeId: existing.safeId,
          amountDelta: existing.totalAmountTl,
        });

        if (isCashLikePayment(existing.paymentMethod)) {
          await tx.transaction.create({
            data: {
              safeId: existing.safeId,
              customerId: existing.customerId,
              type: 'GIRIS',
              amount: existing.totalAmountTl,
              description: `${existing.invoiceNo} satış tahsilatı (${existing.paymentMethod})`,
              createdAt: existing.createdAt,
            },
          });
        }

        return tx.invoice.update({
          where: { id },
          data: { isPreOrder: false },
          include: {
            customer: { select: { id: true, code: true, name: true } },
            items: true,
          },
        });
      });

      return {
        success: true,
        data: invoice,
        message: 'Ön sipariş tamamlandı, stok düşüldü.',
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Ön sipariş tamamlanamadı.';
      return reply.status(500).send({
        success: false,
        message,
        errors: null,
      });
    }
  }
);

app.get('/api/sales/init', async () => {
  const [branches, safes, personnels, nextInvoiceNo] = await Promise.all([
    prisma.branch.findMany({
      where: { type: 'STORE' },
      orderBy: { name: 'asc' },
    }),
    prisma.safe.findMany({
      include: { branch: { select: { id: true, name: true, type: true } } },
      orderBy: { name: 'asc' },
    }),
    /* Pasife alinan personel "islemi yapan" listesinde cikmaz; gecmis
       fislerdeki adi aynen okunmaya devam eder. */
    prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
    previewNextInvoiceNo(),
  ]);

  return {
    success: true,
    data: { branches, safes, personnels, nextInvoiceNo },
    message: 'Sales init data retrieved successfully.',
  };
});

app.get('/api/purchases/init', async () => {
  const [branches, safes, personnels, nextInvoiceNo] = await Promise.all([
    prisma.branch.findMany({
      where: { type: 'STORE' },
      orderBy: { name: 'asc' },
    }),
    prisma.safe.findMany({
      include: { branch: { select: { id: true, name: true, type: true } } },
      orderBy: { name: 'asc' },
    }),
    /* Pasife alinan personel "islemi yapan" listesinde cikmaz; gecmis
       fislerdeki adi aynen okunmaya devam eder. */
    prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
      orderBy: { name: 'asc' },
    }),
    previewNextPurchaseInvoiceNo(),
  ]);

  return {
    success: true,
    data: { branches, safes, personnels, nextInvoiceNo },
    message: 'Purchase init data retrieved successfully.',
  };
});

app.post<{
  Body: {
    customerId: number;
    branchId: number;
    safeId: number;
    paymentMethod: string;
    paymentType?: string;
    exchangeRate?: number;
    dueDate?: string;
    invoiceDate?: string;
    processedBy?: string;
    orderNotes?: string;
    items: StoreItem[];
  };
}>('/api/purchases/store', async (request, reply) => {
  const {
    customerId,
    branchId,
    safeId,
    paymentMethod,
    paymentType,
    exchangeRate,
    dueDate,
    invoiceDate,
    processedBy,
    orderNotes,
    items,
  } = request.body;

  if (!customerId || !branchId || !safeId || !paymentMethod || !items?.length) {
    return reply.status(400).send({
      success: false,
      message: 'Eksik veya geçersiz alış faturası bilgileri.',
      errors: null,
    });
  }

  const rate = exchangeRate && exchangeRate > 0 ? exchangeRate : 1;
  const totalAmountTl = items.reduce(
    (sum, item) => sum + calcLineTotalTl(item),
    0
  );
  const totalAmountUsd = totalAmountTl / rate;

  // Fis uzerindeki TL karsiligi icin — transaction disinda, bir kez.
  const tryRate = await receiptTryRate();

  try {
    const invoice = await prisma.$transaction(async (tx) => {
      const invoiceNo = await generatePurchaseInvoiceNo(tx);
      const stockBranchId = await getDepotBranchId(tx, 'MERKEZ');

      const matchedUser = processedBy
        ? await tx.user.findFirst({ where: { name: processedBy } })
        : null;

      const createdInvoice = await tx.invoice.create({
        data: {
          invoiceNo,
          type: 'ALIS',
          customerId,
          safeId,
          branchId,
          userId: matchedUser?.id,
          paymentMethod,
          paymentType: paymentType ?? null,
          exchangeRate: rate,
          deliveryType: 'Mağazadan Teslim',
          dueDate: dueDate ? new Date(dueDate) : null,
          processedBy: processedBy ?? null,
          orderNotes: orderNotes ?? null,
          totalAmountTl,
          totalAmountUsd,
          tryRate,
          /*
           * Alis fisinin saati.
           *
           * Onceden `new Date(invoiceDate)` yaziliyordu: "2026-11-06" gibi
           * tarih-saatsiz bir metin UTC gece yarisi olarak cozulur, ekranda
           * Istanbul saatiyle her alis fisi 03:00 gorunurdu (417 canli fis).
           * buildInvoiceCreatedAt secilen TARIHI o anki Istanbul SAATIYLE
           * birlestirir — satis ucu (invoiceCreatedAt) zaten bunu kullaniyor.
           */
          ...(invoiceDate ? { createdAt: buildInvoiceCreatedAt(invoiceDate) } : {}),
          items: {
            create: items.map((item) => {
              const lineTotal = calcLineTotalTl(item);
              return {
                productId: item.productId,
                quantity: item.quantity,
                unitPrice: item.unitPrice,
                discountPercent: item.discountPercent ?? 0,
                totalPrice: lineTotal,
              };
            }),
          },
        },
        include: { items: true },
      });

      /*
       * Her alis kalemi kendi maliyetiyle bir FIFO katmani acar.
       *
       * Urunun costPrice'i ARTIK EZILMIYOR: eskiden burada
       * "costPrice: item.unitPrice" vardi ve eldeki eski, ucuz malin
       * maliyeti de son alis fiyatina ziplyordu. costPrice bundan boyle
       * yalnizca VARSAYILAN degerdir (katman yokken kullanilir), elle
       * girilir ve alis ona dokunmaz.
       */
      /*
       * Kaydedilen kalemler uzerinden doneriz (girdideki dizi uzerinden
       * degil): katmani acan kalemin id'si boylece kesin dogru baglanir,
       * ayni urunden birden fazla kalem olsa bile karismaz.
       */
      for (const kalem of createdInvoice.items) {
        await incrementStock(tx, kalem.productId, stockBranchId, kalem.quantity);

        await lotEkle(tx, {
          productId: kalem.productId,
          branchId: stockBranchId,
          quantity: kalem.quantity,
          unitCost: netAlisBirimMaliyet(kalem.unitPrice, kalem.discountPercent),
          sourceInvoiceItemId: kalem.id,
        });

        /*
         * ALIS SATIS FIYATINA DOKUNMAZ (11 Eylul 2026).
         *
         * Burada eskiden "priceUsd = alis fiyati" vardi ve her alis, urunun
         * TOPTAN SATIS fiyatini maliyete esitliyordu. Musteri 12,70 dolara
         * mal aldiginda satis fiyati da 12,70 oluyor, kar sifirlaniyordu;
         * Excel'de girilmis 15,50 / 17,00 fiyatlari siliniyordu.
         *
         * Satis fiyatini yalnizca kullanici belirler: stok karti ekrani veya
         * Excel yuklemesi. Alisin isi stok saymak ve FIFO katmani acmaktir.
         * Maliyet de ezilmez — katman zaten yukarida acildi.
         */
      }

      if (isCashLikePayment(paymentMethod)) {
        await tx.safe.update({
          where: { id: safeId },
          data: { balance: { decrement: totalAmountTl } },
        });

        await tx.transaction.create({
          data: {
            safeId,
            customerId,
            type: 'CIKIS',
            amount: totalAmountTl,
            description: `${invoiceNo} alış ödemesi (${paymentMethod})`,
          },
        });
      } else if (paymentMethod === 'Cari') {
        await tx.customer.update({
          where: { id: customerId },
          data: { balance: { decrement: totalAmountTl } },
        });
      }

      return createdInvoice;
    });

    const updatedSupplier = await prisma.customer.findUnique({
      where: { id: customerId },
      select: { id: true, code: true, name: true, balance: true },
    });

    return reply.status(201).send({
      success: true,
      data: {
        ...invoice,
        customer: updatedSupplier,
        ...(await fisBakiyesi(invoice)),
      },
      message: 'Purchase invoice created successfully.',
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Alış faturası kaydedilemedi.';
    return reply.status(500).send({
      success: false,
      message,
      errors: null,
    });
  }
});

app.get<{ Querystring: { search?: string; page?: string; limit?: string; take?: string; skip?: string } }>(
  '/api/customers',
  async (request) => {
    const { search, page, limit, take, skip } = request.query;
    const pagination = parseListPageQuery({ page, limit, take, skip });

    const where = search ? buildCustomerSearchWhere(search) : {};

    const [customers, totalCount] = await Promise.all([
      prisma.customer.findMany({
        where,
        orderBy: { name: 'asc' },
        take: pagination.limit,
        skip: pagination.skip,
      }),
      prisma.customer.count({ where }),
    ]);

    return {
      ...buildListResponse(
        customers,
        totalCount,
        pagination.limit,
        pagination.page
      ),
      message: 'Customers retrieved successfully.',
    };
  }
);

app.get('/api/customers/export/excel', async (_request, reply) => {
  const buffer = await exportCustomersExcel(prisma);
  reply.header(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  reply.header(
    'Content-Disposition',
    'attachment; filename="musteriler.xlsx"'
  );
  return buffer;
});

app.post('/api/customers/import/excel', async (request, reply) => {
  const upload = await request.file();
  if (!upload) {
    return reply.status(400).send({
      success: false,
      message: 'Excel dosyası gerekli.',
      errors: null,
    });
  }

  const buffer = await upload.toBuffer();
  const result = await importCustomersExcel(prisma, buffer);

  return {
    success: true,
    data: result,
    message: `${result.created} yeni, ${result.updated} güncellendi.`,
  };
});

app.get<{ Params: { id: string } }>('/api/customers/:id', async (request, reply) => {
  const id = Number(request.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz müşteri id.',
      errors: null,
    });
  }

  const customer = await prisma.customer.findUnique({ where: { id } });
  if (!customer) {
    return reply.status(404).send({
      success: false,
      message: 'Müşteri bulunamadı.',
      errors: null,
    });
  }

  return {
    success: true,
    data: customer,
    message: 'Customer retrieved successfully.',
  };
});

/*
 * MUSTERI KODU — ardisik sayi.
 *
 * Eski sistemde kodlar 120, 121, 122 diye gidiyordu. Buradaki uc kod
 * verilmeyince "M" + saat damgasi + iki rastgele hane uretiyordu
 * (M9624233045): okunmuyor, telefonda soylenmiyor, eski kodlarla
 * alakasiz. Musteri 15 Eylul 2026'da bildirdi.
 *
 * Kod yalnizca ETIKETTIR: fatura, tahsilat ve bakiye musteriye id ile
 * baglidir. Bu yuzden kodu degistirmek gecmis hicbir hesabi etkilemez.
 */
const SAYISAL_KOD = /^[0-9]+$/;

/** Mevcut en buyuk sayisal kodun bir fazlasi; hic yoksa 100 */
async function sonrakiMusteriKodu(tx: Prisma.TransactionClient): Promise<string> {
  const kodlar = await tx.customer.findMany({ select: { code: true } });
  let enBuyuk = 99;
  for (const { code } of kodlar) {
    if (SAYISAL_KOD.test(code)) enBuyuk = Math.max(enBuyuk, Number(code));
  }
  return String(enBuyuk + 1);
}

/**
 * Eski "M..." kodlu musterilere olusturulma sirasiyla ardisik numara verir.
 * Sayisal kodlulara dokunmaz; tekrar cagrilirsa bir sey yapmaz.
 * Tahsilat/odeme hareketlerinin ACIKLAMASINDA gecen eski kod da yeni koda
 * cevrilir ("M96... cari tahsilat" -> "212 cari tahsilat"); tutar, tarih,
 * bakiye degismez — yalnizca metindeki etiket.
 */
app.post('/api/customers/kodlari-duzelt', async () => {
  const sonuc = await prisma.$transaction(async (tx) => {
    const eskiler = await tx.customer.findMany({
      select: { id: true, code: true, name: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const duzeltilecek = eskiler.filter((c) => c.code.startsWith('M') && !SAYISAL_KOD.test(c.code));
    const degisenler: Array<{ id: number; eski: string; yeni: string; name: string }> = [];
    let aciklama = 0;
    for (const c of duzeltilecek) {
      const yeni = await sonrakiMusteriKodu(tx);
      await tx.customer.update({ where: { id: c.id }, data: { code: yeni } });
      for (const tur of ['cari tahsilat', 'cari ödeme']) {
        const r = await tx.transaction.updateMany({
          where: { customerId: c.id, description: `${c.code} ${tur}` },
          data: { description: `${yeni} ${tur}` },
        });
        aciklama += r.count;
      }
      degisenler.push({ id: c.id, eski: c.code, yeni, name: c.name });
    }
    return { degisenler, aciklama };
  });
  return {
    success: true,
    data: sonuc,
    message:
      sonuc.degisenler.length === 0
        ? 'Düzeltilecek eski kod yok.'
        : `${sonuc.degisenler.length} müşteri kodu düzeltildi (${sonuc.degisenler[0].yeni} … ${sonuc.degisenler[sonuc.degisenler.length - 1].yeni}), ${sonuc.aciklama} hareket açıklaması güncellendi.`,
  };
});

/** Ekranda dugmeyi gostermek icin: kac musteri eski "M..." kodlu */
app.get('/api/customers/eski-kod-sayisi', async () => {
  const kodlar = await prisma.customer.findMany({ select: { code: true } });
  const sayi = kodlar.filter((c) => c.code.startsWith('M') && !SAYISAL_KOD.test(c.code)).length;
  return { success: true, data: { sayi }, message: null };
});

app.post<{
  Body: {
    code?: string;
    name: string;
    contactPerson?: string;
    address?: string;
    district?: string;
    city?: string;
    email?: string;
    phone?: string;
    taxOffice?: string;
    taxNumber?: string;
    creditLimit?: number;
  };
}>('/api/customers', async (request, reply) => {
  const {
    code,
    name,
    contactPerson,
    address,
    district,
    city,
    email,
    phone,
    taxOffice,
    taxNumber,
    creditLimit,
  } = request.body ?? {};

  const trimmedName = name?.trim();
  if (!trimmedName) {
    return reply.status(400).send({
      success: false,
      message: 'Müşteri adı zorunludur.',
      errors: null,
    });
  }

  try {
    const customer = await prisma.$transaction(async (tx) => {
      const customerCode = code?.trim() || (await sonrakiMusteriKodu(tx));
      return tx.customer.create({
        data: {
          code: customerCode,
        name: trimmedName,
        contactPerson: contactPerson?.trim() || null,
        address: address?.trim() || null,
        district: district?.trim() || null,
        city: city?.trim() || null,
        email: email?.trim() || null,
        phone: phone?.trim() || null,
        taxOffice: taxOffice?.trim() || null,
        taxNumber: taxNumber?.trim() || null,
        creditLimit: creditLimit ?? 0,
        },
      });
    });

    return reply.status(201).send({
      success: true,
      data: customer,
      message: 'Müşteri oluşturuldu.',
    });
  } catch {
    return reply.status(409).send({
      success: false,
      message: 'Müşteri eklenemedi. Kod benzersiz olmalı.',
      errors: null,
    });
  }
});

app.put<{
  Params: { id: string };
  Body: {
    code?: string;
    name?: string;
    contactPerson?: string;
    address?: string;
    district?: string;
    city?: string;
    email?: string;
    phone?: string;
    taxOffice?: string;
    taxNumber?: string;
    creditLimit?: number;
  };
}>('/api/customers/:id', async (request, reply) => {
  const id = Number(request.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz müşteri id.',
      errors: null,
    });
  }

  const existing = await prisma.customer.findUnique({ where: { id } });
  if (!existing) {
    return reply.status(404).send({
      success: false,
      message: 'Müşteri bulunamadı.',
      errors: null,
    });
  }

  const {
    code,
    name,
    contactPerson,
    address,
    district,
    city,
    email,
    phone,
    taxOffice,
    taxNumber,
    creditLimit,
  } = request.body ?? {};

  if (name !== undefined && !name.trim()) {
    return reply.status(400).send({
      success: false,
      message: 'Müşteri adı boş olamaz.',
      errors: null,
    });
  }

  try {
    const customer = await prisma.customer.update({
      where: { id },
      data: {
        ...(code !== undefined ? { code: code.trim() } : {}),
        ...(name !== undefined ? { name: name.trim() } : {}),
        ...(contactPerson !== undefined
          ? { contactPerson: contactPerson.trim() || null }
          : {}),
        ...(address !== undefined ? { address: address.trim() || null } : {}),
        ...(district !== undefined ? { district: district.trim() || null } : {}),
        ...(city !== undefined ? { city: city.trim() || null } : {}),
        ...(email !== undefined ? { email: email.trim() || null } : {}),
        ...(phone !== undefined ? { phone: phone.trim() || null } : {}),
        ...(taxOffice !== undefined
          ? { taxOffice: taxOffice.trim() || null }
          : {}),
        ...(taxNumber !== undefined
          ? { taxNumber: taxNumber.trim() || null }
          : {}),
        ...(creditLimit !== undefined ? { creditLimit } : {}),
        /*
         * Bakiye bu uçtan yazılmaz. Limit ekranı kartı açıldığı andaki
         * bakiyeyi birlikte gönderiyordu; arada kesilen fiş siliniyor,
         * ortada hareket de kalmıyordu. Bakiye yalnız fiş ve tahsilatla değişir.
         */
      },
    });

    return {
      success: true,
      data: customer,
      message: 'Müşteri güncellendi.',
    };
  } catch {
    return reply.status(409).send({
      success: false,
      message: 'Güncelleme başarısız. Kod benzersiz olmalı.',
      errors: null,
    });
  }
});

app.post<{
  Body: {
    customerId: number;
    /** Kasasiz kayitta bos/null */
    safeId?: number | null;
    amount: number;
    type: 'GIRIS' | 'CIKIS';
    method?: string;
    description?: string;
    /**
     * KASASIZ CARI KAYDI (16 Eylul 2026): kasaya dokunmadan musteri lehine
     * (GIRIS = alacak) ya da aleyhine (CIKIS = borc) yazar. Acilis
     * bakiyeleri, karsilikli mahsup, iskonto icin. Kasa raporunda gorunmez.
     */
    kasasiz?: boolean;
    /**
     * Islemin TARIHI — "2026-11-06". Bos ise bugun.
     *
     * Neden gerekti: tahsilat/tediye hep "o an" kaydediliyordu; gun
     * sonunda ya da ertesi gun islenen bir odeme yanlis gune yaziliyordu
     * (musteri istegi, 6 Kasim 2026). Saat secilmez — secilen gun, kaydin
     * girildigi SAATLE birlestirilir (buildInvoiceCreatedAt): fisin gun
     * icindeki sirasi korunur, satis/alis ucu da ayni mantikla calisir.
     *
     * Fis no (ODM-YYYY-NNNN) icinde bulunulan YILA gore uretilmeye devam
     * eder; fatura tarafinda da fis no giris anindan gelir.
     */
    paymentDate?: string;
  };
}>('/api/customers/payment', async (request, reply) => {
  const { customerId, amount, type, method, description, paymentDate } = request.body;
  const kasasiz = request.body.kasasiz === true;
  const safeId = kasasiz ? null : (request.body.safeId ?? null);

  if (!customerId || (!kasasiz && !safeId) || !amount || amount <= 0 || !type) {
    return reply.status(400).send({
      success: false,
      message: 'Eksik veya geçersiz ödeme bilgileri.',
      errors: null,
    });
  }

  if (type !== 'GIRIS' && type !== 'CIKIS') {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz işlem tipi. GIRIS veya CIKIS olmalı.',
      errors: null,
    });
  }

  /*
   * Tarih gecersizse SESSIZCE bugune dusmuyoruz: bu kayit cari bakiyeyi ve
   * kasayi degistiriyor, yanlis gune yazilmasi fark edilmeden kalir.
   */
  if (paymentDate !== undefined && paymentDate !== '' && !gecerliGunMetni(paymentDate)) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz işlem tarihi. Biçim: YYYY-AA-GG.',
      errors: null,
    });
  }

  const paymentCreatedAt = paymentDate?.trim()
    ? buildInvoiceCreatedAt(paymentDate)
    : undefined;

  // Fis uzerindeki TL karsiligi icin — transaction disinda, bir kez.
  const tryRate = await receiptTryRate();

  try {
    const payment = await prisma.$transaction(async (tx) => {
      const [customer, safe] = await Promise.all([
        tx.customer.findUnique({ where: { id: customerId } }),
        safeId ? tx.safe.findUnique({ where: { id: safeId } }) : Promise.resolve(null),
      ]);

      if (!customer) {
        throw new Error('Müşteri bulunamadı.');
      }

      if (!kasasiz && !safe) {
        throw new Error('Kasa bulunamadı.');
      }

      /*
       * Kasa bakiyesi yetersizlik kontrolü kaldırıldı — kasa eksiye düşebilir.
       * Nakit fiilen kasadan çıkmışken kaydın engellenmesi, işlemin sisteme
       * hiç girilmemesine yol açıyordu; eksi bakiye rapordan takip edilir.
       */
      if (type === 'GIRIS') {
        await tx.customer.update({
          where: { id: customerId },
          data: { balance: { decrement: amount } },
        });
        if (safeId) {
          await tx.safe.update({
            where: { id: safeId },
            data: { balance: { increment: amount } },
          });
        }
      } else {
        await tx.customer.update({
          where: { id: customerId },
          data: { balance: { increment: amount } },
        });
        if (safeId) {
          await tx.safe.update({
            where: { id: safeId },
            data: { balance: { decrement: amount } },
          });
        }
      }

      const receiptNo = await generatePaymentReceiptNo(tx);

      return tx.transaction.create({
        data: {
          safeId,
          customerId,
          type,
          amount,
          tryRate,
          method: kasasiz ? null : method?.trim() || null,
          receiptNo,
          ...(paymentCreatedAt ? { createdAt: paymentCreatedAt } : {}),
          description:
            description?.trim() ||
            (kasasiz
              ? type === 'GIRIS'
                ? `${customer.code} cari alacak kaydı (kasasız)`
                : `${customer.code} cari borç kaydı (kasasız)`
              : type === 'GIRIS'
                ? `${customer.code} cari tahsilat`
                : `${customer.code} cari ödeme`),
        },
        include: {
          customer: { select: { id: true, code: true, name: true, balance: true } },
          safe: { select: { id: true, name: true, currency: true, balance: true } },
        },
      });
    });

    return reply.status(201).send({
      success: true,
      data: payment,
      message: 'Payment recorded successfully.',
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Ödeme kaydedilemedi.';
    return reply.status(500).send({
      success: false,
      message,
      errors: null,
    });
  }
});

/** Yeniden basilan tahsilat fisi icin o anki bakiye (v1.24.1) */
app.get<{ Params: { id: string } }>('/api/customers/payment/:id/bakiye', async (request, reply) => {
  const id = Number(request.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return reply.status(400).send({ success: false, message: 'Geçersiz kayıt.', errors: null });
  }
  const odeme = await prisma.transaction.findUnique({
    where: { id },
    select: { id: true, customerId: true, type: true, amount: true, createdAt: true },
  });
  if (!odeme || !odeme.customerId) {
    return reply.status(404).send({ success: false, message: 'Ödeme kaydı bulunamadı.', errors: null });
  }
  return {
    success: true,
    data: await odemeBakiyesi({ ...odeme, customerId: odeme.customerId }),
  };
});

app.get<{ Querystring: { customerId?: string; page?: string; limit?: string } }>(
  '/api/customers/payments',
  async (request) => {
    const { customerId, page, limit } = request.query;
    const pagination = parseListPageQuery({ page, limit });
    const parsedCustomerId = customerId ? Number(customerId) : undefined;

    const where: Prisma.TransactionWhereInput = {
      customerId: { not: null },
    };
    if (parsedCustomerId && Number.isFinite(parsedCustomerId) && parsedCustomerId > 0) {
      where.customerId = parsedCustomerId;
    }

    const [payments, totalCount] = await Promise.all([
      prisma.transaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: pagination.limit,
        skip: pagination.skip,
        include: {
          customer: { select: { id: true, code: true, name: true, balance: true } },
          safe: { select: { id: true, name: true, currency: true, balance: true } },
        },
      }),
      prisma.transaction.count({ where }),
    ]);

    return {
      ...buildListResponse(payments, totalCount, pagination.limit, pagination.page),
      message: 'Customer payments retrieved successfully.',
    };
  }
);

app.put<{
  Params: { id: string };
  Body: {
    customerId?: number;
    safeId?: number | null;
    amount?: number;
    type?: 'GIRIS' | 'CIKIS';
    method?: string;
    description?: string;
    /** true: kasadan cikarilip kasasiz cari kaydina cevrilir */
    kasasiz?: boolean;
    /**
     * Islemin TARIHI — "2026-11-06".
     *
     * Odeme ekrani kaydettikten sonra kutular temizlenmez; ayni fis
     * uzerinde "Kaydet"e tekrar basmak bu uca gelir. Tarih burada da
     * kabul edilmezse kullanici tarihi degistirip tekrar kaydettiginde
     * degisiklik SESSIZCE kaybolurdu.
     *
     * mergeInvoiceDate: tarih gercekten degismediyse kayda dokunulmaz;
     * degistiyse yeni gun, kaydin KENDI saatiyle birlestirilir — gun
     * icindeki sirasi bozulmaz (fatura duzenlemesiyle ayni kural).
     */
    paymentDate?: string;
  };
}>('/api/customers/payment/:id', async (request, reply) => {
  const id = Number(request.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz işlem id.',
      errors: null,
    });
  }

  const body = request.body ?? {};

  if (
    body.paymentDate !== undefined &&
    body.paymentDate !== '' &&
    !gecerliGunMetni(body.paymentDate)
  ) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz işlem tarihi. Biçim: YYYY-AA-GG.',
      errors: null,
    });
  }

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.transaction.findUnique({
        where: { id },
        include: { customer: true, safe: true },
      });

      if (!existing || !existing.customerId) {
        throw new Error('Düzenlenebilir cari ödeme kaydı bulunamadı.');
      }

      /*
       * Nakit satışın kasa satırı bir cari tahsilat değildir. Buradan
       * tutarı değiştirmek, kasadaki parayı cari bakiyeye de yazar ve
       * müşterinin borcu kendiliğinden kayar.
       */
      if (existing.description.includes('satış tahsilatı')) {
        throw new Error(
          'Bu kayıt bir satış tahsilatı. Tutarı buradan değiştirmek cari bakiyeyi bozar; satış fişini düzenleyin.'
        );
      }

      const nextCustomerId = body.customerId ?? existing.customerId;
      // kasasiz=true -> kasadan cikarilir; kasasiz=false + safeId -> kasaya baglanir
      const nextSafeId =
        body.kasasiz === true ? null : (body.safeId ?? existing.safeId ?? null);
      const nextKasasiz = nextSafeId == null;
      const nextAmount = body.amount ?? existing.amount;
      const nextType = body.type ?? existing.type;
      const nextDescription =
        body.description !== undefined
          ? body.description.trim() ||
            (nextType === 'GIRIS'
              ? `${existing.customer!.code} cari tahsilat`
              : `${existing.customer!.code} cari ödeme`)
          : existing.description;

      if (!nextCustomerId || !nextAmount || nextAmount <= 0) {
        throw new Error('Müşteri ve tutar zorunludur.');
      }

      if (nextType !== 'GIRIS' && nextType !== 'CIKIS') {
        throw new Error('Geçersiz işlem tipi.');
      }

      const [nextCustomer, nextSafe] = await Promise.all([
        tx.customer.findUnique({ where: { id: nextCustomerId } }),
        nextSafeId ? tx.safe.findUnique({ where: { id: nextSafeId } }) : Promise.resolve(null),
      ]);

      if (!nextCustomer) throw new Error('Müşteri bulunamadı.');
      if (!nextKasasiz && !nextSafe) throw new Error('Kasa bulunamadı.');

      // Eski etkiyi geri al (kasasiz kayitta kasa yoktur)
      if (existing.type === 'GIRIS') {
        await tx.customer.update({
          where: { id: existing.customerId },
          data: { balance: { increment: existing.amount } },
        });
        if (existing.safeId) {
          await tx.safe.update({
            where: { id: existing.safeId },
            data: { balance: { decrement: existing.amount } },
          });
        }
      } else {
        await tx.customer.update({
          where: { id: existing.customerId },
          data: { balance: { decrement: existing.amount } },
        });
        if (existing.safeId) {
          await tx.safe.update({
            where: { id: existing.safeId },
            data: { balance: { increment: existing.amount } },
          });
        }
      }

      // Yeni etkiyi uygula
      if (nextType === 'GIRIS') {
        await tx.customer.update({
          where: { id: nextCustomerId },
          data: { balance: { decrement: nextAmount } },
        });
        if (nextSafeId) {
          await tx.safe.update({
            where: { id: nextSafeId },
            data: { balance: { increment: nextAmount } },
          });
        }
      } else {
        // Kasa eksiye düşebilir — bkz. ödeme oluşturma ucundaki not
        await tx.customer.update({
          where: { id: nextCustomerId },
          data: { balance: { increment: nextAmount } },
        });
        if (nextSafeId) {
          await tx.safe.update({
            where: { id: nextSafeId },
            data: { balance: { decrement: nextAmount } },
          });
        }
      }

      // Eski kayıtlarda fiş no yoksa düzenleme sırasında seriye dahil edilir
      const receiptNo =
        existing.receiptNo ?? (await generatePaymentReceiptNo(tx));

      return tx.transaction.update({
        where: { id },
        data: {
          customerId: nextCustomerId,
          safeId: nextSafeId,
          amount: nextAmount,
          type: nextType,
          receiptNo,
          ...(nextKasasiz
            ? { method: null }
            : body.method !== undefined
              ? { method: body.method.trim() || null }
              : {}),
          ...(body.paymentDate?.trim()
            ? { createdAt: mergeInvoiceDate(existing.createdAt, body.paymentDate) }
            : {}),
          description: nextDescription,
        },
        include: {
          customer: { select: { id: true, code: true, name: true, balance: true } },
          safe: { select: { id: true, name: true, currency: true, balance: true } },
        },
      });
    });

    return {
      success: true,
      data: updated,
      message: 'Ödeme güncellendi.',
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Ödeme güncellenemedi.';
    return reply.status(500).send({
      success: false,
      message,
      errors: null,
    });
  }
});

app.get<{
  Querystring: {
    search?: string;
    customerId?: string;
    exchangeRate?: string;
    page?: string;
    limit?: string;
    context?: string;
    prioritizeProductId?: string;
  };
}>('/api/sales/products', async (request, reply) => {
  const {
    search,
    customerId,
    exchangeRate: exchangeRateQuery,
    page: pageQuery,
    limit: limitQuery,
    context: contextQuery,
    prioritizeProductId: prioritizeQuery,
  } = request.query;

  const parsedCustomerId = customerId ? Number(customerId) : null;
  const parsedPrioritizeId = prioritizeQuery ? Number(prioritizeQuery) : null;
  const rate =
    exchangeRateQuery && Number(exchangeRateQuery) > 0
      ? Number(exchangeRateQuery)
      : 1;
  const page = Math.max(1, Number(pageQuery) || 1);
  const limit = Math.min(Math.max(Number(limitQuery) || 100, 1), 200);
  const contextRaw = (contextQuery ?? 'sales').toLowerCase();
  const context =
    contextRaw === 'purchase' || contextRaw === 'return' ? contextRaw : 'sales';

  try {
    const result = await searchProductsForF2({
      search,
      page,
      limit,
      customerId:
        parsedCustomerId && !Number.isNaN(parsedCustomerId) ? parsedCustomerId : null,
      context,
      rate,
      prioritizeProductId:
        parsedPrioritizeId && parsedPrioritizeId > 0 ? parsedPrioritizeId : null,
    });

    return {
      success: true,
      data: result.data,
      totalCount: result.totalCount,
      page: result.page,
      limit: result.limit,
      message: 'Products retrieved successfully.',
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Ürün araması başarısız.';
    return reply.status(500).send({
      success: false,
      data: [],
      totalCount: 0,
      message,
    });
  }
});

app.post<{
  Body: {
    customerId: number;
    branchId: number;
    safeId: number;
    paymentMethod: string;
    paymentType?: string;
    exchangeRate: number;
    deliveryType?: string;
    dueDate?: string;
    invoiceDate?: string;
    isPreOrder?: boolean;
    processedBy?: string;
    orderNotes?: string;
    items: StoreItem[];
  };
}>('/api/sales/store', async (request, reply) => {
  const {
    customerId: rawCustomerId,
    branchId,
    safeId,
    paymentMethod,
    paymentType,
    exchangeRate,
    deliveryType,
    dueDate,
    invoiceDate,
    isPreOrder = false,
    processedBy,
    orderNotes,
    items,
  } = request.body;

  const customerId = Number(rawCustomerId);
  const parsedBranchId = Number(branchId);
  const parsedSafeId = Number(safeId);

  if (
    !Number.isFinite(customerId) ||
    customerId <= 0 ||
    !Number.isFinite(parsedBranchId) ||
    parsedBranchId <= 0 ||
    !Number.isFinite(parsedSafeId) ||
    parsedSafeId <= 0 ||
    !paymentMethod ||
    !items?.length
  ) {
    return reply.status(400).send({
      success: false,
      message: 'Eksik veya geçersiz istek gövdesi.',
      errors: null,
    });
  }

  const customer = await prisma.customer.findUnique({
    where: { id: customerId },
    select: { id: true, code: true, name: true, balance: true },
  });

  if (!customer) {
    return reply.status(400).send({
      success: false,
      message: 'Seçilen müşteri bulunamadı. Lütfen listeden müşteri seçin.',
      errors: null,
    });
  }

  const rate = exchangeRate > 0 ? Number(exchangeRate) : 1;
  const normalizedItems = items.map(normalizeStoreItem);
  const totalAmountTl = roundMoney(
    normalizedItems.reduce((sum, item) => sum + calcLineTotalTl(item), 0)
  );
  const totalAmountUsd = roundMoney(totalAmountTl / rate);
  const invoiceCreatedAt = buildInvoiceCreatedAt(invoiceDate);

  // Fis uzerindeki TL karsiligi icin — transaction disinda, bir kez.
  const tryRate = await receiptTryRate();

  try {
    const invoice = await prisma.$transaction(async (tx) => {
      const invoiceNo = await generateInvoiceNo(tx);

      const matchedUser = processedBy
        ? await tx.user.findFirst({ where: { name: processedBy } })
        : null;

      const createdInvoice = await tx.invoice.create({
        data: {
          invoiceNo,
          type: 'SATIS',
          customerId: customer.id,
          safeId: parsedSafeId,
          branchId: parsedBranchId,
          userId: matchedUser?.id,
          paymentMethod,
          paymentType: paymentType ?? null,
          exchangeRate: rate,
          deliveryType: deliveryType ?? 'Mağazadan Teslim',
          dueDate: dueDate ? new Date(dueDate) : null,
          isPreOrder,
          processedBy: processedBy ?? null,
          orderNotes: orderNotes ?? null,
          totalAmountTl,
          totalAmountUsd,
          tryRate,
          createdAt: invoiceCreatedAt,
          items: {
            create: normalizedItems.map((item) => {
              const lineTotal = calcLineTotalTl(item);
              return {
                productId: item.productId,
                quantity: item.quantity,
                unitPrice: roundMoney(item.unitPrice),
                discountPercent: item.discountPercent ?? 0,
                totalPrice: lineTotal,
              };
            }),
          },
        },
        include: {
          items: true,
          customer: { select: { id: true, code: true, name: true } },
        },
      });

      if (!isPreOrder) {
        const stockBranchId = await getDepotBranchId(tx, 'MERKEZ');

        /*
         * Kaydedilen kalemler uzerinden doneriz: her satirin maliyeti
         * kendi id'sine yazilacak.
         */
        for (const kalem of createdInvoice.items) {
          const stockKey = {
            productId_branchId: {
              productId: kalem.productId,
              branchId: stockBranchId,
            },
          };

          const stock = await tx.productStock.findUnique({ where: stockKey });

          if (stock) {
            await tx.productStock.update({
              where: stockKey,
              data: {
                quantity: { decrement: kalem.quantity },
              },
            });
          } else {
            await tx.productStock.create({
              data: {
                productId: kalem.productId,
                branchId: stockBranchId,
                quantity: -kalem.quantity,
              },
            });
          }

          /*
           * FIFO: en eski katmandan tuket ve satirin maliyetini DONDUR.
           *
           * Bu olmadan kar raporu urunun GUNCEL costPrice'ini kullaniyor,
           * kapanmis aylarin kari her yeni alista geriye donuk
           * degisiyordu. Artik satis anindaki maliyet satirda kalir.
           */
          const urun = await tx.product.findUnique({
            where: { id: kalem.productId },
            select: { costPrice: true },
          });

          const birimMaliyet = await lotTuket(tx, {
            productId: kalem.productId,
            branchId: stockBranchId,
            quantity: kalem.quantity,
            varsayilanMaliyet: urun?.costPrice ?? 0,
          });

          await tx.invoiceItem.update({
            where: { id: kalem.id },
            data: { unitCost: birimMaliyet },
          });
        }
      }

      /*
       * Ön sipariş: yalnızca sipariş kaydıdır. Cari bakiyeye ve kasaya
       * HİÇBİR kayıt düşmez; mali etki "Stok Düş (Ön Siparişi Tamamla)"
       * adımında (/fulfill) işlenir.
       */
      if (isPreOrder) {
        return createdInvoice;
      }

      if (isCashLikePayment(paymentMethod)) {
        await tx.safe.update({
          where: { id: parsedSafeId },
          data: { balance: { increment: totalAmountTl } },
        });

        await tx.transaction.create({
          data: {
            safeId: parsedSafeId,
            customerId: customer.id,
            type: 'GIRIS',
            amount: totalAmountTl,
            description: `${invoiceNo} satış tahsilatı (${paymentMethod})`,
            createdAt: invoiceCreatedAt,
          },
        });
      } else if (paymentMethod === 'Cari') {
        await tx.customer.update({
          where: { id: customer.id },
          data: { balance: { increment: totalAmountTl } },
        });
      }

      return createdInvoice;
    });

    const updatedCustomer = await prisma.customer.findUnique({
      where: { id: customer.id },
      select: { id: true, code: true, name: true, balance: true },
    });
    return reply.status(201).send({
      success: true,
      data: {
        ...invoice,
        customer: updatedCustomer ?? customer,
        ...(await fisBakiyesi(invoice)),
      },
      message: 'Invoice created successfully.',
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Satış kaydedilemedi.';
    return reply.status(500).send({
      success: false,
      message,
      errors: null,
    });
  }
});

app.post<{
  Body: {
    customerId: number;
    branchId: number;
    safeId: number;
    /** Açık = Cari, Kapalı = Nakit (kasadan çıkış) */
    paymentMethod?: string;
    exchangeRate?: number;
    originalInvoiceId: number;
    orderNotes?: string;
    /** @deprecated Satır bazlı isChinaReturn kullanın */
    isDefective?: boolean;
    items: StoreItem[];
  };
}>('/api/sales/return', async (request, reply) => {
  const {
    customerId,
    branchId,
    safeId,
    paymentMethod: bodyPaymentMethod,
    exchangeRate,
    originalInvoiceId,
    orderNotes: bodyOrderNotes,
    isDefective,
    items,
  } = request.body;

  const paymentMethod =
    bodyPaymentMethod === 'Nakit' ||
    bodyPaymentMethod === 'EFT/Havale' ||
    bodyPaymentMethod === 'Kart'
      ? bodyPaymentMethod
      : 'Cari';

  if (
    !customerId ||
    !branchId ||
    !safeId ||
    !originalInvoiceId ||
    !items?.length
  ) {
    return reply.status(400).send({
      success: false,
      message: 'Müşteri, şube, kasa, kaynak fatura ve iade kalemleri zorunludur.',
      errors: null,
    });
  }

  // Fis uzerindeki TL karsiligi icin — transaction disinda, bir kez.
  const tryRate = await receiptTryRate();

  try {
    const invoice = await prisma.$transaction(async (tx) => {
      const sourceInvoice = await tx.invoice.findUnique({
        where: { id: originalInvoiceId },
        include: { items: true },
      });

      if (!sourceInvoice || sourceInvoice.type !== 'SATIS') {
        throw new Error('Kaynak satış faturası bulunamadı.');
      }
      if (sourceInvoice.deletedAt) {
        throw new Error('Kaynak satış faturası silinmiş.');
      }
      /*
       * Teslim bekleyen on siparisin iadesi: stok hic dusmemisken iadeyle
       * ARTAR, cari hic borclanmamisken alacaklanir. Ekran bu fisleri
       * zaten listelemez (findReturnableInvoiceItem); burasi ikinci kilit.
       */
      if (sourceInvoice.isPreOrder) {
        throw new Error('Teslim edilmemiş ön sipariş iade edilemez; önce "Stok Düş" ile tamamlayın.');
      }

      if (sourceInvoice.customerId !== customerId) {
        throw new Error('Seçilen fatura bu müşteriye ait değil.');
      }

      const sourceItemMap = new Map(
        sourceInvoice.items.map((line) => [line.id, line])
      );

      const normalizedItems: StoreItem[] = [];

      for (const item of items) {
        if (!item.sourceInvoiceItemId || item.quantity <= 0) {
          throw new Error('Her iade satırı için geçerli miktar ve fatura kalemi seçin.');
        }
      }

      for (const item of items) {
        const sourceLine = sourceItemMap.get(item.sourceInvoiceItemId!);
        if (!sourceLine) {
          throw new Error('İade kalemi kaynak faturada bulunamadı.');
        }

        normalizedItems.push({
          productId: sourceLine.productId,
          quantity: item.quantity,
          unitPrice: roundMoney(
            sourceLine.unitPrice * (1 - sourceLine.discountPercent / 100)
          ),
          isChinaReturn: item.isChinaReturn ?? isDefective ?? false,
          sourceInvoiceItemId: sourceLine.id,
        });
      }

      const totalAmountTl = normalizedItems.reduce(
        (sum, item) => sum + item.quantity * item.unitPrice,
        0
      );
      const rate =
        exchangeRate && exchangeRate > 0
          ? exchangeRate
          : sourceInvoice.exchangeRate > 0
            ? sourceInvoice.exchangeRate
            : 1;
      const totalAmountUsd = totalAmountTl / rate;

      const invoiceNo = await generateReturnInvoiceNo(tx);
      const merkezDepoId = await getDepotBranchId(tx, 'MERKEZ');
      const cinIadeDepoId = await getDepotBranchId(tx, 'CIN_IADE');

      const createdInvoice = await tx.invoice.create({
        data: {
          invoiceNo,
          type: 'IADE',
          customerId,
          safeId,
          branchId,
          paymentMethod,
          exchangeRate: rate,
          deliveryType: 'Mağazadan Teslim',
          totalAmountTl,
          totalAmountUsd,
          tryRate,
          originalInvoiceId: sourceInvoice.id,
          orderNotes: [bodyOrderNotes?.trim(), `Kaynak fatura: ${sourceInvoice.invoiceNo}`]
            .filter(Boolean)
            .join(' · '),
          items: {
            create: normalizedItems.map((item) => ({
              productId: item.productId,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              totalPrice: item.quantity * item.unitPrice,
              sourceInvoiceItemId: item.sourceInvoiceItemId,
              isChinaReturn: item.isChinaReturn ?? false,
            })),
          },
        },
        include: { items: true },
      });

      /*
       * Iade: mal geri geliyor, FIFO katmani da geri konuyor.
       *
       * Maliyet, iade edilen SATIS kaleminin dondurulmus maliyetinden
       * alinir (sourceInvoiceItemId). Boylece mal hangi maliyetle
       * cikmissa ayni maliyetle geri girer ve iade, kar raporunu
       * bozmaz. Kaynak kalem yoksa urunun varsayilan maliyeti kullanilir.
       */
      for (const kalem of createdInvoice.items) {
        const stockBranchId = kalem.isChinaReturn ? cinIadeDepoId : merkezDepoId;
        await incrementStock(tx, kalem.productId, stockBranchId, kalem.quantity);

        const urun = await tx.product.findUnique({
          where: { id: kalem.productId },
          select: { costPrice: true },
        });

        const iadeMaliyeti = await lotIadeIleGeriKoy(tx, {
          productId: kalem.productId,
          branchId: stockBranchId,
          quantity: kalem.quantity,
          maliyetKaynagiKalemId: kalem.sourceInvoiceItemId,
          katmanKalemId: kalem.id,
          customerId: createdInvoice.customerId,
          varsayilanMaliyet: urun?.costPrice ?? 0,
        });
        // Kar raporu iadeyi, stoga girdigi bu maliyetle geri duser
        await tx.invoiceItem.update({
          where: { id: kalem.id },
          data: { unitCost: iadeMaliyeti },
        });
      }

      if (paymentMethod === 'Cari') {
        await tx.customer.update({
          where: { id: customerId },
          data: { balance: { decrement: totalAmountTl } },
        });
      } else if (isCashLikePayment(paymentMethod)) {
        const safe = await tx.safe.findUnique({ where: { id: safeId } });
        if (!safe) throw new Error('Kasa bulunamadı.');
        // Kasa eksiye düşebilir — yetersiz bakiye iadeyi engellemez
        await tx.safe.update({
          where: { id: safeId },
          data: { balance: { decrement: totalAmountTl } },
        });
        await tx.transaction.create({
          data: {
            safeId,
            customerId,
            type: 'CIKIS',
            amount: totalAmountTl,
            description: `${invoiceNo} iade ödemesi (${paymentMethod})`,
          },
        });
      }

      return createdInvoice;
    });

    return reply.status(201).send({
      success: true,
      data: invoice,
      message: 'Return recorded successfully.',
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'İade kaydedilemedi.';
    return reply.status(500).send({
      success: false,
      message,
      errors: null,
    });
  }
});

app.post<{
  Body: {
    customerId: number;
    branchId: number;
    safeId: number;
    paymentMethod?: string;
    exchangeRate?: number;
    items: Array<{
      productId: number;
      quantity: number;
      unitPrice: number;
      isChinaReturn?: boolean;
    }>;
    note?: string;
  };
}>('/api/sales/return-discretionary', async (request, reply) => {
  const {
    customerId,
    branchId,
    safeId,
    paymentMethod: bodyPaymentMethod,
    exchangeRate,
    items,
    note,
  } = request.body;

  const paymentMethod =
    bodyPaymentMethod === 'Nakit' ||
    bodyPaymentMethod === 'EFT/Havale' ||
    bodyPaymentMethod === 'Kart'
      ? bodyPaymentMethod
      : 'Cari';

  if (!customerId || !branchId || !safeId || !items?.length) {
    return reply.status(400).send({
      success: false,
      message: 'Müşteri, şube, kasa ve iade kalemleri zorunludur.',
      errors: null,
    });
  }

  // Fis uzerindeki TL karsiligi icin — transaction disinda, bir kez.
  const tryRate = await receiptTryRate();

  try {
    const invoice = await prisma.$transaction(async (tx) => {
      const normalizedItems = items
        .filter((item) => item.productId && item.quantity > 0)
        .map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          isChinaReturn: item.isChinaReturn ?? false,
        }));

      if (normalizedItems.length === 0) {
        throw new Error('Geçerli iade kalemi bulunamadı.');
      }

      for (const item of normalizedItems) {
        const product = await tx.product.findUnique({ where: { id: item.productId } });
        if (!product) {
          throw new Error(`Ürün bulunamadı (id: ${item.productId}).`);
        }

        /*
         * Bu müşteriye satılmış malın üstüne çıkılamaz. Satış kaydı
         * hiç yoksa (eski sistemden kalan iade) engel yok.
         */
        const [satis, iade] = await Promise.all([
          tx.invoiceItem.aggregate({
            where: {
              productId: item.productId,
              invoice: {
                type: 'SATIS',
                customerId,
                isPreOrder: false,
                deletedAt: null,
              },
            },
            _sum: { quantity: true },
          }),
          tx.invoiceItem.aggregate({
            where: {
              productId: item.productId,
              invoice: { type: 'IADE', customerId, deletedAt: null },
            },
            _sum: { quantity: true },
          }),
        ]);
        const satilan = satis._sum.quantity ?? 0;
        const iadeEdilen = iade._sum.quantity ?? 0;
        if (satilan > 0 && iadeEdilen + item.quantity > satilan + 1e-6) {
          throw new Error(
            `${product.sku} bu müşteriye ${satilan} adet satılmış, ${iadeEdilen} adet iade alınmış. Fazlası iade edilemez.`
          );
        }
      }

      const rate = exchangeRate && exchangeRate > 0 ? exchangeRate : 1;
      const totalAmountTl = normalizedItems.reduce(
        (sum, item) => sum + item.quantity * item.unitPrice,
        0
      );
      const totalAmountUsd = totalAmountTl / rate;

      const invoiceNo = await generateReturnInvoiceNo(tx);
      const merkezDepoId = await getDepotBranchId(tx, 'MERKEZ');
      const cinIadeDepoId = await getDepotBranchId(tx, 'CIN_IADE');

      const createdInvoice = await tx.invoice.create({
        data: {
          invoiceNo,
          type: 'IADE',
          customerId,
          safeId,
          branchId,
          paymentMethod,
          exchangeRate: rate,
          deliveryType: 'Mağazadan Teslim',
          totalAmountTl,
          totalAmountUsd,
          tryRate,
          /*
           * Otomatik "insiyatif iade" metni KALDIRILDI (11 Eylul 2026).
           *
           * Musterinin bizde satis kaydi olmayan bir urunu iade etmesi
           * olagan bir durum: firmalar eski sistemlerinden gecerken o
           * donemde sattiklari mali iade aliyorlar. Bunu her faturaya
           * aciklama olarak yazmak fisi kirletiyordu. Kullanici aciklama
           * yazdiysa o yazilir, yazmadiysa bos kalir.
           */
          orderNotes: note?.trim() || null,
          items: {
            create: normalizedItems.map((item) => ({
              productId: item.productId,
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              totalPrice: item.quantity * item.unitPrice,
              isChinaReturn: item.isChinaReturn ?? false,
            })),
          },
        },
        include: { items: true },
      });

      // Iade: mal geri geliyor, katman da geri konuyor (bkz. yukarisi)
      for (const kalem of createdInvoice.items) {
        const stockBranchId = kalem.isChinaReturn ? cinIadeDepoId : merkezDepoId;
        await incrementStock(tx, kalem.productId, stockBranchId, kalem.quantity);

        const urun = await tx.product.findUnique({
          where: { id: kalem.productId },
          select: { costPrice: true },
        });

        const iadeMaliyeti = await lotIadeIleGeriKoy(tx, {
          productId: kalem.productId,
          branchId: stockBranchId,
          quantity: kalem.quantity,
          maliyetKaynagiKalemId: kalem.sourceInvoiceItemId,
          katmanKalemId: kalem.id,
          customerId: createdInvoice.customerId,
          varsayilanMaliyet: urun?.costPrice ?? 0,
        });
        // Kar raporu iadeyi, stoga girdigi bu maliyetle geri duser
        await tx.invoiceItem.update({
          where: { id: kalem.id },
          data: { unitCost: iadeMaliyeti },
        });
      }

      if (paymentMethod === 'Cari') {
        await tx.customer.update({
          where: { id: customerId },
          data: { balance: { decrement: totalAmountTl } },
        });
      } else if (isCashLikePayment(paymentMethod)) {
        const safe = await tx.safe.findUnique({ where: { id: safeId } });
        if (!safe) throw new Error('Kasa bulunamadı.');
        // Kasa eksiye düşebilir — yetersiz bakiye iadeyi engellemez
        await tx.safe.update({
          where: { id: safeId },
          data: { balance: { decrement: totalAmountTl } },
        });
        await tx.transaction.create({
          data: {
            safeId,
            customerId,
            type: 'CIKIS',
            amount: totalAmountTl,
            description: `${invoiceNo} iade ödemesi (${paymentMethod})`,
          },
        });
      }

      return createdInvoice;
    });

    return reply.status(201).send({
      success: true,
      data: { ...invoice, ...(await fisBakiyesi(invoice)) },
      message: 'Discretionary return recorded successfully.',
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'İnsiyatif iade kaydedilemedi.';
    return reply.status(500).send({
      success: false,
      message,
      errors: null,
    });
  }
});

/** Ayni anda gelen iki "urun olustur" istegi sirayla islensin (tek pod) */
let urunOlusturmaSirasi: Promise<unknown> = Promise.resolve();

app.post<{
  Body: {
    /** Ayni adda urun varken kullanici bilerek "yine de ac" dedi */
    mukerrerOnay?: boolean;
    sku?: string;
    name: string;
    costPrice: number;
    priceTl?: number;
    barcode?: string;
    priceUsd?: number;
    priceUsd2?: number;
    initialQuantity?: number;
    categoryId?: number;
    brand?: string;
    model?: string;
    brandModelId?: number;
    color?: string;
    appearance?: string;
    quality?: string;
    rbmPrice?: number;
    compatibleWith?: string | null;
    description?: string;
  };
}>('/api/products', async (request, reply) => {
  const {
    sku,
    name,
    costPrice,
    priceTl,
    barcode,
    priceUsd,
    priceUsd2,
    initialQuantity,
    categoryId,
    brand,
    model,
    brandModelId,
    color,
    appearance,
    quality,
    rbmPrice,
    description,
    compatibleWith,
  } = request.body;

  if (!name?.trim() || costPrice == null || priceUsd == null) {
    return reply.status(400).send({
      success: false,
      message: 'Stok adı, alış fiyatı (USD) ve Satış 1 (USD) zorunludur.',
      errors: null,
    });
  }

  if (
    costPrice < 0 ||
    priceUsd < 0 ||
    (priceUsd2 != null && priceUsd2 < 0) ||
    (rbmPrice != null && rbmPrice < 0)
  ) {
    return reply.status(400).send({
      success: false,
      message: 'Fiyatlar negatif olamaz.',
      errors: null,
    });
  }

  // Onceki urun kaydi bitmeden baslama — cift tiklamada ikinci istek,
  // birincinin actigi karti gorup uyarsin
  const oncekiKayit = urunOlusturmaSirasi;
  let sirayiBirak = () => {};
  urunOlusturmaSirasi = new Promise<void>((bitti) => {
    sirayiBirak = bitti;
  });
  await oncekiKayit;

  try {
  /*
   * Stok kodu boş bırakılırsa kategoriye göre kısa kod üretilir (TEL00001).
   * Kullanıcı elle kod yazmışsa ona dokunulmaz — eski kayıtlarla ve dış
   * sistemlerle uyum için bu kapı açık kalıyor.
   */
  let resolvedSku = sku?.trim() ?? '';
  if (!resolvedSku) {
    const categoryName =
      categoryId && categoryId > 0
        ? (
            await prisma.category.findUnique({
              where: { id: categoryId },
              select: { name: true },
            })
          )?.name
        : null;
    resolvedSku = await nextSkuForCategory(prisma, categoryName);
  }
  const resolvedPriceUsd = priceUsd != null && priceUsd >= 0 ? priceUsd : 0;
  // Satış 2 boşsa Satış 1 ile aynı
  const resolvedPriceUsd2 =
    priceUsd2 != null && priceUsd2 > 0 ? priceUsd2 : resolvedPriceUsd;
  const resolvedPriceTl =
    resolvedPriceUsd > 0
      ? resolvedPriceUsd
      : priceTl != null && priceTl >= 0
        ? priceTl
        : 0;

  try {
    let resolvedBrand = brand?.trim() || null;
    let resolvedModel = model?.trim() || null;
    let resolvedBrandModelId: number | null = null;

    if (brandModelId && brandModelId > 0) {
      const brandModel = await prisma.brandModel.findUnique({
        where: { id: brandModelId },
      });
      if (!brandModel) {
        return reply.status(400).send({
          success: false,
          message: 'Seçilen model tanımı bulunamadı.',
          errors: null,
        });
      }
      resolvedBrandModelId = brandModel.id;
      if (brandModel.kind === 'MODEL') {
        resolvedModel = brandModel.name;
      } else if (!resolvedBrand) {
        resolvedBrand = brandModel.name;
      }
    }

    /*
     * MUKERRER URUN KORUMASI (11 Aralik 2026). Ayni adla ikinci kart
     * sessizce aciliyordu; stok ve satis iki karta bolunuyordu. Ayni ad,
     * farkli renk/kalite mesru olabildigi icin engel degil SORU: ekran
     * mevcut kartlari gosterir, kullanici isterse mukerrerOnay ile acar.
     */
    const temizAd = name.replace(/\s+/g, ' ').trim();
    const benzerler = request.body.mukerrerOnay
      ? []
      : (
          await prisma.product.findMany({
            where: AKTIF_URUN_FILTRESI,
            select: { id: true, sku: true, name: true, color: true, quality: true },
          })
        )
          .filter((u) => urunAdiAnahtari(u.name) === urunAdiAnahtari(temizAd))
          .slice(0, 10);
    if (benzerler.length > 0) {
      return reply.status(409).send({
        success: false,
        message: `Bu adda ürün zaten var: ${benzerler.map((b) => b.sku).join(', ')}`,
        errors: { kod: 'MUKERRER_URUN', urunler: benzerler },
      });
    }

    const yeniKartKaynagi = await stokKaynagi(request);
    const product = await prisma.$transaction(async (tx) => {
      const created = await tx.product.create({
        data: {
          sku: resolvedSku,
          name: temizAd,
          costPrice,
          priceTl: resolvedPriceTl,
          priceUsd: resolvedPriceUsd,
          priceUsd2: resolvedPriceUsd2,
          barcode: barcode?.trim() || null,
          categoryId: categoryId ?? null,
          brand: resolvedBrand,
          model: resolvedModel,
          brandModelId: resolvedBrandModelId,
          color: color?.trim() || null,
          appearance: appearance?.trim() || null,
          quality: quality?.trim() || null,
          rbmPrice: rbmPrice ?? 0,
          description: description?.trim() || null,
          compatibleWith: normalizeCompatibleList(compatibleWith),
        },
      });

      const merkezDepoId = await getDepotBranchId(tx, 'MERKEZ');
      const baslangicStok = initialQuantity ?? 0;
      await tx.productStock.create({
        data: {
          productId: created.id,
          branchId: merkezDepoId,
          quantity: baslangicStok,
        },
      });
      // Baslangic adedi fatura olusturmaz; katmani burada acilir ki ilk
      // satista maliyet bulunsun (Excel yuklemesiyle ayni kural)
      await katmanlariStogaEsitle(tx, created.id, merkezDepoId, baslangicStok, costPrice);
      await stokHareketiYaz(tx, {
        productId: created.id,
        branchId: merkezDepoId,
        tur: 'YENI_KART',
        once: 0,
        sonra: baslangicStok,
        kaynak: yeniKartKaynagi,
      });

      await tx.productStock.create({
        data: {
          productId: created.id,
          branchId: await getDepotBranchId(tx, 'CIN_IADE'),
          quantity: 0,
        },
      });

      return created;
    });

    return reply.status(201).send({
      success: true,
      data: product,
      message: 'Product created successfully.',
    });
  } catch {
    return reply.status(409).send({
      success: false,
      message: 'Ürün eklenemedi. SKU veya barkod benzersiz olmalı.',
      errors: null,
    });
  }
  } finally {
    sirayiBirak();
  }
});

app.get<{
  Querystring: {
    search?: string;
    page?: string;
    limit?: string;
    take?: string;
    skip?: string;
    categoryId?: string;
    brand?: string;
    model?: string;
    color?: string;
    appearance?: string;
    depot?: string;
  };
}>(
  '/api/products',
  async (request) => {
    const { search, page, limit, take, skip, categoryId, brand, model, color, appearance, depot } =
      request.query;
    const pagination = parseListPageQuery({ page, limit, take, skip });

    const where = buildProductListWhere({
      search,
      categoryId,
      brand,
      model,
      color,
      appearance,
      depot,
    });

    const [products, totalCount] = await Promise.all([
      prisma.product.findMany({
        where,
        orderBy: { name: 'asc' },
        take: pagination.limit,
        skip: pagination.skip,
        include: {
          category: { select: { id: true, name: true } },
          stocks: {
            include: {
              branch: {
                select: { id: true, name: true, type: true },
              },
            },
          },
        },
      }),
      prisma.product.count({ where }),
    ]);

    return {
      ...buildListResponse(
        products,
        totalCount,
        pagination.limit,
        pagination.page
      ),
      message: 'Products retrieved successfully.',
    };
  }
);

app.get<{
  Querystring: {
    search?: string;
    categoryId?: string;
    brand?: string;
    model?: string;
    color?: string;
    appearance?: string;
    depot?: string;
  };
}>('/api/products/export/excel', async (request, reply) => {
  // Ekrandaki filtrenin aynısı uygulanır; filtre yoksa tüm liste iner.
  const where = buildProductListWhere(request.query);
  const buffer = await exportProductsExcel(prisma, where);
  reply.header(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  reply.header(
    'Content-Disposition',
    'attachment; filename="stoklar.xlsx"'
  );
  return buffer;
});

/*
 * Yukleme oncesi on kontrol — dosya okunur, sayilir, HICBIR SEY YAZILMAZ.
 * Ekran once buraya gonderir; ATLANACAK satir varsa
 * kullaniciya sorar, onaylarsa asagidaki gercek yukleme ucunu cagirir.
 */
app.post('/api/products/import/excel/kontrol', async (request, reply) => {
  const upload = await request.file();
  if (!upload) {
    return reply.status(400).send({
      success: false,
      message: 'Excel dosyası gerekli.',
      errors: null,
    });
  }
  const buffer = await upload.toBuffer();
  const sonuc = await excelOnKontrol(prisma, buffer);
  return { success: true, data: sonuc, message: null };
});

/*
 * STOK EXCEL YUKLEMESI — ARKA PLANDA.
 *
 * 15 Eylul 2026, provada: 5.439 satirlik yukleme tarayiciya hic "bitti"
 * diyemedi. Sunucu ile tarayici arasinda Cloudflare var ve 100 saniyede
 * yanit gelmezse baglantiyi kesiyor; sunucuda dakikalar suren bir is o
 * yoldan sonuc donduremez. Kullanici "yuklendi mi?" diye sorup duruyordu.
 *
 * Artik istek dosyayi alir, isi kuyruga koyar ve HEMEN is numarasi doner.
 * Ekran /durum/:id ile ilerlemeyi sorar. Baglanti kopsa da is surer, sayfa
 * yenilense de sonuc durur (is bir saat bellekte kalir). Ayni anda tek
 * yukleme calisir; ikincisi reddedilir — iki yukleme birbirinin
 * uzerine yazmasin.
 *
 * Pod yeniden baslarsa bellek sifirlanir: durum sorgusu 404 doner, ekran
 * "sonucu Stok Listesi'nden dogrula" der. Yarim kalan is yeniden calisir;
 * yukleme idempotent oldugu icin (Id ile eslestirme) tekrar guvenlidir.
 */
type ExcelIsi = {
  id: string;
  dosyaAdi: string;
  baslangic: number;
  bitis: number | null;
  durum: 'calisiyor' | 'bitti' | 'hata';
  asama: string;
  islenen: number;
  toplam: number;
  sonuc: ImportResult | null;
  mesaj: string | null;
};
const excelIsleri = new Map<string, ExcelIsi>();
let calisanExcelIsi: string | null = null;

function excelIsMesaji(result: ImportResult): string {
  const notes: string[] = [`${result.created} yeni`, `${result.updated} güncellendi`];
  if (result.skipped > 0) notes.push(`${result.skipped} satır atlandı`);
  if (result.deleted && result.deleted > 0) notes.push(`${result.deleted} silindi`);
  if (result.stockZeroed && result.stockZeroed > 0) notes.push(`${result.stockZeroed} faturalı ürün stok=0`);
  if (result.categoriesCreated && result.categoriesCreated > 0) notes.push(`${result.categoriesCreated} yeni kategori`);
  if (result.brandModelsCreated && result.brandModelsCreated > 0) notes.push(`${result.brandModelsCreated} yeni marka/model`);
  const sd = result.stokDegisimi;
  if (sd && (sd.artanUrun > 0 || sd.azalanUrun > 0)) {
    notes.push(
      `stok: ${sd.artanUrun} üründe +${sd.artanAdet}, ${sd.azalanUrun} üründe −${sd.azalanAdet}`
    );
  }
  return `Excel senkron: ${notes.join(', ')}.`;
}

app.post('/api/products/import/excel', async (request, reply) => {
  const upload = await request.file();
  if (!upload) {
    return reply.status(400).send({
      success: false,
      message: 'Excel dosyası gerekli.',
      errors: null,
    });
  }
  if (calisanExcelIsi && excelIsleri.get(calisanExcelIsi)?.durum === 'calisiyor') {
    return reply.status(409).send({
      success: false,
      message: 'Bir Excel yüklemesi zaten sürüyor; bitmesini bekleyin.',
      errors: null,
      data: { jobId: calisanExcelIsi },
    });
  }

  const is: ExcelIsi = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    dosyaAdi: upload.filename,
    baslangic: Date.now(),
    bitis: null,
    durum: 'calisiyor',
    asama: 'kuyrukta',
    islenen: 0,
    toplam: 0,
    sonuc: null,
    mesaj: null,
  };
  excelIsleri.set(is.id, is);
  // Kilit dosya OKUNMADAN alinir: okuma surerken gelen ikinci istek araya
  // girip ayni dosyayi paralel yukluyor, urunleri ikizliyordu (11 Aralik 2026)
  calisanExcelIsi = is.id;
  let buffer: Buffer;
  try {
    buffer = await upload.toBuffer();
  } catch (error) {
    calisanExcelIsi = null;
    excelIsleri.delete(is.id);
    throw error;
  }
  request.log.info(`[excel ${is.id}] alindi: ${upload.filename}, ${buffer.length} bayt`);
  const excelKaynagi = await stokKaynagi(request, { source: upload.filename, sourceId: is.id });

  // Isi bu istegin disinda baslat; yanit hemen doner
  setImmediate(() => {
    let sonLog = 0;
    void importProductsExcel(prisma, buffer, (asama, islenen, toplam) => {
      is.asama = asama;
      is.islenen = islenen;
      is.toplam = toplam;
      // Her batch degil, ~10 saniyede bir log — 5.000 satirda 100 satir log olmasin
      if (Date.now() - sonLog > 10_000 || islenen === 0) {
        sonLog = Date.now();
        app.log.info(`[excel ${is.id}] ${asama} ${islenen}/${toplam}`);
      }
    }, excelKaynagi)
      .then((result) => {
        is.durum = 'bitti';
        is.bitis = Date.now();
        is.sonuc = result;
        is.mesaj = excelIsMesaji(result);
        is.islenen = is.toplam;
        app.log.info(`[excel ${is.id}] bitti (${Math.round((is.bitis - is.baslangic) / 1000)} sn): ${is.mesaj}`);
      })
      .catch((error: unknown) => {
        is.durum = 'hata';
        is.bitis = Date.now();
        is.mesaj = error instanceof Error ? error.message : 'Excel yüklenemedi.';
        app.log.error(`[excel ${is.id}] HATA: ${is.mesaj}`);
      })
      .finally(() => {
        if (calisanExcelIsi === is.id) calisanExcelIsi = null;
        setTimeout(() => excelIsleri.delete(is.id), 60 * 60 * 1000).unref();
      });
  });

  return reply.status(202).send({
    success: true,
    data: { jobId: is.id },
    message: 'Excel yüklemesi başladı.',
  });
});

app.get<{ Params: { id: string } }>(
  '/api/products/import/excel/durum/:id',
  async (request, reply) => {
    const is = excelIsleri.get(request.params.id);
    if (!is) {
      return reply.status(404).send({
        success: false,
        message:
          'Bu yüklemenin kaydı bulunamadı (sunucu yeniden başlamış olabilir). Sonucu Stok Listesi ekranından doğrulayın.',
        errors: null,
      });
    }
    return {
      success: true,
      data: {
        jobId: is.id,
        durum: is.durum,
        asama: is.asama,
        islenen: is.islenen,
        toplam: is.toplam,
        sureSn: Math.round(((is.bitis ?? Date.now()) - is.baslangic) / 1000),
        sonuc: is.sonuc,
      },
      message: is.mesaj,
    };
  }
);

app.get<{ Params: { id: string } }>('/api/products/:id', async (request, reply) => {
  const id = Number(request.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz ürün id.',
      errors: null,
    });
  }

  const product = await prisma.product.findUnique({
    where: { id },
    include: {
      category: { select: { id: true, name: true } },
      stocks: {
        include: {
          branch: { select: { id: true, name: true, type: true } },
        },
      },
    },
  });

  if (!product) {
    return reply.status(404).send({
      success: false,
      message: 'Ürün bulunamadı.',
      errors: null,
    });
  }

  return {
    success: true,
    data: product,
    message: 'Product retrieved successfully.',
  };
});

/**
 * Bir urunun MUADILLERI — stokta olani.
 *
 * Neden var: mobil parca sektorunde ayni parca birden cok modele uyar.
 * Musteri "iPhone 16 Pro ekrani" isteyip stok bitmisse, satisi kaybetmek
 * yerine "iPhone 17 ekrani ayni, onu verebilirim" denebilmeli.
 *
 * Eslesme SIMETRIKTIR ve iki yoldan kurulur:
 *
 *   ILERI   Kaynak kartin Uyumlu alaninda yazan ad, adayin Model alaninda
 *           ya da adinda geciyorsa.
 *   GERI    Adayin Uyumlu alaninda kaynagin Model adi geciyorsa.
 *
 * Boylece kullanicinin tek satira yazmasi yeterlidir; iki tarafi da
 * doldurmak zorunda degildir. GERI yonun calismasi icin kaynagin Model
 * alani dolu olmalidir — bos ise yalnizca ILERI yon uretir.
 *
 * SIRALAMA parca tipine gore yapilir. Veride parca tipini tutan bir alan
 * yok (kategori tek: "iPhone Yedek Parca"), tip urun adinin icinde geciyor:
 * "... ARKA KAMERA", "... LCD". Bu yuzden aday, kaynakla ortak kelime
 * sayisina gore siralanir: iki tarafta da "EKRAN" geciyorsa uste cikar.
 * Eslesmeyenler GIZLENMEZ, altta kalir — yanlis oneriyi gormezden gelmek
 * bir bakis, dogru oneriyi saklamak bir satis kaybidir.
 *
 * Zincirleme YOK: A~B ve B~C yazilmissa A ile C muadil sayilmaz. Tek bir
 * hatali kaydin tum agi kirletmesini onler.
 */
const ALTERNATIVES_LIMIT = 20;

app.get<{ Params: { id: string } }>(
  '/api/products/:id/alternatives',
  async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return reply.status(400).send({
        success: false,
        message: 'Geçersiz ürün id.',
        errors: null,
      });
    }

    const source = await prisma.product.findUnique({
      where: { id },
      select: { id: true, name: true, model: true, compatibleWith: true },
    });

    if (!source) {
      return reply.status(404).send({
        success: false,
        message: 'Ürün bulunamadı.',
        errors: null,
      });
    }

    const sourceNames = parseCompatibleList(source.compatibleWith);
    const sourceModel = source.model?.trim() ?? '';
    const sourceModelFolded = foldSearchText(sourceModel);

    // Ne yazilmis ne de modeli var — aranacak bir sey yok
    if (sourceNames.length === 0 && !sourceModel) {
      return { success: true, data: [], message: 'Muadil tanımlı değil.' };
    }

    /*
     * On eleme SQL'de. Turkce harf katlamasi burada yapilamadigi icin
     * buyuk/kucuk varyantlari denenir (buildProductWordFilter ile ayni
     * yaklasim); kesin karar isCompatibleMatch'te verilir.
     */
    const orFilters: Prisma.ProductWhereInput[] = [];
    for (const rawName of sourceNames) {
      for (const variant of new Set([
        rawName,
        rawName.toLocaleLowerCase('tr-TR'),
        rawName.toLocaleUpperCase('tr-TR'),
      ])) {
        orFilters.push({ model: { contains: variant } });
        orFilters.push({ name: { contains: variant } });
      }
    }
    if (sourceModel) {
      for (const variant of new Set([
        sourceModel,
        sourceModel.toLocaleLowerCase('tr-TR'),
        sourceModel.toLocaleUpperCase('tr-TR'),
      ])) {
        orFilters.push({ compatibleWith: { contains: variant } });
      }
    }

    if (orFilters.length === 0) {
      return { success: true, data: [], message: 'Muadil tanımlı değil.' };
    }

    const candidates = await prisma.product.findMany({
      where: {
        AND: [
          { id: { not: source.id } },
          AKTIF_URUN_FILTRESI,
          { OR: orFilters },
          // Yalnizca stokta olan onerilir — amac "yok" dememek
          {
            stocks: {
              some: {
                branch: { name: DEPOT_NAMES.MERKEZ },
                quantity: { gt: 0 },
              },
            },
          },
        ],
      },
      select: {
        id: true,
        sku: true,
        name: true,
        brand: true,
        model: true,
        color: true,
        appearance: true,
        quality: true,
        compatibleWith: true,
        costPrice: true,
        priceTl: true,
        priceUsd: true,
        priceUsd2: true,
        stocks: {
          where: { branch: { name: DEPOT_NAMES.MERKEZ } },
          select: { quantity: true },
        },
      },
      // Kaba on eleme genis olabilir; siralama JS tarafinda kesinlesir
      take: ALTERNATIVES_LIMIT * 10,
    });

    const sourceWords = new Set(compatWords(source.name));

    const matched = candidates
      .filter((candidate) =>
        isCompatibleMatch(sourceNames, sourceModelFolded, candidate)
      )
      .map((candidate) => {
        const quantity = toFloat(candidate.stocks[0]?.quantity);
        const priceUsd =
          toFloat(candidate.priceUsd) > 0
            ? toFloat(candidate.priceUsd)
            : toFloat(candidate.priceTl);
        return {
          id: candidate.id,
          sku: candidate.sku,
          name: candidate.name,
          brand: candidate.brand,
          model: candidate.model,
          color: candidate.color,
          appearance: candidate.appearance,
          quality: candidate.quality,
          costPrice: toFloat(candidate.costPrice),
          costUsd: toFloat(candidate.costPrice),
          priceTl: priceUsd,
          priceUsd,
          priceUsd2:
            toFloat(candidate.priceUsd2) > 0 ? toFloat(candidate.priceUsd2) : priceUsd,
          merkezDepoQuantity: quantity,
          /** Kaynakla ortak kelime sayisi — ayni parca tipi olma gostergesi */
          relevance: sharedWordCount(sourceWords, candidate.name),
        };
      })
      .sort(
        (a, b) =>
          b.relevance - a.relevance ||
          b.merkezDepoQuantity - a.merkezDepoQuantity ||
          a.name.localeCompare(b.name, 'tr')
      )
      .slice(0, ALTERNATIVES_LIMIT);

    // F8 maliyeti muadilde de gercek (FIFO) maliyet olsun (v1.24.1)
    const muadilMaliyetleri = await fifoMaliyetHaritasi(matched.map((m) => m.id));
    for (const m of matched) {
      m.costUsd = muadilMaliyetleri.get(m.id) ?? m.costUsd;
    }

    return {
      success: true,
      data: matched,
      message: `${matched.length} muadil bulundu.`,
    };
  }
);

app.put<{
  Params: { id: string };
  Body: {
    sku?: string;
    name?: string;
    barcode?: string | null;
    costPrice?: number;
    priceTl?: number;
    priceUsd?: number;
    priceUsd2?: number;
    categoryId?: number | null;
    brand?: string | null;
    model?: string | null;
    color?: string | null;
    appearance?: string | null;
    quality?: string | null;
    rbmPrice?: number;
    compatibleWith?: string | null;
    description?: string | null;
  };
}>('/api/products/:id', async (request, reply) => {
  const id = Number(request.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz ürün id.',
      errors: null,
    });
  }

  const existing = await prisma.product.findUnique({ where: { id } });
  if (!existing) {
    return reply.status(404).send({
      success: false,
      message: 'Ürün bulunamadı.',
      errors: null,
    });
  }

  const {
    sku,
    name,
    barcode,
    costPrice,
    priceTl,
    priceUsd,
    priceUsd2,
    categoryId,
    brand,
    model,
    color,
    appearance,
    quality,
    rbmPrice,
    description,
    compatibleWith,
  } = request.body ?? {};

  if (name !== undefined && !name.trim()) {
    return reply.status(400).send({
      success: false,
      message: 'Ürün adı boş olamaz.',
      errors: null,
    });
  }

  if (
    (costPrice !== undefined && costPrice < 0) ||
    (priceTl !== undefined && priceTl < 0) ||
    (priceUsd !== undefined && priceUsd < 0) ||
    (priceUsd2 !== undefined && priceUsd2 < 0)
  ) {
    return reply.status(400).send({
      success: false,
      message: 'Fiyatlar negatif olamaz.',
      errors: null,
    });
  }

  /*
   * Kod bos birakilirsa kayit kodsuz kalmasin — otomatik kod atanir.
   *
   * Uretim "Stok Karti Olustur" ekraniyla AYNI bicimi kullanir
   * (kategori oneki + 5 hane, "EKR00001"). Eskiden resolveSku()
   * cagriliyordu ve okunmayan SK + zaman damgasi kodu uretiyordu;
   * ayni programda iki farkli kod bicimi dolasiyordu.
   */
  let cozulmusSku: string | undefined;
  if (sku !== undefined) {
    const girilen = sku.trim();
    if (girilen) {
      cozulmusSku = girilen;
    } else {
      const hedefKategoriId =
        categoryId !== undefined ? categoryId : existing.categoryId;
      const kategori = hedefKategoriId
        ? await prisma.category.findUnique({
            where: { id: hedefKategoriId },
            select: { name: true },
          })
        : null;
      cozulmusSku = await nextSkuForCategory(prisma, kategori?.name ?? null);
    }
  }

  try {
    const product = await prisma.product.update({
      where: { id },
      data: {
        ...(cozulmusSku !== undefined ? { sku: cozulmusSku } : {}),
        ...(name !== undefined ? { name: name.trim() } : {}),
        ...(barcode !== undefined
          ? { barcode: barcode?.trim() || null }
          : {}),
        ...(costPrice !== undefined ? { costPrice } : {}),
        ...(priceUsd !== undefined ? { priceUsd, priceTl: priceUsd } : {}),
        ...(priceTl !== undefined && priceUsd === undefined ? { priceTl } : {}),
        ...(priceUsd2 !== undefined ? { priceUsd2 } : {}),
        ...(categoryId !== undefined ? { categoryId: categoryId ?? null } : {}),
        ...(brand !== undefined ? { brand: brand?.trim() || null } : {}),
        ...(model !== undefined ? { model: model?.trim() || null } : {}),
        ...(color !== undefined ? { color: color?.trim() || null } : {}),
        ...(appearance !== undefined ? { appearance: appearance?.trim() || null } : {}),
        ...(quality !== undefined ? { quality: quality?.trim() || null } : {}),
        ...(rbmPrice !== undefined ? { rbmPrice } : {}),
        ...(description !== undefined ? { description: description?.trim() || null } : {}),
        ...(compatibleWith !== undefined
          ? { compatibleWith: normalizeCompatibleList(compatibleWith) }
          : {}),
      },
      include: {
        category: { select: { id: true, name: true } },
        stocks: {
          include: {
            branch: { select: { id: true, name: true, type: true } },
          },
        },
      },
    });

    return {
      success: true,
      data: product,
      message: 'Ürün güncellendi.',
    };
  } catch {
    return reply.status(409).send({
      success: false,
      message: 'Güncelleme başarısız. SKU veya barkod benzersiz olmalı.',
      errors: null,
    });
  }
});

app.put<{
  Params: { id: string };
  Body: {
    stocks?: Array<{ branchId: number; quantity: number }>;
  };
}>('/api/products/:id/stock', async (request, reply) => {
  const id = Number(request.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz ürün id.',
      errors: null,
    });
  }

  const stocks = request.body?.stocks;
  if (!stocks?.length) {
    return reply.status(400).send({
      success: false,
      message: 'En az bir depo stok satırı gerekli.',
      errors: null,
    });
  }

  const elleKaynagi = await stokKaynagi(request);
  try {
    const product = await prisma.$transaction(async (tx) => {
      const existing = await tx.product.findUnique({ where: { id } });
      if (!existing) {
        throw new Error('Ürün bulunamadı.');
      }

      for (const row of stocks) {
        const branchId = Number(row.branchId);
        const quantity = Number(row.quantity);
        if (!Number.isFinite(branchId) || branchId <= 0) {
          throw new Error('Geçersiz şube id.');
        }
        if (!Number.isFinite(quantity)) {
          throw new Error('Geçersiz stok miktarı.');
        }

        const branch = await tx.branch.findUnique({ where: { id: branchId } });
        if (!branch) {
          throw new Error(`Şube #${branchId} bulunamadı.`);
        }

        const stockKey = {
          productId_branchId: { productId: id, branchId },
        };
        const current = await tx.productStock.findUnique({ where: stockKey });
        await stokHareketiYaz(tx, {
          productId: id,
          branchId,
          tur: 'ELLE',
          once: current ? Number(current.quantity) : 0,
          sonra: quantity,
          kaynak: elleKaynagi,
        });

        if (current) {
          await tx.productStock.update({
            where: stockKey,
            data: { quantity },
          });
        } else {
          await tx.productStock.create({
            data: { productId: id, branchId, quantity },
          });
        }

        // Elle girilen adet bir sayimdir: katmanlar ona uydurulur.
        // Artan kisim urun kartindaki maliyetle acilir, azalan kisim en
        // yeni katmandan dusulur — Excel yuklemesiyle birebir ayni kural.
        await katmanlariStogaEsitle(tx, id, branchId, quantity, existing.costPrice);
      }

      return tx.product.findUnique({
        where: { id },
        include: {
          stocks: {
            include: {
              branch: { select: { id: true, name: true, type: true } },
            },
          },
        },
      });
    });

    return {
      success: true,
      data: product,
      message: 'Stok miktarları güncellendi.',
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Stok güncellenemedi.';
    return reply.status(500).send({
      success: false,
      message,
      errors: null,
    });
  }
});

app.delete<{ Params: { id: string } }>('/api/products/:id', async (request, reply) => {
  const id = Number(request.params.id);
  if (!Number.isFinite(id) || id <= 0) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz ürün id.',
      errors: null,
    });
  }

  const existing = await prisma.product.findUnique({
    where: { id },
    select: { id: true, name: true, sku: true },
  });

  if (!existing) {
    return reply.status(404).send({
      success: false,
      message: 'Ürün bulunamadı.',
      errors: null,
    });
  }

  /*
   * ÇÖP KUTUSUNA ATAR — kaydı silmez.
   *
   * Ürün kaydı silinirse geçmiş faturalar ürün adını kaybeder ve
   * okunamaz hale gelir (fatura kalemi ürüne işaret ediyor, adı kendi
   * içinde saklamıyor). Bu yüzden ürün gizlenir: hiçbir listede
   * görünmez ama faturalarda ve raporlarda aynen durur.
   *
   * Hiç faturada geçmemiş ürün, çöp kutusundan KALICI silinebilir
   * (/api/products/:id/kalici-sil).
   */
  await prisma.product.update({
    where: { id },
    data: { deletedAt: new Date() },
  });

  return {
    success: true,
    data: existing,
    message: 'Ürün çöp kutusuna taşındı. Geçmiş faturalarda görünmeye devam eder.',
  };
});

/** Çöp kutusundaki ürünler */
app.get('/api/products/cop-kutusu', async () => {
  const urunler = await prisma.product.findMany({
    where: { deletedAt: { not: null } },
    orderBy: { deletedAt: 'desc' },
    select: {
      id: true,
      sku: true,
      name: true,
      brand: true,
      model: true,
      costPrice: true,
      priceUsd: true,
      deletedAt: true,
      category: { select: { name: true } },
      _count: { select: { invoiceItems: true } },
    },
  });

  return {
    success: true,
    data: urunler.map((urun) => {
      const { _count, ...kalan } = urun;
      return {
        ...kalan,
        faturaKalemSayisi: _count.invoiceItems,
        /*
         * Faturada geçen ürün kalıcı silinemez: silinirse o faturalar
         * ürün adını kaybeder. Arayüz bu bilgiyle düğmeyi kapatır.
         */
        kaliciSilinebilir: _count.invoiceItems === 0,
      };
    }),
    message: 'Çöp kutusu listelendi.',
  };
});

/** Çöp kutusundan geri al */
app.post<{ Params: { id: string } }>(
  '/api/products/:id/geri-al',
  async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return reply.status(400).send({
        success: false,
        message: 'Geçersiz ürün id.',
        errors: null,
      });
    }

    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing) {
      return reply.status(404).send({
        success: false,
        message: 'Ürün bulunamadı.',
        errors: null,
      });
    }

    await prisma.product.update({ where: { id }, data: { deletedAt: null } });

    return {
      success: true,
      data: existing,
      message: 'Ürün geri alındı.',
    };
  }
);

/**
 * KALICI SILME — geri dönüşü yok.
 *
 * Yalnızca hiç faturada geçmemiş ürünler silinebilir. Faturası olan
 * ürün silinirse o faturaların kalemleri sahipsiz kalır; fatura toplamı
 * ile kalemleri tutmaz ve müşteriye kesilen belge okunamaz hale gelir.
 * Bu yüzden kısıt kullanıcı onayıyla bile gevşetilmiyor.
 */
app.delete<{ Params: { id: string } }>(
  '/api/products/:id/kalici-sil',
  async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return reply.status(400).send({
        success: false,
        message: 'Geçersiz ürün id.',
        errors: null,
      });
    }

    const existing = await prisma.product.findUnique({
      where: { id },
      select: { id: true, sku: true, name: true, deletedAt: true },
    });

    if (!existing) {
      return reply.status(404).send({
        success: false,
        message: 'Ürün bulunamadı.',
        errors: null,
      });
    }

    if (!existing.deletedAt) {
      return reply.status(409).send({
        success: false,
        message: 'Ürün önce çöp kutusuna taşınmalı.',
        errors: null,
      });
    }

    const invoiceItemCount = await prisma.invoiceItem.count({
      where: { productId: id },
    });

    if (invoiceItemCount > 0) {
      return reply.status(409).send({
        success: false,
        message: `Bu ürün ${invoiceItemCount} fatura kaleminde kullanılmış; kalıcı silinemez. Çöp kutusunda kalacak ve hiçbir listede görünmeyecek.`,
        errors: null,
      });
    }

    // Stok kayıtları ve FIFO katmanları şema gereği birlikte gider
    await prisma.product.delete({ where: { id } });

    return {
      success: true,
      data: existing,
      message: 'Ürün kalıcı olarak silindi.',
    };
  }
);

app.post<{
  Body: {
    productId: number;
    fromBranchId?: number;
    toBranchId: number;
    quantity: number;
  };
}>('/api/products/stock-movement', async (request, reply) => {
  const { productId, fromBranchId, toBranchId, quantity } = request.body;

  /*
   * Kaynak depo ZORUNLU (v1.24.0). Eskiden verilmezse hedef depoya hic
   * yoktan stok ekleniyordu; arayuz her zaman kaynak gonderiyor.
   */
  if (!productId || !fromBranchId || !toBranchId || !quantity || quantity <= 0) {
    return reply.status(400).send({
      success: false,
      message: 'Eksik veya geçersiz stok hareketi bilgileri.',
      errors: null,
    });
  }
  const transferKaynagi = await stokKaynagi(request, {
    sourceId: `transfer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
  });

  if (fromBranchId && fromBranchId === toBranchId) {
    return reply.status(400).send({
      success: false,
      message: 'Kaynak ve hedef şube aynı olamaz.',
      errors: null,
    });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const product = await tx.product.findUnique({ where: { id: productId } });
      if (!product) {
        throw new Error('Ürün bulunamadı.');
      }

      const toBranch = await tx.branch.findUnique({ where: { id: toBranchId } });
      if (!toBranch) {
        throw new Error('Hedef şube bulunamadı.');
      }

      if (fromBranchId) {
        const fromBranch = await tx.branch.findUnique({
          where: { id: fromBranchId },
        });
        if (!fromBranch) {
          throw new Error('Kaynak şube bulunamadı.');
        }

        const sourceStock = await tx.productStock.findUnique({
          where: {
            productId_branchId: {
              productId,
              branchId: fromBranchId,
            },
          },
        });

        if (!sourceStock) {
          throw new Error('Kaynak şubede stok kaydı bulunamadı.');
        }

        if (sourceStock.quantity < quantity) {
          throw new Error(
            `Kaynak şubede yetersiz stok. Mevcut: ${sourceStock.quantity}, istenen: ${quantity}`
          );
        }

        await tx.productStock.update({
          where: {
            productId_branchId: {
              productId,
              branchId: fromBranchId,
            },
          },
          data: { quantity: { decrement: quantity } },
        });
        await stokHareketiYaz(tx, {
          productId,
          branchId: fromBranchId,
          tur: 'TRANSFER_CIKIS',
          once: Number(sourceStock.quantity),
          sonra: Number(sourceStock.quantity) - quantity,
          kaynak: transferKaynagi,
        });

        const birim = await lotTuket(tx, {
          productId,
          branchId: fromBranchId,
          quantity,
          varsayilanMaliyet: product.costPrice,
        });
        await lotEkle(tx, {
          productId,
          branchId: toBranchId,
          quantity,
          unitCost: birim,
        });
      }

      const destStock = await tx.productStock.findUnique({
        where: {
          productId_branchId: {
            productId,
            branchId: toBranchId,
          },
        },
      });

      const hedefOnce = destStock ? Number(destStock.quantity) : 0;
      await stokHareketiYaz(tx, {
        productId,
        branchId: toBranchId,
        tur: 'TRANSFER_GIRIS',
        once: hedefOnce,
        sonra: hedefOnce + quantity,
        kaynak: transferKaynagi,
      });

      if (destStock) {
        await tx.productStock.update({
          where: {
            productId_branchId: {
              productId,
              branchId: toBranchId,
            },
          },
          data: { quantity: { increment: quantity } },
        });
      } else {
        await tx.productStock.create({
          data: {
            productId,
            branchId: toBranchId,
            quantity,
          },
        });
      }

      return tx.product.findUnique({
        where: { id: productId },
        include: {
          stocks: {
            include: {
              branch: { select: { id: true, name: true, type: true } },
            },
          },
        },
      });
    });

    return reply.status(201).send({
      success: true,
      data: result,
      message: 'Stock movement recorded successfully.',
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Stok hareketi kaydedilemedi.';
    return reply.status(500).send({
      success: false,
      message,
      errors: null,
    });
  }
});

app.get('/api/reports/balances', async () => {
  const customers = await prisma.customer.findMany({
    orderBy: { balance: 'desc' },
    select: {
      id: true,
      code: true,
      name: true,
      creditLimit: true,
      balance: true,
    },
  });

  const totalReceivable = customers
    .filter((c) => c.balance > 0)
    .reduce((sum, c) => sum + c.balance, 0);

  const riskyTotalBalance = customers
    .filter((c) => c.balance > c.creditLimit)
    .reduce((sum, c) => sum + c.balance, 0);

  const debtorCount = customers.filter((c) => c.balance > 0).length;

  const totalPayable = customers
    .filter((c) => c.balance < 0)
    .reduce((sum, c) => sum + Math.abs(c.balance), 0);

  const creditorCount = customers.filter((c) => c.balance < 0).length;

  return {
    success: true,
    data: {
      totalReceivable,
      riskyTotalBalance,
      debtorCount,
      totalPayable,
      creditorCount,
      customers,
    },
    message: 'Balance report retrieved successfully.',
  };
});

/**
 * Rapor tarih araligi: ekrandan "YYYY-MM-DD" gelir, YEREL gunun 00:00'i ve
 * 23:59:59.999'u alinir.
 *
 * `new Date("2026-09-01")` UTC gece yarisini verir; Turkiye'de o 03:00'tur
 * ve ilk gunun 00:00-03:00 arasindaki fisler raporun disinda kaliyordu
 * (anasayfadaki "bugun" tuzaginin aynisi). Gecersiz/bos deger gelirse
 * yedek alinir.
 */
function raporAraligi(
  fromRaw: string | undefined,
  toRaw: string | undefined
): { from: Date; toEnd: Date } {
  const now = new Date();
  const yerelGun = (value: string | undefined): Date | null => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value ?? '');
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const from = yerelGun(fromRaw) ?? new Date(now.getFullYear(), now.getMonth(), 1);
  const to = yerelGun(toRaw) ?? now;
  const toEnd = new Date(to.getFullYear(), to.getMonth(), to.getDate(), 23, 59, 59, 999);
  return { from, toEnd };
}

/**
 * SATIS KIRILIM RAPORU — kategori, musteri, urun, fis listesi, iade ve
 * Cin iade tek yerde.
 *
 * Tarih araligi verilmezse icinde bulunulan ay alinir. Tutarlar USD.
 *
 * Teslim bekleyen on siparisler (isPreOrder) DAHIL DEGILDIR: kayitta stok,
 * cari ve kasa degismez, o yuzden satis sayilmaz; tamamlaninca
 * isPreOrder=false olur ve rapora girer.
 *
 * Gelir hesabinda satir toplami (`totalPrice`) tercih edilir; iskonto
 * uygulanmis gercek tutar odur. Eski kayitlarda bos olabilecegi icin
 * miktar x birim fiyat yedegi durur.
 */
app.get<{ Querystring: { from?: string; to?: string } }>(
  '/api/reports/sales-breakdown',
  async (request) => {
    const { from, toEnd } = raporAraligi(request.query.from, request.query.to);

    const items = await prisma.invoiceItem.findMany({
      where: {
        invoice: {
          type: { in: ['SATIS', 'IADE'] },
          createdAt: { gte: from, lte: toEnd },
          ...SATIS_RAKAMI_FILTER,
        },
      },
      // Fis listesi kayit sirasiyla; ayni fisin kalemleri de girildigi sirada
      orderBy: [{ invoice: { createdAt: 'asc' } }, { id: 'asc' }],
      select: {
        quantity: true,
        unitPrice: true,
        // Satis anindaki maliyet; yoksa urunun varsayilanina dusulur
        unitCost: true,
        totalPrice: true,
        isChinaReturn: true,
        product: {
          select: {
            id: true,
            sku: true,
            name: true,
            costPrice: true,
            categoryId: true,
            category: { select: { id: true, name: true } },
          },
        },
        invoice: {
          select: {
            id: true,
            invoiceNo: true,
            type: true,
            createdAt: true,
            paymentMethod: true,
            processedBy: true,
            customer: { select: { id: true, code: true, name: true, city: true } },
          },
        },
      },
    });

    type Kirilim = {
      id: number;
      ad: string;
      ek: string | null;
      adet: number;
      ciro: number;
      maliyet: number;
      kar: number;
      faturaSayisi: number;
    };

    /** Fis listesi satiri — "yapilan satislar, satilan urunler sirayla" */
    type SatisKalemi = {
      productId: number;
      sku: string;
      ad: string;
      adet: number;
      birimFiyat: number;
      tutar: number;
    };
    type Satis = {
      id: number;
      fisNo: string;
      tarih: Date;
      musteri: { id: number; ad: string } | null;
      odeme: string;
      satici: string | null;
      kalemler: SatisKalemi[];
      adet: number;
      tutar: number;
      maliyet: number;
      kar: number;
    };

    const kategoriler = new Map<number, Kirilim>();
    const musteriler = new Map<number, Kirilim>();
    const urunler = new Map<number, Kirilim & { iadeAdet: number }>();
    const iadeler = new Map<number, Kirilim>();
    const satislar = new Map<number, Satis>();
    const faturaKumeleri = new Map<number, Set<number>>();
    const urunFaturaKumeleri = new Map<number, Set<number>>();

    let toplamCiro = 0;
    let toplamMaliyet = 0;
    let toplamIade = 0;
    let cinIadeToplam = 0;
    let cinIadeAdet = 0;
    let kardanIadeTutari = 0;
    let kardanIadeMaliyeti = 0;

    const ekle = (
      harita: Map<number, Kirilim>,
      id: number,
      ad: string,
      ek: string | null,
      adet: number,
      ciro: number,
      maliyet: number
    ): Kirilim => {
      const mevcut = harita.get(id);
      if (mevcut) {
        mevcut.adet += adet;
        mevcut.ciro += ciro;
        mevcut.maliyet += maliyet;
        mevcut.kar = mevcut.ciro - mevcut.maliyet;
        return mevcut;
      }
      const yeni: Kirilim = {
        id, ad, ek, adet, ciro, maliyet,
        kar: ciro - maliyet,
        faturaSayisi: 0,
      };
      harita.set(id, yeni);
      return yeni;
    };

    for (const item of items) {
      const tutar = satirTutari(item);
      const maliyet = satirMaliyeti(item) * item.quantity;

      if (item.invoice.type === 'SATIS') {
        toplamCiro += tutar;
        toplamMaliyet += maliyet;

        ekle(
          kategoriler,
          item.product?.categoryId ?? 0,
          item.product?.category?.name ?? 'Kategorisiz',
          null,
          item.quantity, tutar, maliyet
        );

        const musteri = item.invoice.customer;
        if (musteri) {
          const kayit = ekle(
            musteriler, musteri.id, musteri.name, musteri.city,
            item.quantity, tutar, maliyet
          );
          const kume = faturaKumeleri.get(musteri.id) ?? new Set<number>();
          kume.add(item.invoice.id);
          faturaKumeleri.set(musteri.id, kume);
          kayit.faturaSayisi = kume.size;
        }

        // Urun bazli: ek alanina stok kodu; kac ayri fiste satildigi da sayilir
        const urunId = item.product?.id ?? 0;
        let urunKaydi = urunler.get(urunId);
        if (!urunKaydi) {
          urunKaydi = {
            id: urunId,
            ad: item.product?.name ?? 'Silinmiş ürün',
            ek: item.product?.sku ?? null,
            adet: 0, ciro: 0, maliyet: 0, kar: 0, faturaSayisi: 0,
            iadeAdet: 0,
          };
          urunler.set(urunId, urunKaydi);
        }
        urunKaydi.adet += item.quantity;
        urunKaydi.ciro += tutar;
        urunKaydi.maliyet += maliyet;
        urunKaydi.kar = urunKaydi.ciro - urunKaydi.maliyet;
        const urunKume = urunFaturaKumeleri.get(urunId) ?? new Set<number>();
        urunKume.add(item.invoice.id);
        urunFaturaKumeleri.set(urunId, urunKume);
        urunKaydi.faturaSayisi = urunKume.size;

        // Fis listesi: her satis fisi bir kez, kalemleri girildigi sirada
        let fis = satislar.get(item.invoice.id);
        if (!fis) {
          fis = {
            id: item.invoice.id,
            fisNo: item.invoice.invoiceNo,
            tarih: item.invoice.createdAt,
            musteri: musteri ? { id: musteri.id, ad: musteri.name } : null,
            odeme: item.invoice.paymentMethod,
            satici: item.invoice.processedBy,
            kalemler: [],
            adet: 0, tutar: 0, maliyet: 0, kar: 0,
          };
          satislar.set(item.invoice.id, fis);
        }
        fis.kalemler.push({
          productId: urunId,
          sku: item.product?.sku ?? '',
          ad: item.product?.name ?? 'Silinmiş ürün',
          adet: item.quantity,
          birimFiyat: item.unitPrice,
          tutar,
        });
        fis.adet += item.quantity;
        fis.tutar += tutar;
        fis.maliyet += maliyet;
        fis.kar = fis.tutar - fis.maliyet;
      } else {
        toplamIade += tutar;

        /*
         * Kardan dusulen iade (normal iade; Cin iadesi karara bagli):
         * kategori, musteri ve urun satirlarinda ciro ve maliyetten duser,
         * boylece satir kari da netlesir. Adet satilan adet olarak kalir;
         * urunde iade adedi ayrica gorunur.
         */
        if (kardanDusulenIade(item)) {
          kardanIadeTutari += tutar;
          kardanIadeMaliyeti += maliyet;
          ekle(
            kategoriler,
            item.product?.categoryId ?? 0,
            item.product?.category?.name ?? 'Kategorisiz',
            null,
            0, -tutar, -maliyet
          );
          const iadeMusteri = item.invoice.customer;
          if (iadeMusteri) {
            ekle(
              musteriler, iadeMusteri.id, iadeMusteri.name, iadeMusteri.city,
              0, -tutar, -maliyet
            );
          }
          const iadeUrunId = item.product?.id ?? 0;
          let iadeUrunKaydi = urunler.get(iadeUrunId);
          if (!iadeUrunKaydi) {
            iadeUrunKaydi = {
              id: iadeUrunId,
              ad: item.product?.name ?? 'Silinmiş ürün',
              ek: item.product?.sku ?? null,
              adet: 0, ciro: 0, maliyet: 0, kar: 0, faturaSayisi: 0,
              iadeAdet: 0,
            };
            urunler.set(iadeUrunId, iadeUrunKaydi);
          }
          iadeUrunKaydi.ciro -= tutar;
          iadeUrunKaydi.maliyet -= maliyet;
          iadeUrunKaydi.kar = iadeUrunKaydi.ciro - iadeUrunKaydi.maliyet;
        }

        const musteri = item.invoice.customer;
        if (musteri) {
          ekle(
            iadeler, musteri.id, musteri.name, musteri.city,
            item.quantity, tutar, maliyet
          );
        }
        const iadeUrun = urunler.get(item.product?.id ?? 0);
        if (iadeUrun) iadeUrun.iadeAdet += item.quantity;
        if (item.isChinaReturn) {
          cinIadeToplam += tutar;
          cinIadeAdet += item.quantity;
        }
      }
    }

    const sirala = (harita: Map<number, Kirilim>) =>
      [...harita.values()].sort((a, b) => b.ciro - a.ciro);

    /*
     * Kar NET: satis kari - kardan dusulen iadelerin kari. Eskiden iade
     * hic dusulmuyordu. Marj, iade sonrasi kalan ciroya gore.
     */
    const brutKar = toplamCiro - toplamMaliyet;
    const iadeKari = kardanIadeTutari - kardanIadeMaliyeti;
    const kar = brutKar - iadeKari;
    const karaEsasCiro = toplamCiro - kardanIadeTutari;

    /*
     * Giderler (v1.25.0): ayni tarih araligindaki giderler kendi tarihine
     * gore sayilir; Net kar = kar - gider. Doviz cikisi listede gorunur ama
     * net kardan dusulmez. Giderler kasa bilgisidir: kasa okuma yetkisi
     * olmayan rol bu alani almaz.
     */
    const rol = request.kimlik?.rol;
    const gider = !rol || yetkiliMi(rol, 'kasa', 'oku') ? await giderOzeti(from, toEnd) : null;

    return {
      success: true,
      data: {
        aralik: { from: from.toISOString(), to: toEnd.toISOString() },
        gider: gider
          ? { ...gider, netKar: roundMoney(kar - gider.toplam) }
          : null,
        toplam: {
          ciro: toplamCiro,
          maliyet: toplamMaliyet - kardanIadeMaliyeti,
          kar,
          brutKar,
          iadeKari,
          marjYuzde: karaEsasCiro > 0 ? (kar / karaEsasCiro) * 100 : 0,
          iade: toplamIade,
          netCiro: toplamCiro - toplamIade,
        },
        cinIade: {
          tutar: cinIadeToplam,
          adet: cinIadeAdet,
          karaDahil: CIN_IADESI_KARA_DAHIL,
        },
        kategoriler: sirala(kategoriler),
        musteriler: sirala(musteriler),
        urunler: sirala(urunler),
        iadeler: sirala(iadeler),
        // Map'e ekleme sirasi = sorgunun createdAt sirasi (eski -> yeni)
        satislar: [...satislar.values()],
        fisSayisi: satislar.size,
      },
      message: 'Sales breakdown retrieved successfully.',
    };
  }
);

app.get('/api/reports/profit', async () => {
  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  /*
   * Silinmis fisler ve teslim bekleyen on siparisler haric (15 Eylul 2026'ya
   * kadar ikisi de sayiliyordu). Satir tutari iskontolu (`satirTutari`).
   *
   * Iadeler (14 Aralik 2026): normal iade satisin karini geri alir; iade
   * tutari ciro ve kardan, iade maliyeti maliyetten duser. Eskiden iadeler
   * bu raporda hic yoktu ve iade edilen malin kari kar sayiliyordu. Cin
   * iadesi CIN_IADESI_KARA_DAHIL kararina bagli.
   */
  const tumKalemler = await prisma.invoiceItem.findMany({
    where: {
      invoice: { type: { in: ['SATIS', 'IADE'] }, ...SATIS_RAKAMI_FILTER },
    },
    include: {
      product: {
        select: { id: true, sku: true, name: true, costPrice: true, priceTl: true },
      },
      invoice: {
        select: { createdAt: true, customerId: true, type: true },
      },
    },
  });
  const invoiceItems = tumKalemler.filter(
    (item) => item.invoice.type === 'SATIS' || kardanDusulenIade(item)
  );
  /** Satis +1, kardan dusulen iade -1 */
  const isaret = (item: (typeof invoiceItems)[number]) =>
    item.invoice.type === 'IADE' ? -1 : 1;

  type ProductProfit = {
    productId: number;
    sku: string;
    name: string;
    quantitySold: number;
    revenue: number;
    profit: number;
  };

  type PeriodStats = {
    totalRevenue: number;
    totalProfit: number;
    profitMarginPercent: number;
    itemCount: number;
  };

  const calcPeriod = (items: typeof invoiceItems): PeriodStats => {
    let totalRevenue = 0;
    let totalProfit = 0;

    let itemCount = 0;

    for (const item of items) {
      const revenue = isaret(item) * satirTutari(item);
      const profit = revenue - isaret(item) * satirMaliyeti(item) * item.quantity;
      totalRevenue += revenue;
      totalProfit += profit;
      if (item.invoice.type === 'SATIS') itemCount += 1;
    }

    const profitMarginPercent =
      totalRevenue > 0 ? (totalProfit / totalRevenue) * 100 : 0;

    return {
      totalRevenue,
      totalProfit,
      profitMarginPercent,
      itemCount,
    };
  };

  const monthItems = invoiceItems.filter(
    (item) => item.invoice.createdAt >= startOfMonth
  );

  const productMap = new Map<number, ProductProfit>();

  for (const item of monthItems) {
    const revenue = isaret(item) * satirTutari(item);
    const profit = revenue - isaret(item) * satirMaliyeti(item) * item.quantity;
    const adet = isaret(item) * item.quantity;

    const existing = productMap.get(item.productId);
    if (existing) {
      existing.quantitySold += adet;
      existing.revenue += revenue;
      existing.profit += profit;
    } else {
      productMap.set(item.productId, {
        productId: item.productId,
        sku: item.product.sku,
        name: item.product.name,
        quantitySold: adet,
        revenue,
        profit,
      });
    }
  }

  const topProducts = Array.from(productMap.values())
    .sort((a, b) => b.profit - a.profit)
    .map((p) => ({
      ...p,
      profitMarginPercent: p.revenue > 0 ? (p.profit / p.revenue) * 100 : 0,
    }));

  // Giderler (v1.25.0): net kar = kar - gider (doviz cikisi haric)
  const [ayGideri, tumGider] = await Promise.all([
    giderOzeti(startOfMonth, now),
    giderOzeti(new Date(2000, 0, 1), now),
  ]);
  const netli = (p: PeriodStats, g: GiderOzeti) => ({
    ...p,
    gider: g.toplam,
    dovizCikisi: g.karaDahilOlmayan,
    netKar: roundMoney(p.totalProfit - g.toplam),
    giderKalemleri: g.kalemler,
  });

  return {
    success: true,
    data: {
      thisMonth: netli(calcPeriod(monthItems), ayGideri),
      allTime: netli(calcPeriod(invoiceItems), tumGider),
      topProducts,
    },
    message: 'Profit report retrieved successfully.',
  };
});

app.get('/api/settings/categories', async () => {
  const categories = await prisma.category.findMany({
    orderBy: { name: 'asc' },
    include: {
      _count: { select: { products: true, brandModels: true } },
      brandModels: { orderBy: { name: 'asc' } },
    },
  });

  return {
    success: true,
    data: categories,
    message: 'Categories retrieved successfully.',
  };
});

app.post<{ Body: { name: string } }>(
  '/api/settings/category',
  async (request, reply) => {
    const { name } = request.body;
    const trimmed = name?.trim();

    if (!trimmed) {
      return reply.status(400).send({
        success: false,
        message: 'Kategori adı zorunludur.',
        errors: null,
      });
    }

    try {
      const category = await prisma.category.create({
        data: { name: trimmed },
      });
      return reply.status(201).send({
        success: true,
        data: category,
        message: 'Category created successfully.',
      });
    } catch {
      return reply.status(409).send({
        success: false,
        message: 'Bu kategori adı zaten kayıtlı.',
        errors: null,
      });
    }
  }
);

app.get('/api/settings/brand-models', async () => {
  // Urunlerdeki marka/model metinlerini tanim listesine aktar
  await syncBrandModelsFromProducts(prisma);

  const brandModels = await prisma.brandModel.findMany({
    orderBy: [{ kind: 'asc' }, { name: 'asc' }],
    include: {
      category: { select: { id: true, name: true } },
      _count: { select: { products: true } },
    },
  });

  return {
    success: true,
    data: brandModels,
    message: 'Brand models retrieved successfully.',
  };
});

app.get('/api/settings/color-suggestions', async () => {
  const rows = await prisma.product.findMany({
    where: { color: { not: null }, ...AKTIF_URUN_FILTRESI },
    select: { color: true },
    distinct: ['color'],
    take: 300,
  });

  const colors = rows
    .map((row) => row.color?.trim() ?? '')
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b, 'tr'));

  return {
    success: true,
    data: colors,
    message: 'Color suggestions retrieved successfully.',
  };
});

/**
 * Kalite onerileri: urunlerde kayitli farkli degerler (Excel'den gelen
 * serbest metinler dahil — "Cof Orijinal", "Soft Oled", "New Orijinal").
 * Stok karti eskiden 6 sabit secenek gosteriyordu; Excel'le gelen
 * kaliteler secilemiyordu (musteri bildirdi, 16 Eylul 2026).
 * Kodlu degerler (A_KALITE...) etiketiyle doner; ekran etiketi gosterir.
 */
app.get('/api/settings/quality-suggestions', async () => {
  const rows = await prisma.product.findMany({
    where: { quality: { not: null }, ...AKTIF_URUN_FILTRESI },
    select: { quality: true },
    distinct: ['quality'],
    take: 300,
  });

  const seen = new Set<string>();
  const qualities: string[] = [];
  for (const row of rows) {
    const label = qualityLabel(row.quality).trim();
    const key = label.toLocaleLowerCase('tr-TR');
    if (!label || seen.has(key)) continue;
    seen.add(key);
    qualities.push(label);
  }
  qualities.sort((a, b) => a.localeCompare(b, 'tr'));

  return {
    success: true,
    data: qualities,
    message: 'Quality suggestions retrieved successfully.',
  };
});

app.get<{ Querystring: { categoryId?: string; brand?: string; strict?: string } }>(
  '/api/settings/model-suggestions',
  async (request) => {
    const categoryIdRaw = request.query.categoryId;
    const brandQuery = request.query.brand?.trim().toLocaleLowerCase('tr-TR') ?? '';
    /**
     * `strict=1` — markanın hiç modeli yoksa tüm listeye DÜŞMEZ, boş döner.
     * Filtre açılır listesinde doğru davranış budur: marka+model seçimi sıfır
     * sonuç verecekse o modelin listede görünmemesi gerekir. Öneri alanlarında
     * (stok kartı formu) ise geniş liste tercih edilir, oralarda gönderilmez.
     */
    const strict = request.query.strict === '1';
    const categoryId =
      categoryIdRaw && !Number.isNaN(Number(categoryIdRaw)) ? Number(categoryIdRaw) : undefined;

    await syncBrandModelsFromProducts(prisma);

    const names = new Set<string>();
    const brandMatched = new Set<string>();

    const definitionWhere: Prisma.BrandModelWhereInput = { kind: 'MODEL' };
    if (categoryId != null) {
      definitionWhere.OR = [{ categoryId }, { categoryId: null }];
    }
    const definitions = await prisma.brandModel.findMany({
      where: definitionWhere,
      select: { name: true },
    });
    for (const entry of definitions) {
      const model = entry.name.trim();
      if (model) names.add(model);
    }

    const productWhere: Prisma.ProductWhereInput = {
      model: { not: null },
      NOT: { model: '' },
    };
    if (categoryId != null) {
      productWhere.categoryId = categoryId;
    }
    const products = await prisma.product.findMany({
      where: { ...productWhere, ...AKTIF_URUN_FILTRESI },
      select: { model: true, brand: true },
    });
    for (const product of products) {
      const model = product.model?.trim();
      if (!model) continue;
      names.add(model);
      if (brandQuery) {
        const productBrand = product.brand?.trim().toLocaleLowerCase('tr-TR') ?? '';
        if (productBrand === brandQuery) {
          brandMatched.add(model);
        }
      }
    }

    const sorted = [...names].sort((a, b) => a.localeCompare(b, 'tr'));
    /*
     * Marka seçiliyse YALNIZCA o markayla kullanılmış modeller döner (önceden
     * diğer markaların modelleri de listeleniyor, sadece sıraya alınıyordu).
     * BrandModel tanımlarında marka→model bağı olmadığı için eşleşme ürün
     * verisinden çıkarılır; o markaya ait hiç model yoksa (yeni marka) tüm
     * liste döner, aksi hâlde alan hiç öneri vermezdi.
     */
    const data =
      brandQuery && (strict || brandMatched.size > 0)
        ? sorted.filter((name) => brandMatched.has(name))
        : sorted;

    return {
      success: true,
      data,
      message: 'Model suggestions retrieved successfully.',
    };
  }
);

app.post<{
  Body: {
    name: string;
    categoryId?: number;
    kind?: 'MARKA' | 'MODEL';
    /** MODEL eklerken bagli oldugu MARKA kaydinin id'si */
    parentId?: number;
  };
}>(
  '/api/settings/brand-model',
  async (request, reply) => {
    const { name, categoryId, kind, parentId } = request.body;
    const trimmed = name?.trim();
    const resolvedKind = kind === 'MARKA' ? 'MARKA' : 'MODEL';

    if (!trimmed) {
      return reply.status(400).send({
        success: false,
        message: 'Marka/model adı zorunludur.',
        errors: null,
      });
    }

    /*
     * Model her zaman bir markaya baglanir: "iPhone 14" tek basina anlamli
     * degil, "Apple > iPhone 14" anlamli. Marka kayitlarinda ust kayit olmaz.
     */
    let resolvedParentId: number | null = null;
    if (resolvedKind === 'MODEL') {
      if (!parentId || parentId <= 0) {
        return reply.status(400).send({
          success: false,
          message: 'Model eklemek için önce marka seçin.',
          errors: null,
        });
      }
      const parent = await prisma.brandModel.findFirst({
        where: { id: parentId, kind: 'MARKA' },
        select: { id: true },
      });
      if (!parent) {
        return reply.status(400).send({
          success: false,
          message: 'Seçilen marka bulunamadı.',
          errors: null,
        });
      }
      resolvedParentId = parent.id;
    }

    try {
      const brandModel = await prisma.brandModel.create({
        data: {
          name: trimmed,
          kind: resolvedKind,
          categoryId: categoryId ?? null,
          parentId: resolvedParentId,
        },
        include: { category: { select: { id: true, name: true } } },
      });
      return reply.status(201).send({
        success: true,
        data: brandModel,
        message: 'Brand model created successfully.',
      });
    } catch {
      return reply.status(409).send({
        success: false,
        message: 'Bu marka/model zaten kayıtlı.',
        errors: null,
      });
    }
  }
);

app.get('/api/settings/safes', async () => {
  const safes = await prisma.safe.findMany({
    orderBy: { name: 'asc' },
    include: {
      branch: { select: { id: true, name: true, type: true } },
    },
  });

  return {
    success: true,
    data: safes,
    message: 'Safes retrieved successfully.',
  };
});

app.post<{
  Body: {
    branchId: number;
    name: string;
    currency?: string;
    balance?: number;
  };
}>('/api/settings/safe', async (request, reply) => {
  const { branchId, name, currency, balance } = request.body;
  const trimmed = name?.trim();

  if (!branchId || !trimmed) {
    return reply.status(400).send({
      success: false,
      message: 'Şube ve kasa adı zorunludur.',
      errors: null,
    });
  }

  const branch = await prisma.branch.findUnique({ where: { id: branchId } });
  if (!branch) {
    return reply.status(404).send({
      success: false,
      message: 'Şube bulunamadı.',
      errors: null,
    });
  }

  const safe = await prisma.safe.create({
    data: {
      branchId,
      name: trimmed,
      currency: currency ?? 'TRY',
      balance: balance ?? 0,
    },
    include: {
      branch: { select: { id: true, name: true, type: true } },
    },
  });

  return reply.status(201).send({
    success: true,
    data: safe,
    message: 'Safe created successfully.',
  });
});

app.get('/api/settings/personnels', async () => {
  const personnels = await prisma.user.findMany({
    /* Pasifler listenin sonuna */
    orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      isActive: true,
      createdAt: true,
      updatedAt: true,
      _count: { select: { invoices: true } },
    },
  });

  return {
    success: true,
    data: personnels,
    message: 'Personnels retrieved successfully.',
  };
});

app.post<{
  Body: {
    name: string;
    email: string;
    password: string;
    /** admin | satis | depo | okur — bkz. src/lib/yetki.ts */
    role?: string;
  };
}>('/api/settings/personnel', async (request, reply) => {
  const { name, email, password, role } = request.body;
  const trimmedName = name?.trim();
  const trimmedEmail = email?.trim().toLowerCase();

  if (!trimmedName || !trimmedEmail || !password) {
    return reply.status(400).send({
      success: false,
      message: 'Ad, e-posta ve şifre zorunludur.',
      errors: null,
    });
  }

  /*
   * Rol DOGRULANIR. Tanimsiz bir rol yazilsa kod onu en kisitli role
   * duser (rolCoz) ve kullanici neden hicbir sey yapamadigini anlamaz;
   * yazim hatasi sessiz kalmasin diye istek reddedilir.
   */
  if (role !== undefined && !gecerliRolMu(role)) {
    return reply.status(400).send({
      success: false,
      message: `Geçersiz rol. Seçenekler: ${ROLLER.map((r) => r.kod).join(', ')}.`,
      errors: null,
    });
  }

  try {
    const hashedPassword = password.startsWith('$2')
      ? password
      : bcrypt.hashSync(password, 10);
    const user = await prisma.user.create({
      data: {
        name: trimmedName,
        email: trimmedEmail,
        password: hashedPassword,
        role: (role as Rol | undefined) ?? 'satis',
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return reply.status(201).send({
      success: true,
      data: user,
      message: 'Personnel created successfully.',
    });
  } catch {
    return reply.status(409).send({
      success: false,
      message: 'Bu e-posta adresi zaten kayıtlı.',
      errors: null,
    });
  }
});

app.put<{
  Params: { id: string };
  Body: {
    name?: string;
    email?: string;
    password?: string;
    /** admin | satis | depo | okur */
    role?: string;
    /** false: pasife alinir — giris yapamaz, kaydi silinmez */
    isActive?: boolean;
  };
}>('/api/settings/personnel/:id', async (request, reply) => {
  const id = Number(request.params.id);
  const { name, email, password, role, isActive } = request.body;

  if (role !== undefined && !gecerliRolMu(role)) {
    return reply.status(400).send({
      success: false,
      message: `Geçersiz rol. Seçenekler: ${ROLLER.map((r) => r.kod).join(', ')}.`,
      errors: null,
    });
  }

  if (Number.isNaN(id)) {
    return reply.status(400).send({
      success: false,
      message: 'Geçersiz personel kimliği.',
      errors: null,
    });
  }

  const existing = await prisma.user.findUnique({ where: { id } });
  if (!existing) {
    return reply.status(404).send({
      success: false,
      message: 'Personel bulunamadı.',
      errors: null,
    });
  }

  try {
    const user = await prisma.user.update({
      where: { id },
      data: {
        ...(name?.trim() ? { name: name.trim() } : {}),
        ...(email?.trim() ? { email: email.trim().toLowerCase() } : {}),
        /*
         * SIFRE HASH'LENIR.
         *
         * HATA (6 Kasim 2026'da bulundu): burada `{ password }` yaziyordu —
         * ekrandan sifre degistiren kullanicinin sifresi veritabanina DUZ
         * METIN yaziliyordu. Olusturma ucu (POST) hash'liyordu, guncelleme
         * ucu hic hash'lemiyordu. Login'de bcrypt tutmazsa
         * `stored === password` dalina dusuldugu icin giris yine calisiyor
         * ve hata fark edilmiyordu. POST ile ayni kalip kullaniliyor:
         * zaten hash gelmisse tekrar hash'lenmez.
         */
        ...(password
          ? { password: password.startsWith('$2') ? password : bcrypt.hashSync(password, 10) }
          : {}),
        ...(role ? { role: role as Rol } : {}),
        ...(isActive === undefined ? {} : { isActive }),
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return {
      success: true,
      data: user,
      message: 'Personnel updated successfully.',
    };
  } catch {
    return reply.status(409).send({
      success: false,
      message: 'Güncelleme başarısız. E-posta başka bir kayıtta olabilir.',
      errors: null,
    });
  }
});

/**
 * KULLANICI SILME — yalnizca hic fis kesmemis kayitlar.
 *
 * Fis kesmis bir kullanici SILINEMEZ: gecmis faturalar `userId` ile ona
 * isaret ediyor ve "bu fisi kim kesti" bilgisi raporlarda kullaniliyor.
 * O durumda dogru islem PASIFE ALMAKTIR (PUT isActive=false) — yanit da
 * bunu soyler, kullanici ne yapacagini aramasin.
 */
app.delete<{ Params: { id: string } }>(
  '/api/settings/personnel/:id',
  async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isFinite(id) || id <= 0) {
      return reply.status(400).send({
        success: false,
        message: 'Geçersiz personel kimliği.',
        errors: null,
      });
    }

    const existing = await prisma.user.findUnique({
      where: { id },
      select: { id: true, name: true, _count: { select: { invoices: true } } },
    });

    if (!existing) {
      return reply.status(404).send({
        success: false,
        message: 'Personel bulunamadı.',
        errors: null,
      });
    }

    if (existing._count.invoices > 0) {
      return reply.status(409).send({
        success: false,
        message: `${existing.name} ${existing._count.invoices} fiş kesmiş; kaydı silinemez. Bunun yerine pasife alın — giriş yapamaz, geçmiş fişleri okunur kalır.`,
        errors: null,
      });
    }

    await prisma.user.delete({ where: { id } });

    return {
      success: true,
      data: { id },
      message: 'Personel silindi.',
    };
  }
);

app.get('/api/settings/branches', async () => {
  const branches = await prisma.branch.findMany({ orderBy: { name: 'asc' } });
  return {
    success: true,
    data: branches,
    message: 'Branches retrieved successfully.',
  };
});

app.get<{
  Querystring: {
    page?: string;
    limit?: string;
    search?: string;
    productId?: string;
    customerId?: string;
  };
}>(
  '/api/reports/stock-history',
  async (request) => {
    const pagination = parseListPageQuery(request.query);
    const {
      search,
      productId: productIdQuery,
      customerId: customerIdQuery,
    } = request.query;
    const merkezDepo = await prisma.branch.findFirst({
      where: { name: 'MERKEZ_DEPO' },
      select: { id: true, name: true },
    });

    const invoiceWhere: Prisma.InvoiceWhereInput = {
      type: { in: ['SATIS', 'ALIS', 'IADE'] },
      deletedAt: null,
    };

    const parsedCustomerId = customerIdQuery ? Number(customerIdQuery) : null;
    if (parsedCustomerId && Number.isFinite(parsedCustomerId) && parsedCustomerId > 0) {
      invoiceWhere.customerId = parsedCustomerId;
    }

    const itemWhere: Prisma.InvoiceItemWhereInput = {
      invoice: invoiceWhere,
    };

    const parsedProductId = productIdQuery ? Number(productIdQuery) : null;
    if (parsedProductId && Number.isFinite(parsedProductId) && parsedProductId > 0) {
      itemWhere.productId = parsedProductId;
    } else if (search?.trim()) {
      itemWhere.product = buildProductSearchWhere(search.trim());
    }

    /*
     * Aramaya uyan urunlerin MEVCUT stogu da doner (musteri istegi,
     * 16 Eylul 2026): hareketleri gorunce "simdi kac tane var?" icin
     * stok listesine gidip yeniden aramak gerekiyordu. Ilk 12 urun,
     * ada gore; liste degismez, ustune kucuk bir serit eklenir.
     */
    const urunWhere: Prisma.ProductWhereInput | null =
      parsedProductId && Number.isFinite(parsedProductId) && parsedProductId > 0
        ? { id: parsedProductId }
        : search?.trim()
          ? { ...buildProductSearchWhere(search.trim()), ...AKTIF_URUN_FILTRESI }
          : null;
    const stokOzetiSorgusu = urunWhere
      ? prisma.product.findMany({
          where: urunWhere,
          orderBy: { name: 'asc' },
          take: 12,
          select: {
            id: true,
            sku: true,
            name: true,
            stocks: {
              select: { quantity: true, branch: { select: { name: true } } },
            },
          },
        })
      : Promise.resolve([]);

    /*
     * Urun bazli TOPLAM giris/cikis (musteri istegi, 16 Eylul 2026): urun
     * stok gecmisi penceresinin altinda "Toplam Giris / Toplam Cikis /
     * Mevcut" yazar. Sayfalamadan ve musteri suzgecinden BAGIMSIZ — urunun
     * tum gecmisi. Kural hareket listesiyle ayni: ALIS ve IADE giris,
     * teslim edilmis SATIS cikis; silinmis fis ve on siparis sayilmaz.
     */
    const urunToplamSorgusu =
      parsedProductId && Number.isFinite(parsedProductId) && parsedProductId > 0
        ? (async () => {
            const toplam = async (where: Prisma.InvoiceItemWhereInput) => {
              const rows = await prisma.invoiceItem.groupBy({
                by: ['productId'],
                where: { productId: parsedProductId, ...where },
                _sum: { quantity: true },
              });
              return rows[0]?._sum.quantity ?? 0;
            };
            const kayitli = async (delta: Prisma.FloatFilter) => {
              if (!merkezDepo) return 0;
              const r = await prisma.stockMovement.aggregate({
                where: { productId: parsedProductId, branchId: merkezDepo.id, delta },
                _sum: { delta: true },
              });
              return r._sum.delta ?? 0;
            };
            const [alis, iade, satis, kayitliGiris, kayitliDusum] = await Promise.all([
              toplam({ invoice: { type: 'ALIS', deletedAt: null } }),
              // Cin iadesi CIN_IADE_DEPO'ya gider, merkez stoguna girmez
              toplam({ isChinaReturn: false, invoice: { type: 'IADE', deletedAt: null } }),
              toplam({ invoice: { type: 'SATIS', ...SATIS_RAKAMI_FILTER } }),
              // Fis disi kayitli degisiklikler (v1.24.0): Excel, elle, transfer
              kayitli({ gt: 0 }),
              kayitli({ lt: 0 }).then((x) => -x),
            ]);
            return { alis, iade, satis, kayitliGiris, kayitliDusum };
          })()
        : Promise.resolve(null);

    /*
     * Fis disi stok degisiklikleri (v1.24.0) fis satirlariyla AYNI listede,
     * tarih sirasiyla gosterilir. Iki kaynak ayri tablolarda oldugu icin
     * sayfa su sekilde kurulur: her ikisinden de ilk (skip + limit) kayit
     * alinir, tarihe gore birlestirilir, istenen dilim kesilir.
     * Musteri suzgecinde stok kayitlari gosterilmez (musterisi yoktur).
     */
    const stokHareketiWhere: Prisma.StockMovementWhereInput | null =
      parsedCustomerId && Number.isFinite(parsedCustomerId) && parsedCustomerId > 0
        ? null
        : parsedProductId && Number.isFinite(parsedProductId) && parsedProductId > 0
          ? { productId: parsedProductId }
          : search?.trim()
            ? { product: buildProductSearchWhere(search.trim()) }
            : {};
    const ilkN = pagination.skip + pagination.limit;

    const [items, totalCount, stokUrunleri, urunToplam, stokHareketleri, stokHareketSayisi] = await Promise.all([
      prisma.invoiceItem.findMany({
        where: itemWhere,
        orderBy: [{ invoice: { createdAt: 'desc' } }, { id: 'desc' }],
        take: stokHareketiWhere ? ilkN : pagination.limit,
        skip: stokHareketiWhere ? 0 : pagination.skip,
        include: {
          product: { select: { id: true, sku: true, name: true, barcode: true } },
          invoice: {
            select: {
              id: true,
              invoiceNo: true,
              type: true,
              createdAt: true,
              isPreOrder: true,
              paymentMethod: true,
              paymentType: true,
              processedBy: true,
              exchangeRate: true,
              totalAmountTl: true,
              totalAmountUsd: true,
              customer: { select: { id: true, code: true, name: true } },
              branch: { select: { id: true, name: true } },
              safe: { select: { id: true, name: true } },
            },
          },
        },
      }),
      prisma.invoiceItem.count({ where: itemWhere }),
      stokOzetiSorgusu,
      urunToplamSorgusu,
      stokHareketiWhere
        ? prisma.stockMovement.findMany({
            where: stokHareketiWhere,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: ilkN,
            include: {
              product: { select: { id: true, sku: true, name: true, barcode: true } },
              branch: { select: { id: true, name: true } },
            },
          })
        : Promise.resolve([]),
      stokHareketiWhere ? prisma.stockMovement.count({ where: stokHareketiWhere }) : Promise.resolve(0),
    ]);

    const stokOzeti = stokUrunleri.map((p) => {
      const adet = (depo: string) =>
        p.stocks
          .filter((st) => st.branch.name === depo)
          .reduce((t, st) => t + Number(st.quantity), 0);
      return {
        id: p.id,
        sku: p.sku,
        name: p.name,
        merkez: adet(DEPOT_NAMES.MERKEZ),
        cinIade: adet(DEPOT_NAMES.CIN_IADE),
      };
    });

    const fisSatirlari = items.map((item) => {
      let direction: 'IN' | 'OUT' = 'IN';
      let depot = merkezDepo?.name ?? 'MERKEZ_DEPO';
      let affectsStock = true;

      if (item.invoice.type === 'SATIS') {
        direction = 'OUT';
        depot = merkezDepo?.name ?? 'MERKEZ_DEPO';
        affectsStock = !item.invoice.isPreOrder;
      } else if (item.invoice.type === 'ALIS') {
        direction = 'IN';
        depot = merkezDepo?.name ?? 'MERKEZ_DEPO';
      } else if (item.invoice.type === 'IADE') {
        direction = 'IN';
        depot = merkezDepo?.name ?? 'MERKEZ_DEPO';
      }

      return {
        id: item.id,
        invoiceId: item.invoice.id,
        invoiceItemId: item.id,
        product: item.product,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        discountPercent: item.discountPercent,
        lineTotal: item.totalPrice,
        direction,
        depot,
        affectsStock,
        invoiceNo: item.invoice.invoiceNo,
        invoiceType: item.invoice.type,
        isPreOrder: item.invoice.isPreOrder,
        paymentMethod: item.invoice.paymentMethod,
        paymentType: item.invoice.paymentType,
        processedBy: item.invoice.processedBy,
        exchangeRate: item.invoice.exchangeRate,
        invoiceTotalTl: item.invoice.totalAmountTl,
        invoiceTotalUsd: invoiceUsdAmount(item.invoice),
        customer: item.invoice.customer,
        branch: item.invoice.branch,
        safe: item.invoice.safe,
        createdAt: item.invoice.createdAt,
      };
    });

    const stokSatirlari = stokHareketleri.map((m) => ({
      kind: 'STOK' as const,
      // Fis satiri kimlikleriyle carpismasin diye eksi
      id: -m.id,
      invoiceId: 0,
      invoiceItemId: 0,
      product: m.product,
      quantity: Math.abs(m.delta),
      unitPrice: 0,
      discountPercent: 0,
      lineTotal: 0,
      direction: (m.delta >= 0 ? 'IN' : 'OUT') as 'IN' | 'OUT',
      depot: m.branch.name,
      affectsStock: true,
      invoiceNo: '',
      invoiceType: m.type,
      isPreOrder: false,
      paymentMethod: '',
      paymentType: null,
      processedBy: m.userName,
      exchangeRate: 0,
      invoiceTotalTl: 0,
      invoiceTotalUsd: 0,
      customer: null,
      branch: m.branch,
      safe: null,
      createdAt: m.createdAt,
      stokHareketi: {
        tur: m.type,
        once: m.before,
        sonra: m.after,
        fark: m.delta,
        kaynak: m.source,
        kaynakNo: m.sourceId,
      },
    }));

    const data = stokHareketiWhere
      ? [...fisSatirlari.map((r) => ({ kind: 'FIS' as const, ...r })), ...stokSatirlari]
          .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
          .slice(pagination.skip, pagination.skip + pagination.limit)
      : fisSatirlari.map((r) => ({ kind: 'FIS' as const, ...r }));

    return {
      ...buildListResponse(data, totalCount + stokHareketSayisi, pagination.limit, pagination.page),
      stokOzeti,
      /*
       * Excel yuklemesi, elle stok duzenleme ve depo transferi fis birakmaz;
       * katmanda da yalnizca KALAN miktar durur. Bu girisler stok
       * denkliginden turetilir (musteri istegi, 16 Eylul 2026):
       *   stokGirisi = mevcut + satis - alis - iade
       * Pozitifse giris (Excel/elle eklenen), negatifse elle dusulen.
       * Boylece her zaman giris - cikis = mevcut.
       */
      urunToplam: urunToplam
        ? (() => {
            const mevcut = stokOzeti[0]?.merkez ?? 0;
            const { kayitliGiris, kayitliDusum } = urunToplam;
            /*
             * v1.24.0: fis disi degisikliklerin kayitli olanlari ayri sayilir.
             * Kalan fark, iz tutulmaya baslamadan onceki (kayitsiz) Excel ve
             * elle degisikliklerdir.
             */
            const kayitsiz =
              mevcut + urunToplam.satis - urunToplam.alis - urunToplam.iade
              - (kayitliGiris - kayitliDusum);
            const kayitsizGiris = kayitsiz > 0 ? kayitsiz : 0;
            const kayitsizDusum = kayitsiz < 0 ? -kayitsiz : 0;
            const stokGirisi = kayitliGiris + kayitsizGiris;
            const stokDusumu = kayitliDusum + kayitsizDusum;
            return {
              giris: urunToplam.alis + urunToplam.iade + stokGirisi,
              cikis: urunToplam.satis + stokDusumu,
              mevcut,
              cinIade: stokOzeti[0]?.cinIade ?? 0,
              kirilim: {
                alis: urunToplam.alis,
                iade: urunToplam.iade,
                stokGirisi,
                satis: urunToplam.satis,
                stokDusumu,
                kayitliGiris,
                kayitliDusum,
                kayitsizGiris,
                kayitsizDusum,
              },
            };
          })()
        : null,
    };
  }
);

app.get('/api/reports/stock-value', async (request, reply) => {
  const stocks = await prisma.productStock.findMany({
    where: { branch: { name: 'MERKEZ_DEPO' }, product: { deletedAt: null } },
    include: {
      product: {
        select: { id: true, sku: true, name: true, costPrice: true, priceUsd: true },
      },
    },
    orderBy: { product: { name: 'asc' } },
  });

  /*
   * Stok degeri artik FIFO KATMANLARINDAN hesaplanir.
   *
   * Eskiden "adet x urunun costPrice'i" idi; costPrice her alista son
   * alis fiyatina esitlendigi icin eldeki eski, ucuz mal da yeni fiyattan
   * degerleniyordu ve envanter degeri gercekte olmayan bir sekilde
   * siziyordu.
   *
   * Tum katmanlar TEK sorguda cekilip urun bazinda toplanir — urun basina
   * ayri sorgu atmak 5000+ urunde raporu dakikalara cikarirdi.
   */
  const lotlar = await prisma.stockLot.findMany({
    where: { branch: { name: 'MERKEZ_DEPO' }, quantity: { gt: 0 } },
    select: { productId: true, quantity: true, unitCost: true },
  });

  const lotDegeri = new Map<number, number>();
  const lotMiktari = new Map<number, number>();
  for (const lot of lotlar) {
    lotDegeri.set(lot.productId, (lotDegeri.get(lot.productId) ?? 0) + lot.quantity * lot.unitCost);
    lotMiktari.set(lot.productId, (lotMiktari.get(lot.productId) ?? 0) + lot.quantity);
  }

  const rows = stocks.map((row) => {
    const katmanDeger = lotDegeri.get(row.product.id);
    const katmanMiktar = lotMiktari.get(row.product.id) ?? 0;

    /*
     * Katman varsa gercek deger ondan gelir; "Maliyet" sutununda ise
     * katmanlarin agirlikli ortalamasi gosterilir (FIFO'da tek bir
     * maliyet yoktur). Katman yoksa eski hesaba duseriz.
     */
    const stockValue =
      katmanDeger !== undefined ? katmanDeger : row.quantity * row.product.costPrice;
    const costPrice =
      katmanDeger !== undefined && katmanMiktar > 0
        ? katmanDeger / katmanMiktar
        : row.product.costPrice;

    return {
    productId: row.product.id,
    sku: row.product.sku,
    name: row.product.name,
    quantity: row.quantity,
    costPrice,
    priceUsd: row.product.priceUsd,
    stockValue,
    /*
     * Satis degeri Satis 1 (priceUsd) uzerinden hesaplanir; Satis 1 TOPTAN
     * fiyattir. Alan adi eskiden retailValue idi ve "Perakende Degeri" diye
     * gosteriliyordu — ikisi de yanlisti, hesap hep toptan uzerindendi.
     */
    saleValue: row.quantity * row.product.priceUsd,
    };
  });

  const totals = rows.reduce(
    (acc, row) => ({
      totalQuantity: acc.totalQuantity + row.quantity,
      totalCostValue: acc.totalCostValue + row.stockValue,
      totalSaleValue: acc.totalSaleValue + row.saleValue,
    }),
    { totalQuantity: 0, totalCostValue: 0, totalSaleValue: 0 }
  );

  if (request.headers.accept?.includes('text/csv')) {
    const header = 'SKU;Ürün;Adet;Maliyet;Stok Değeri;Toptan Değeri';
    const lines = rows.map(
      (r) =>
        `${r.sku};${r.name};${r.quantity};${r.costPrice};${r.stockValue.toFixed(2)};${r.saleValue.toFixed(2)}`
    );
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header(
      'Content-Disposition',
      'attachment; filename="stok-degeri.csv"'
    );
    return `${header}\n${lines.join('\n')}`;
  }

  return {
    success: true,
    data: { rows, totals },
    message: 'Stock value report retrieved successfully.',
  };
});

/**
 * Kasa hareketinin KAYNAGI — "bu para neden girdi/cikti?"
 *
 * Kasa raporundaki Toplam Giris / Toplam Cikis, kasaya FIILEN giren ve cikan
 * paradir (nakit, kart, havale); fatura tutarlari degildir. Cari (veresiye)
 * satis kasaya girmez, tahsil edilince girer. Musteri 15 Eylul 2026'da
 * "bu neye gore?" diye sordu; ekran artik her hareketi kaynagina gore
 * gruplayip gosteriyor.
 *
 * Kaynak, hareket yazilirken verilen aciklamadan cikarilir (aciklamalar
 * kodda uretilir, serbest metin degildir). Cari fisler `receiptNo` tasir.
 * Eski sistemden aktarilan acilis kayitlari ayri gruptur: cari bakiyeleri
 * kurar ama o gun kasadan para cikmamistir.
 */
type HareketKaynagi =
  | 'CARI_DUZELTME'
  | 'SATIS_TAHSILAT'
  | 'CARI_TAHSILAT'
  | 'ALIS_ODEME'
  | 'IADE_ODEME'
  | 'CARI_ODEME'
  | 'IPTAL'
  | 'DUZENLEME'
  | 'ACILIS'
  | 'GIDER'
  | 'DIGER';

const HAREKET_KAYNAGI_ETIKETI: Record<HareketKaynagi, string> = {
  CARI_DUZELTME: 'Cari kaydı (kasasız)',
  SATIS_TAHSILAT: 'Satış tahsilatı (nakit/kart)',
  CARI_TAHSILAT: 'Cari tahsilat',
  ALIS_ODEME: 'Alış ödemesi',
  IADE_ODEME: 'İade ödemesi',
  CARI_ODEME: 'Cari ödeme (tediye)',
  IPTAL: 'Fiş iptali',
  DUZENLEME: 'Fiş düzenleme farkı',
  ACILIS: 'Açılış / eski sistem aktarımı',
  GIDER: 'Gider',
  DIGER: 'Diğer',
};

function hareketKaynagi(tx: {
  type: string;
  description: string;
  receiptNo: string | null;
  safeId?: number | null;
}): HareketKaynagi {
  if (tx.safeId == null) return 'CARI_DUZELTME';
  const d = tx.description;
  if (d.startsWith(GIDER_HAREKET_ONEKI)) return 'GIDER';
  if (d.toLocaleUpperCase('tr-TR').includes('ESKİ SİSTEM')) return 'ACILIS';
  if (d.includes('satış tahsilatı')) return 'SATIS_TAHSILAT';
  if (d.includes('alış ödemesi')) return 'ALIS_ODEME';
  if (d.includes('iade ödemesi')) return 'IADE_ODEME';
  if (d.includes('iptali')) return 'IPTAL';
  if (d.includes('düzenleme farkı')) return 'DUZENLEME';
  if (tx.receiptNo) return tx.type === 'GIRIS' ? 'CARI_TAHSILAT' : 'CARI_ODEME';
  return 'DIGER';
}

/* =====================================================================
 * GIDERLER (v1.25.0, Orhan 14 Aralik 2026)
 *
 * Gider kasadan bir kez duser, hicbir cariye yazilmaz. Eskiden giderler
 * "GIDERLER" carisine odeme olarak giriliyordu; cari bakiyesi gider
 * toplami kadar sismis gorunuyordu ve raporlarda hic yer almiyordu.
 *
 * Kasa hareketi Transaction'da customerId bos olarak tutulur (kasa raporu
 * "Gider" diye gosterir). Raporlar Expense.date'e gore sayar: gecmise
 * girilen gider kendi haftasinin/ayinin raporuna girer.
 * ===================================================================== */

const GIDER_HAREKET_ONEKI = 'Gider · ';

function giderHareketAciklamasi(kalemAdi: string, aciklama: string): string {
  const metin = `${GIDER_HAREKET_ONEKI}${kalemAdi}${aciklama ? ` · ${aciklama}` : ''}`;
  // Transaction.description VARCHAR(191)
  return metin.length > 191 ? `${metin.slice(0, 188)}...` : metin;
}

type GiderOzeti = {
  /** Net kardan dusulen giderlerin toplami */
  toplam: number;
  /** Net kardan dusulmeyen kalemler (Doviz cikisi) */
  karaDahilOlmayan: number;
  adet: number;
  kalemler: Array<{
    id: number;
    ad: string;
    netKardanDus: boolean;
    tutar: number;
    adet: number;
  }>;
};

/** Tarih araligindaki giderler, kalem kalem (raporlar icin) */
async function giderOzeti(from: Date, toEnd: Date): Promise<GiderOzeti> {
  const kayitlar = await prisma.expense.findMany({
    where: { deletedAt: null, date: { gte: from, lte: toEnd } },
    select: {
      amount: true,
      category: { select: { id: true, name: true, netKardanDus: true, sira: true } },
    },
  });
  const harita = new Map<number, GiderOzeti['kalemler'][number] & { sira: number }>();
  let toplam = 0;
  let karaDahilOlmayan = 0;
  for (const k of kayitlar) {
    const c = k.category;
    const satir = harita.get(c.id) ?? {
      id: c.id,
      ad: c.name,
      netKardanDus: c.netKardanDus,
      tutar: 0,
      adet: 0,
      sira: c.sira,
    };
    satir.tutar += k.amount;
    satir.adet += 1;
    harita.set(c.id, satir);
    if (c.netKardanDus) toplam += k.amount;
    else karaDahilOlmayan += k.amount;
  }
  return {
    toplam: roundMoney(toplam),
    karaDahilOlmayan: roundMoney(karaDahilOlmayan),
    adet: kayitlar.length,
    kalemler: [...harita.values()]
      .sort((a, b) => b.tutar - a.tutar)
      .map(({ sira: _sira, ...k }) => ({ ...k, tutar: roundMoney(k.tutar) })),
  };
}

app.get('/api/expenses/categories', async () => {
  const [kalemler, sayilar] = await Promise.all([
    prisma.expenseCategory.findMany({ orderBy: [{ sira: 'asc' }, { name: 'asc' }] }),
    prisma.expense.groupBy({
      by: ['categoryId'],
      where: { deletedAt: null },
      _count: { _all: true },
      _sum: { amount: true },
    }),
  ]);
  const sayiHaritasi = new Map(sayilar.map((s) => [s.categoryId, s]));
  return {
    success: true,
    data: kalemler.map((k) => ({
      ...k,
      kayitSayisi: sayiHaritasi.get(k.id)?._count._all ?? 0,
      toplamTutar: roundMoney(sayiHaritasi.get(k.id)?._sum.amount ?? 0),
    })),
  };
});

app.post<{ Body: { name?: string; netKardanDus?: boolean } }>(
  '/api/expenses/categories',
  async (request, reply) => {
    const name = request.body?.name?.trim() ?? '';
    if (!name) {
      return reply.status(400).send({ success: false, message: 'Kalem adı boş olamaz.', errors: null });
    }
    const varMi = await prisma.expenseCategory.findUnique({ where: { name } });
    if (varMi) {
      return reply.status(409).send({ success: false, message: 'Bu adla bir gider kalemi zaten var.', errors: null });
    }
    const enSon = await prisma.expenseCategory.aggregate({ _max: { sira: true } });
    const kalem = await prisma.expenseCategory.create({
      data: {
        name,
        netKardanDus: request.body?.netKardanDus !== false,
        sira: (enSon._max.sira ?? 0) + 10,
      },
    });
    return reply.status(201).send({ success: true, data: kalem, message: 'Gider kalemi oluşturuldu.' });
  }
);

app.put<{ Params: { id: string }; Body: { name?: string; netKardanDus?: boolean; aktif?: boolean } }>(
  '/api/expenses/categories/:id',
  async (request, reply) => {
    const id = Number(request.params.id);
    const kalem = Number.isFinite(id) ? await prisma.expenseCategory.findUnique({ where: { id } }) : null;
    if (!kalem) {
      return reply.status(404).send({ success: false, message: 'Gider kalemi bulunamadı.', errors: null });
    }
    const name = request.body?.name?.trim();
    if (name !== undefined) {
      if (!name) {
        return reply.status(400).send({ success: false, message: 'Kalem adı boş olamaz.', errors: null });
      }
      const ayni = await prisma.expenseCategory.findUnique({ where: { name } });
      if (ayni && ayni.id !== id) {
        return reply.status(409).send({ success: false, message: 'Bu adla bir gider kalemi zaten var.', errors: null });
      }
    }
    const guncel = await prisma.expenseCategory.update({
      where: { id },
      data: {
        ...(name !== undefined ? { name } : {}),
        ...(typeof request.body?.netKardanDus === 'boolean' ? { netKardanDus: request.body.netKardanDus } : {}),
        ...(typeof request.body?.aktif === 'boolean' ? { aktif: request.body.aktif } : {}),
      },
    });
    return { success: true, data: guncel, message: 'Gider kalemi güncellendi.' };
  }
);

app.get<{ Querystring: { from?: string; to?: string; categoryId?: string } }>(
  '/api/expenses',
  async (request) => {
    const { from, toEnd } = raporAraligi(request.query.from, request.query.to);
    const categoryId = Number(request.query.categoryId);
    const [kayitlar, ozet] = await Promise.all([
      prisma.expense.findMany({
        where: {
          deletedAt: null,
          date: { gte: from, lte: toEnd },
          ...(Number.isFinite(categoryId) && categoryId > 0 ? { categoryId } : {}),
        },
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        include: {
          category: { select: { id: true, name: true, netKardanDus: true } },
          safe: { select: { id: true, name: true, currency: true } },
        },
      }),
      giderOzeti(from, toEnd),
    ]);
    return {
      success: true,
      data: {
        aralik: { from: from.toISOString(), to: toEnd.toISOString() },
        kayitlar,
        ozet,
      },
    };
  }
);

type GiderGovdesi = {
  categoryId?: number;
  amount?: number;
  amountTl?: number | null;
  tryRate?: number | null;
  safeId?: number;
  description?: string;
  date?: string;
};

/** Gider govdesini dogrular; hata metni ya da temiz veri doner */
async function giderGovdesiniCoz(
  body: GiderGovdesi | undefined
): Promise<
  | { hata: string }
  | {
      kalem: { id: number; name: string };
      safeId: number;
      amount: number;
      amountTl: number | null;
      tryRate: number | null;
      description: string;
      date: Date | null;
    }
> {
  const amount = Number(body?.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { hata: 'Tutar sıfırdan büyük olmalı.' };
  const kalem = body?.categoryId
    ? await prisma.expenseCategory.findUnique({ where: { id: Number(body.categoryId) } })
    : null;
  if (!kalem) return { hata: 'Gider kalemi seçilmeli.' };
  const safe = body?.safeId ? await prisma.safe.findUnique({ where: { id: Number(body.safeId) } }) : null;
  if (!safe) return { hata: 'Kasa seçilmeli.' };
  const gun = body?.date?.trim() ?? '';
  if (gun && !gecerliGunMetni(gun)) return { hata: 'Geçersiz tarih.' };
  const amountTl = body?.amountTl != null && Number(body.amountTl) > 0 ? Number(body.amountTl) : null;
  const tryRate = body?.tryRate != null && Number(body.tryRate) > 0 ? Number(body.tryRate) : null;
  return {
    kalem: { id: kalem.id, name: kalem.name },
    safeId: safe.id,
    amount: roundMoney(amount),
    amountTl,
    tryRate,
    description: (body?.description ?? '').trim().slice(0, 1000),
    date: gun ? buildInvoiceCreatedAt(gun) : null,
  };
}

app.post<{ Body: GiderGovdesi }>('/api/expenses', async (request, reply) => {
  const cozum = await giderGovdesiniCoz(request.body);
  if ('hata' in cozum) {
    return reply.status(400).send({ success: false, message: cozum.hata, errors: null });
  }
  const kim = await stokKaynagi(request);
  const tarih = cozum.date ?? new Date();
  const tryRate = cozum.tryRate ?? (await receiptTryRate());
  const gider = await prisma.$transaction(async (tx) => {
    await tx.safe.update({
      where: { id: cozum.safeId },
      data: { balance: { decrement: cozum.amount } },
    });
    const hareket = await tx.transaction.create({
      data: {
        safeId: cozum.safeId,
        customerId: null,
        type: 'CIKIS',
        amount: cozum.amount,
        tryRate,
        method: 'Nakit',
        description: giderHareketAciklamasi(cozum.kalem.name, cozum.description),
        createdAt: tarih,
      },
    });
    return tx.expense.create({
      data: {
        categoryId: cozum.kalem.id,
        amount: cozum.amount,
        amountTl: cozum.amountTl,
        tryRate,
        safeId: cozum.safeId,
        transactionId: hareket.id,
        description: cozum.description,
        date: tarih,
        userId: kim.userId ?? null,
        userName: kim.userName,
      },
      include: {
        category: { select: { id: true, name: true, netKardanDus: true } },
        safe: { select: { id: true, name: true, currency: true } },
      },
    });
  });
  return reply.status(201).send({ success: true, data: gider, message: 'Gider kaydedildi.' });
});

app.put<{ Params: { id: string }; Body: GiderGovdesi }>('/api/expenses/:id', async (request, reply) => {
  const id = Number(request.params.id);
  const eski = Number.isFinite(id) ? await prisma.expense.findUnique({ where: { id } }) : null;
  if (!eski || eski.deletedAt) {
    return reply.status(404).send({ success: false, message: 'Gider kaydı bulunamadı.', errors: null });
  }
  const cozum = await giderGovdesiniCoz(request.body);
  if ('hata' in cozum) {
    return reply.status(400).send({ success: false, message: cozum.hata, errors: null });
  }
  // Tarih verilmezse eski tarih kalir (gun degismeden duzenleme)
  const tarih = cozum.date ?? eski.date;
  const tryRate = cozum.tryRate ?? eski.tryRate;
  const gider = await prisma.$transaction(async (tx) => {
    // Eski kasa etkisini geri al, yenisini uygula
    if (eski.safeId) {
      await tx.safe.update({ where: { id: eski.safeId }, data: { balance: { increment: eski.amount } } });
    }
    await tx.safe.update({ where: { id: cozum.safeId }, data: { balance: { decrement: cozum.amount } } });
    const hareketVerisi = {
      safeId: cozum.safeId,
      amount: cozum.amount,
      tryRate,
      description: giderHareketAciklamasi(cozum.kalem.name, cozum.description),
      createdAt: tarih,
    };
    let transactionId = eski.transactionId;
    if (transactionId) {
      await tx.transaction.update({ where: { id: transactionId }, data: hareketVerisi });
    } else {
      const yeni = await tx.transaction.create({
        data: { ...hareketVerisi, customerId: null, type: 'CIKIS', method: 'Nakit' },
      });
      transactionId = yeni.id;
    }
    return tx.expense.update({
      where: { id },
      data: {
        categoryId: cozum.kalem.id,
        amount: cozum.amount,
        amountTl: cozum.amountTl,
        tryRate,
        safeId: cozum.safeId,
        transactionId,
        description: cozum.description,
        date: tarih,
      },
      include: {
        category: { select: { id: true, name: true, netKardanDus: true } },
        safe: { select: { id: true, name: true, currency: true } },
      },
    });
  });
  return { success: true, data: gider, message: 'Gider güncellendi.' };
});

app.delete<{ Params: { id: string } }>('/api/expenses/:id', async (request, reply) => {
  const id = Number(request.params.id);
  const eski = Number.isFinite(id) ? await prisma.expense.findUnique({ where: { id } }) : null;
  if (!eski || eski.deletedAt) {
    return reply.status(404).send({ success: false, message: 'Gider kaydı bulunamadı.', errors: null });
  }
  await prisma.$transaction(async (tx) => {
    // Iki istek ayni anda silerse kasa iki kez geri yuklenmesin
    const alindi = await tx.expense.updateMany({
      where: { id, deletedAt: null },
      data: { deletedAt: new Date(), transactionId: null },
    });
    if (alindi.count !== 1) return;
    if (eski.safeId) {
      await tx.safe.update({ where: { id: eski.safeId }, data: { balance: { increment: eski.amount } } });
    }
    if (eski.transactionId) {
      await tx.transaction.delete({ where: { id: eski.transactionId } });
    }
  });
  return { success: true, data: null, message: 'Gider silindi; tutar kasaya geri eklendi.' };
});

app.get<{ Querystring: { from?: string; to?: string; safeId?: string } }>(
  '/api/reports/cash-flow',
  async (request, reply) => {
    const { from, toEnd: to } = raporAraligi(request.query.from, request.query.to);
    const safeIdRaw = Number(request.query.safeId);
    const safeId = Number.isFinite(safeIdRaw) && safeIdRaw > 0 ? safeIdRaw : undefined;

    const [rows, safes] = await Promise.all([
      prisma.transaction.findMany({
        // Kasasiz cari kayitlari (safeId NULL) kasa raporuna girmez
        where: {
          createdAt: { gte: from, lte: to },
          safeId: safeId ? safeId : { not: null },
        },
        orderBy: { createdAt: 'desc' },
        include: {
          safe: { select: { id: true, name: true, currency: true } },
          customer: { select: { id: true, code: true, name: true } },
        },
      }),
      prisma.safe.findMany({
        where: safeId ? { id: safeId } : undefined,
        select: { id: true, name: true, currency: true, balance: true },
        orderBy: { id: 'asc' },
      }),
    ]);

    const transactions = rows.map((tx) => ({ ...tx, kaynak: hareketKaynagi(tx) }));

    const summary = transactions.reduce(
      (acc, tx) => {
        if (tx.type === 'GIRIS') acc.totalIn += tx.amount;
        else acc.totalOut += tx.amount;
        return acc;
      },
      { totalIn: 0, totalOut: 0 }
    );

    // Kaynak bazli: her kaynagin giris/cikis toplami ve hareket sayisi
    const kaynakHaritasi = new Map<
      HareketKaynagi,
      { kaynak: HareketKaynagi; etiket: string; giris: number; cikis: number; adet: number }
    >();
    for (const tx of transactions) {
      const k = kaynakHaritasi.get(tx.kaynak) ?? {
        kaynak: tx.kaynak,
        etiket: HAREKET_KAYNAGI_ETIKETI[tx.kaynak],
        giris: 0, cikis: 0, adet: 0,
      };
      if (tx.type === 'GIRIS') k.giris += tx.amount;
      else k.cikis += tx.amount;
      k.adet += 1;
      kaynakHaritasi.set(tx.kaynak, k);
    }
    const kaynakSirasi = Object.keys(HAREKET_KAYNAGI_ETIKETI) as HareketKaynagi[];
    const kaynaklar = kaynakSirasi
      .map((k) => kaynakHaritasi.get(k))
      .filter((k): k is NonNullable<typeof k> => Boolean(k));

    // Kasa bazli: donemdeki giris/cikis + kasanin BUGUNKU bakiyesi
    const kasalar = safes.map((safe) => {
      const kendi = transactions.filter((tx) => tx.safe?.id === safe.id);
      const giris = kendi.filter((tx) => tx.type === 'GIRIS').reduce((t, tx) => t + tx.amount, 0);
      const cikis = kendi.filter((tx) => tx.type === 'CIKIS').reduce((t, tx) => t + tx.amount, 0);
      return {
        id: safe.id,
        ad: safe.name,
        paraBirimi: safe.currency,
        bakiye: safe.balance,
        giris,
        cikis,
        net: giris - cikis,
        adet: kendi.length,
      };
    });

    if (request.headers.accept?.includes('text/csv')) {
      const header = 'Tarih;Tip;Kaynak;Kasa;Müşteri;Tutar;Açıklama';
      const lines = transactions.map((tx) =>
        [
          tx.createdAt.toISOString(),
          tx.type === 'GIRIS' ? 'Giriş' : 'Çıkış',
          HAREKET_KAYNAGI_ETIKETI[tx.kaynak],
          tx.safe?.name ?? '',
          tx.customer ? `${tx.customer.code} ${tx.customer.name}` : '',
          tx.amount,
          tx.description.replace(/;/g, ','),
        ].join(';')
      );
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header(
        'Content-Disposition',
        'attachment; filename="kasa-raporu.csv"'
      );
      return `${header}\n${lines.join('\n')}`;
    }

    return {
      success: true,
      data: {
        from,
        to,
        summary: { ...summary, net: summary.totalIn - summary.totalOut },
        kaynaklar,
        kasalar,
        transactions,
      },
      message: 'Cash flow report retrieved successfully.',
    };
  }
);

app.get<{ Querystring: { customerId?: string } }>(
  '/api/reports/customer-statement',
  async (request, reply) => {
    const customerId = Number(request.query.customerId);
    if (!Number.isFinite(customerId) || customerId <= 0) {
      return {
        success: false,
        message: 'customerId zorunludur.',
        errors: null,
      };
    }

    const customer = await prisma.customer.findUnique({
      where: { id: customerId },
      select: {
        id: true,
        code: true,
        name: true,
        balance: true,
        creditLimit: true,
      },
    });

    if (!customer) {
      return {
        success: false,
        message: 'Müşteri bulunamadı.',
        errors: null,
      };
    }

    const [invoices, payments] = await Promise.all([
      prisma.invoice.findMany({
        /*
         * Ön siparişler cari hesabı etkilemez; ekstrede de yer almazlar.
         * Yalnızca "Ön Siparişler" ekranından takip edilirler.
         */
        where: { customerId, isPreOrder: false, ...ACTIVE_INVOICE_FILTER },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          invoiceNo: true,
          type: true,
          isPreOrder: true,
          totalAmountTl: true,
          totalAmountUsd: true,
          exchangeRate: true,
          paymentMethod: true,
          paymentType: true,
          processedBy: true,
          orderNotes: true,
          createdAt: true,
          items: {
            select: {
              id: true,
              quantity: true,
              unitPrice: true,
              discountPercent: true,
              totalPrice: true,
              product: { select: { id: true, sku: true, name: true } },
            },
          },
        },
      }),
      prisma.transaction.findMany({
        where: { customerId },
        orderBy: { createdAt: 'desc' },
        include: {
          safe: { select: { name: true, currency: true } },
        },
      }),
    ]);

    type StatementItem = {
      id: number;
      productSku: string;
      productName: string;
      quantity: number;
      unitPrice: number;
      discountPercent: number;
      lineTotal: number;
    };

    type StatementLine = {
      id: number;
      date: Date;
      kind: 'invoice' | 'payment';
      description: string;
      debit: number;
      credit: number;
      invoiceNo?: string;
      invoiceType?: string;
      isPreOrder?: boolean;
      paymentMethod?: string | null;
      paymentType?: string | null;
      processedBy?: string | null;
      orderNotes?: string | null;
      amount?: number;
      safeName?: string | null;
      safeId?: number | null;
      receiptNo?: string | null;
      items?: StatementItem[];
      /**
       * Fisin kendi nakit hareketi (satis tahsilati / alis odemesi / iade
       * odemesi + duzenleme farklari), fis satirina KATLANMIS: giris ve
       * cikis toplami. Ayri satir olarak listelenmez.
       */
      nakit?: { giris: number; cikis: number };
    };

    const lines: StatementLine[] = [];

    /*
     * FIS KAYNAKLI kasa hareketleri ayri satir olmaz (musteri istegi,
     * 16 Eylul 2026): nakit satis ekstrede "12 $ satis" + "12 $ tahsilat"
     * diye iki satir cikiyordu. Artik fisin satirina katlanir: borc 12,
     * alacak 12, "Nakit tahsil edildi" rozeti. Yuruyen bakiye degismez
     * (ayni toplamlar tek satirda). Cari tahsilat/odeme fisleri (receiptNo
     * dolu) eskisi gibi ayri satirdir.
     *
     * Eslesme: aciklama fis numarasiyla baslar ("260915184312 satis
     * tahsilati (Nakit)"); receiptNo bostur. Fisi listede olmayan hareket
     * (silinmis fis: tahsilat + iptal birbirini goturur) toplami sifirsa
     * dusurulur, degilse eskisi gibi satir olarak kalir ki bakiye kaymasin.
     */
    const fisNakit = new Map<string, { giris: number; cikis: number; kayitlar: typeof payments }>();
    const bagimsizOdemeler: typeof payments = [];
    for (const pay of payments) {
      const m = !pay.receiptNo ? /^(\d{12})\b/.exec(pay.description) : null;
      if (!m) {
        bagimsizOdemeler.push(pay);
        continue;
      }
      const kayit = fisNakit.get(m[1]) ?? { giris: 0, cikis: 0, kayitlar: [] };
      if (pay.type === 'GIRIS') kayit.giris += pay.amount;
      else kayit.cikis += pay.amount;
      kayit.kayitlar.push(pay);
      fisNakit.set(m[1], kayit);
    }

    for (const inv of invoices) {
      const isDebit = inv.type === 'SATIS';
      const nakit = fisNakit.get(inv.invoiceNo);
      if (nakit) fisNakit.delete(inv.invoiceNo);
      lines.push({
        id: inv.id,
        date: inv.createdAt,
        kind: 'invoice',
        description: `${inv.invoiceNo} (${inv.type})`,
        debit: (isDebit ? inv.totalAmountTl : 0) + (nakit?.cikis ?? 0),
        credit: (!isDebit ? inv.totalAmountTl : 0) + (nakit?.giris ?? 0),
        ...(nakit && nakit.giris + nakit.cikis > 0
          ? { nakit: { giris: nakit.giris, cikis: nakit.cikis } }
          : {}),
        invoiceNo: inv.invoiceNo,
        invoiceType: inv.type,
        isPreOrder: inv.isPreOrder,
        paymentMethod: inv.paymentMethod,
        paymentType: inv.paymentType,
        processedBy: inv.processedBy,
        orderNotes: inv.orderNotes,
        amount: inv.totalAmountUsd ?? inv.totalAmountTl,
        items: inv.items.map((item) => ({
          id: item.id,
          productSku: item.product.sku,
          productName: item.product.name,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          discountPercent: item.discountPercent,
          lineTotal: item.totalPrice,
        })),
      });
    }

    // Fisi listede olmayan fis-kaynakli hareketler: toplami sifir degilse geri koy
    for (const kayit of fisNakit.values()) {
      if (Math.abs(kayit.giris - kayit.cikis) > 0.005) bagimsizOdemeler.push(...kayit.kayitlar);
    }

    for (const pay of bagimsizOdemeler) {
      lines.push({
        id: pay.id,
        date: pay.createdAt,
        kind: 'payment',
        description: pay.description,
        debit: pay.type === 'CIKIS' ? pay.amount : 0,
        credit: pay.type === 'GIRIS' ? pay.amount : 0,
        paymentType: pay.type,
        amount: pay.amount,
        safeName: pay.safe?.name ?? null,
        // Ekstreden "Düzenle" için gereken alanlar
        receiptNo: pay.receiptNo,
        safeId: pay.safeId,
        paymentMethod: pay.method,
      });
    }

    lines.sort((a, b) => b.date.getTime() - a.date.getTime());

    if (request.headers.accept?.includes('text/csv')) {
      const header = 'Tarih;Açıklama;Borç;Alacak';
      const csvLines = lines.map((line) =>
        [
          line.date.toISOString(),
          line.description.replace(/;/g, ','),
          line.debit,
          line.credit,
        ].join(';')
      );
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header(
        'Content-Disposition',
        `attachment; filename="ekstre-${customer.code}.csv"`
      );
      return `${header}\n${csvLines.join('\n')}`;
    }

    return {
      success: true,
      data: { customer, lines },
      message: 'Customer statement retrieved successfully.',
    };
  }
);

/* ------------------------------------------------------------------ */
/* Fiyat listesi — herkese ACIK uc                                     */
/* ------------------------------------------------------------------ */

/**
 * Musterinin kendi musterilerine link olarak gonderdigi fiyat listesi
 * sitesini besler (/fiyat sayfasi). Kimlik dogrulamasi ISTEMEZ; karar
 * 8 Eylul 2026'da alindi: liste herkese acik olacak.
 *
 * Bu yuzden sorgunun NE SECTIGI guvenlik sinirinin ta kendisidir.
 * Asagidaki select bilerek dardir:
 *
 *   VERILEN : urun ADI, marka, kategori, model, kalite, gorunum, renk,
 *             stok kodu, muadil model listesi, Satis 1 (toptan),
 *             Satis 2 (perakende) ve stok VAR/YOK
 *   VERILMEYEN : costPrice (alis), rbmPrice (RMB), stok ADEDI,
 *             tedarikci, musteri, fatura, aciklama, muadil bilgisi
 *
 * Stok neden adet degil de var/yok: kac adet oldugu ticari bilgidir,
 * rakip stok derinligini ogrenmemeli. Musterinin musterisine lazim olan
 * tek sey "simdi alabilir miyim" sorusunun cevabi.
 *
 * Sayima yalnizca MERKEZ_DEPO girer. CIN_IADE_DEPO'daki mal Cin'e geri
 * gonderilecek arizali maldir; satilamaz, "stok var" demek yaniltir.
 *
 * Yeni bir alan eklemeden once "bunu rakip gorse ne olur" diye sor.
 *
 * Yayin olcutu: kategorisi olan ve en az bir satis fiyati girilmis
 * urunler. Fiyati 0 olan urun "bedava" degil "fiyatlandirilmamis"
 * demektir; listeye hic girmez.
 */
interface FiyatListesiUrunu {
  /**
   * Urun adi — musteri karari 9 Eylul 2026: satirlar kalite kirilimi
   * yerine stok adiyla gosterilecek ("APPLE IPHONE 11 LCD CITASIZ
   * BLACK"). Musterinin musterisi icin daha anlasilir bulundu.
   */
  ad: string;
  marka: string;
  kategori: string;
  model: string;
  kalite: string;
  gorunum: string;
  renk: string;
  /**
   * Urun aciklamasi — Excel'deki "Aciklama" sutunu.
   *
   * Musteri karari 11 Eylul 2026: listede stok kodunun yerinde aciklama
   * gosterilecek. Aciklamasi olmayan urunlerde satir BOS kalir; stok kodu
   * artik hic yazilmaz.
   *
   * DIKKAT: bu uc HERKESE ACIK. Aciklamaya yazilan her sey disariya
   * gorunur — tedarikci adi, dahili not gibi seyler yazilmamali.
   */
  aciklama: string;
  /**
   * Stok kodu. Listede ARTIK GOSTERILMIYOR ama ucta duruyor: satirlarin
   * tekil anahtari ve ileride gerekebilir.
   */
  kod: string;
  /**
   * Muadil model adlari, virgulle ayrilmis. Ayni parca birden fazla
   * modele uydugunda musterinin musterisi bunu listede gorsun.
   */
  uyumlu: string;
  toptan: number | null;
  perakende: number | null;
  stokVar: boolean;
}

interface FiyatListesiYaniti {
  guncellenme: string;
  paraBirimi: 'USD';
  urunSayisi: number;
  urunler: FiyatListesiUrunu[];
}

/*
 * Liste 5000+ satir olabiliyor ve herkese acik bir uc, ayni yaniti
 * tekrar tekrar uretmemeli. Bir dakikalik bellek onbellegi hem veri
 * tabanini korur hem de fiyat degisikliginin siteye yansimasini
 * geciktirmeyecek kadar kisadir.
 */
const FIYAT_LISTESI_ONBELLEK_MS = 60_000;
let fiyatListesiOnbellek: { uretimZamani: number; yanit: FiyatListesiYaniti } | null = null;

app.get(
  '/api/public/fiyat-listesi',
  {
    // Acik uc: tek bir istemcinin veritabanini mesgul etmesini onler
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
  },
  async (_request, reply) => {
    const simdi = Date.now();

    if (
      fiyatListesiOnbellek &&
      simdi - fiyatListesiOnbellek.uretimZamani < FIYAT_LISTESI_ONBELLEK_MS
    ) {
      reply.header('Cache-Control', 'public, max-age=60');
      return fiyatListesiOnbellek.yanit;
    }

    const kayitlar = await prisma.product.findMany({
      where: {
        ...AKTIF_URUN_FILTRESI,
        categoryId: { not: null },
        OR: [{ priceUsd: { gt: 0 } }, { priceUsd2: { gt: 0 } }],
      },
      select: {
        sku: true,
        name: true,
        brand: true,
        model: true,
        quality: true,
        appearance: true,
        color: true,
        description: true,
        compatibleWith: true,
        priceUsd: true,
        priceUsd2: true,
        category: { select: { name: true } },
        // Yalnizca satilabilir depo; adet disari verilmez, toplanip
        // var/yok'a cevrilir.
        stocks: {
          where: { branch: { name: 'MERKEZ_DEPO' } },
          select: { quantity: true },
        },
      },
      orderBy: [{ brand: 'asc' }, { model: 'asc' }, { priceUsd: 'asc' }],
    });

    const urunler: FiyatListesiUrunu[] = [];

    for (const kayit of kayitlar) {
      const marka = kayit.brand?.trim() ?? '';
      const model = kayit.model?.trim() ?? '';
      const kategori = kayit.category?.name?.trim() ?? '';

      /*
       * Agac marka > kategori > model diye kuruluyor; ucu de eksik olan
       * urun sitede hicbir dala oturamaz.
       *
       * Bunlarin cogu MODELE BAGLI OLMAYAN mallar: 3M bant, lehim teli,
       * mikroskop, sicak hava makinesi, temizleme bezi, vantuz. Gercekten
       * marka/model tasimiyorlar.
       *
       * KARAR (10 Eylul 2026): listede GORUNMESINLER. Fiyat listesi
       * telefon yedek parcasi listesidir; tamir gereci ve sarf malzemesi
       * musteriye telefonla/WhatsApp'tan satiliyor. Bunlar icin ayri bir
       * bolum acilmasi teklif edildi, gerek gorulmedi.
       *
       * Kategorisi bos olan urun ise VERI HATASIDIR (Excel'de Kategori
       * sutunu doldurulmamis) — duzeltilince kendiliginden listeye girer.
       */
      if (!marka || !model || !kategori) continue;

      urunler.push({
        ad: kayit.name.trim(),
        marka,
        kategori,
        model,
        kalite: qualityLabel(kayit.quality),
        gorunum: appearanceLabel(kayit.appearance),
        renk: kayit.color?.trim() ?? '',
        aciklama: kayit.description?.trim() ?? '',
        kod: kayit.sku,
        uyumlu: normalizeCompatibleList(kayit.compatibleWith) ?? '',
        toptan: kayit.priceUsd > 0 ? kayit.priceUsd : null,
        perakende: kayit.priceUsd2 > 0 ? kayit.priceUsd2 : null,
        stokVar: kayit.stocks.reduce((toplam, s) => toplam + s.quantity, 0) > 0,
      });
    }

    const yanit: FiyatListesiYaniti = {
      guncellenme: new Date().toISOString(),
      // ERP fiyatlari USD tutar; TL'ye cevirme sitede yapilmaz.
      paraBirimi: 'USD',
      urunSayisi: urunler.length,
      urunler,
    };

    fiyatListesiOnbellek = { uretimZamani: simdi, yanit };
    reply.header('Cache-Control', 'public, max-age=60');
    return yanit;
  }
);

async function start() {
  try {
    await ensureDepots();
    // Harem kur akisi — baglanti arka planda kurulur, acilisi bekletmez.
    haremBaslat();
    /*
     * Harem bayatken yedek kuru onceden isit: fis kaydi kuru en fazla 1,5 sn
     * bekler (receiptTryRate), Truncgil istegi o sureye sigmayabilir.
     */
    setInterval(() => {
      const harem = haremDurum();
      if (harem.bayat) void yedekKur(harem.usd);
    }, 30_000).unref();
    await app.listen({ port: PORT, host: '0.0.0.0' });
    app.log.info(`API sunucusu http://localhost:${PORT} adresinde çalışıyor`);
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

start();
