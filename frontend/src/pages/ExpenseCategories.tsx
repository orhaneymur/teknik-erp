import { useState } from 'react';
import axios from 'axios';
import { Check, Pencil, Plus, Tags, X } from 'lucide-react';
import { API_BASE, formatUsd } from '../lib/api';
import { yetkiVar } from '../lib/yetki';
import { KalemSimgesi } from '../components/giderler/parcalar';
import { type Kalem, hataMetni } from '../components/giderler/ortak';
import { useGiderTanimlari } from '../components/giderler/useGiderVerisi';

/*
 * GIDER KALEMLERI (v1.25.1) — stok karti gibi acilir, adi degisir, pasife
 * alinir. Silinmez: gecmis giderler kalemiyle raporda kalir.
 */

type Props = {
  onNotify?: (type: 'success' | 'error', message: string) => void;
};

function Anahtar({ acik, onChange, disabled }: { acik: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={acik}
      disabled={disabled}
      onClick={() => onChange(!acik)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition disabled:opacity-50 ${
        acik ? 'bg-rose-500' : 'bg-slate-300'
      }`}
    >
      <span className={`inline-block h-5 w-5 rounded-full bg-white shadow transition ${acik ? 'translate-x-5' : 'translate-x-0.5'}`} />
    </button>
  );
}

export default function ExpenseCategories({ onNotify }: Props) {
  const { kalemler, hazir, kalemleriYenile } = useGiderTanimlari();
  const [yeniAd, setYeniAd] = useState('');
  const [yeniNetKar, setYeniNetKar] = useState(true);
  const [adDuzenle, setAdDuzenle] = useState<{ id: number; ad: string } | null>(null);
  const yazabilir = yetkiVar('kasa', 'yaz');
  const guncelleyebilir = yetkiVar('kasa', 'guncelle');

  const ekle = async () => {
    const ad = yeniAd.trim();
    if (!ad) return;
    try {
      await axios.post(`${API_BASE}/api/expenses/categories`, { name: ad, netKardanDus: yeniNetKar });
      onNotify?.('success', `"${ad}" kalemi oluşturuldu.`);
      setYeniAd('');
      setYeniNetKar(true);
      await kalemleriYenile();
    } catch (e) {
      onNotify?.('error', hataMetni(e, 'Kalem oluşturulamadı.'));
    }
  };

  const guncelle = async (k: Kalem, veri: Partial<Pick<Kalem, 'name' | 'netKardanDus' | 'aktif'>>) => {
    try {
      await axios.put(`${API_BASE}/api/expenses/categories/${k.id}`, veri);
      await kalemleriYenile();
      return true;
    } catch (e) {
      onNotify?.('error', hataMetni(e, 'Kalem güncellenemedi.'));
      return false;
    }
  };

  const adKaydet = async (k: Kalem) => {
    if (!adDuzenle) return;
    if (await guncelle(k, { name: adDuzenle.ad })) setAdDuzenle(null);
  };

  const aktifler = kalemler.filter((k) => k.aktif);
  const pasifler = kalemler.filter((k) => !k.aktif);

  const kart = (k: Kalem) => (
    <div
      key={k.id}
      className={`flex flex-col rounded-2xl border bg-white p-4 shadow-sm ${k.aktif ? 'border-slate-200' : 'border-dashed border-slate-300 opacity-60'}`}
    >
      <div className="flex items-start gap-3">
        <KalemSimgesi ad={k.name} boyut="lg" />
        <div className="min-w-0 flex-1">
          {adDuzenle?.id === k.id ? (
            <div className="flex gap-1">
              <input
                autoFocus
                value={adDuzenle.ad}
                onChange={(e) => setAdDuzenle({ id: k.id, ad: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void adKaydet(k);
                  if (e.key === 'Escape') setAdDuzenle(null);
                }}
                className="field-input py-1"
              />
              <button type="button" onClick={() => void adKaydet(k)} className="rounded-lg bg-slate-900 p-1.5 text-white" aria-label="Kaydet">
                <Check className="h-4 w-4" />
              </button>
              <button type="button" onClick={() => setAdDuzenle(null)} className="rounded-lg p-1.5 text-slate-500" aria-label="Vazgeç">
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <p className="flex items-center gap-1.5 font-bold text-slate-900">
              <span className="truncate">{k.name}</span>
              {guncelleyebilir && (
                <button
                  type="button"
                  onClick={() => setAdDuzenle({ id: k.id, ad: k.name })}
                  className="rounded p-0.5 text-slate-400 hover:text-slate-700"
                  title="Adını değiştir"
                >
                  <Pencil className="h-3.5 w-3.5" />
                </button>
              )}
            </p>
          )}
          <p className="mt-0.5 text-sm text-slate-500">
            {k.kayitSayisi} kayıt · <span className="font-semibold tabular-nums text-slate-700">{formatUsd(k.toplamTutar)}</span>
          </p>
        </div>
      </div>
      <div className="mt-4 flex items-center justify-between gap-3 border-t border-slate-100 pt-3">
        <label className="flex items-center gap-2 text-sm text-slate-600">
          <Anahtar acik={k.netKardanDus} disabled={!guncelleyebilir} onChange={(v) => void guncelle(k, { netKardanDus: v })} />
          {k.netKardanDus ? 'Net kârdan düşülür' : <span className="font-medium text-amber-700">Net kârı etkilemez</span>}
        </label>
        {guncelleyebilir && (
          <button
            type="button"
            onClick={() => void guncelle(k, { aktif: !k.aktif })}
            className="text-sm font-medium text-slate-500 hover:text-slate-900"
          >
            {k.aktif ? 'Pasife al' : 'Aktif et'}
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="space-y-5">
      <div className="flex items-center gap-3">
        <div className="rounded-xl bg-rose-600 p-2.5 text-white">
          <Tags className="h-5 w-5" />
        </div>
        <div>
          <h1 className="page-title">Gider Kalemleri</h1>
          <p className="page-subtitle">Giderlerin gruplandığı başlıklar · kira, yemek, nakliye…</p>
        </div>
      </div>

      {yazabilir && (
        <section className="flex flex-wrap items-center gap-3 rounded-2xl border-2 border-dashed border-rose-200 bg-rose-50/40 p-4">
          <Plus className="h-5 w-5 text-rose-500" />
          <input
            value={yeniAd}
            onChange={(e) => setYeniAd(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void ekle();
            }}
            placeholder="Yeni kalem adı (örn. Reklam, Maaş, Vergi)"
            className="field-input min-w-64 flex-1"
          />
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <Anahtar acik={yeniNetKar} onChange={setYeniNetKar} />
            Net kârdan düşülsün
          </label>
          <button type="button" onClick={() => void ekle()} disabled={!yeniAd.trim()} className="btn btn-secondary">
            Kalem oluştur
          </button>
        </section>
      )}

      {!hazir ? (
        <p className="py-16 text-center text-sm text-slate-400">Yükleniyor…</p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">{aktifler.map(kart)}</div>
          {pasifler.length > 0 && (
            <>
              <h2 className="pt-2 text-sm font-bold uppercase tracking-wide text-slate-400">Pasif kalemler</h2>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">{pasifler.map(kart)}</div>
            </>
          )}
          <p className="text-caption text-slate-500">
            Kalemler silinmez, pasife alınır: geçmiş giderler kalemiyle birlikte raporda kalır. Pasif kalem Gider
            Ekle ekranında görünmez. "Net kârı etkilemez" kalemler (örn. Döviz Çıkışı) raporda ayrı gösterilir.
          </p>
        </>
      )}
    </div>
  );
}
