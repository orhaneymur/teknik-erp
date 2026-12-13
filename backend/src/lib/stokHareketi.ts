import type { Prisma } from '@prisma/client';

/**
 * FIS DISI STOK DEGISIKLIGI IZI (v1.24.0, 14 Aralik 2026).
 *
 * Excel yuklemesi, elle stok duzeltme, yeni kartin baslangic stogu ve depo
 * transferi fis birakmaz. Musteri "180 gorüyordum, 0 yaptim" dediginde
 * (EKR00357) bunu dogrulayacak hicbir kayit yoktu. Stogu fis disinda
 * degistiren her yol bu islevi AYNI islem (transaction) icinde cagirir:
 * stok yazilip iz yazilamazsa ikisi birden geri alinir.
 *
 * Kayitlar silinmez ve duzenlenmez; uygulamada bunu yapan bir yol yoktur.
 */

export const STOK_HAREKET_TURLERI = [
  'EXCEL_BAKIYE',
  'EXCEL_GELEN',
  'EXCEL_CIN',
  'ELLE',
  'YENI_KART',
  'TRANSFER_CIKIS',
  'TRANSFER_GIRIS',
] as const;

export type StokHareketTuru = (typeof STOK_HAREKET_TURLERI)[number];

/** Degisikligi kim, nereden yapti */
export type StokHareketKaynagi = {
  userId?: number | null;
  userName: string;
  /** Excel'de dosya adi */
  source?: string | null;
  /** Excel'de yukleme isi numarasi; transferde iki satiri baglar */
  sourceId?: string | null;
};

/** Bu kadar kucuk farklar yuvarlama gurultusudur, yazilmaz */
const ESIK = 1e-9;

/**
 * Stok `once` -> `sonra` degistiyse bir iz satiri yazar. Adet ayniysa
 * hicbir sey yazmaz (5.000 satirlik Excel'de degismeyen urunler tabloyu
 * doldurmasin). Yazildiysa farki, yazilmadiysa 0 dondurur.
 */
export async function stokHareketiYaz(
  tx: Prisma.TransactionClient,
  params: {
    productId: number;
    branchId: number;
    tur: StokHareketTuru;
    once: number;
    sonra: number;
    kaynak: StokHareketKaynagi;
  }
): Promise<number> {
  const once = Number(params.once) || 0;
  const sonra = Number(params.sonra) || 0;
  const fark = sonra - once;
  if (Math.abs(fark) < ESIK) return 0;

  const userId = params.kaynak.userId;
  await tx.stockMovement.create({
    data: {
      productId: params.productId,
      branchId: params.branchId,
      type: params.tur,
      before: once,
      after: sonra,
      delta: fark,
      userId: userId && userId > 0 ? userId : null,
      userName: params.kaynak.userName || 'bilinmiyor',
      source: params.kaynak.source ?? null,
      sourceId: params.kaynak.sourceId ?? null,
    },
  });
  return fark;
}
