import { formatMoney, type Customer } from './api';

export type ReceiptParty = Pick<
  Customer,
  'code' | 'name' | 'balance'
> & {
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  district?: string | null;
  city?: string | null;
  taxOffice?: string | null;
  taxNumber?: string | null;
  contactPerson?: string | null;
};

/** Fişte müşteriye yarayan satırlar (dahili not yok) */
export function buildReceiptPartyLines(party: ReceiptParty | null | undefined): string[] {
  if (!party) return [];
  const lines: string[] = [];

  const title = [party.code, party.name].filter(Boolean).join(' — ');
  if (title) lines.push(title);

  if (party.contactPerson?.trim()) {
    lines.push(`Yetkili: ${party.contactPerson.trim()}`);
  }
  /*
   * TELEFON ve VKN BASILMAZ (Orhan, 14 Aralik 2026). Fis musterinin
   * elinde dolasiyor; telefon ve vergi numarasi gereksiz yer kapliyordu.
   * Alanlar ReceiptParty tipinde duruyor (musteri kartinda kullaniliyor).
   */
  /*
   * ADRES BASILMAZ (11 Eylül 2026 kararı).
   *
   * Adres + ilçe + il satırı 68mm fişte iki-üç satır yer kaplıyor, fişi
   * uzatıyor ve müşterinin zaten bildiği bir bilgiyi tekrar ediyordu.
   * `address`/`district`/`city` alanları ReceiptParty tipinde DURUYOR:
   * müşteri kartında ve A4 çıktısında kullanılmaya devam ediyor, yalnızca
   * fişe basılmıyor.
   */

  return lines;
}

export const RECEIPT_DISCLAIMER =
  'Bu bir bilgi fişidir, herhangi bir mali değeri yoktur.';

export function formatReceiptBalanceLine(label: string, amount: number): string {
  return `${label}: ${formatMoney(amount)}`;
}
