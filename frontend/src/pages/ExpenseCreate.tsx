import { useState } from 'react';
import { ArrowRight, HandCoins } from 'lucide-react';
import { formatUsd } from '../lib/api';
import { yetkiVar } from '../lib/yetki';
import type { NavigateFn } from '../lib/navigation';
import GiderFormu from '../components/giderler/GiderFormu';
import { KalemSimgesi } from '../components/giderler/parcalar';
import { donemOlustur, gunMetni } from '../components/giderler/ortak';
import { useGiderTanimlari, useGiderler } from '../components/giderler/useGiderVerisi';

/*
 * GIDER EKLE (v1.25.1) — yalnizca yeni gider girisi. Liste, rapor ve
 * kalemler ayri sayfalarda (Orhan, 14 Aralik: "ne nerede belli degil").
 */

type Props = {
  onNotify?: (type: 'success' | 'error', message: string) => void;
  onNavigate?: NavigateFn;
};

export default function ExpenseCreate({ onNotify, onNavigate }: Props) {
  const { kalemler, kasalar, hazir, kalemleriYenile } = useGiderTanimlari();
  const [tumZamanlar] = useState(() => donemOlustur('tumu'));
  const { kayitlar, yenile } = useGiderler(tumZamanlar);
  const yazabilir = yetkiVar('kasa', 'yaz');

  // Son girilenler: kayit sirasina gore (id), tarihine gore degil
  const sonEklenenler = [...kayitlar].sort((a, b) => b.id - a.id).slice(0, 6);

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex items-center gap-3">
        <div className="rounded-xl bg-rose-600 p-2.5 text-white">
          <HandCoins className="h-5 w-5" />
        </div>
        <div>
          <h1 className="page-title">Gider Ekle</h1>
          <p className="page-subtitle">Kasadan çıkan bir harcamayı kaydedin · hiçbir cariye yazılmaz</p>
        </div>
      </div>

      {!yazabilir ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
          Gider eklemek için kasa yazma yetkisi gerekiyor. Yöneticinize başvurun.
        </div>
      ) : !hazir ? (
        <p className="py-16 text-center text-sm text-slate-400">Yükleniyor…</p>
      ) : (
        <GiderFormu
          kalemler={kalemler}
          kasalar={kasalar}
          onNotify={onNotify}
          onKaydedildi={() => void Promise.all([yenile(), kalemleriYenile()])}
        />
      )}

      {sonEklenenler.length > 0 && (
        <section className="rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3">
            <h2 className="text-sm font-bold text-slate-800">Son eklenen giderler</h2>
            {onNavigate && (
              <button
                type="button"
                onClick={() => onNavigate('expenses')}
                className="flex items-center gap-1 text-sm font-semibold text-rose-600 hover:text-rose-700"
              >
                Tüm giderler <ArrowRight className="h-4 w-4" />
              </button>
            )}
          </div>
          <ul className="divide-y divide-slate-100">
            {sonEklenenler.map((g) => (
              <li key={g.id} className="flex items-center gap-3 px-5 py-3">
                <KalemSimgesi ad={g.category.name} boyut="sm" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-slate-800">{g.description || g.category.name}</p>
                  <p className="text-caption text-slate-500">
                    {g.category.name} · {gunMetni(g.date)}
                  </p>
                </div>
                <p className="text-sm font-bold tabular-nums text-slate-900">{formatUsd(g.amount)}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
