import { useCallback, useMemo, useState } from 'react';
import axios from 'axios';
import { ListOrdered, Pencil, Plus, Search, Trash2, Wallet, X } from 'lucide-react';
import { API_BASE, formatUsd, yerelGunDizgisi } from '../lib/api';
import { yetkiVar } from '../lib/yetki';
import { formatTry } from '../lib/paymentCurrency';
import type { NavigateFn } from '../lib/navigation';
import GiderFormu from '../components/giderler/GiderFormu';
import { DonemSecici, KalemSimgesi } from '../components/giderler/parcalar';
import { type Donem, type Gider, donemMetni, donemOlustur, gunAdiMetni, gunMetni, hataMetni } from '../components/giderler/ortak';
import { useGiderTanimlari, useGiderler } from '../components/giderler/useGiderVerisi';

/*
 * GIDER LISTESI (v1.25.1) — secilen donemin giderleri gun gun.
 * Donem en ustte ve metinle yazili; yeni gider tarihiyle karismaz.
 * Duzenleme ayri pencerede, Gider Ekle ile ayni formla.
 */

type Props = {
  onNotify?: (type: 'success' | 'error', message: string) => void;
  onNavigate?: NavigateFn;
};

export default function ExpenseList({ onNotify, onNavigate }: Props) {
  const [donem, setDonem] = useState<Donem>(() => donemOlustur('buAy'));
  const hata = useCallback((m: string) => onNotify?.('error', m), [onNotify]);
  const { kalemler, kasalar, kalemleriYenile } = useGiderTanimlari();
  const { kayitlar, ozet, yukleniyor, yenile } = useGiderler(donem, hata);
  const [arama, setArama] = useState('');
  const [kalemSuzgeci, setKalemSuzgeci] = useState<number | null>(null);
  const [duzenlenen, setDuzenlenen] = useState<Gider | null>(null);

  const yazabilir = yetkiVar('kasa', 'yaz');
  const guncelleyebilir = yetkiVar('kasa', 'guncelle');
  const silebilir = yetkiVar('kasa', 'sil');

  const gorunen = useMemo(() => {
    const a = arama.trim().toLocaleLowerCase('tr-TR');
    return kayitlar.filter(
      (g) =>
        (kalemSuzgeci == null || g.category.id === kalemSuzgeci) &&
        (!a ||
          g.description.toLocaleLowerCase('tr-TR').includes(a) ||
          g.category.name.toLocaleLowerCase('tr-TR').includes(a))
    );
  }, [kayitlar, arama, kalemSuzgeci]);

  const gunler = useMemo(() => {
    const harita = new Map<string, { gun: string; kayitlar: Gider[]; toplam: number }>();
    for (const g of gorunen) {
      const anahtar = yerelGunDizgisi(new Date(g.date));
      const grup = harita.get(anahtar) ?? { gun: g.date, kayitlar: [], toplam: 0 };
      grup.kayitlar.push(g);
      grup.toplam += g.amount;
      harita.set(anahtar, grup);
    }
    return [...harita.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([, v]) => v);
  }, [gorunen]);

  const gorunenToplam = gorunen.filter((g) => g.category.netKardanDus).reduce((t, g) => t + g.amount, 0);
  const gorunenDoviz = gorunen.filter((g) => !g.category.netKardanDus).reduce((t, g) => t + g.amount, 0);
  const suzgecVar = arama.trim() !== '' || kalemSuzgeci != null;

  const sil = async (g: Gider) => {
    const onay = window.confirm(
      `${gunMetni(g.date)} · ${g.category.name} · ${formatUsd(g.amount)}\n${g.description || ''}\n\nBu gider silinsin mi? Tutar ${g.safe?.name ?? 'kasaya'} geri eklenir.`
    );
    if (!onay) return;
    try {
      await axios.delete(`${API_BASE}/api/expenses/${g.id}`);
      onNotify?.('success', 'Gider silindi; tutar kasaya geri eklendi.');
      await Promise.all([yenile(), kalemleriYenile()]);
    } catch (e) {
      onNotify?.('error', hataMetni(e, 'Gider silinemedi.'));
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="rounded-xl bg-rose-600 p-2.5 text-white">
            <ListOrdered className="h-5 w-5" />
          </div>
          <div>
            <h1 className="page-title">Gider Listesi</h1>
            <p className="page-subtitle">Girilen giderler, gün gün · düzenle veya sil</p>
          </div>
        </div>
        {yazabilir && onNavigate && (
          <button type="button" onClick={() => onNavigate('expense-create')} className="btn btn-secondary">
            <Plus className="h-4 w-4" /> Gider ekle
          </button>
        )}
      </div>

      <DonemSecici donem={donem} onChange={setDonem} />

      {/* Ozet seridi: neyin toplami oldugu acikca yazili */}
      <section className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-2xl bg-gradient-to-r from-rose-600 to-rose-500 px-5 py-4 text-white shadow-sm">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wider text-rose-100">
            {suzgecVar ? 'Süzülen giderlerin toplamı' : `${donemMetni(donem)} · toplam gider`}
          </p>
          <p className="text-3xl font-black tabular-nums">{formatUsd(suzgecVar ? gorunenToplam : (ozet?.toplam ?? 0))}</p>
        </div>
        <div className="h-10 w-px bg-white/25" />
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wider text-rose-100">Kayıt</p>
          <p className="text-xl font-bold tabular-nums">{suzgecVar ? gorunen.length : (ozet?.adet ?? 0)}</p>
        </div>
        {(suzgecVar ? gorunenDoviz : (ozet?.karaDahilOlmayan ?? 0)) > 0 && (
          <>
            <div className="h-10 w-px bg-white/25" />
            <div>
              <p className="text-[11px] font-semibold uppercase tracking-wider text-rose-100">
                Döviz çıkışı (toplama dahil değil)
              </p>
              <p className="text-xl font-bold tabular-nums">
                {formatUsd(suzgecVar ? gorunenDoviz : (ozet?.karaDahilOlmayan ?? 0))}
              </p>
            </div>
          </>
        )}
      </section>

      {/* Suzgecler */}
      <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            value={arama}
            onChange={(e) => setArama(e.target.value)}
            placeholder="Açıklamada ara… (örn. kira, elektrik)"
            className="field-input pl-9"
          />
        </div>
        {ozet && ozet.kalemler.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => setKalemSuzgeci(null)}
              className={`rounded-full px-3 py-1 text-sm font-medium ${
                kalemSuzgeci == null ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              Tüm kalemler
            </button>
            {ozet.kalemler.map((k) => (
              <button
                key={k.id}
                type="button"
                onClick={() => setKalemSuzgeci(kalemSuzgeci === k.id ? null : k.id)}
                className={`rounded-full px-3 py-1 text-sm font-medium ${
                  kalemSuzgeci === k.id ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {k.ad} <span className="opacity-60">{k.adet}</span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Gun gun liste */}
      {yukleniyor ? (
        <p className="py-16 text-center text-sm text-slate-400">Yükleniyor…</p>
      ) : gunler.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white py-14 text-center">
          <p className="text-sm font-semibold text-slate-600">
            {suzgecVar ? 'Aramaya uyan gider yok' : 'Bu dönemde gider yok'}
          </p>
          <p className="mt-1 text-sm text-slate-400">Yukarıdan başka bir dönem seçebilirsiniz.</p>
        </div>
      ) : (
        <div className="space-y-4">
          {gunler.map((grup) => (
            <section key={grup.gun} className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
              <div className="flex items-center justify-between bg-slate-50 px-5 py-2.5">
                <h2 className="text-sm font-bold capitalize text-slate-700">{gunAdiMetni(grup.gun)}</h2>
                <p className="text-sm font-semibold tabular-nums text-slate-500">{formatUsd(grup.toplam)}</p>
              </div>
              <ul className="divide-y divide-slate-100">
                {grup.kayitlar.map((g) => (
                  <li key={g.id} className="group flex items-center gap-4 px-5 py-3 hover:bg-slate-50/70">
                    <KalemSimgesi ad={g.category.name} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-semibold text-slate-900">{g.description || g.category.name}</p>
                      <p className="flex flex-wrap items-center gap-x-2 text-caption text-slate-500">
                        <span className={g.category.netKardanDus ? '' : 'font-semibold text-amber-700'}>
                          {g.category.name}
                          {g.category.netKardanDus ? '' : ' · net kârı etkilemez'}
                        </span>
                        <span className="flex items-center gap-1">
                          <Wallet className="h-3 w-3" /> {g.safe?.name ?? 'Kasa yok'}
                        </span>
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-lg font-bold tabular-nums text-slate-900">{formatUsd(g.amount)}</p>
                      {g.amountTl ? <p className="text-caption tabular-nums text-slate-400">{formatTry(g.amountTl)}</p> : null}
                    </div>
                    <div className="flex gap-1">
                      {guncelleyebilir && (
                        <button
                          type="button"
                          onClick={() => setDuzenlenen(g)}
                          className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:border-slate-300 hover:bg-white hover:text-slate-900"
                          title="Düzenle"
                        >
                          <Pencil className="h-4 w-4" />
                        </button>
                      )}
                      {silebilir && (
                        <button
                          type="button"
                          onClick={() => void sil(g)}
                          className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                          title="Sil (tutar kasaya geri eklenir)"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      {/* Duzenleme penceresi */}
      {duzenlenen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/50 p-4 backdrop-blur-sm sm:p-8"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDuzenlenen(null);
          }}
        >
          <div className="w-full max-w-6xl rounded-3xl bg-slate-50 p-4 shadow-2xl sm:p-6">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-lg font-bold text-slate-900">Gideri düzenle</h2>
              <button
                type="button"
                onClick={() => setDuzenlenen(null)}
                className="rounded-lg p-2 text-slate-500 hover:bg-white"
                aria-label="Kapat"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <GiderFormu
              key={duzenlenen.id}
              kalemler={kalemler}
              kasalar={kasalar}
              duzenlenen={duzenlenen}
              onNotify={onNotify}
              onVazgec={() => setDuzenlenen(null)}
              onKaydedildi={() => {
                setDuzenlenen(null);
                void Promise.all([yenile(), kalemleriYenile()]);
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
