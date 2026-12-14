import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import { ArrowLeft, CheckCircle, FileText, Printer, Save, Search, ShoppingCart, X } from 'lucide-react';
import NumericInput from '../components/NumericInput';
import SavedBanner from '../components/SavedBanner';
import KayitliFisRozeti from '../components/KayitliFisRozeti';
import OdemeOnayModal from '../components/OdemeOnayModal';
import AlternativeSuggestions, {
  type AlternativeProduct,
} from '../components/AlternativeSuggestions';
import ProductSearchPopover from '../components/ProductSearchPopover';
import ProductStockHistoryModal from '../components/ProductStockHistoryModal';
import InvoiceTrashButton from '../components/InvoiceTrashButton';
import {
  ReceiptSlip,
  ReceiptMoneyRow,
  ReceiptPlainRow,
  ReceiptItemsHead,
  ReceiptPdf,
  PdfMoneyLine,
} from '../components/ReceiptSlip';
import InlineCustomerSearchInput from '../components/InlineCustomerSearchInput';
import F2ProductList, {
  resolveSalesUnitPriceUsd,
  type SalesPriceTier,
} from '../components/F2ProductList';
import { useF2ProductSearch, type F2Product } from '../hooks/useF2ProductSearch';
import { useF2KeyboardNav } from '../hooks/useF2KeyboardNav';
import { useHoldKeyReveal } from '../hooks/useHoldKeyReveal';
import { useAutoPrint } from '../hooks/useAutoPrint';

import { useCartGridKeyboardNav } from '../hooks/useCartGridKeyboardNav';
import { useExchangeRates } from '../hooks/useExchangeRates';
import { tryEquivalent, tryRateNote } from '../lib/receiptTl';
import { kalemIdleriniEsle } from '../lib/kalemEsleme';
import { fisKalemleriSirala } from '../lib/fisSirasi';
import {
  API_BASE,
  formatDate,
  ensureArray,
  fetchCustomerBalance,
  formatMoney,
  formatUsd,
  roundPrice,
  toIntegerQty,
  type Customer,
} from '../lib/api';
import { recordF2ProductSelection } from '../lib/f2LastProduct';
import { pickCustomerFromSearch } from '../lib/customerSearch';
import {
  buildReceiptPartyLines,
  type ReceiptParty,
} from '../lib/receiptParty';
import { printDocument, musteriDosyaAdi } from '../lib/printMode';
import { productDisplayName } from '../lib/productDisplayName';
import { buildPageUrl, getDocumentTitleLabel } from '../lib/navigation';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useTrashInvoice } from '../hooks/useTrashInvoice';

type Branch = {
  id: number;
  name: string;
  type: string;
};

type Safe = {
  id: number;
  branchId: number;
  name: string;
  currency: string;
  balance: number;
  branch?: Pick<Branch, 'id' | 'name' | 'type'>;
};

type Personnel = {
  id: number;
  name: string;
};

type Product = {
  id: number;
  sku: string;
  barcode: string | null;
  name: string;
  /** Fişte gizlenir — yalnızca adın sadeleştirilmesinde kullanılır */
  brand?: string | null;
  model?: string | null;
  /** Fiş sıralaması için (lib/fisSirasi.ts) */
  category?: { name: string } | null;
  costPrice: number;
  costUsd?: number;
  priceTl: number;
  priceUsd: number;
  lastSoldPrice?: number | null;
  lastSoldPriceUsd?: number | null;
};

type CartItem = {
  rowId: string;
  sourceInvoiceItemId?: number;
  returnedQty?: number;
  product: Product;
  quantity: number;
  unitPriceUsd: number;
  discountPercent: number;
  costUsd: number;
};

/** Sepeti fiş sırasına dizer (lib/fisSirasi.ts) — çıktı ve kayıtlı fiş */
function sepetiFisSirasinaDiz(sepet: readonly CartItem[]): CartItem[] {
  return fisKalemleriSirala(sepet, (satir) => ({
    ad: productDisplayName(satir.product),
    kategori: satir.product.category?.name,
  }));
}

type InitData = {
  branches: Branch[];
  safes: Safe[];
  personnels: Personnel[];
  nextInvoiceNo: string;
};

type PaymentMethod = 'Nakit' | 'EFT/Havale' | 'Kart' | 'Cari';
type PaymentType = 'Peşin' | 'Vadeli';
type DeliveryType = 'Mağazadan Teslim' | 'Kargo';

/** Genel perakende müşteri (kod 120) → Kapalı fatura (Nakit); diğerleri → Açık (Cari) */
function defaultPaymentMethodForCustomer(customer: Pick<Customer, 'code'>): PaymentMethod {
  return String(customer.code).trim() === '120' ? 'Nakit' : 'Cari';
}

type SalesCreateProps = {
  f2Trigger?: number;
  editInvoiceId?: number | null;
  onNotify?: (type: 'success' | 'error', message: string) => void;
  onDataChange?: () => void;
  onCancelEdit?: () => void;
  onSaved?: () => void;
  /** Listeden "Yazdır": fiş yüklenince yazdır, bitince onCancelEdit ile dön */
  autoPrint?: boolean;
};

function calcLineTotalUsd(
  item: Pick<CartItem, 'quantity' | 'unitPriceUsd' | 'discountPercent'>
) {
  const base = item.quantity * item.unitPriceUsd;
  return Math.round(base * (1 - item.discountPercent / 100) * 100) / 100;
}

function unitNetUsd(item: Pick<CartItem, 'unitPriceUsd' | 'discountPercent'>) {
  return roundPrice(item.unitPriceUsd * (1 - item.discountPercent / 100));
}

function isSaleBelowCost(item: Pick<CartItem, 'unitPriceUsd' | 'discountPercent' | 'costUsd'>) {
  if (item.costUsd <= 0) return false;
  return unitNetUsd(item) < item.costUsd;
}

const EXCHANGE_RATE = 1;

/** Sepet ızgarasında sol→sağ hücre sırası (klavyeyle dolaşma) */
const CART_GRID_FIELDS = ['discountPercent', 'quantity', 'unitPriceUsd'] as const;

function productCostUsd(product: Product) {
  if (product.costUsd != null && product.costUsd > 0) {
    return roundPrice(product.costUsd);
  }
  if (product.costPrice > 0) {
    return roundPrice(product.costPrice);
  }
  /*
   * Maliyet bilinmiyor: 0 doner, "maliyet alti" uyarisi da calismaz.
   * Eskiden satis fiyatina dusuyordu; maliyet okuma yetkisi olmayan
   * rolde (sunucu maliyet alanlarini siler) indirimli her satir
   * kirmizi "maliyet alti" gorunuyordu.
   */
  return 0;
}

export default function SalesCreate({
  f2Trigger = 0,
  editInvoiceId = null,
  onNotify,
  onDataChange,
  onCancelEdit,
  onSaved,
  autoPrint = false,
}: SalesCreateProps) {
  /**
   * MUKERRER FIS KORUMASI (11 Eylul 2026).
   *
   * Eskiden "Kaydet"e ikinci kez basmak IKINCI BIR FATURA aciyordu; ayni
   * satis iki kez kaydediliyor, stok iki kez dusuyordu. Artik ilk kayittan
   * sonra olusan faturanin id'si burada tutulur ve sonraki her kayit AYNI
   * faturayi gunceller. Yeni bir fis icin "Yeni Fis" dugmesine basilir.
   *
   * `editInvoiceId` listeden duzenlemeye gelindiginde dolu gelir;
   * `savedInvoiceId` bu ekranda kaydedilince dolar. Ikisi ayni ise de
   * davranis aynidir.
   */
  const [savedInvoiceId, setSavedInvoiceId] = useState<number | null>(null);
  const activeInvoiceId = editInvoiceId ?? savedInvoiceId;
  const isEditMode = activeInvoiceId != null && activeInvoiceId > 0;

  const onCancelEditRef = useRef(onCancelEdit);
  onCancelEditRef.current = onCancelEdit;
  const [initData, setInitData] = useState<InitData>({
    branches: [],
    safes: [],
    personnels: [],
    nextInvoiceNo: '',
  });
  const [cart, setCart] = useState<CartItem[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);

  const [customerSearch, setCustomerSearch] = useState('');
  const [customerResults, setCustomerResults] = useState<Customer[]>([]);
  const [selectedBranch, setSelectedBranch] = useState<number | ''>('');
  const [selectedSafe, setSelectedSafe] = useState<number | ''>('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('Nakit');
  /*
   * Kaydetmeden once odeme yontemi onayi (musteri istegi, 16 Eylul 2026).
   * handleSubmit dogrulamalari gecince once pencereyi acar; "Evet" ayni
   * fonksiyonu onayli=true ile yeniden cagirir, kayit o zaman yapilir.
   */
  const [odemeOnayi, setOdemeOnayi] = useState<{ yontem: string; aciklama: string } | null>(null);
  const [paymentType, setPaymentType] = useState<PaymentType>('Peşin');
  const [deliveryType, setDeliveryType] = useState<DeliveryType>('Mağazadan Teslim');
  const [invoiceDate, setInvoiceDate] = useState(() =>
    new Date().toISOString().split('T')[0]
  );
  const [dueDate, setDueDate] = useState('');
  const [orderNotes, setOrderNotes] = useState('');
  const [isPreOrder, setIsPreOrder] = useState(false);
  const [shouldPrint, setShouldPrint] = useState(false);
  /*
   * Fisin kesildigi an (v1.25.0, Orhan 11 Aralik): fiste "Sipariş" ve
   * "Basım" zamani ayri yazilir. On sipariste bu, siparisin ALINDIGI an;
   * tamamlaninca da degismez. Kaydedilmemis fiste bos (yazdirma ani kullanilir).
   */
  const [siparisAni, setSiparisAni] = useState<string | null>(null);
  /** Fis duzenleme ekranindan son kaydedildigi an (v1.25.2); fiste basilir */
  const [duzenlemeAni, setDuzenlemeAni] = useState<string | null>(null);
  /*
   * Sekme basligi secilen musterinin adini gosterir: "SF · ERSA TELEKOM".
   * Ayni anda bircok sekme acik calisildigi icin hangisinin hangi
   * musteriye ait oldugu sekmeden okunabilsin (musteri istegi, 6 Kasim 2026).
   * Musteri secilmeden once ve secim temizlenince firma adina doner.
   * On sipariste "OS" (isPreOrder'dan sonra cagrilir).
   */
  useDocumentTitle(
    getDocumentTitleLabel('sales', {
      editInvoiceId: editInvoiceId ?? undefined,
      preOrderOnly: isPreOrder,
    }),
    selectedCustomer?.name
  );
  const [printParty, setPrintParty] = useState<ReceiptParty | null>(null);
  /**
   * Fişteki TL karşılığının kuru. Kaydedilmiş faturada kur KAYITTA durur
   * (backend `Invoice.tryRate`), böylece fiş aylar sonra yeniden
   * yazdırıldığında da kesildiği günün rakamını gösterir. Henüz
   * kaydedilmemiş fişte kayıt yoktur; o an anlık TCMB kuru kullanılır.
   */
  const [printTryRate, setPrintTryRate] = useState<number | null>(null);
  const [processedBy, setProcessedBy] = useState('');
  /**
   * Fiyat kademesi. Varsayilan TOPTAN (Satis 1) — is modeli toptanci
   * oldugu icin musterilerin cogunlugu bayidir. Perakende fiyat (Satis 2)
   * bilerek secilir. Musterinin daha once aldigi fiyat varsa o her zaman
   * onceliklidir; kademe yalnizca ilk kez satilan urunlerde devreye girer.
   */
  const [priceTier, setPriceTier] = useState<SalesPriceTier>('toptan');
  const [f2Modal, setF2Modal] = useState(false);
  const [historyProduct, setHistoryProduct] = useState<{
    id: number;
    sku: string;
    name: string;
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [editLoading, setEditLoading] = useState(false);
  const [fulfilling, setFulfilling] = useState(false);
  const [displayInvoiceNo, setDisplayInvoiceNo] = useState('');
  const [removedItemIds, setRemovedItemIds] = useState<number[]>([]);
  /**
   * Fişteki "Önceki bakiye" — kayıtlı fişte SUNUCUDAN gelir (fisBakiyesi).
   * Böylece fişin içinden, anasayfadan ya da kayıt anında basılan çıktı
   * aynıdır. Kaydedilmemiş fişte null; müşterinin o anki bakiyesi kullanılır.
   */
  const [oncekiBakiye, setOncekiBakiye] = useState<number | null>(null);
  /**
   * Kayıttan sonra sayfada kalınır; bu yeşil şerit "kaydedildi mi?"
   * sorusunu ekranın üstünde açıkça yanıtlar. Fişte bir şey değiştiği
   * anda kaybolur ki eski kayda ait onay taze görünmesin.
   */
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  /**
   * Stokta bulunmayan bir ürün sepete eklendiğinde gösterilen muadil önerisi.
   * `rowId` sepetteki hangi satırın değiştirileceğini tutar.
   */
  const [alternatives, setAlternatives] = useState<{
    rowId: string;
    sourceName: string;
    items: AlternativeProduct[];
  } | null>(null);
  const showCosts = useHoldKeyReveal('F8');

  /** PDF adı: "<Müşteri> - Satış - <fiş no>" (lib/printMode) */
  const pdfDosyaAdi = musteriDosyaAdi(
    (printParty ?? selectedCustomer)?.name,
    isPreOrder ? 'Ön Sipariş' : 'Satış',
    displayInvoiceNo
  );

  const handlePrint = useCallback(() => {
    printDocument(pdfDosyaAdi);
  }, [pdfDosyaAdi]);

  useAutoPrint(autoPrint && isEditMode, !editLoading && cart.length > 0, onCancelEdit, pdfDosyaAdi);

  const customerSearchRef = useRef<HTMLInputElement>(null);
  const lastAddedRowId = useRef<string | null>(null);

  const getCartRowIds = useCallback(() => cart.map((item) => item.rowId), [cart]);
  const { setRef: setCartInputRef, focusField: focusCartField, onKeyDown: onCartFieldKeyDown } =
    useCartGridKeyboardNav(getCartRowIds, CART_GRID_FIELDS);

  const f2 = useF2ProductSearch({
    open: f2Modal,
    f2Trigger,
    context: 'sales',
    partyId: selectedCustomer?.id ?? null,
    exchangeRate: EXCHANGE_RATE,
  });

  const storeBranch = useMemo(
    () =>
      initData.branches.find((b) => b.type === 'STORE') ??
      initData.branches.find((b) => !b.name.includes('DEPO')) ??
      initData.branches[0] ??
      null,
    [initData.branches]
  );

  const branchSafes = useMemo(
    () =>
      initData.safes.filter(
        (safe) => selectedBranch !== '' && safe.branchId === selectedBranch
      ),
    [initData.safes, selectedBranch]
  );

  const totalQuantity = useMemo(
    () => cart.reduce((sum, item) => sum + item.quantity, 0),
    [cart]
  );

  const totalUsd = useMemo(
    () =>
      Math.round(cart.reduce((sum, item) => sum + calcLineTotalUsd(item), 0) * 100) / 100,
    [cart]
  );

  /**
   * Fişte önceki/güncel bakiye — müşteri seçiliyse HER ZAMAN gösterilir.
   * Önceden peşin satışta ve bakiye sıfırken satırlar tamamen gizleniyordu;
   * fişten fişe farklı bilgi çıkıyordu.
   */
  const receiptBalance = useMemo(() => {
    if (!selectedCustomer) return null;
    // Ön sipariş cariye kayıt düşmez — bakiye değişmemiş gösterilir
    const affectsBalance = paymentMethod === 'Cari' && !isPreOrder;

    const before = oncekiBakiye ?? selectedCustomer.balance;
    const after = affectsBalance ? roundPrice(before + totalUsd) : before;
    return { before, after };
  }, [selectedCustomer, paymentMethod, isPreOrder, oncekiBakiye, totalUsd]);

  /**
   * Fiş/PDF çıktısı HER ZAMAN fiş sırasında (kategori → doğal ad,
   * lib/fisSirasi.ts). Ekrandaki sepet yeni fiş yazılırken ekleme
   * sırasında kalır; kayıttan sonra o da fiş sırasına dizilir.
   */
  const receiptCart = useMemo(() => sepetiFisSirasinaDiz(cart), [cart]);

  const { rates } = useExchangeRates();
  /**
   * Fişe basılacak kur: kaydedilmiş faturanınki öncelikli, yoksa anlık kur.
   * İkisi de yoksa null döner ve fişe TL satırı hiç basılmaz.
   */
  // Kayitli fiste yalnizca KAYITTAKI kur basilir; kur yoksa TL satiri cikmaz.
  // Sunucudan kur gelmeden (varsayilan 46,39) fise yazilmaz.
  const receiptTryRate =
    printTryRate ??
    (!isEditMode && rates.source !== 'varsayılan' && rates.usd > 0 ? rates.usd : null);

  const receiptParty = printParty ?? selectedCustomer;
  const receiptPartyLines = useMemo(
    () => buildReceiptPartyLines(receiptParty),
    [receiptParty]
  );

  const notify = useCallback(
    (type: 'success' | 'error', message: string) => {
      onNotify?.(type, message);
    },
    [onNotify]
  );

  const { trashInvoice, trashing } = useTrashInvoice(() => {
    onDataChange?.();
    onCancelEdit?.();
  });

  const handleTrashInvoice = useCallback(async () => {
    if (!activeInvoiceId || !displayInvoiceNo) return;
    const ok = await trashInvoice(activeInvoiceId, displayInvoiceNo);
    if (ok) notify('success', 'Fiş silinen işlemlere taşındı.');
  }, [activeInvoiceId, displayInvoiceNo, trashInvoice, notify]);

  const loadInitData = useCallback(async () => {
    try {
      const response = await axios.get<{ success: boolean; data: InitData }>(
        `${API_BASE}/api/sales/init`
      );
      if (response.data.success) {
        const data = response.data.data;
        const branches = ensureArray(data.branches);
        const safes = ensureArray(data.safes);
        const personnels = ensureArray(data.personnels);

        setInitData({
          branches,
          safes,
          personnels,
          nextInvoiceNo: data.nextInvoiceNo ?? '',
        });

        const branch =
          branches.find((b) => b.type === 'STORE') ??
          branches.find((b) => !b.name.includes('DEPO')) ??
          branches[0];

        if (!isEditMode) {
          if (branch) {
            setSelectedBranch(branch.id);
            const branchSafe = safes.find((s) => s.branchId === branch.id);
            if (branchSafe) setSelectedSafe(branchSafe.id);
          }
        }
      }
    } catch {
      notify('error', 'Başlangıç verileri yüklenemedi. Backend çalışıyor mu?');
    }
  }, [notify, isEditMode]);

  /**
   * YENI FIS — ekrani bosaltip yeni bir faturaya gecer.
   *
   * Kayittan sonra ekran ayni faturayi duzenlemeye devam ettigi icin
   * (mukerrer fis korumasi) yeni satisa gecmek ARTIK ACIK BIR EYLEMDIR.
   * Musteri secimi bilerek korunur: ayni musteriye arka arkaya fis kesmek
   * en sik durum. Baska musteriye gecis zaten arama kutusundan yapilir.
   */
  const yeniFis = useCallback(() => {
    setSavedInvoiceId(null);
    setCart([]);
    setRemovedItemIds([]);
    setDisplayInvoiceNo('');
    setSiparisAni(null);
    setDuzenlemeAni(null);
    setSavedNotice('');
    setPrintParty(null);
    setOncekiBakiye(null);
    setPrintTryRate(null);
    setOrderNotes('');
    setIsPreOrder(false);
    setDueDate('');
    void loadInitData();
  }, [loadInitData]);


  useEffect(() => {
    loadInitData();
  }, [loadInitData]);

  useEffect(() => {
    if (selectedBranch === '') return;
    const safeInBranch = initData.safes.find((s) => s.branchId === selectedBranch);
    if (safeInBranch) {
      setSelectedSafe(safeInBranch.id);
    }
  }, [selectedBranch, initData.safes]);

  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  useEffect(() => {
    // Yalnizca listeden duzenlemeye gelindiginde calisir. Bu ekranda
    // kaydedilen fatura icin yeniden yukleme YAPILMAZ: kalem id'leri
    // kayit yanitindan eslenir (asagida), sepet ve fis yerinde kalir.
    if (!editInvoiceId || editInvoiceId <= 0) return;

    let cancelled = false;
    const loadInvoice = async () => {
      setEditLoading(true);
      try {
        const invRes = await axios.get<{
          success: boolean;
          data: {
            id: number;
            invoiceNo: string;
            type: string;
            isPreOrder: boolean;
            paymentMethod: string;
            paymentType: string | null;
            processedBy: string | null;
            orderNotes: string | null;
            deliveryType: string;
            dueDate: string | null;
            exchangeRate: number;
            /** Fişteki TL karşılığı için — eski faturalarda boş olabilir */
            tryRate: number | null;
            createdAt: string;
            lastEditedAt?: string | null;
            balanceBefore?: number;
            customer: { id: number; code: string; name: string; balance?: number };
            branch: { id: number };
            safe?: { id: number } | null;
            items: Array<{
              id: number;
              quantity: number;
              unitPrice: number;
              discountPercent: number;
              /** Satis aninda dondurulan birim maliyet; eski kayitta bos */
              unitCost?: number | null;
              returnedQty?: number;
              product: Product;
            }>;
          };
        }>(`${API_BASE}/api/sales/invoices/${editInvoiceId}`);

        if (!invRes.data.success || cancelled) return;
        const data = invRes.data.data;

        if (data.type !== 'SATIS') {
          notifyRef.current('error', 'Yalnızca satış faturaları düzenlenebilir.');
          onCancelEditRef.current?.();
          return;
        }

        let customer: Customer;
        try {
          const custRes = await axios.get<{ success: boolean; data: Customer }>(
            `${API_BASE}/api/customers/${data.customer.id}`
          );
          customer = custRes.data.success
            ? custRes.data.data
            : ({ ...data.customer, creditLimit: 0, balance: data.customer.balance ?? 0 } as Customer);
        } catch {
          customer = {
            ...data.customer,
            creditLimit: 0,
            balance: data.customer.balance ?? 0,
          } as Customer;
        }

        const rate = data.exchangeRate > 0 ? data.exchangeRate : 1;
        setDisplayInvoiceNo(data.invoiceNo);
        setSelectedCustomer(customer);
        setCustomerSearch(`${customer.code} — ${customer.name}`);
        setSelectedBranch(data.branch.id);
        if (data.safe?.id) setSelectedSafe(data.safe.id);

        const pm = data.paymentMethod as PaymentMethod;
        if (['Nakit', 'EFT/Havale', 'Kart', 'Cari'].includes(pm)) {
          setPaymentMethod(pm);
        }
        if (data.paymentType === 'Peşin' || data.paymentType === 'Vadeli') {
          setPaymentType(data.paymentType);
        }
        setPrintTryRate(typeof data.tryRate === 'number' ? data.tryRate : null);
        setOncekiBakiye(typeof data.balanceBefore === 'number' ? data.balanceBefore : null);
        setProcessedBy(data.processedBy ?? '');
        setOrderNotes(data.orderNotes ?? '');
        const dt = data.deliveryType as DeliveryType;
        if (dt === 'Mağazadan Teslim' || dt === 'Kargo') {
          setDeliveryType(dt);
        }
        setDueDate(data.dueDate ? data.dueDate.slice(0, 10) : '');
        setInvoiceDate(data.createdAt.slice(0, 10));
        setSiparisAni(data.createdAt);
        setDuzenlemeAni(typeof data.lastEditedAt === 'string' ? data.lastEditedAt : null);
        setIsPreOrder(Boolean(data.isPreOrder));
        setRemovedItemIds([]);
        // Kayitli fis fis sirasinda acilir (kategori -> dogal ad)
        setCart(
          sepetiFisSirasinaDiz(
          data.items.map((line) => ({
            rowId: `inv-${line.id}`,
            sourceInvoiceItemId: line.id,
            returnedQty: line.returnedQty ?? 0,
            product: line.product,
            quantity: toIntegerQty(line.quantity, 1),
            unitPriceUsd: roundPrice(line.unitPrice / rate),
            discountPercent: line.discountPercent ?? 0,
            /*
             * Kayitli fiste maliyet = satis aninda dondurulan katman
             * maliyeti (unitCost). Kart maliyeti sonradan degisse de fisin
             * maliyeti oynamaz; kar raporu da bunu kullanir. Eski kayitta
             * bos olabilir, o zaman kart maliyeti.
             */
            costUsd:
              line.unitCost != null && line.unitCost > 0
                ? roundPrice(line.unitCost)
                : productCostUsd(line.product),
          }))
          )
        );
      } catch {
        if (!cancelled) {
          notifyRef.current('error', 'Fatura yüklenemedi.');
          onCancelEditRef.current?.();
        }
      } finally {
        if (!cancelled) setEditLoading(false);
      }
    };

    loadInvoice();
    return () => {
      cancelled = true;
    };
  }, [editInvoiceId]);

  useEffect(() => {
    if (lastAddedRowId.current) {
      focusCartField(lastAddedRowId.current, 'quantity');
      lastAddedRowId.current = null;
    }
  }, [cart, focusCartField]);

  const openF2Modal = useCallback(() => {
    setF2Modal(true);
  }, []);

  const closeF2Modal = useCallback(() => {
    setF2Modal(false);
  }, []);

  useEffect(() => {
    if (f2Trigger > 0) {
      setF2Modal(true);
    }
  }, [f2Trigger]);

  const resolveProductUsd = useCallback(
    (product: F2Product | Product) => {
      const unitPriceUsd = resolveSalesUnitPriceUsd(
        product as F2Product,
        Boolean(selectedCustomer),
        priceTier
      );
      const costUsd = productCostUsd(product);
      return { unitPriceUsd, costUsd };
    },
    [selectedCustomer, priceTier]
  );

  /**
   * Muadilleri getirir. Sessiz basarisizlik bilincli: muadil onerisi bir
   * kolaylik, satisi engellememelidir.
   */
  const loadAlternatives = useCallback(
    async (productId: number, sourceName: string, rowId: string) => {
      try {
        const response = await axios.get(
          `${API_BASE}/api/products/${productId}/alternatives`
        );
        const items = ensureArray<AlternativeProduct>(response.data?.data);
        if (items.length > 0) {
          setAlternatives({ rowId, sourceName, items });
        } else {
          setAlternatives(null);
        }
      } catch {
        setAlternatives(null);
      }
    },
    []
  );

  /** Sepetteki satırı muadille değiştirir — adet korunur, fiyat yenilenir */
  const replaceWithAlternative = useCallback(
    (rowId: string, alternative: AlternativeProduct) => {
      const asF2 = alternative as unknown as F2Product;
      const unitPriceUsd = resolveSalesUnitPriceUsd(
        asF2,
        Boolean(selectedCustomer),
        priceTier
      );
      setSavedNotice(null);
      setCart((prev) =>
        prev.map((item) =>
          item.rowId === rowId
            ? {
                ...item,
                product: {
                  id: alternative.id,
                  sku: alternative.sku,
                  barcode: null,
                  name: alternative.name,
                  brand: alternative.brand ?? null,
                  model: alternative.model ?? null,
                  costPrice: alternative.costPrice,
                  costUsd: alternative.costUsd,
                  priceTl: alternative.priceTl,
                  priceUsd: alternative.priceUsd,
                },
                unitPriceUsd,
                costUsd: productCostUsd({
                  id: alternative.id,
                  sku: alternative.sku,
                  barcode: null,
                  name: alternative.name,
                  costPrice: alternative.costPrice,
                  costUsd: alternative.costUsd,
                  priceTl: alternative.priceTl,
                  priceUsd: alternative.priceUsd,
                }),
              }
            : item
        )
      );
      setAlternatives(null);
    },
    [selectedCustomer, priceTier]
  );

  const addProductToCart = useCallback(
    (product: F2Product | Product) => {
      recordF2ProductSelection('sales', product.id, selectedCustomer?.id ?? null);
      const { unitPriceUsd, costUsd } = resolveProductUsd(product);
      setSavedNotice(null);

      /*
       * Ürün sepette zaten varsa yeni satır AÇILMAZ, o satırın adedi bir
       * artar ve adet kutusu seçili gelir (müşteri isteği, 15 Eylül 2026:
       * aynı ürün ikinci kez seçilince ayrı kaleme düşüyordu). Alış
       * ekranıyla aynı davranış. Fiyat/iskonto satırda ne ise o kalır.
       */
      const existingRow = cart.find((item) => item.product.id === product.id);
      if (existingRow) {
        lastAddedRowId.current = existingRow.rowId;
        setCart((prev) =>
          prev.map((item) =>
            item.rowId === existingRow.rowId
              ? { ...item, quantity: item.quantity + 1 }
              : item
          )
        );
        closeF2Modal();
        return;
      }

      const rowId = `row-${product.id}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      lastAddedRowId.current = rowId;

      setCart((prev) => [
        ...prev,
        {
          rowId,
          product,
          quantity: 1,
          unitPriceUsd,
          discountPercent: 0,
          costUsd,
        },
      ]);

      /*
       * Stokta yoksa muadilini sor. Ürün her hâlükârda sepete girdi —
       * bu istek akışı beklemez, cevabı gelince şerit belirir.
       */
      const stock = (product as F2Product).merkezDepoQuantity;
      if (typeof stock === 'number' && stock <= 0) {
        void loadAlternatives(product.id, productDisplayName(product), rowId);
      } else {
        setAlternatives(null);
      }

      closeF2Modal();
    },
    [cart, closeF2Modal, loadAlternatives, resolveProductUsd, selectedCustomer]
  );

  const handleModalKeyDown = useF2KeyboardNav({
    open: f2Modal,
    results: f2.results,
    focusedIndex: f2.focusedIndex,
    navigateFocus: f2.navigateFocus,
    onSelect: addProductToCart,
    onClose: closeF2Modal,
  });

  const updateCartItem = (
    rowId: string,
    field: 'quantity' | 'unitPriceUsd' | 'discountPercent',
    value: number
  ) => {
    const normalized =
      field === 'quantity'
        ? Math.max(1, toIntegerQty(value, 1))
        : roundPrice(value);
    setSavedNotice(null);
    setCart((prev) =>
      prev.map((item) =>
        item.rowId === rowId ? { ...item, [field]: normalized } : item
      )
    );
  };

  const removeCartItem = (rowId: string) => {
    const row = cart.find((item) => item.rowId === rowId);
    if (row?.sourceInvoiceItemId && (row.returnedQty ?? 0) > 0) {
      notify(
        'error',
        `Bu satırda ${row.returnedQty} adet iade kaydı var; satır silinemez.`
      );
      return;
    }
    if (row?.sourceInvoiceItemId) {
      setRemovedItemIds((prev) =>
        prev.includes(row.sourceInvoiceItemId!)
          ? prev
          : [...prev, row.sourceInvoiceItemId!]
      );
    }
    setSavedNotice(null);
    setAlternatives((prev) => (prev?.rowId === rowId ? null : prev));
    setCart((prev) => prev.filter((item) => item.rowId !== rowId));
  };

  const handleFulfill = async () => {
    if (!activeInvoiceId || !isPreOrder) return;
    setFulfilling(true);
    try {
      await axios.post(`${API_BASE}/api/sales/invoices/${activeInvoiceId}/fulfill`);
      notify('success', 'Ön sipariş tamamlandı, stok düşüldü.');
      setIsPreOrder(false);
      onDataChange?.();
      onSaved?.();
    } catch (error) {
      const message =
        axios.isAxiosError(error) && error.response?.data?.message
          ? String(error.response.data.message)
          : 'Ön sipariş tamamlanamadı.';
      notify('error', message);
    } finally {
      setFulfilling(false);
    }
  };

  const selectCustomer = (customer: Customer) => {
    setSavedNotice(null);
    setSelectedCustomer(customer);
    setCustomerSearch(`${customer.code} — ${customer.name}`);
    setOncekiBakiye(null);
    setPaymentMethod(defaultPaymentMethodForCustomer(customer));
  };

  /**
   * Sunucudan donen kalemleri sepet satirlarina baglar (POST ve PUT
   * sonrasi). Bagli satir PUT'a `id` ile gider ve guncellenir; bagsiz
   * satir `productId` ile gider ve YENI kalem acar — o yuzden her
   * yanittan sonra cagrilmali.
   */
  const kalemleriSepeteBagla = (kalemler: unknown) => {
    if (!Array.isArray(kalemler) || kalemler.length === 0) return;
    const liste = kalemler as Array<{ id: number; productId: number }>;
    // Kayit sonrasi sepet de fis sirasina gecer (musteri istegi, 17 Eylul)
    setCart((onceki) =>
      sepetiFisSirasinaDiz(
        kalemIdleriniEsle(
          onceki,
          liste,
          (satir) => satir.sourceInvoiceItemId,
          (satir) => satir.product.id,
          (satir, id) => ({ ...satir, sourceInvoiceItemId: id })
        )
      )
    );
  };

  const handleSubmit = async (onayli = false) => {
    let customer = selectedCustomer;
    let method = paymentMethod;
    if (!customer) {
      customer = pickCustomerFromSearch(customerSearch, customerResults);
      if (customer) {
        selectCustomer(customer);
        method = defaultPaymentMethodForCustomer(customer);
      }
    }

    if (!customer) {
      notify('error', 'Lütfen listeden müşteri seçin (koda tıklayın veya Enter).');
      return;
    }

    if (!storeBranch && selectedBranch === '') {
      notify('error', 'Geçerli bir şube bulunamadı.');
      return;
    }

    const branchId = selectedBranch !== '' ? Number(selectedBranch) : storeBranch!.id;

    if (method !== 'Cari' && selectedSafe === '') {
      notify('error', 'Ödeme için kasa/banka seçin.');
      return;
    }

    if (cart.length === 0) {
      notify('error', 'Sepete en az bir ürün ekleyin.');
      return;
    }

    const safeId =
      method === 'Cari'
        ? (branchSafes[0]?.id ?? Number(selectedSafe))
        : Number(selectedSafe);

    if (!safeId) {
      notify('error', 'Geçerli bir kasa bulunamadı.');
      return;
    }

    if (!onayli) {
      const etiket =
        method === 'Cari'
          ? { yontem: isPreOrder ? 'ÖN SİPARİŞ · CARİ' : 'CARİ', aciklama: isPreOrder ? 'Teslimde müşteri borçlanır; şimdi stok, kasa ve cari değişmez' : 'Müşteri borçlanır, kasaya para girmez' }
          : method === 'Nakit'
            ? { yontem: 'NAKİT', aciklama: 'Tutar kasaya girer' }
            : method === 'Kart'
              ? { yontem: 'KART', aciklama: 'Tutar kasaya (POS) girer' }
              : { yontem: 'EFT / HAVALE', aciklama: 'Tutar banka kasasına girer' };
      setOdemeOnayi(etiket);
      return;
    }

    setSubmitting(true);
    try {
      if (isEditMode && activeInvoiceId) {
        if (cart.length === 0) {
          notify('error', 'Sepette en az bir ürün olmalı.');
          return;
        }

        const guncelleme = await axios.put(`${API_BASE}/api/sales/invoices/${activeInvoiceId}`, {
          customerId: customer.id,
          paymentMethod: method,
          paymentType,
          // processedBy BILEREK gonderilmiyor: backend alan gelmediginde
          // mevcut degeri koruyor. Boylece satisi yapan kisi duzenleme
          // sirasinda degismez.
          orderNotes: orderNotes || undefined,
          deliveryType,
          dueDate: dueDate || null,
          invoiceDate,
          exchangeRate: EXCHANGE_RATE,
          isPreOrder,
          ...(removedItemIds.length > 0 ? { removeItemIds: removedItemIds } : {}),
          items: cart.map((item) => {
            const payload = {
              quantity: toIntegerQty(item.quantity, 1),
              unitPrice: roundPrice(item.unitPriceUsd),
              discountPercent: item.discountPercent,
            };
            if (item.sourceInvoiceItemId) {
              return { id: item.sourceInvoiceItemId, ...payload };
            }
            return { productId: item.product.id, ...payload };
          }),
        });

        /*
         * Duzenlemede eklenen satirlar PUT'a productId ile gitti; sunucu
         * onlara id verdi. Bu id ekrana yazilmazsa bir sonraki Kaydet ayni
         * satiri yine "yeni kalem" diye gonderir ve fis ikiye katlanir
         * (17 Eylul 2026 iade olayi).
         */
        kalemleriSepeteBagla(guncelleme.data?.data?.items);
        if (typeof guncelleme.data?.data?.createdAt === 'string') {
          setSiparisAni(guncelleme.data.data.createdAt);
        }
        setDuzenlemeAni(
          typeof guncelleme.data?.data?.lastEditedAt === 'string'
            ? guncelleme.data.data.lastEditedAt
            : new Date().toISOString()
        );
        setOncekiBakiye(typeof guncelleme.data?.data?.balanceBefore === 'number' ? guncelleme.data?.data?.balanceBefore : null);
        setSavedNotice(`Fatura güncellendi · ${displayInvoiceNo}`);
        notify('success', `Fatura güncellendi: ${displayInvoiceNo}`);
        setRemovedItemIds([]);
        // Bakiye kutusu sunucudaki gercek degerle tazelensin
        void fetchCustomerBalance(customer.id).then((b) => {
          if (b != null) setSelectedCustomer((prev) => (prev ? { ...prev, balance: b } : prev));
        });
        onDataChange?.();
        // Listeden duzenlemeye gelindiyse listeye don. Bu ekranda kesilmis
        // fisi guncelliyorsak EKRANDA KALINIR; kullanici yine duzeltebilir.
        const duzenlemeBitti = () => {
          if (editInvoiceId) onSaved?.();
        };
        /*
         * On sipariste "Kayittan sonra fis yazdir" kutusu (musteri istegi,
         * 18 Kasim 2026). Yazdirma listeye donmeden ONCE yapilir; donunce
         * fis ekrandan kalkar. window.print diyalog kapanana kadar bekler.
         */
        if (shouldPrint) {
          setShouldPrint(false);
          window.setTimeout(() => {
            printDocument(pdfDosyaAdi);
            duzenlemeBitti();
          }, 150);
        } else {
          duzenlemeBitti();
        }
        return;
      }

      const response = await axios.post(`${API_BASE}/api/sales/store`, {
        customerId: customer.id,
        branchId,
        safeId,
        paymentMethod: method,
        paymentType,
        exchangeRate: EXCHANGE_RATE,
        deliveryType,
        dueDate: dueDate || undefined,
        invoiceDate,
        isPreOrder,
        processedBy: processedBy || undefined,
        orderNotes: orderNotes || undefined,
        items: cart.map((item) => ({
          productId: item.product.id,
          quantity: toIntegerQty(item.quantity, 1),
          unitPrice: roundPrice(item.unitPriceUsd),
          discountPercent: item.discountPercent,
        })),
      });

      if (response.data.success) {
        const savedCustomer = response.data.data?.customer;
        const balanceBefore =
          typeof response.data.data?.balanceBefore === 'number'
            ? response.data.data.balanceBefore
            : customer.balance;
        // Ön sipariş cariye dokunmaz; bakiye değişmez
        const affectsBalance = method === 'Cari' && !isPreOrder;
        const balanceAfter =
          typeof response.data.data?.balanceAfter === 'number'
            ? response.data.data.balanceAfter
            : affectsBalance
              ? roundPrice(balanceBefore + totalUsd)
              : balanceBefore;

        setOncekiBakiye(balanceBefore);

        if (savedCustomer?.balance != null) {
          setSelectedCustomer({ ...customer, balance: savedCustomer.balance });
        } else if (affectsBalance) {
          setSelectedCustomer({ ...customer, balance: balanceAfter });
        }
        void fetchCustomerBalance(customer.id).then((b) => {
          if (b != null) setSelectedCustomer((prev) => (prev ? { ...prev, balance: b } : prev));
        });

        notify(
          'success',
          `${isPreOrder ? 'Ön sipariş' : 'Satış'} kaydedildi! Fatura: ${response.data.data?.invoiceNo ?? ''}${
            savedCustomer ? ` · ${savedCustomer.name}` : ''
          }${response.data.data?.totalAmountTl != null ? ` · ${formatUsd(totalUsd)}` : ''}`
        );

        const savedInvoiceNo =
          typeof response.data.data?.invoiceNo === 'string'
            ? response.data.data.invoiceNo
            : '';
        if (savedInvoiceNo) {
          setDisplayInvoiceNo(savedInvoiceNo);
        }
        setSiparisAni(
          typeof response.data.data?.createdAt === 'string'
            ? response.data.data.createdAt
            : new Date().toISOString()
        );
        setSavedNotice(
          `${isPreOrder ? 'Ön sipariş' : 'Fatura'} kaydedildi${
            savedInvoiceNo ? ` · ${savedInvoiceNo}` : ''
          } · ${formatUsd(totalUsd)}`
        );

        /*
         * MUKERRER FIS KORUMASI — bundan sonra "Kaydet" ayni faturayi
         * gunceller, yenisini acmaz.
         *
         * Kalem id'leri kayit yanitindan eslenir: PUT'a giderken satirin
         * `sourceInvoiceItemId` degeri varsa backend onu MEVCUT kalem
         * sayar, yoksa YENI kalem ekler. Eslenmezse ikinci kayitta kalemler
         * ikiye katlanirdi.
         *
         * Eslesme urun bazinda havuzdan yapilir; ayni urunden birden fazla
         * satir varsa sirayla dagitilir.
         */
        const olusanId = response.data.data?.id;
        if (typeof olusanId === 'number' && olusanId > 0) {
          setSavedInvoiceId(olusanId);
        }
        kalemleriSepeteBagla(response.data.data?.items);

        setPrintParty(customer);
        setPrintTryRate(
          typeof response.data.data?.tryRate === 'number'
            ? response.data.data.tryRate
            : null
        );

        let afterSaleDone = false;
        const afterSale = () => {
          if (afterSaleDone) return;
          afterSaleDone = true;
          // Müşteri ve sepet kalır — kontrol için; yalnızca yazdırma bayrakları temizlenir
          // (kur ve önceki bakiye kalır: "Fiş Yazdır" aynı çıktıyı versin)
          setShouldPrint(false);
          setPrintParty(null);
          onDataChange?.();
          void loadInitData();
        };

        if (shouldPrint) {
          window.setTimeout(() => {
            // displayInvoiceNo state'i henuz bu kapanista yok; yanittaki no kullanilir
            printDocument(
              musteriDosyaAdi(customer.name, isPreOrder ? 'Ön Sipariş' : 'Satış', savedInvoiceNo)
            );
            const onAfterPrint = () => {
              afterSale();
              window.removeEventListener('afterprint', onAfterPrint);
            };
            window.addEventListener('afterprint', onAfterPrint);
            window.setTimeout(() => {
              window.removeEventListener('afterprint', onAfterPrint);
              afterSale();
            }, 30_000);
          }, 150);
        } else {
          afterSale();
        }
      }
    } catch (error) {
      const message =
        axios.isAxiosError(error) && error.response?.data?.message
          ? String(error.response.data.message)
          : 'Satış kaydedilemedi.';
      notify('error', message);
    } finally {
      setSubmitting(false);
    }
  };

  const inputClass = 'field-input';
  const labelClass = 'field-label';

  if (editLoading) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center text-slate-500">
        Fatura yükleniyor...
      </div>
    );
  }

  return (
    <div className="space-y-4 print:space-y-0">
      <SavedBanner message={savedNotice} />
      <OdemeOnayModal
        acik={odemeOnayi !== null}
        yontem={odemeOnayi?.yontem ?? ''}
        aciklama={odemeOnayi?.aciklama}
        onHayir={() => setOdemeOnayi(null)}
        onEvet={() => {
          setOdemeOnayi(null);
          void handleSubmit(true);
        }}
      />
      {alternatives && (
        <AlternativeSuggestions
          sourceName={alternatives.sourceName}
          items={alternatives.items}
          onReplace={(item) => replaceWithAlternative(alternatives.rowId, item)}
          onDismiss={() => setAlternatives(null)}
        />
      )}
      {/* A4 / PDF — ortak çerçeve: components/ReceiptSlip.tsx */}
      <ReceiptPdf
        partyLines={receiptPartyLines}
        title={displayInvoiceNo || initData.nextInvoiceNo || 'Satış Fişi'}
        metaLines={[
          `Sip. Zamanı: ${siparisAni ? formatDate(siparisAni) : formatDate(new Date().toISOString())}`,
          duzenlemeAni ? `Düzenleme: ${formatDate(duzenlemeAni)}` : '',
          `Fiş Basım: ${formatDate(new Date().toISOString())}`,
          processedBy ? `Satış: ${processedBy}` : '',
          [paymentMethod, paymentType, deliveryType, isPreOrder ? 'Ön Sipariş' : '']
            .filter(Boolean)
            .join(' · '),
        ]}
        notes={orderNotes}
        tryRate={receiptTryRate}
      >
        <table>
          <thead>
            <tr>
              <th>Ürün</th>
              <th className="pdf-num">Adet</th>
              <th className="pdf-num">Birim</th>
              <th className="pdf-num">Toplam</th>
            </tr>
          </thead>
          <tbody>
            {receiptCart.map((item) => {
              const lineTotal = calcLineTotalUsd(item);
              const unitNet = unitNetUsd(item);
              return (
                <tr key={item.rowId}>
                  <td className="pdf-name">{productDisplayName(item.product)}</td>
                  <td className="pdf-num">{item.quantity}</td>
                  <td className="pdf-num">{formatUsd(unitNet)}</td>
                  <td className="pdf-num">{formatUsd(lineTotal)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="pdf-totals">
          <p>Toplam adet: {totalQuantity}</p>
          <PdfMoneyLine
            label="Net toplam"
            amountUsd={totalUsd}
            tryRate={receiptTryRate}
            grand
          />
          {receiptBalance && (
            <>
              <PdfMoneyLine
                label="Önceki bakiye"
                amountUsd={receiptBalance.before}
                tryRate={receiptTryRate}
              />
              <PdfMoneyLine
                label="Güncel bakiye"
                amountUsd={receiptBalance.after}
                tryRate={receiptTryRate}
                grand
              />
            </>
          )}
        </div>
      </ReceiptPdf>

      {/*
        Termal fiş (72,1mm rulo / 68mm baskı alanı).
        Çerçeve components/ReceiptSlip.tsx'te — logo, müşteri bloğu, açıklama
        ve alttaki firma adı beş fişte ortaktır. Burada yalnızca gövde var.
      */}
      <ReceiptSlip
        partyLines={receiptPartyLines}
        title={displayInvoiceNo || initData.nextInvoiceNo || 'Satış Fişi'}
        metaLines={[
          `Sip. Zamanı: ${siparisAni ? formatDate(siparisAni) : formatDate(new Date().toISOString())}`,
          duzenlemeAni ? `Düzenleme: ${formatDate(duzenlemeAni)}` : '',
          `Fiş Basım: ${formatDate(new Date().toISOString())}`,
          processedBy ? `Satış: ${processedBy}` : '',
          [paymentMethod, paymentType, deliveryType, isPreOrder ? 'Ön Sipariş' : '']
            .filter(Boolean)
            .join(' · '),
        ]}
        notes={orderNotes}
        tryRate={receiptTryRate}
      >
        <div className="receipt-slip-divider" />

        <ReceiptItemsHead />

        {receiptCart.map((item) => {
          const lineTotal = calcLineTotalUsd(item);
          const unitNet = unitNetUsd(item);
          return (
            <div key={item.rowId} className="receipt-item-row receipt-item-line">
              <span className="receipt-item-name" title={productDisplayName(item.product)}>
                {productDisplayName(item.product)}
              </span>
              <span className="receipt-item-qty">{item.quantity}</span>
              <span className="receipt-item-price">{formatUsd(unitNet)}</span>
              <span className="receipt-item-total">{formatUsd(lineTotal)}</span>
            </div>
          );
        })}

        <div className="receipt-slip-divider" />

        <ReceiptPlainRow label="Toplam adet" value={totalQuantity} />
        <ReceiptMoneyRow
          label="NET TOPLAM"
          amountUsd={totalUsd}
          tryRate={receiptTryRate}
          grand
        />

        {receiptBalance && (
          <>
            <div className="receipt-slip-divider" />
            <ReceiptMoneyRow
              label="Önceki bakiye"
              amountUsd={receiptBalance.before}
              tryRate={receiptTryRate}
            />
            <ReceiptMoneyRow
              label="Güncel bakiye"
              amountUsd={receiptBalance.after}
              tryRate={receiptTryRate}
              grand
            />
          </>
        )}
      </ReceiptSlip>

      <div className="mb-2 flex items-center gap-3 print:hidden">
        {savedInvoiceId != null && (
          <button
            type="button"
            onClick={yeniFis}
            className="rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-800 hover:bg-emerald-100"
            title="Sepeti boşalt ve yeni bir fiş aç"
          >
            + Yeni Fiş
          </button>
        )}
        {editInvoiceId != null && onCancelEdit && (
          <button
            type="button"
            onClick={onCancelEdit}
            className="rounded-lg border border-slate-200 bg-white p-2 text-slate-600 hover:bg-slate-50"
            title="Listeye dön"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
        )}
        <div className={`p-2.5 rounded-xl text-white ${isEditMode ? 'bg-violet-600' : 'bg-emerald-600'}`}>
          <ShoppingCart className="w-5 h-5" />
        </div>
        <div>
          <h1 className="page-title">
            {isEditMode
              ? isPreOrder
                ? 'Ön Sipariş Düzenle'
                : 'Satış Faturası Düzenle'
              : 'Hızlı Satış Yap'}
          </h1>
          <p className="page-subtitle">
            {savedInvoiceId != null
              ? `${displayInvoiceNo} kaydedildi · tekrar Kaydet aynı fişi günceller · yeni satış için "Yeni Fiş"`
              : isEditMode
                ? `${displayInvoiceNo} · müşteri ve kalemler dolu gelir · Kaydet ile güncelle`
                : 'Esnaf fatura tezgâhı · F2 stok ara · Fiyatlar $ (USD) · F8 maliyet'}
          </p>
        </div>
      </div>

      {/* ÜST 4 KUTU */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4 print:hidden">
        {/* Kutu 1 — Evrak */}
        <section className="bg-white rounded-xl shadow-sm border border-slate-200 p-4 space-y-3">
          <h2 className="text-sm font-bold text-indigo-700 border-b border-indigo-100 pb-2">
            Evrak Bilgileri
          </h2>
          <div>
            <label className={labelClass}>Sipariş Numarası</label>
            <input
              type="text"
              readOnly
              value={
                isEditMode
                  ? displayInvoiceNo
                  : displayInvoiceNo || initData.nextInvoiceNo || '260715...'
              }
              className={`${inputClass} bg-slate-50 font-mono font-bold text-indigo-700`}
            />
          </div>
          <div>
            <label className={labelClass}>Fatura Tarihi</label>
            <input
              type="date"
              value={invoiceDate}
              onChange={(e) => setInvoiceDate(e.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <label className={labelClass}>Vade Tarihi</label>
            <input
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              className={inputClass}
            />
          </div>
        </section>

        {/* Kutu 2 — Müşteri */}
        <section className="bg-white rounded-xl shadow-sm border border-slate-200 p-4 space-y-3 relative">
          <h2 className="text-sm font-bold text-indigo-700 border-b border-indigo-100 pb-2">
            Müşteri Bilgileri
          </h2>
          <div>
            <label className={labelClass}>Müşteri Seçimi</label>
            <div className="flex items-stretch gap-2">
              <div className="min-w-0 flex-1">
                <InlineCustomerSearchInput
                  value={customerSearch}
                  onChange={(text) => {
                    setCustomerSearch(text);
                    if (!text.trim()) setSelectedCustomer(null);
                  }}
                  onSelect={selectCustomer}
                  onResultsChange={setCustomerResults}
                  selectedCustomer={selectedCustomer}
                  inputRef={customerSearchRef}
                  inputClassName={inputClass}
                  accentClass="indigo"
                  showSelectedHint
                />
              </div>
              {selectedCustomer && (
                <button
                  type="button"
                  title="Müşteri ekstresini yeni sekmede aç"
                  onClick={() =>
                    window.open(
                      buildPageUrl('report-customer-statement', {
                        customerId: selectedCustomer.id,
                      }),
                      '_blank',
                      'noopener,noreferrer'
                    )
                  }
                  className="inline-flex shrink-0 items-center justify-center rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 text-indigo-700 hover:bg-indigo-100"
                >
                  <FileText className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className={labelClass}>Müşteri Limiti</label>
              <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-sm font-semibold text-slate-700">
                {selectedCustomer
                  ? formatMoney(selectedCustomer.creditLimit)
                  : '—'}
              </div>
            </div>
            <div>
              <label className={labelClass}>Müşteri Bakiyesi</label>
              <div
                className={`rounded-lg border px-3 py-2 text-sm font-bold ${
                  selectedCustomer && selectedCustomer.balance > 0
                    ? 'bg-red-50 border-red-200 text-red-700'
                    : selectedCustomer && selectedCustomer.balance < 0
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                      : 'bg-slate-50 border-slate-200 text-slate-700'
                }`}
              >
                {selectedCustomer ? formatMoney(selectedCustomer.balance) : '—'}
              </div>
              {/* Kayitli fiste bakiye zaten bu fisi icerir; "tahmini" satiri
                  yanlis olurdu (musteri bildirdi, 16 Eylul 2026) */}
              {selectedCustomer && paymentMethod === 'Cari' && cart.length > 0 && !isEditMode && (
                <p className="mt-1 text-xs text-indigo-600 font-medium">
                  Satış sonrası tahmini: {formatMoney(selectedCustomer.balance + totalUsd)}
                </p>
              )}
              {selectedCustomer && paymentMethod === 'Cari' && isEditMode && !isPreOrder && (
                <p className="mt-1 text-xs text-emerald-700 font-medium">
                  Bu fiş bakiyeye işlendi
                </p>
              )}
            </div>
          </div>

          {/* Fiyat kademesi — müşteri seçiliyken görünür.
              Varsayılan toptandır (Satış 1); perakende bilerek seçilir.
              Müşterinin daha önce aldığı fiyat varsa o her zaman
              önceliklidir; kademe yalnızca ilk kez satılan ürünlerde
              devreye girer. */}
          {selectedCustomer && !isEditMode && (
            <div className="print:hidden">
              <label className={labelClass}>Fiyat Kademesi</label>
              <div className="inline-flex rounded-lg border border-slate-300 bg-slate-50 p-0.5">
                {(
                  [
                    { key: 'toptan', label: 'Satış 1 · Toptan' },
                    { key: 'perakende', label: 'Satış 2 · Perakende' },
                  ] as const
                ).map((option) => (
                  <button
                    key={option.key}
                    type="button"
                    onClick={() => setPriceTier(option.key)}
                    className={`rounded-md px-3 py-1.5 text-xs font-semibold transition ${
                      priceTier === option.key
                        ? 'bg-indigo-600 text-white shadow-sm'
                        : 'text-slate-600 hover:bg-white'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              <p className="mt-1 text-[11px] text-slate-500">
                Bundan sonra eklenecek ürünlere uygulanır. Müşterinin daha önce
                aldığı ürünlerde son satış fiyatı geçerli kalır.
              </p>
            </div>
          )}
        </section>

        {/* Kutu 3 — Ödeme */}
        <section className="bg-white rounded-xl shadow-sm border border-slate-200 p-4 space-y-3">
          <h2 className="text-sm font-bold text-indigo-700 border-b border-indigo-100 pb-2">
            Ödeme Bilgileri
          </h2>
          <div>
            <label className={labelClass}>Ödeme Yöntemi</label>
            <select
              value={paymentMethod}
              onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
              className={inputClass}
            >
              <option value="EFT/Havale">EFT / Havale</option>
              <option value="Nakit">Nakit</option>
              <option value="Kart">Kredi Kartı</option>
              <option value="Cari">Cari (Veresiye)</option>
            </select>
          </div>
          <div>
            <label className={labelClass}>Ödeme Şekli</label>
            <select
              value={paymentType}
              onChange={(e) => setPaymentType(e.target.value as PaymentType)}
              className={inputClass}
            >
              <option value="Peşin">Peşin</option>
              <option value="Vadeli">Vadeli</option>
            </select>
          </div>
          <div>
            <label className={labelClass}>Banka / Kasa Seçimi</label>
            <select
              value={selectedSafe}
              onChange={(e) =>
                setSelectedSafe(e.target.value ? Number(e.target.value) : '')
              }
              disabled={paymentMethod === 'Cari'}
              className={`${inputClass} disabled:bg-slate-100 disabled:text-slate-400`}
            >
              <option value="">Seçin</option>
              {branchSafes.map((safe) => (
                <option key={safe.id} value={safe.id}>
                  {safe.name} ({formatMoney(safe.balance, safe.currency)})
                </option>
              ))}
            </select>
          </div>
        </section>

        {/* Kutu 4 — Teslimat */}
        <section className="bg-white rounded-xl shadow-sm border border-slate-200 p-4 space-y-3">
          <h2 className="text-sm font-bold text-indigo-700 border-b border-indigo-100 pb-2">
            Teslimat & Açıklama
          </h2>
          <div>
            <label className={labelClass}>Ürün Teslimi</label>
            <select
              value={deliveryType}
              onChange={(e) => setDeliveryType(e.target.value as DeliveryType)}
              className={inputClass}
            >
              <option value="Mağazadan Teslim">Mağazadan Teslim</option>
              <option value="Kargo">Kargo</option>
            </select>
          </div>
          <div>
            <label className={labelClass}>Sipariş Açıklaması</label>
            <textarea
              value={orderNotes}
              onChange={(e) => setOrderNotes(e.target.value)}
              rows={3}
              placeholder="Sipariş notu, kargo talimatı..."
              className={`${inputClass} resize-none`}
            />
          </div>
        </section>
      </div>

      {/* F2 ARAMA BUTONU */}
      <button
        type="button"
        onClick={openF2Modal}
        className="btn btn-secondary btn-block print:hidden"
      >
        <Search className="w-5 h-5" />
        Hızlı Stok Kartı Bul (F2)
      </button>

      {/* ORTA + SAĞ GRID — yazdırmada receipt-slip kullanılır */}
      <div className="grid grid-cols-1 xl:grid-cols-4 gap-4 print:hidden">
        {/* Sepet Tablosu */}
        <section className="xl:col-span-3 bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden">
          {isPreOrder && (
            <p className="border-b border-amber-200 bg-amber-50 px-5 py-2 text-center text-sm font-bold uppercase tracking-wide text-amber-800">
              Ön Sipariş — Stok Düşülmedi
            </p>
          )}
          <div className="px-5 py-3 border-b border-slate-200 flex items-center gap-2 bg-slate-50">
            <ShoppingCart className="w-5 h-5 text-indigo-600" />
            <h2 className="font-semibold text-slate-800">Akıllı Sepet</h2>
            <span className="text-sm text-slate-500">({cart.length} kalem)</span>
            <span className="text-caption text-slate-400 hidden sm:inline">
              Sepet: ←→↑↓ · Maliyet: F8 basılı tut
            </span>
          </div>
          <div className="overflow-x-auto print:overflow-visible">
            <table className="receipt-cart-table min-w-full divide-y divide-slate-200 text-xs sm:text-sm print:text-[9px] print:leading-tight">
              <thead className="bg-slate-100 print:bg-white">
                <tr>
                  <th className="px-3 py-2.5 text-left text-xs font-bold text-slate-600 uppercase print:hidden w-24">
                    Stok Kodu
                  </th>
                  <th className="receipt-col-name px-3 py-2.5 text-left text-xs font-bold text-slate-600 uppercase print:px-1.5 print:py-1 print:text-[8px] min-w-[11rem] sm:min-w-[14rem]">
                    Stok Adı
                  </th>
                  <th className="px-3 py-2.5 text-right text-xs font-bold text-slate-600 uppercase w-20 print:hidden">
                    Ind.%
                  </th>
                  <th className="px-3 py-2.5 text-right text-xs font-bold text-slate-600 uppercase w-20 print:px-1.5 print:py-1 print:text-[8px]">
                    Adet
                  </th>
                  {showCosts && (
                    <th className="px-3 py-2.5 text-right text-xs font-bold text-slate-600 uppercase w-24 print:hidden">
                      Maliyet ($)
                    </th>
                  )}
                  <th className="px-3 py-2.5 text-right text-xs font-bold text-slate-600 uppercase w-24 print:px-1.5 print:py-1 print:text-[8px]">
                    Fiyat ($)
                  </th>
                  <th className="px-3 py-2.5 text-right text-xs font-bold text-slate-600 uppercase w-28 print:px-1.5 print:py-1 print:text-[8px]">
                    Toplam
                  </th>
                  <th className="px-3 py-2.5 w-10 print:hidden" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {cart.map((item) => {
                  const lineTotal = calcLineTotalUsd(item);
                  const belowCost = isSaleBelowCost(item);
                  return (
                    <tr
                      key={item.rowId}
                      className={
                        belowCost
                          ? 'bg-red-50 ring-1 ring-inset ring-red-200 print:bg-transparent print:ring-0'
                          : 'hover:bg-slate-50/80 print:hover:bg-transparent'
                      }
                    >
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-600 sm:text-xs align-top print:hidden">
                        {item.product.sku}
                      </td>
                      <td className="receipt-col-name px-3 py-2 align-top min-w-[11rem] max-w-[32rem] print:max-w-none print:px-1.5 print:py-1">
                        <button
                          type="button"
                          onClick={() =>
                            setHistoryProduct({
                              id: item.product.id,
                              sku: item.product.sku,
                              name: productDisplayName(item.product),
                            })
                          }
                          title="Stok hareketlerini gör"
                          className="receipt-product-name print:pointer-events-none text-left text-[11px] font-medium leading-snug text-indigo-700 break-words underline-offset-2 hover:underline sm:text-xs print:text-[9px] print:leading-tight print:text-slate-900 print:no-underline"
                        >
                          {productDisplayName(item.product)}
                        </button>
                      </td>
                      <td className="px-3 py-2 text-right print:hidden">
                        <NumericInput
                          ref={setCartInputRef(item.rowId, 'discountPercent')}
                          min={0}
                          max={100}
                          value={item.discountPercent}
                          onValueChange={(value) =>
                            updateCartItem(item.rowId, 'discountPercent', value)
                          }
                          onKeyDown={(e) =>
                            onCartFieldKeyDown(e, item.rowId, 'discountPercent')
                          }
                          className="w-16 text-right rounded border-slate-300 text-sm px-1.5 py-1 border focus:border-indigo-500 focus:ring-indigo-500 print:w-auto print:min-w-0 print:p-0 print:text-[9px]"
                        />
                      </td>
                      <td className="px-3 py-2 text-right">
                        <NumericInput
                          ref={setCartInputRef(item.rowId, 'quantity')}
                          decimal={false}
                          min={1}
                          value={item.quantity}
                          onValueChange={(value) =>
                            updateCartItem(item.rowId, 'quantity', value)
                          }
                          onKeyDown={(e) => onCartFieldKeyDown(e, item.rowId, 'quantity')}
                          className="w-16 text-right rounded border-slate-300 text-sm px-1.5 py-1 border focus:border-indigo-500 focus:ring-indigo-500 print:w-auto print:min-w-0 print:p-0 print:text-[9px]"
                        />
                      </td>
                      {showCosts && (
                        <td className="px-3 py-2 text-right text-slate-500 tabular-nums print:hidden">
                          {formatUsd(item.costUsd)}
                        </td>
                      )}
                      <td className="px-3 py-2 text-right">
                        <NumericInput
                          ref={setCartInputRef(item.rowId, 'unitPriceUsd')}
                          min={0}
                          value={item.unitPriceUsd}
                          onValueChange={(value) =>
                            updateCartItem(item.rowId, 'unitPriceUsd', value)
                          }
                          onKeyDown={(e) =>
                            onCartFieldKeyDown(e, item.rowId, 'unitPriceUsd')
                          }
                          className={`w-20 text-right rounded text-sm px-1.5 py-1 border tabular-nums print:w-auto print:min-w-0 print:p-0 print:text-[9px] ${
                            belowCost
                              ? 'border-red-400 bg-red-50 text-red-800 focus:border-red-500 focus:ring-red-500'
                              : 'border-slate-300 focus:border-indigo-500 focus:ring-indigo-500'
                          }`}
                        />
                      </td>
                      <td className="px-3 py-2 text-right font-bold text-slate-900 tabular-nums">
                        {formatUsd(lineTotal)}
                      </td>
                      <td className="px-3 py-2 text-right print:hidden">
                        <button
                          type="button"
                          onClick={() => removeCartItem(item.rowId)}
                          disabled={(item.returnedQty ?? 0) > 0}
                          title={
                            (item.returnedQty ?? 0) > 0
                              ? 'İade kaydı olan satır silinemez'
                              : 'Satırı kaldır'
                          }
                          className="text-red-500 hover:text-red-700 p-1 disabled:cursor-not-allowed disabled:opacity-30"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {cart.length === 0 && (
                  <tr>
                    <td
                      colSpan={showCosts ? 8 : 7}
                      className="px-4 py-16 text-center text-slate-400"
                    >
                      Sepet boş.{' '}
                      <kbd className="px-1.5 py-0.5 bg-slate-100 rounded text-xs">F2</kbd> ile
                      ürün ekleyin.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Fintech Özet Paneli */}
        <aside className="h-fit space-y-4 rounded-xl border border-slate-200 bg-gradient-to-b from-slate-50 to-white p-4 shadow-sm sm:p-5 xl:col-span-1 xl:sticky xl:top-0 xl:max-h-[calc(100dvh-7rem)] xl:overflow-y-auto">
          <h2 className="border-b border-slate-200 pb-2 text-center font-bold text-slate-800">
            Fatura Özeti
          </h2>

          {isEditMode && displayInvoiceNo && (
            <KayitliFisRozeti fisNo={displayInvoiceNo} tarih={invoiceDate} />
          )}

          <div className="text-center">
            <p className="text-xs text-slate-500 uppercase tracking-wide">
              Toplam Ürün Adedi
            </p>
            <p className="text-2xl font-extrabold text-blue-600">
              {totalQuantity} Adet
            </p>
          </div>

          <div className="text-center">
            <p className="text-xs text-slate-500 uppercase tracking-wide">
              Net Toplam ($)
            </p>
            <p className="text-3xl font-black text-red-600 tabular-nums">
              {formatUsd(totalUsd)}
            </p>
            {/*
              TL karşılığı — müşteri isteği (15 Eylül 2026): fişte yazan
              rakam ekranda da görünsün. Fişle aynı kur (receiptTryRate);
              kur yoksa satır hiç çizilmez. Gösterim içindir, hesaba girmez.
            */}
            {tryEquivalent(totalUsd, receiptTryRate) ? (
              <p className="text-base font-semibold text-slate-600 tabular-nums">
                ≈ {tryEquivalent(totalUsd, receiptTryRate)}
                <span className="ml-1 text-xs font-normal text-slate-400">
                  ({tryRateNote(receiptTryRate)})
                </span>
              </p>
            ) : null}
          </div>

          <div className="space-y-2 border-t border-slate-200 pt-2">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={isPreOrder}
                onChange={(e) => setIsPreOrder(e.target.checked)}
                className="rounded border-slate-300 text-amber-600 focus:ring-amber-500"
              />
              <span className="text-sm font-medium text-slate-700">Ön Sipariş</span>
            </label>
            {/* On sipariste duzenlemede de kutu var; satis duzenlemesinde
                asagidaki "Fis Yazdir" dugmesi kalir. */}
            {(!isEditMode || isPreOrder) && (
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={shouldPrint}
                  onChange={(e) => setShouldPrint(e.target.checked)}
                  className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                />
                <span className="text-sm font-medium text-slate-700 flex items-center gap-1">
                  <Printer className="w-4 h-4" /> Kayıttan sonra fiş yazdır
                </span>
              </label>
            )}
          </div>

          <div className="print:hidden">
            <label className={labelClass}>İşlemi Yapan</label>
            {/* Düzenleme modunda satışı yapan kişi değiştirilemez: fatura kime
                aitse öyle kalmalı, yoksa prim ve personel ciro raporları
                geçmişe dönük bozulur. */}
            <select
              value={processedBy}
              onChange={(e) => setProcessedBy(e.target.value)}
              disabled={isEditMode}
              title={
                isEditMode
                  ? 'Satışı yapan kişi sonradan değiştirilemez.'
                  : undefined
              }
              className={`${inputClass}${isEditMode ? ' bg-slate-100 text-slate-500 cursor-not-allowed' : ''}`}
            >
              <option value="">Seçiniz</option>
              {initData.personnels.map((person) => (
                <option key={person.id} value={person.name}>
                  {person.name}
                </option>
              ))}
            </select>
            {isEditMode && (
              <p className="mt-1 text-[11px] text-slate-500">
                İlk satışta kim yaptıysa öyle kalır.
              </p>
            )}
          </div>

          {isEditMode && isPreOrder && (
            <button
              type="button"
              onClick={handleFulfill}
              disabled={fulfilling || submitting}
              className="btn btn-block border-2 border-amber-400 bg-amber-50 font-bold text-amber-800 hover:bg-amber-100 print:hidden"
            >
              <CheckCircle className="w-5 h-5" />
              {fulfilling ? 'Tamamlanıyor...' : 'Stok Düş (Ön Siparişi Tamamla)'}
            </button>
          )}

          {isEditMode && !isPreOrder && (
            <button
              type="button"
              onClick={handlePrint}
              disabled={cart.length === 0}
              className="btn btn-block border-2 border-indigo-300 bg-indigo-50 font-bold text-indigo-800 hover:bg-indigo-100 print:hidden"
            >
              <Printer className="w-5 h-5" />
              Fiş Yazdır
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleSubmit()}
            disabled={submitting || cart.length === 0}
            className="btn btn-lg btn-primary btn-block uppercase tracking-wide print:hidden"
          >
            <Save className="h-5 w-5" />
            {submitting
              ? 'Kaydediliyor...'
              : isEditMode
                ? 'DEĞİŞİKLİKLERİ KAYDET'
                : 'KAYDET'}
          </button>
        </aside>
      </div>

      {isEditMode && (
        <InvoiceTrashButton
          onTrash={() => void handleTrashInvoice()}
          trashing={trashing}
          disabled={submitting}
        />
      )}

      {/* F2 — kompakt panel (sayfa arkada kullanılabilir) */}
      <ProductSearchPopover
        open={f2Modal}
        onClose={closeF2Modal}
        title="Hızlı Stok Arama"
        hint="↑↓ gezin · Enter ekle · Esc kapat"
        headerClassName="bg-indigo-600"
        searchQuery={f2.searchQuery}
        onSearchChange={f2.setSearchQuery}
        searchInputRef={f2.searchInputRef}
        listRef={f2.listRef}
        onListScroll={f2.handleListScroll}
        onKeyDown={handleModalKeyDown}
        searchLoading={f2.loading}
        loadingMore={f2.loadingMore}
        footer={`${f2.results.length.toLocaleString('tr-TR')} / ${f2.totalCount.toLocaleString('tr-TR')} ürün`}
        showEmpty={!f2.loading && f2.results.length === 0}
        emptyHint={
          f2.searchQuery.trim()
            ? 'Sonuç bulunamadı.'
            : 'Aramak için yazmaya başlayın...'
        }
      >
        {!f2.loading && f2.results.length > 0 && (
          <F2ProductList
            products={f2.results}
            focusedIndex={f2.focusedIndex}
            onFocusIndex={f2.setFocusedIndex}
            onSelect={addProductToCart}
            partySelected={Boolean(selectedCustomer)}
            accentClass="indigo"
          />
        )}
      </ProductSearchPopover>

      <ProductStockHistoryModal
        open={historyProduct != null}
        onClose={() => setHistoryProduct(null)}
        product={historyProduct}
        initialCustomer={selectedCustomer}
      />
    </div>
  );
}
