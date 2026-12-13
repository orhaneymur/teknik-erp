/**
 * Fis disi stok degisikligi izi (v1.24.0). Backend'deki
 * `lib/stokHareketi.ts` ile ayni turler.
 */

export type StokHareketiBilgisi = {
  tur: string;
  once: number;
  sonra: number;
  fark: number;
  /** Excel'de dosya adi */
  kaynak: string | null;
  kaynakNo: string | null;
};

const ETIKETLER: Record<string, string> = {
  EXCEL_BAKIYE: 'Excel · Bakiye',
  EXCEL_GELEN: 'Excel · Gelen Adet',
  EXCEL_CIN: 'Excel · Çin iade',
  ELLE: 'Elle stok düzeltme',
  YENI_KART: 'Yeni kart (başlangıç stoğu)',
  TRANSFER_CIKIS: 'Depo transferi (çıkış)',
  TRANSFER_GIRIS: 'Depo transferi (giriş)',
};

export function stokHareketiEtiketi(tur: string): string {
  return ETIKETLER[tur] ?? tur;
}

function adet(x: number): string {
  return Number.isInteger(x) ? String(x) : x.toFixed(2);
}

/** "180 → 0" */
export function stokOnceSonra(h: StokHareketiBilgisi): string {
  return `${adet(h.once)} → ${adet(h.sonra)}`;
}
