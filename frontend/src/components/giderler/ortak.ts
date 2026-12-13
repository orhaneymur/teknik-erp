import axios from 'axios';
import {
  Armchair,
  Banknote,
  Building2,
  Car,
  Coffee,
  Package,
  Receipt,
  Sparkles,
  Truck,
  UtensilsCrossed,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { yerelGunDizgisi } from '../../lib/api';

/*
 * GIDERLER — ortak tipler, kalem gorunumu, donem secici (v1.25.1).
 *
 * Bolum dort sayfaya ayrildi (Orhan, 14 Aralik): Gider Ekle, Gider Listesi,
 * Gider Raporu, Gider Kalemleri. Ilk tasarimda yeni gider tarihi ile rapor
 * donemi ayni ekrandaydi ve "bu ay" toplami "toplam gider" sanildi; burada
 * donem her zaman acikca yazilir.
 */

export type Kalem = {
  id: number;
  name: string;
  netKardanDus: boolean;
  aktif: boolean;
  sira: number;
  kayitSayisi: number;
  toplamTutar: number;
};

export type Gider = {
  id: number;
  amount: number;
  amountTl: number | null;
  tryRate: number | null;
  description: string;
  date: string;
  createdAt: string;
  userName: string;
  category: { id: number; name: string; netKardanDus: boolean };
  safe: { id: number; name: string; currency: string } | null;
};

export type Ozet = {
  toplam: number;
  karaDahilOlmayan: number;
  adet: number;
  kalemler: Array<{ id: number; ad: string; netKardanDus: boolean; tutar: number; adet: number }>;
};

export type Kasa = { id: number; name: string; currency: string };

export function hataMetni(e: unknown, varsayilan: string): string {
  return axios.isAxiosError(e) ? (e.response?.data?.message ?? varsayilan) : varsayilan;
}

/* ---------- Kalem gorunumu: simge + renk, adindan ---------- */

type Gorunum = { Ikon: LucideIcon; zemin: string; yazi: string; cizgi: string };

const GORUNUMLER: Array<[RegExp, Gorunum]> = [
  [/döviz|doviz/i, { Ikon: Banknote, zemin: 'bg-amber-100', yazi: 'text-amber-700', cizgi: 'border-amber-300' }],
  [/yemek|içecek|icecek/i, { Ikon: UtensilsCrossed, zemin: 'bg-orange-100', yazi: 'text-orange-700', cizgi: 'border-orange-300' }],
  [/çay|cay|kahve/i, { Ikon: Coffee, zemin: 'bg-yellow-100', yazi: 'text-yellow-800', cizgi: 'border-yellow-300' }],
  [/temizlik/i, { Ikon: Sparkles, zemin: 'bg-cyan-100', yazi: 'text-cyan-700', cizgi: 'border-cyan-300' }],
  [/kira/i, { Ikon: Building2, zemin: 'bg-indigo-100', yazi: 'text-indigo-700', cizgi: 'border-indigo-300' }],
  [/fatura|elektrik|internet/i, { Ikon: Zap, zemin: 'bg-sky-100', yazi: 'text-sky-700', cizgi: 'border-sky-300' }],
  [/nakliye|kargo/i, { Ikon: Truck, zemin: 'bg-teal-100', yazi: 'text-teal-700', cizgi: 'border-teal-300' }],
  [/ambalaj|koli|poşet/i, { Ikon: Package, zemin: 'bg-lime-100', yazi: 'text-lime-800', cizgi: 'border-lime-300' }],
  [/demirbaş|demirbas|mobilya/i, { Ikon: Armchair, zemin: 'bg-violet-100', yazi: 'text-violet-700', cizgi: 'border-violet-300' }],
  [/araç|arac|araba/i, { Ikon: Car, zemin: 'bg-slate-200', yazi: 'text-slate-700', cizgi: 'border-slate-400' }],
];
const VARSAYILAN_GORUNUM: Gorunum = {
  Ikon: Receipt,
  zemin: 'bg-rose-100',
  yazi: 'text-rose-700',
  cizgi: 'border-rose-300',
};

export function kalemGorunumu(ad: string): Gorunum {
  return GORUNUMLER.find(([desen]) => desen.test(ad))?.[1] ?? VARSAYILAN_GORUNUM;
}

/* ---------- Tarih yardimcilari ---------- */

const AYLAR = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
export const KISA_AYLAR = ['Oca', 'Şub', 'Mar', 'Nis', 'May', 'Haz', 'Tem', 'Ağu', 'Eyl', 'Eki', 'Kas', 'Ara'];

export function gunMetni(iso: string): string {
  return new Intl.DateTimeFormat('tr-TR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Istanbul',
  }).format(new Date(iso));
}

export function gunAdiMetni(iso: string): string {
  return new Intl.DateTimeFormat('tr-TR', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Istanbul',
  }).format(new Date(iso));
}

/** Yerel gun (YYYY-MM-DD) -> Date (yerel gece yarisi) */
function gunDate(gun: string): Date {
  const [y, m, d] = gun.split('-').map(Number);
  return new Date(y, (m ?? 1) - 1, d ?? 1);
}

export function haftaBasi(d: Date): Date {
  const g = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  g.setDate(g.getDate() - ((g.getDay() + 6) % 7));
  return g;
}

export type HazirDonem = 'buHafta' | 'gecenHafta' | 'buAy' | 'gecenAy' | 'buYil' | 'tumu' | 'ozel';

export const HAZIR_DONEMLER: Array<[HazirDonem, string]> = [
  ['buHafta', 'Bu hafta'],
  ['gecenHafta', 'Geçen hafta'],
  ['buAy', 'Bu ay'],
  ['gecenAy', 'Geçen ay'],
  ['buYil', 'Bu yıl'],
  ['tumu', 'Tüm zamanlar'],
  ['ozel', 'Tarih seç'],
];

export type Donem = { tur: HazirDonem; from: string; to: string };

export function donemOlustur(tur: Exclude<HazirDonem, 'ozel'>): Donem {
  const bugun = new Date();
  const g = (d: Date) => yerelGunDizgisi(d);
  switch (tur) {
    case 'buHafta':
      return { tur, from: g(haftaBasi(bugun)), to: g(bugun) };
    case 'gecenHafta': {
      const bas = haftaBasi(bugun);
      bas.setDate(bas.getDate() - 7);
      const son = new Date(bas);
      son.setDate(son.getDate() + 6);
      return { tur, from: g(bas), to: g(son) };
    }
    case 'buAy':
      return { tur, from: g(new Date(bugun.getFullYear(), bugun.getMonth(), 1)), to: g(bugun) };
    case 'gecenAy':
      return {
        tur,
        from: g(new Date(bugun.getFullYear(), bugun.getMonth() - 1, 1)),
        to: g(new Date(bugun.getFullYear(), bugun.getMonth(), 0)),
      };
    case 'buYil':
      return { tur, from: g(new Date(bugun.getFullYear(), 0, 1)), to: g(bugun) };
    case 'tumu':
      return { tur, from: '2020-01-01', to: g(bugun) };
  }
}

/** "1 – 14 Aralık 2026", "Eylül 2026 – bugün" gibi okunur donem metni */
export function donemMetni(d: Donem): string {
  if (d.tur === 'tumu') return 'Tüm kayıtlar';
  const a = gunDate(d.from);
  const b = gunDate(d.to);
  if (a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth()) {
    return a.getDate() === b.getDate()
      ? `${a.getDate()} ${AYLAR[a.getMonth()]} ${a.getFullYear()}`
      : `${a.getDate()} – ${b.getDate()} ${AYLAR[b.getMonth()]} ${b.getFullYear()}`;
  }
  if (a.getFullYear() === b.getFullYear()) {
    return `${a.getDate()} ${AYLAR[a.getMonth()]} – ${b.getDate()} ${AYLAR[b.getMonth()]} ${b.getFullYear()}`;
  }
  return `${a.getDate()} ${AYLAR[a.getMonth()]} ${a.getFullYear()} – ${b.getDate()} ${AYLAR[b.getMonth()]} ${b.getFullYear()}`;
}

export function donemGunSayisi(d: Donem): number {
  return Math.max(1, Math.round((gunDate(d.to).getTime() - gunDate(d.from).getTime()) / 86_400_000) + 1);
}
