import { useMemo, useRef, useState } from 'react';
import axios from 'axios';
import { CircleCheckBig, Save, Wallet } from 'lucide-react';
import { API_BASE, formatUsd, roundPrice, yerelGunDizgisi } from '../../lib/api';
import { useExchangeRates } from '../../hooks/useExchangeRates';
import { type PaymentCurrency, CURRENCY_SYMBOL, amountToStoredUsd, formatTry } from '../../lib/paymentCurrency';
import { type Gider, type Kalem, type Kasa, gunAdiMetni, hataMetni, kalemGorunumu } from './ortak';
import { KalemSimgesi } from './parcalar';

/*
 * GIDER FORMU (v1.25.1) — Gider Ekle sayfasi ve listedeki duzenleme
 * penceresi ayni formu kullanir. Uc soru, sirayla: Ne icin? Ne kadar?
 * Ne zaman / hangi kasadan? Sagda kaydedilecek olanin ozeti.
 */

type Props = {
  kalemler: Kalem[];
  kasalar: Kasa[];
  /** Verilirse duzenleme */
  duzenlenen?: Gider | null;
  onKaydedildi: (gider: Gider) => void;
  onVazgec?: () => void;
  onNotify?: (type: 'success' | 'error', message: string) => void;
};

const PARA_BIRIMLERI: PaymentCurrency[] = ['TRY', 'USD', 'EUR'];
const PARA_ADI: Record<PaymentCurrency, string> = { TRY: 'TL', USD: 'Dolar', EUR: 'Euro' };

function Adim({ no, baslik, children }: { no: number; baslik: string; children: React.ReactNode }) {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2.5">
        <span className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-rose-600 text-sm font-bold text-white">
          {no}
        </span>
        <h2 className="text-base font-bold text-slate-900">{baslik}</h2>
      </div>
      {children}
    </div>
  );
}

export default function GiderFormu({ kalemler, kasalar, duzenlenen, onKaydedildi, onVazgec, onNotify }: Props) {
  const { rates } = useExchangeRates();
  const [kalemId, setKalemId] = useState<number | null>(duzenlenen?.category.id ?? null);
  const [paraBirimi, setParaBirimi] = useState<PaymentCurrency>(
    duzenlenen ? (duzenlenen.amountTl ? 'TRY' : 'USD') : 'TRY'
  );
  const [tutar, setTutar] = useState(
    duzenlenen ? String(duzenlenen.amountTl ?? duzenlenen.amount).replace('.', ',') : ''
  );
  const [tarih, setTarih] = useState(
    duzenlenen ? yerelGunDizgisi(new Date(duzenlenen.date)) : yerelGunDizgisi()
  );
  const varsayilanKasa = kasalar.find((k) => k.currency === 'USD') ?? kasalar[0];
  const [kasaId, setKasaId] = useState<number | null>(duzenlenen?.safe?.id ?? null);
  const etkinKasaId = kasaId ?? varsayilanKasa?.id ?? null;
  const [aciklama, setAciklama] = useState(duzenlenen?.description ?? '');
  const [gonderiliyor, setGonderiliyor] = useState(false);
  const tutarRef = useRef<HTMLInputElement>(null);

  const gorunenKalemler = kalemler.filter((k) => k.aktif || k.id === duzenlenen?.category.id);
  const secilenKalem = kalemler.find((k) => k.id === kalemId) ?? null;
  const secilenKasa = kasalar.find((k) => k.id === etkinKasaId) ?? null;

  // Duzenlemede KAYITTAKI kur: bugunun kuru eski giderin dolar tutarini degistirmesin
  const usdKuru = duzenlenen?.tryRate && duzenlenen.tryRate > 0 ? duzenlenen.tryRate : rates.usd;
  const sayi = Number(tutar.replace(/\./g, '').replace(',', '.'));
  const dolar = useMemo(
    () => (sayi > 0 ? amountToStoredUsd(sayi, paraBirimi, usdKuru, rates.eur) : 0),
    [sayi, paraBirimi, usdKuru, rates.eur]
  );

  const bugun = yerelGunDizgisi();
  const dun = (() => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return yerelGunDizgisi(d);
  })();

  const eksikler = [
    !secilenKalem && 'Ne için harcandığını seçin',
    !(dolar > 0) && 'Tutarı yazın',
    !secilenKasa && 'Kasayı seçin',
  ].filter(Boolean) as string[];

  const kaydet = async () => {
    if (eksikler.length > 0 || !secilenKalem || !secilenKasa) return;
    setGonderiliyor(true);
    const govde = {
      categoryId: secilenKalem.id,
      amount: dolar,
      amountTl: paraBirimi === 'TRY' ? roundPrice(sayi) : null,
      tryRate: usdKuru,
      safeId: secilenKasa.id,
      description: aciklama.trim(),
      date: tarih,
    };
    try {
      const r = duzenlenen
        ? await axios.put(`${API_BASE}/api/expenses/${duzenlenen.id}`, govde)
        : await axios.post(`${API_BASE}/api/expenses`, govde);
      onNotify?.(
        'success',
        duzenlenen
          ? 'Gider güncellendi.'
          : `${secilenKalem.name} gideri kaydedildi · ${formatUsd(dolar)} ${secilenKasa.name}'ndan düşüldü.`
      );
      onKaydedildi(r.data.data as Gider);
      if (!duzenlenen) {
        // Ayni kalemden arka arkaya giris kolay olsun: kalem ve kasa kalir
        setTutar('');
        setAciklama('');
        setTarih(yerelGunDizgisi());
        tutarRef.current?.focus();
      }
    } catch (e) {
      onNotify?.('error', hataMetni(e, 'Gider kaydedilemedi.'));
    } finally {
      setGonderiliyor(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
      <div className="space-y-7 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6 lg:col-span-2">
        <Adim no={1} baslik="Ne için harcandı?">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
            {gorunenKalemler.map((k) => {
              const secili = k.id === kalemId;
              const { cizgi } = kalemGorunumu(k.name);
              return (
                <button
                  key={k.id}
                  type="button"
                  onClick={() => {
                    setKalemId(k.id);
                    if (!tutar) window.setTimeout(() => tutarRef.current?.focus(), 0);
                  }}
                  className={`flex items-center gap-2.5 rounded-xl border-2 p-2.5 text-left transition ${
                    secili
                      ? `${cizgi} bg-white shadow-md ring-2 ring-rose-500/30`
                      : 'border-transparent bg-slate-50 hover:border-slate-200 hover:bg-white'
                  }`}
                >
                  <KalemSimgesi ad={k.name} boyut="sm" />
                  <span className="min-w-0 leading-tight">
                    <span className="block text-sm font-semibold text-slate-800">{k.name}</span>
                    {!k.netKardanDus && (
                      <span className="block text-[11px] font-medium text-amber-700">Net kârı etkilemez</span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </Adim>

        <Adim no={2} baslik="Ne kadar?">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-stretch">
            <div className="relative flex-1">
              <input
                ref={tutarRef}
                inputMode="decimal"
                value={tutar}
                onChange={(e) => setTutar(e.target.value.replace(/[^\d.,]/g, ''))}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void kaydet();
                }}
                placeholder="0"
                className="w-full rounded-2xl border-2 border-slate-200 bg-white py-3 pl-5 pr-16 text-4xl font-black tabular-nums text-slate-900 placeholder:text-slate-300 focus:border-rose-400 focus:outline-none focus:ring-4 focus:ring-rose-100"
                aria-label="Tutar"
              />
              <span className="pointer-events-none absolute right-5 top-1/2 -translate-y-1/2 text-2xl font-bold text-slate-400">
                {CURRENCY_SYMBOL[paraBirimi]}
              </span>
            </div>
            <div className="flex rounded-2xl bg-slate-100 p-1">
              {PARA_BIRIMLERI.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setParaBirimi(p)}
                  className={`flex-1 rounded-xl px-4 text-sm font-bold transition sm:flex-none ${
                    paraBirimi === p ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  {PARA_ADI[p]}
                </button>
              ))}
            </div>
          </div>
          <p className="text-sm text-slate-500">
            {paraBirimi === 'USD' ? (
              'Dolar olarak kaydedilir.'
            ) : dolar > 0 ? (
              <>
                Kasadan <strong className="text-slate-800">{formatUsd(dolar)}</strong> düşülür · 1 $ ={' '}
                {formatTry(usdKuru)}
                {duzenlenen?.tryRate ? ' (kayıttaki kur)' : ''}
              </>
            ) : (
              `${PARA_ADI[paraBirimi]} yazın; güncel kurla dolara çevrilir.`
            )}
          </p>
        </Adim>

        <Adim no={3} baslik="Ne zaman, hangi kasadan?">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <label className="field-label">Giderin tarihi</label>
              <div className="flex gap-2">
                <input
                  type="date"
                  value={tarih}
                  max={bugun}
                  onChange={(e) => e.target.value && setTarih(e.target.value)}
                  className="field-input"
                />
                {[
                  [bugun, 'Bugün'],
                  [dun, 'Dün'],
                ].map(([g, etiket]) => (
                  <button
                    key={etiket}
                    type="button"
                    onClick={() => setTarih(g)}
                    className={`rounded-lg border px-3 text-sm font-medium ${
                      tarih === g ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    {etiket}
                  </button>
                ))}
              </div>
              <p className="mt-1 text-caption text-slate-400">Gider raporlarda bu tarihin haftasına ve ayına yazılır.</p>
            </div>
            <div>
              <label className="field-label">Hangi kasadan çıktı?</label>
              <div className="flex flex-wrap gap-2">
                {kasalar.map((k) => (
                  <button
                    key={k.id}
                    type="button"
                    onClick={() => setKasaId(k.id)}
                    className={`flex items-center gap-1.5 rounded-lg border px-3 py-2 text-sm font-medium ${
                      etkinKasaId === k.id
                        ? 'border-slate-900 bg-slate-900 text-white'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <Wallet className="h-4 w-4" />
                    {k.name}
                  </button>
                ))}
              </div>
            </div>
            <div className="md:col-span-2">
              <label className="field-label">Açıklama</label>
              <input
                value={aciklama}
                onChange={(e) => setAciklama(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void kaydet();
                }}
                placeholder="Nereye, kime ödendi? (örn. Ekim elektrik faturası)"
                className="field-input"
              />
            </div>
          </div>
        </Adim>
      </div>

      {/* OZET — kaydedilecek olan, tek bakista */}
      <aside className="lg:sticky lg:top-4 lg:self-start">
        <div className="overflow-hidden rounded-2xl bg-slate-900 text-white shadow-xl">
          <div className="p-5">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              {duzenlenen ? 'Güncellenecek gider' : 'Kaydedilecek gider'}
            </p>
            <div className="mt-3 flex items-center gap-3">
              {secilenKalem ? (
                <KalemSimgesi ad={secilenKalem.name} boyut="lg" />
              ) : (
                <span className="inline-flex h-12 w-12 items-center justify-center rounded-2xl border-2 border-dashed border-slate-600 text-slate-500">
                  ?
                </span>
              )}
              <div>
                <p className="text-lg font-bold">{secilenKalem?.name ?? 'Kalem seçilmedi'}</p>
                <p className="text-sm text-slate-400">{gunAdiMetni(`${tarih}T12:00:00+03:00`)}</p>
              </div>
            </div>
            <p className="mt-5 text-4xl font-black tabular-nums tracking-tight">{formatUsd(dolar)}</p>
            {paraBirimi !== 'USD' && sayi > 0 && (
              <p className="text-sm text-slate-400">
                {paraBirimi === 'TRY' ? formatTry(sayi) : `${sayi.toLocaleString('tr-TR')} €`} karşılığı
              </p>
            )}
            <dl className="mt-5 space-y-2 border-t border-slate-700 pt-4 text-sm">
              <div className="flex justify-between gap-3">
                <dt className="text-slate-400">Kasa</dt>
                <dd className="font-medium">{secilenKasa?.name ?? '—'}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-slate-400">Açıklama</dt>
                <dd className="truncate text-right font-medium">{aciklama.trim() || '—'}</dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-slate-400">Net kâr</dt>
                <dd className="font-medium">
                  {secilenKalem && !secilenKalem.netKardanDus ? 'Etkilemez' : 'Bu kadar azalır'}
                </dd>
              </div>
            </dl>
          </div>
          <div className="bg-slate-800/60 p-4">
            {eksikler.length > 0 && (
              <ul className="mb-3 space-y-1 text-sm text-slate-400">
                {eksikler.map((e) => (
                  <li key={e}>• {e}</li>
                ))}
              </ul>
            )}
            <button
              type="button"
              disabled={eksikler.length > 0 || gonderiliyor}
              onClick={() => void kaydet()}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-rose-500 py-3.5 text-base font-bold text-white shadow-lg shadow-rose-900/40 transition hover:bg-rose-400 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400 disabled:shadow-none"
            >
              {duzenlenen ? <Save className="h-5 w-5" /> : <CircleCheckBig className="h-5 w-5" />}
              {gonderiliyor ? 'Kaydediliyor…' : duzenlenen ? 'Değişiklikleri kaydet' : 'Gideri kaydet'}
            </button>
            {onVazgec && (
              <button
                type="button"
                onClick={onVazgec}
                className="mt-2 w-full rounded-xl py-2 text-sm font-medium text-slate-400 hover:text-white"
              >
                Vazgeç
              </button>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
