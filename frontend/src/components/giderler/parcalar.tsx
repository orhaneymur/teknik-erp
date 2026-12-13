import { CalendarRange } from 'lucide-react';
import { HAZIR_DONEMLER, type Donem, donemMetni, donemOlustur, kalemGorunumu } from './ortak';

/* Gider sayfalarinin gorsel parcalari (v1.25.1). Yardimcilar ortak.ts te. */

export function KalemSimgesi({ ad, boyut = 'md' }: { ad: string; boyut?: 'sm' | 'md' | 'lg' }) {
  const { Ikon, zemin, yazi } = kalemGorunumu(ad);
  const kutu = boyut === 'lg' ? 'h-12 w-12 rounded-2xl' : boyut === 'sm' ? 'h-8 w-8 rounded-lg' : 'h-10 w-10 rounded-xl';
  const ikon = boyut === 'lg' ? 'h-6 w-6' : boyut === 'sm' ? 'h-4 w-4' : 'h-5 w-5';
  return (
    <span className={`inline-flex shrink-0 items-center justify-center ${kutu} ${zemin} ${yazi}`}>
      <Ikon className={ikon} />
    </span>
  );
}

/* ---------- Donem secici: RAPOR donemi, gider tarihi DEGIL ---------- */

export function DonemSecici({ donem, onChange }: { donem: Donem; onChange: (d: Donem) => void }) {
  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2 pr-2">
          <span className="inline-flex h-9 w-9 items-center justify-center rounded-xl bg-slate-900 text-white">
            <CalendarRange className="h-4 w-4" />
          </span>
          <div className="leading-tight">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Gösterilen dönem</p>
            <p className="text-sm font-bold text-slate-900">{donemMetni(donem)}</p>
          </div>
        </div>
        <div className="flex flex-wrap gap-1 rounded-xl bg-slate-100 p-1">
          {HAZIR_DONEMLER.map(([tur, etiket]) => (
            <button
              key={tur}
              type="button"
              onClick={() => onChange(tur === 'ozel' ? { ...donem, tur: 'ozel' } : donemOlustur(tur))}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                donem.tur === tur ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              {etiket}
            </button>
          ))}
        </div>
        {donem.tur === 'ozel' && (
          <div className="flex items-center gap-2 text-sm">
            <input
              type="date"
              value={donem.from}
              max={donem.to}
              onChange={(e) => e.target.value && onChange({ ...donem, from: e.target.value })}
              className="field-input w-auto"
              aria-label="Dönem başlangıcı"
            />
            <span className="text-slate-400">–</span>
            <input
              type="date"
              value={donem.to}
              min={donem.from}
              onChange={(e) => e.target.value && onChange({ ...donem, to: e.target.value })}
              className="field-input w-auto"
              aria-label="Dönem bitişi"
            />
          </div>
        )}
      </div>
    </section>
  );
}
