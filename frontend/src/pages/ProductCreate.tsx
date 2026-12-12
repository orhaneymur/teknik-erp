import { useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import { AlertTriangle, Package, PlusCircle, Save } from 'lucide-react';
import { API_BASE, ensureArray, formatUsd, roundPrice, toIntegerQty } from '../lib/api';
import TypeaheadField from '../components/TypeaheadField';
import {
  APPEARANCE_OPTIONS,
  COLOR_OPTIONS,
  QUALITY_OPTIONS,
  qualityValueFromLabel,
} from '../lib/productOptions';

type Category = {
  id: number;
  name: string;
};

type BrandModelOption = {
  id: number;
  name: string;
  kind: 'MARKA' | 'MODEL';
  categoryId: number | null;
  /** MODEL kayitlarinda bagli oldugu MARKA kaydinin id'si (v1.12.0) */
  parentId?: number | null;
  category: { id: number; name: string } | null;
};

/** Aynı adla kayıtlı kart — sunucu 409 ile döner */
type BenzerUrun = {
  id: number;
  sku: string;
  name: string;
  color: string | null;
  quality: string | null;
};

type ProductCreateProps = {
  onNotify?: (type: 'success' | 'error', message: string) => void;
};

function matchesCategory(item: BrandModelOption, categoryId: number | ''): boolean {
  if (categoryId === '') return true;
  return item.categoryId === categoryId || item.categoryId == null;
}

function normalizeTr(value: string): string {
  return value.trim().toLocaleLowerCase('tr-TR');
}

export default function ProductCreate({ onNotify }: ProductCreateProps) {
  const [categories, setCategories] = useState<Category[]>([]);
  const [brandModels, setBrandModels] = useState<BrandModelOption[]>([]);
  const [name, setName] = useState('');
  const [categoryId, setCategoryId] = useState<number | ''>('');
  const [categoryText, setCategoryText] = useState('');
  const [brandText, setBrandText] = useState('');
  const [modelText, setModelText] = useState('');
  const [appearance, setAppearance] = useState('');
  const [colorText, setColorText] = useState('');
  const [dbColors, setDbColors] = useState<string[]>([]);
  const [dbQualities, setDbQualities] = useState<string[]>([]);
  const [quality, setQuality] = useState('');
  const [rbmPrice, setRbmPrice] = useState('');
  const [costPriceUsd, setCostPriceUsd] = useState('');
  const [priceUsd, setPriceUsd] = useState('');
  const [priceUsd2, setPriceUsd2] = useState('');
  const [description, setDescription] = useState('');
  /** Muadil model adları — Excel'deki "Uyumlu" sütununun karşılığı */
  const [compatibleWith, setCompatibleWith] = useState('');
  const [barcode, setBarcode] = useState('');
  const [initialQuantity, setInitialQuantity] = useState('0');
  const [submitting, setSubmitting] = useState(false);
  /** Çift tıklama kilidi — state bir sonraki çizimde güncellenir, ref hemen */
  const kayitSuruyor = useRef(false);
  /** Dolu ise "bu ürün zaten var" uyarısı gösterilir */
  const [benzerler, setBenzerler] = useState<BenzerUrun[]>([]);

  const notify = (type: 'success' | 'error', message: string) => {
    onNotify?.(type, message);
  };

  useEffect(() => {
    void Promise.all([
      axios.get<{ success: boolean; data: Category[] }>(`${API_BASE}/api/settings/categories`),
      axios.get<{ success: boolean; data: BrandModelOption[] }>(
        `${API_BASE}/api/settings/brand-models`
      ),
      axios.get<{ success: boolean; data: string[] }>(
        `${API_BASE}/api/settings/color-suggestions`
      ),
      axios.get<{ success: boolean; data: string[] }>(
        `${API_BASE}/api/settings/quality-suggestions`
      ),
    ])
      .then(([catRes, brandRes, colorRes, qualityRes]) => {
        if (catRes.data.success) setCategories(ensureArray(catRes.data.data));
        if (brandRes.data.success) setBrandModels(ensureArray(brandRes.data.data));
        if (colorRes.data.success) setDbColors(ensureArray(colorRes.data.data));
        if (qualityRes.data.success) setDbQualities(ensureArray(qualityRes.data.data));
      })
      .catch(() => {
        /* tanımlar opsiyonel */
      });
  }, []);

  const colorOptions = useMemo(() => {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const name of [...COLOR_OPTIONS, ...dbColors]) {
      const key = name.toLocaleLowerCase('tr-TR');
      if (!name.trim() || seen.has(key)) continue;
      seen.add(key);
      merged.push(name.trim());
    }
    return merged.map((name, index) => ({ id: index + 1, label: name }));
  }, [dbColors]);

  // Kalite: varsayilan 6 + sistemde kayitli olanlar (Excel'den gelenler dahil)
  const qualityOptions = useMemo(() => {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const name of [...QUALITY_OPTIONS.map((o) => o.label), ...dbQualities]) {
      const key = name.toLocaleLowerCase('tr-TR');
      if (!name.trim() || seen.has(key)) continue;
      seen.add(key);
      merged.push(name.trim());
    }
    return merged.map((name, index) => ({ id: index + 1, label: name }));
  }, [dbQualities]);

  const resolvedCategoryId = useMemo((): number | '' => {
    if (categoryId !== '') return categoryId;
    const text = categoryText.trim();
    if (!text) return '';
    const match = categories.find((cat) => normalizeTr(cat.name) === normalizeTr(text));
    return match?.id ?? '';
  }, [categoryId, categoryText, categories]);

  const brandOptions = useMemo(() => {
    const items = brandModels.filter((item) => item.kind === 'MARKA');
    const filtered = items.filter((item) => matchesCategory(item, resolvedCategoryId));
    const source = filtered.length > 0 ? filtered : items;
    // Ayni isimli kayitlari tekilleştir
    const seen = new Set<string>();
    return source.filter((item) => {
      const key = item.name.toLocaleLowerCase('tr-TR');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [brandModels, resolvedCategoryId]);

  const modelOptions = useMemo(() => {
    const items = brandModels.filter((item) => item.kind === 'MODEL');
    const filtered = items.filter((item) => matchesCategory(item, resolvedCategoryId));
    const source = filtered.length > 0 ? filtered : items;
    const seen = new Set<string>();
    return source.filter((item) => {
      const key = item.name.toLocaleLowerCase('tr-TR');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [brandModels, resolvedCategoryId]);

  const [productModelHints, setProductModelHints] = useState<string[]>([]);

  useEffect(() => {
    const params = new URLSearchParams();
    if (resolvedCategoryId !== '') params.set('categoryId', String(resolvedCategoryId));
    if (brandText.trim()) params.set('brand', brandText.trim());

    void axios
      .get<{ success: boolean; data: string[] }>(
        `${API_BASE}/api/settings/model-suggestions?${params.toString()}`
      )
      .then((res) => {
        if (res.data.success) setProductModelHints(ensureArray(res.data.data));
      })
      .catch(() => setProductModelHints([]));
  }, [resolvedCategoryId, brandText]);

  /*
   * Marka seçiliyken model listesi YALNIZCA o markanın modellerini gösterir.
   * Önceden marka tanımlarıyla model tanımları arasında bağ olmadığı için
   * (BrandModel'de marka→model ilişkisi yok) tüm markaların modelleri
   * listeleniyordu: "Apple" seçilse bile Samsung/Xiaomi modelleri geliyordu.
   * Marka bazlı liste sunucudan gelir (`model-suggestions?brand=`), kategori
   * tanımlarından gelen genel liste yalnızca marka seçili değilken eklenir.
   */
  const modelTypeaheadOptions = useMemo(() => {
    const options: { id: string | number; label: string }[] = [];
    const seen = new Set<string>();

    for (const name of productModelHints) {
      const key = normalizeTr(name);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      options.push({ id: `product-${key}`, label: name });
    }

    /*
     * Marka secilmisse ve o marka tanimli bir MARKA kaydiysa, tanim
     * listesinden yalnizca O MARKAYA BAGLI modeller eklenir (v1.12.0'da
     * eklenen parentId bagi). Bag kurulmamis eski modeller icin sunucudan
     * gelen urun tabanli oneriler zaten yukarida eklendi.
     */
    if (brandText.trim()) {
      const brandKey = normalizeTr(brandText);
      const definedBrand = brandModels.find(
        (item) => item.kind === 'MARKA' && normalizeTr(item.name) === brandKey
      );
      if (definedBrand) {
        for (const item of modelOptions) {
          if (item.parentId !== definedBrand.id) continue;
          const key = normalizeTr(item.name);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          options.push({ id: item.id, label: item.name });
        }
      }
    } else {
      for (const item of modelOptions) {
        const key = normalizeTr(item.name);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        options.push({ id: item.id, label: item.name });
      }
    }

    return options.sort((a, b) => a.label.localeCompare(b.label, 'tr'));
  }, [modelOptions, productModelHints, brandText, brandModels]);

  const selectedBrandName = brandText.trim();
  const selectedModelName = modelText.trim();

  const matchedBrandId = useMemo(() => {
    if (!selectedBrandName) return undefined;
    const match = brandOptions.find(
      (item) =>
        item.name.toLocaleLowerCase('tr-TR') === selectedBrandName.toLocaleLowerCase('tr-TR')
    );
    return match?.id;
  }, [brandOptions, selectedBrandName]);

  const matchedModelId = useMemo(() => {
    if (!selectedModelName) return undefined;
    const match = modelOptions.find(
      (item) =>
        item.name.toLocaleLowerCase('tr-TR') === selectedModelName.toLocaleLowerCase('tr-TR')
    );
    return match?.id;
  }, [modelOptions, selectedModelName]);

  const resolvedBrandModelId = matchedModelId ?? matchedBrandId;

  const parsedCost = Number(costPriceUsd) || 0;
  const parsedSale = Number(priceUsd) || 0;
  const parsedSale2 = Number(priceUsd2) || 0;
  const parsedRbm = Number(rbmPrice) || 0;
  const margin =
    parsedSale > 0 ? ((parsedSale - parsedCost) / parsedSale) * 100 : 0;

  const resetForm = () => {
    setName('');
    setCategoryId('');
    setCategoryText('');
    setBrandText('');
    setModelText('');
    setAppearance('');
    setColorText('');
    setQuality('');
    setRbmPrice('');
    setCostPriceUsd('');
    setPriceUsd('');
    setPriceUsd2('');
    setDescription('');
    setCompatibleWith('');
    setBarcode('');
    setInitialQuantity('0');
    setBenzerler([]);
  };

  const applyCategory = (value: number | '') => {
    setCategoryId(value);
    setCategoryText('');
    setBrandText('');
    setModelText('');
  };

  const kaydet = async (mukerrerOnay = false) => {
    if (kayitSuruyor.current) return;

    if (!name.trim()) {
      notify('error', 'Stok adı zorunludur.');
      return;
    }

    if (!costPriceUsd || Number.isNaN(parsedCost) || parsedCost < 0) {
      notify('error', 'Geçerli bir alış fiyatı (USD) girin.');
      return;
    }

    if (!priceUsd || Number.isNaN(parsedSale) || parsedSale < 0) {
      notify('error', 'Geçerli bir Satış 1 fiyatı (USD) girin.');
      return;
    }

    // Satış 2 boşsa Satış 1 ile aynı
    const resolvedSale2 =
      priceUsd2.trim() !== '' && !Number.isNaN(parsedSale2) && parsedSale2 >= 0
        ? parsedSale2
        : parsedSale;

    kayitSuruyor.current = true;
    setSubmitting(true);
    try {
      const response = await axios.post(`${API_BASE}/api/products`, {
        // Ad yalnızca yazıldığı gibi kaydedilir — marka/model kendi alanlarında durur
        name: name.trim(),
        mukerrerOnay,
        costPrice: parsedCost,
        priceUsd: parsedSale,
        priceUsd2: resolvedSale2,
        priceTl: roundPrice(parsedSale),
        barcode: barcode.trim() || undefined,
        initialQuantity: toIntegerQty(initialQuantity, 0),
        categoryId: resolvedCategoryId !== '' ? Number(resolvedCategoryId) : undefined,
        // Marka/model artık ada eklenmediği için kendi kolonlarına yazılmak
        // zorunda; tanım listesinde olmayan serbest metinler de böyle korunur
        brand: selectedBrandName || undefined,
        model: selectedModelName || undefined,
        brandModelId: resolvedBrandModelId,
        color: colorText.trim() || undefined,
        appearance: appearance || undefined,
        quality: qualityValueFromLabel(quality) || undefined,
        rbmPrice: parsedRbm,
        description: description.trim() || undefined,
        compatibleWith: compatibleWith.trim() || undefined,
      });

      if (response.data.success) {
        notify(
          'success',
          `Stok kartı oluşturuldu: ${response.data.data?.sku ?? name.trim()}`
        );
        resetForm();
      }
    } catch (error) {
      if (
        axios.isAxiosError(error) &&
        error.response?.data?.errors?.kod === 'MUKERRER_URUN'
      ) {
        setBenzerler(ensureArray<BenzerUrun>(error.response.data.errors.urunler));
        return;
      }
      const message =
        axios.isAxiosError(error) && error.response?.data?.message
          ? String(error.response.data.message)
          : 'Stok kartı oluşturulamadı.';
      notify('error', message);
    } finally {
      kayitSuruyor.current = false;
      setSubmitting(false);
    }
  };

  const fieldClass = 'field-input';
  const labelClass = 'field-label';

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="flex items-center gap-3">
        <div className="rounded-xl bg-indigo-600 p-2.5 text-white">
          <PlusCircle className="h-5 w-5" />
        </div>
        <div>
          <h1 className="page-title">Stok Kartı Oluştur</h1>
          <p className="page-subtitle">
            Kategori, marka, model ve renk için listeden seçin · yenilerini Tanımlar altından ekleyin
          </p>
        </div>
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          void kaydet();
        }}
        className="card-section overflow-hidden"
      >
        <div className="grid grid-cols-1 gap-0 lg:grid-cols-2">
          <div className="space-y-4 border-b border-slate-100 p-5 lg:border-b-0 lg:border-r">
            <h2 className="text-sm font-bold uppercase tracking-wide text-indigo-700">
              Ürün Bilgileri
            </h2>

            <div>
              <label className={labelClass}>Kategori</label>
              <select
                value={categoryId}
                onChange={(e) => {
                  const value = e.target.value ? Number(e.target.value) : '';
                  applyCategory(value);
                }}
                className={fieldClass}
              >
                <option value="">Seçiniz</option>
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.name}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-caption text-slate-400">
                Yeni kategori için Tanımlar → Kategoriler
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className={labelClass}>Marka</label>
                <select
                  value={brandText}
                  onChange={(e) => {
                    setBrandText(e.target.value);
                    setModelText('');
                  }}
                  className={fieldClass}
                >
                  <option value="">Seçiniz</option>
                  {brandOptions.map((item) => (
                    <option key={item.id} value={item.name}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelClass}>Model</label>
                <select
                  value={modelText}
                  onChange={(e) => setModelText(e.target.value)}
                  className={fieldClass}
                >
                  <option value="">Seçiniz</option>
                  {modelTypeaheadOptions.map((item) => (
                    <option key={item.id} value={item.label}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className={labelClass}>Stok Adı *</label>
              <input
                type="text"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setBenzerler([]);
                }}
                required
                className={fieldClass}
                placeholder="Ekran, batarya, cam..."
              />
              <p className="mt-1 text-caption text-slate-400">
                Marka + model + stok adı birleşerek kayıt adı oluşur
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className={labelClass}>Renk</label>
                <select
                  value={colorText}
                  onChange={(e) => setColorText(e.target.value)}
                  className={fieldClass}
                >
                  <option value="">Seçiniz</option>
                  {colorOptions.map((opt) => (
                    <option key={opt.id} value={opt.label}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelClass}>Görünüm</label>
                <select
                  value={appearance}
                  onChange={(e) => setAppearance(e.target.value)}
                  className={fieldClass}
                >
                  <option value="">Seçiniz</option>
                  {APPEARANCE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className={labelClass}>Kalite</label>
              <TypeaheadField
                value={quality}
                onChange={setQuality}
                options={qualityOptions}
                placeholder="Yazmaya başlayın veya seçin..."
                inputClassName={fieldClass}
              />
            </div>

            <div>
              <label className={labelClass}>Barkod</label>
              <input
                type="text"
                value={barcode}
                onChange={(e) => setBarcode(e.target.value)}
                className={fieldClass}
                placeholder="8690000000000"
              />
            </div>

            <div>
              <label className={labelClass}>Başlangıç Stoğu (MERKEZ_DEPO)</label>
              <input
                type="number"
                min="0"
                step="1"
                value={initialQuantity}
                onChange={(e) =>
                  setInitialQuantity(String(toIntegerQty(e.target.value, 0)))
                }
                className={`${fieldClass} sm:max-w-[10rem]`}
              />
            </div>
          </div>

          <div className="space-y-4 bg-slate-50/60 p-5">
            <h2 className="text-sm font-bold uppercase tracking-wide text-emerald-700">
              Fiyat & Açıklama
            </h2>

            <div>
              <label className={labelClass}>RBM Fiyatı (USD)</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={rbmPrice}
                onChange={(e) => setRbmPrice(e.target.value)}
                className={fieldClass}
                placeholder="0.00"
              />
            </div>

            <div>
              <label className={labelClass}>Alış Fiyatı (USD) *</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={costPriceUsd}
                onChange={(e) => setCostPriceUsd(e.target.value)}
                required
                className={fieldClass}
                placeholder="0.00"
              />
            </div>

            <div>
              <label className={labelClass}>Satış 1 — Toptan (USD) *</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={priceUsd}
                onChange={(e) => {
                  const next = e.target.value;
                  setPriceUsd(next);
                  // Satış 2 elle değiştirilmedikçe Satış 1'i izler. (Önceden
                  // yalnızca İLK rakamı alıyordu: 15 yazınca Satış 2 = 1.)
                  if (!priceUsd2.trim() || priceUsd2 === priceUsd) setPriceUsd2(next);
                }}
                required
                className={fieldClass}
                placeholder="0.00"
              />
            </div>

            <div>
              <label className={labelClass}>Satış 2 — Perakende (USD)</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={priceUsd2}
                onChange={(e) => setPriceUsd2(e.target.value)}
                className={fieldClass}
                placeholder="Boşsa Satış 1 ile aynı"
              />
            </div>

            {parsedCost > 0 && parsedSale > 0 && (
              <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2.5 text-sm text-slate-600">
                <Package className="h-4 w-4 shrink-0 text-indigo-500" />
                <span>
                  Kâr (Satış 1): {formatUsd(parsedSale - parsedCost)} · Marj:{' '}
                  {margin.toFixed(1)}%
                </span>
              </div>
            )}

            <div>
              <label className={labelClass}>Uyumlu (muadil modeller)</label>
              <input
                type="text"
                value={compatibleWith}
                onChange={(e) => setCompatibleWith(e.target.value)}
                className={fieldClass}
                placeholder="iPhone 17, iPhone 17 Plus"
              />
              <p className="mt-1 text-caption text-slate-500">
                Bu parçanın uyduğu diğer modeller — virgülle ayırın. Satışta
                bu ürün stokta yoksa buradaki modellerin aynı parçası önerilir.
                Eşleşme çift yönlüdür: tek tarafa yazmak yeter.
              </p>
            </div>

            <div>
              <label className={labelClass}>Açıklama</label>
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                rows={4}
                className={`${fieldClass} resize-none`}
                placeholder="Ürün notları, uyumluluk, tedarikçi bilgisi..."
              />
            </div>
          </div>
        </div>

        <div className="border-t border-slate-100 bg-white px-5 py-4">
          {benzerler.length > 0 && (
            <div
              role="alert"
              className="mb-4 rounded-xl border-2 border-amber-400 bg-amber-50 p-4 text-sm text-amber-900"
            >
              <p className="flex items-center gap-2 font-bold">
                <AlertTriangle className="h-5 w-5 shrink-0" />
                Bu adda ürün zaten var — kaydedilmedi
              </p>
              <ul className="mt-2 space-y-1">
                {benzerler.map((urun) => (
                  <li key={urun.id}>
                    <span className="font-mono font-semibold">{urun.sku}</span> · {urun.name}
                    {urun.color ? ` · ${urun.color}` : ''}
                    {urun.quality ? ` · ${urun.quality}` : ''}
                  </li>
                ))}
              </ul>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => setBenzerler([])}
                  className="rounded-lg border border-slate-300 bg-white px-3 py-2 font-semibold text-slate-700"
                >
                  Vazgeç
                </button>
                <button
                  type="button"
                  onClick={() => void kaydet(true)}
                  disabled={submitting}
                  className="rounded-lg bg-amber-600 px-3 py-2 font-semibold text-white hover:bg-amber-700"
                >
                  Farklı ürün, yine de aç
                </button>
              </div>
            </div>
          )}
          <button type="submit" disabled={submitting} className="btn btn-secondary">
            <Save className="h-5 w-5" />
            {submitting ? 'Kaydediliyor...' : 'Stok Kartını Kaydet'}
          </button>
        </div>
      </form>
    </div>
  );
}
