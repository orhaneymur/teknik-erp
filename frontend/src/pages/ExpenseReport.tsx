import { useCallback, useMemo, useState } from 'react';
import { Banknote, CalendarDays, ChartPie, Crown, Receipt, Table2 } from 'lucide-react';
import { formatUsd, yerelGunDizgisi } from '../lib/api';
import { DonemSecici, KalemSimgesi } from '../components/giderler/parcalar';
import {
  type Donem,
  KISA_AYLAR,
  donemGunSayisi,
  donemMetni,
  donemOlustur,
  haftaBasi,
} from '../components/giderler/ortak';
import { useGiderler } from '../components/giderler/useGiderVerisi';

/*
 * GIDER RAPORU (v1.25.1) — secilen donemin giderleri: toplam, kalem
 * dagilimi, haftalik / aylik gidisat. Giderler kendi TARIHINE gore sayilir.
 * Doviz cikisi ayri gosterilir; net kara ve buradaki gider toplamina girmez.
 *
 * Grafikler tek seri, tek renk (gul): kalem dagilimi buyukluk, gidisat
 * zaman. Her cubugun ustune gelince deger; "Tablo" ile ayni veri tablo.
 */

type Props = {
  onNotify?: (type: 'success' | 'error', message: string) => void;
};

function Kart({
  baslik,
  deger,
  alt,
  Ikon,
  vurgu,
}: {
  baslik: string;
  deger: string;
  alt: string;
  Ikon: typeof Receipt;
  vurgu?: boolean;
}) {
  return (
    <div
      className={`rounded-2xl p-5 shadow-sm ${
        vurgu ? 'bg-slate-900 text-white' : 'border border-slate-200 bg-white text-slate-900'
      }`}
    >
      <div className={`flex items-center gap-2 text-sm ${vurgu ? 'text-slate-300' : 'text-slate-500'}`}>
        <Ikon className="h-4 w-4" />
        {baslik}
      </div>
      <p className="mt-2 text-3xl font-black tabular-nums tracking-tight">{deger}</p>
      <p className={`mt-1 text-caption ${vurgu ? 'text-slate-400' : 'text-slate-500'}`}>{alt}</p>
    </div>
  );
}

export default function ExpenseReport({ onNotify }: Props) {
  const [donem, setDonem] = useState<Donem>(() => donemOlustur('buAy'));
  const hata = useCallback((m: string) => onNotify?.('error', m), [onNotify]);
  const { kayitlar, ozet, yukleniyor } = useGiderler(donem, hata);
  const [kirilim, setKirilim] = useState<'haftalik' | 'aylik'>('haftalik');
  const [tablo, setTablo] = useState(false);
  const [uzerinde, setUzerinde] = useState<number | null>(null);

  const netKalemler = (ozet?.kalemler ?? []).filter((k) => k.netKardanDus);
  const enBuyuk = netKalemler[0];
  const toplam = ozet?.toplam ?? 0;

  // Gunluk ortalama: "tum zamanlar"da ilk giderden bugune
  const gunSayisi = useMemo(() => {
    if (donem.tur !== 'tumu' || kayitlar.length === 0) return donemGunSayisi(donem);
    const ilk = kayitlar.reduce((m, g) => (g.date < m ? g.date : m), kayitlar[0].date);
    return donemGunSayisi({ ...donem, from: yerelGunDizgisi(new Date(ilk)) });
  }, [donem, kayitlar]);

  /** Gidisat: bos haftalar/aylar da 0 olarak gorunur */
  const seriler = useMemo(() => {
    const netler = kayitlar.filter((g) => g.category.netKardanDus);
    if (kayitlar.length === 0) return [];
    const ilkGun =
      donem.tur === 'tumu'
        ? new Date(kayitlar.reduce((m, g) => (g.date < m ? g.date : m), kayitlar[0].date))
        : new Date(`${donem.from}T12:00:00`);
    const sonGun = new Date(`${donem.to}T12:00:00`);
    const kovalar: Array<{ anahtar: string; etiket: string; uzunEtiket: string; tutar: number; adet: number }> = [];
    if (kirilim === 'aylik') {
      const d = new Date(ilkGun.getFullYear(), ilkGun.getMonth(), 1);
      while (d <= sonGun) {
        kovalar.push({
          anahtar: `${d.getFullYear()}-${d.getMonth()}`,
          etiket: KISA_AYLAR[d.getMonth()],
          uzunEtiket: `${KISA_AYLAR[d.getMonth()]} ${d.getFullYear()}`,
          tutar: 0,
          adet: 0,
        });
        d.setMonth(d.getMonth() + 1);
      }
    } else {
      const d = haftaBasi(ilkGun);
      while (d <= sonGun) {
        const son = new Date(d);
        son.setDate(son.getDate() + 6);
        kovalar.push({
          anahtar: yerelGunDizgisi(d),
          etiket: `${d.getDate()} ${KISA_AYLAR[d.getMonth()]}`,
          uzunEtiket: `${d.getDate()} ${KISA_AYLAR[d.getMonth()]} – ${son.getDate()} ${KISA_AYLAR[son.getMonth()]}`,
          tutar: 0,
          adet: 0,
        });
        d.setDate(d.getDate() + 7);
      }
    }
    const idx = new Map(kovalar.map((k, i) => [k.anahtar, i]));
    for (const g of netler) {
      const d = new Date(g.date);
      const anahtar = kirilim === 'aylik' ? `${d.getFullYear()}-${d.getMonth()}` : yerelGunDizgisi(haftaBasi(d));
      const i = idx.get(anahtar);
      if (i != null) {
        kovalar[i].tutar += g.amount;
        kovalar[i].adet += 1;
      }
    }
    return kovalar;
  }, [kayitlar, kirilim, donem]);

  const enYuksek = Math.max(0, ...seriler.map((s) => s.tutar));
  const enYuksekIdx = seriler.findIndex((s) => s.tutar === enYuksek && enYuksek > 0);

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3">
        <div className="rounded-xl bg-rose-600 p-2.5 text-white">
          <ChartPie className="h-5 w-5" />
        </div>
        <div>
          <h1 className="page-title">Gider Raporu</h1>
          <p className="page-subtitle">Giderler kendi tarihine göre sayılır · döviz çıkışı ayrı gösterilir</p>
        </div>
      </div>

      <DonemSecici donem={donem} onChange={setDonem} />

      {yukleniyor ? (
        <p className="py-16 text-center text-sm text-slate-400">Yükleniyor…</p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Kart
              vurgu
              Ikon={Receipt}
              baslik="Toplam gider"
              deger={formatUsd(toplam)}
              alt={`${donemMetni(donem)} · ${netKalemler.reduce((t, k) => t + k.adet, 0)} kayıt`}
            />
            <Kart
              Ikon={CalendarDays}
              baslik="Günlük ortalama"
              deger={formatUsd(toplam / gunSayisi)}
              alt={`${gunSayisi} güne bölündü`}
            />
            <Kart
              Ikon={Crown}
              baslik="En büyük kalem"
              deger={enBuyuk ? formatUsd(enBuyuk.tutar) : '—'}
              alt={enBuyuk ? `${enBuyuk.ad} · toplamın %${((enBuyuk.tutar / (toplam || 1)) * 100).toFixed(0)}'i` : 'Gider yok'}
            />
            <Kart
              Ikon={Banknote}
              baslik="Döviz çıkışı"
              deger={formatUsd(ozet?.karaDahilOlmayan ?? 0)}
              alt="Kasadan çıktı · toplam gidere ve net kâra dahil değil"
            />
          </div>

          <div className="grid grid-cols-1 gap-5 xl:grid-cols-5">
            {/* KALEM DAGILIMI */}
            <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm xl:col-span-2">
              <h2 className="text-base font-bold text-slate-900">Kalemlere göre</h2>
              <p className="text-caption text-slate-500">{donemMetni(donem)}</p>
              {netKalemler.length === 0 ? (
                <p className="py-10 text-center text-sm text-slate-400">Bu dönemde gider yok</p>
              ) : (
                <ul className="mt-4 space-y-3.5">
                  {netKalemler.map((k) => {
                    const oran = toplam > 0 ? k.tutar / toplam : 0;
                    return (
                      <li key={k.id} className="flex items-center gap-3" title={`${k.ad}: ${formatUsd(k.tutar)} · ${k.adet} kayıt`}>
                        <KalemSimgesi ad={k.ad} boyut="sm" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline justify-between gap-2 text-sm">
                            <span className="truncate font-semibold text-slate-800">{k.ad}</span>
                            <span className="shrink-0 tabular-nums">
                              <span className="font-bold text-slate-900">{formatUsd(k.tutar)}</span>
                              <span className="ml-1.5 text-slate-400">%{(oran * 100).toFixed(0)}</span>
                            </span>
                          </div>
                          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-slate-100">
                            <div className="h-full rounded-full bg-rose-500" style={{ width: `${Math.max(oran * 100, 1)}%` }} />
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {/* GIDISAT */}
            <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm xl:col-span-3">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    {kirilim === 'haftalik' ? 'Haftalık gider' : 'Aylık gider'}
                  </h2>
                  <p className="text-caption text-slate-500">Döviz çıkışı hariç · üzerine gelince tutar görünür</p>
                </div>
                <div className="flex items-center gap-2">
                  <div className="flex rounded-lg bg-slate-100 p-0.5 text-sm">
                    {(['haftalik', 'aylik'] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setKirilim(k)}
                        className={`rounded-md px-3 py-1 font-medium ${
                          kirilim === k ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500'
                        }`}
                      >
                        {k === 'haftalik' ? 'Haftalık' : 'Aylık'}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => setTablo((t) => !t)}
                    className={`flex items-center gap-1 rounded-lg border px-2.5 py-1 text-sm ${
                      tablo ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 text-slate-600'
                    }`}
                  >
                    <Table2 className="h-4 w-4" /> Tablo
                  </button>
                </div>
              </div>

              {seriler.length === 0 ? (
                <p className="py-10 text-center text-sm text-slate-400">Bu dönemde gider yok</p>
              ) : tablo ? (
                <table className="mt-4 w-full text-sm">
                  <thead>
                    <tr className="border-b border-slate-100 text-left text-xs uppercase text-slate-500">
                      <th className="py-2">{kirilim === 'haftalik' ? 'Hafta' : 'Ay'}</th>
                      <th className="py-2 text-right">Kayıt</th>
                      <th className="py-2 text-right">Gider</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...seriler].reverse().map((s) => (
                      <tr key={s.anahtar} className="border-b border-slate-50">
                        <td className="py-2">{s.uzunEtiket}</td>
                        <td className="py-2 text-right tabular-nums text-slate-500">{s.adet}</td>
                        <td className="py-2 text-right font-semibold tabular-nums">{formatUsd(s.tutar)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <div className="relative mt-14">
                  {/* Kilavuz cizgileri: geri planda, sessiz */}
                  <div className="pointer-events-none absolute inset-x-0 top-0 h-56">
                    {[1, 0.5, 0].map((o) => (
                      <div
                        key={o}
                        className="absolute inset-x-0 flex items-center gap-2"
                        style={{ top: `${(1 - o) * 100}%` }}
                      >
                        <span className="w-16 shrink-0 -translate-y-1/2 whitespace-nowrap text-right text-[11px] tabular-nums text-slate-400">
                          {Math.round(enYuksek * o).toLocaleString('tr-TR')} $
                        </span>
                        <span className="h-px flex-1 bg-slate-100" />
                      </div>
                    ))}
                  </div>
                  <div className="relative ml-[72px] flex h-56 items-end gap-[3px]" onMouseLeave={() => setUzerinde(null)}>
                    {seriler.map((s, i) => {
                      const yukseklik = enYuksek > 0 ? (s.tutar / enYuksek) * 100 : 0;
                      const aktif = uzerinde === i;
                      return (
                        <div
                          key={s.anahtar}
                          className="relative flex h-full flex-1 cursor-default items-end justify-center"
                          onMouseEnter={() => setUzerinde(i)}
                        >
                          {(aktif || (uzerinde == null && i === enYuksekIdx)) && s.tutar > 0 && (
                            <div
                              className="absolute z-10 -translate-y-2 whitespace-nowrap rounded-lg bg-slate-900 px-2.5 py-1.5 text-center text-xs text-white shadow-lg"
                              style={{ bottom: `${yukseklik}%` }}
                            >
                              <p className="font-bold tabular-nums">{formatUsd(s.tutar)}</p>
                              <p className="text-slate-400">
                                {s.uzunEtiket} · {s.adet} kayıt
                              </p>
                            </div>
                          )}
                          <div
                            className={`w-full max-w-12 rounded-t-[4px] transition-colors ${
                              aktif ? 'bg-rose-600' : 'bg-rose-500'
                            } ${s.tutar === 0 ? 'bg-slate-200' : ''}`}
                            style={{ height: s.tutar > 0 ? `${Math.max(yukseklik, 1.5)}%` : '2px' }}
                          />
                        </div>
                      );
                    })}
                  </div>
                  <div className="ml-[72px] mt-2 flex gap-[3px]">
                    {seriler.map((s, i) => (
                      <span
                        key={s.anahtar}
                        className={`flex-1 truncate text-center text-[11px] ${
                          uzerinde === i ? 'font-semibold text-slate-800' : 'text-slate-400'
                        }`}
                      >
                        {/* Cok kovada etiketler seyreltilir */}
                        {seriler.length <= 12 || i % Math.ceil(seriler.length / 12) === 0 ? s.etiket : ''}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
