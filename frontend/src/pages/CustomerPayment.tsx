import { useCallback, useEffect, useRef, useState } from 'react';
import axios from 'axios';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Pencil,
  Printer,
  Search,
  Wallet,
  X,
} from 'lucide-react';
import F2CustomerList from '../components/F2CustomerList';
import InlineCustomerSearchInput from '../components/InlineCustomerSearchInput';
import CustomerNameLink from '../components/CustomerNameLink';
import ProductSearchPopover from '../components/ProductSearchPopover';
import { useF2CustomerSearch } from '../hooks/useF2CustomerSearch';
import { useF2KeyboardNav } from '../hooks/useF2KeyboardNav';
import {
  API_BASE,
  MUSTERI_ARAMA_MIN_KARAKTER,
  balanceStyles,
  ensureArray,
  formatMoney,
  formatUsd,
  formatDate,
  roundPrice,
  type Customer,
  type PaginatedListResponse,
  type Safe,
} from '../lib/api';
import { useExchangeRates } from '../hooks/useExchangeRates';
import {
  ReceiptSlip,
  ReceiptMoneyRow,
  ReceiptPdf,
  PdfMoneyLine,
} from '../components/ReceiptSlip';
import { printDocument, musteriDosyaAdi } from '../lib/printMode';
import { buildReceiptPartyLines } from '../lib/receiptParty';
import { pickCustomerFromSearch } from '../lib/customerSearch';

type PaymentMethod = 'Nakit' | 'Kredi Kartı' | 'EFT/Havale';

const PAYMENT_METHODS: PaymentMethod[] = ['Nakit', 'Kredi Kartı', 'EFT/Havale'];

import { type PaymentCurrency, CURRENCY_SYMBOL, amountToStoredUsd } from '../lib/paymentCurrency';
import { PaymentAmountField } from '../components/PaymentAmountField';

type CustomerPaymentProps = {
  f2Trigger?: number;
  initialCustomerId?: number;
  onNotify?: (type: 'success' | 'error', message: string) => void;
  onDataChange?: () => void;
};

type PaymentRow = {
  id: number;
  type: 'GIRIS' | 'CIKIS';
  amount: number;
  method?: string | null;
  /** Faturalardan bagimsiz odeme fis no (ODM-YYYY-0001) */
  receiptNo?: string | null;
  description: string;
  createdAt: string;
  customer: { id: number; code: string; name: string; balance?: number } | null;
  /** null = KASASIZ cari kaydi (kasaya dokunmaz) */
  safe: { id: number; name: string; currency: string; balance?: number } | null;
  /** Kayıtta saklanan USD/TL kuru — eski tahsilatlarda boş olabilir */
  tryRate?: number | null;
};

type PaymentReceipt = {
  type: 'GIRIS' | 'CIKIS';
  amount: number;
  method?: string | null;
  receiptNo?: string | null;
  description: string;
  createdAt: string;
  customerLabel: string;
  /** Yalnızca firma adı — PDF dosya adı için */
  customerName?: string | null;
  /** Diğer fişlerdeki müşteri bloğunun aynısı (kod/ünvan, yetkili, tel, VKN, adres) */
  partyLines: string[];
  safeName: string;
  balanceBefore?: number | null;
  balanceAfter?: number | null;
  /**
   * Fişe basılacak USD/TL kuru. Tahsilat kaydedilirken yazılır; fiş yeniden
   * basıldığında da o günün rakamı çıkar. Boşsa TL satırı basılmaz.
   */
  tryRate?: number | null;
};

export default function CustomerPayment({
  f2Trigger = 0,
  initialCustomerId,
  onNotify,
  onDataChange,
}: CustomerPaymentProps) {
  const [safes, setSafes] = useState<Safe[]>([]);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerResults, setCustomerResults] = useState<Customer[]>([]);
  const [selectedSafe, setSelectedSafe] = useState<number | ''>('');
  const [amount, setAmount] = useState('');
  const [amountCurrency, setAmountCurrency] = useState<PaymentCurrency>('USD');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('Nakit');
  /*
   * KASASIZ CARI KAYDI (musteri istegi, 16 Eylul 2026): "musteriye borcluyuz,
   * carisine alacak yazalim ama kasadan cikmasin" / acilis bakiyeleri /
   * karsilikli mahsup. Acikken kasa ve odeme yontemi sorulmaz; Giris =
   * musteri lehine alacak, Cikis = musteri aleyhine borc. Kasa raporunda
   * gorunmez, ekstrede "cari kaydi" olarak gorunur.
   */
  const [kasasiz, setKasasiz] = useState(false);
  /*
   * Islem tarihi. Varsayilan BUGUN — `toLocaleDateString('en-CA')` tarayicinin
   * saat dilimini kullanir. `toISOString().split('T')[0]` yazmak yanlis olur:
   * o UTC verir ve Turkiye UTC+3 oldugu icin gece 00:00-03:00 arasinda DUNU
   * gosterir.
   */
  const [paymentDate, setPaymentDate] = useState(() =>
    new Date().toLocaleDateString('en-CA')
  );
  const [description, setDescription] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [f2Modal, setF2Modal] = useState(false);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [paymentsLoading, setPaymentsLoading] = useState(false);
  const [editingPayment, setEditingPayment] = useState<PaymentRow | null>(null);
  const [editCustomer, setEditCustomer] = useState<{
    id: number;
    code: string;
    name: string;
  } | null>(null);
  const [editCustomerSearch, setEditCustomerSearch] = useState('');
  const [editAmount, setEditAmount] = useState('');
  const [editAmountCurrency, setEditAmountCurrency] = useState<PaymentCurrency>('USD');
  /*
   * EKLENECEK TUTAR (v1.25.0, Orhan 11 Aralik): musteri 5 odedi, sonra 3
   * daha getirdi -> ayni kayit 8 olur, kasa ve cari 3 kadar daha islenir,
   * fis yeniden basilir. "Tutar" kutusu yanlis yazilan rakami duzeltmek
   * icin aynen kalir.
   */
  const [editEkTutar, setEditEkTutar] = useState('');
  const [editEkCurrency, setEditEkCurrency] = useState<PaymentCurrency>('TRY');
  const [editMethod, setEditMethod] = useState<PaymentMethod>('Nakit');
  const [editDescription, setEditDescription] = useState('');
  const [editType, setEditType] = useState<'GIRIS' | 'CIKIS'>('GIRIS');
  const [editSafeId, setEditSafeId] = useState<number | ''>('');
  const [editKasasiz, setEditKasasiz] = useState(false);
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [shouldPrint, setShouldPrint] = useState(false);
  const [printReceipt, setPrintReceipt] = useState<PaymentReceipt | null>(null);
  /**
   * MUKERRER ODEME KORUMASI (11 Eylul 2026).
   *
   * Eskiden "Odeme Al"a ikinci kez basmak IKINCI BIR TAHSILAT aciyordu ve
   * kutular da sifirlaniyordu. Artik ilk kayittan sonra olusan hareketin
   * id'si burada tutulur, kutular DOLU KALIR ve sonraki her basis AYNI
   * hareketi gunceller: 1 dolar girip iki kez basmak 1 dolar birakir,
   * rakami 2 yapip basmak ayni kaydi 2 dolara cevirir.
   *
   * Yeni bir tahsilat icin "Yeni Odeme" dugmesine basilir.
   */
  const [savedPaymentId, setSavedPaymentId] = useState<number | null>(null);

  const customerSearchRef = useRef<HTMLInputElement>(null);

  const f2 = useF2CustomerSearch({ open: f2Modal, f2Trigger });
  const { rates } = useExchangeRates();

  const loadSafes = useCallback(async () => {
    setLoading(true);
    try {
      const initRes = await axios.get<{ success: boolean; data: { safes: Safe[] } }>(
        `${API_BASE}/api/sales/init`
      );

      if (initRes.data.success) {
        const safeList = ensureArray(initRes.data.data.safes);
        setSafes(safeList);
        if (safeList.length > 0) {
          setSelectedSafe((prev) => (prev === '' ? safeList[0].id : prev));
        }
      }
    } catch {
      onNotify?.('error', 'Kasa verileri yüklenemedi.');
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    loadSafes();
  }, [loadSafes]);

  useEffect(() => {
    if (!initialCustomerId || initialCustomerId <= 0) return;

    let cancelled = false;
    const loadInitialCustomer = async () => {
      try {
        const response = await axios.get<{ success: boolean; data: Customer }>(
          `${API_BASE}/api/customers/${initialCustomerId}`
        );
        if (!cancelled && response.data.success) {
          const customer = response.data.data;
          setSelectedCustomer(customer);
          setCustomerSearch(`${customer.code} — ${customer.name}`);
        }
      } catch {
        /* müşteri yüklenemedi */
      }
    };

    void loadInitialCustomer();
    return () => {
      cancelled = true;
    };
  }, [initialCustomerId]);

  const loadPayments = useCallback(async () => {
    setPaymentsLoading(true);
    try {
      const params: Record<string, string | number> = { limit: 30, page: 1 };
      if (selectedCustomer) params.customerId = selectedCustomer.id;
      const response = await axios.get<PaginatedListResponse<PaymentRow>>(
        `${API_BASE}/api/customers/payments`,
        { params }
      );
      if (response.data.success) {
        setPayments(ensureArray(response.data.data));
      }
    } catch {
      onNotify?.('error', 'Ödeme listesi yüklenemedi.');
    } finally {
      setPaymentsLoading(false);
    }
  }, [selectedCustomer, onNotify]);

  useEffect(() => {
    void loadPayments();
  }, [loadPayments]);

  useEffect(() => {
    if (f2Trigger > 0) {
      setF2Modal(true);
    }
  }, [f2Trigger]);

  const selectCustomer = useCallback((customer: Customer) => {
    setSelectedCustomer(customer);
    setCustomerSearch(`${customer.code} — ${customer.name}`);
    /*
     * Baska musteriye gecilince kayitli hareket BIRAKILIR. Aksi halde yeni
     * musteri icin "Odeme Al"a basmak, onceki musterinin kaydini gunceller
     * ve o hareketi sessizce bu musteriye tasirdi.
     */
    setSavedPaymentId(null);
  }, []);

  /** Kutulari bosaltip yeni bir tahsilat/odeme kaydina gecer. */
  const yeniOdeme = useCallback(() => {
    setSavedPaymentId(null);
    setAmount('');
    setAmountCurrency('USD');
    setDescription('');
    setPrintReceipt(null);
  }, []);

  const refreshSelectedCustomer = useCallback(async (customerId: number) => {
    try {
      const response = await axios.get<{ success: boolean; data: Customer }>(
        `${API_BASE}/api/customers/${customerId}`
      );
      if (response.data.success) {
        const customer = response.data.data;
        setSelectedCustomer(customer);
        setCustomerSearch(`${customer.code} — ${customer.name}`);
      }
    } catch {
      /* bakiye yenileme opsiyonel */
    }
  }, []);

  const openF2Modal = useCallback(() => {
    setF2Modal(true);
  }, []);

  const closeF2Modal = useCallback(() => {
    setF2Modal(false);
  }, []);

  const handleF2Select = useCallback(
    (customer: Customer) => {
      selectCustomer(customer);
      closeF2Modal();
    },
    [closeF2Modal, selectCustomer]
  );

  const handleModalKeyDown = useF2KeyboardNav({
    open: f2Modal,
    results: f2.results,
    focusedIndex: f2.focusedIndex,
    navigateFocus: f2.navigateFocus,
    onSelect: handleF2Select,
    onClose: closeF2Modal,
  });

  const selectedSafeData = safes.find((s) => s.id === selectedSafe);

  const printPaymentReceipt = useCallback((receipt: PaymentReceipt) => {
    setPrintReceipt(receipt);
    // PDF adi: "<Musteri> - Tahsilat - <fis no>" / "... - Ödeme - ..."
    const ad = musteriDosyaAdi(
      receipt.customerName ?? receipt.customerLabel,
      receipt.type === 'GIRIS' ? 'Tahsilat' : 'Ödeme',
      receipt.receiptNo
    );
    window.setTimeout(() => printDocument(ad), 80);
  }, []);

  const printPaymentRow = useCallback(
    async (payment: PaymentRow) => {
      /*
       * Liste satırındaki müşteri yalnızca kod/ünvan/bakiye taşır. Seçili cari
       * aynı müşteriyse tam kart kullanılır; böylece yeniden basılan fişte de
       * yetkili/telefon/VKN/adres satırları kaybolmaz.
       */
      const fullCustomer =
        selectedCustomer && selectedCustomer.id === payment.customer?.id
          ? selectedCustomer
          : null;
      /*
       * Fisin basacagi bakiye, odemenin YAPILDIGI andaki bakiyedir (v1.24.1).
       * Eskiden musterinin bugunku bakiyesi basiliyordu; sonradan fis veya
       * odeme girildiyse yeniden basilan tahsilat fisi yanlis rakam
       * gosteriyordu (Orhan, 11 Aralik). Sunucuya ulasilamazsa eski yonteme
       * duser.
       */
      let balanceAfter: number | null =
        payment.customer?.balance ?? fullCustomer?.balance ?? null;
      let balanceBefore: number | null =
        balanceAfter == null
          ? null
          : payment.type === 'GIRIS'
            ? roundPrice(balanceAfter + payment.amount)
            : roundPrice(balanceAfter - payment.amount);
      try {
        const r = await axios.get<{
          success: boolean;
          data?: { balanceBefore: number; balanceAfter: number };
        }>(`${API_BASE}/api/customers/payment/${payment.id}/bakiye`);
        if (r.data.success && r.data.data) {
          balanceBefore = r.data.data.balanceBefore;
          balanceAfter = r.data.data.balanceAfter;
        }
      } catch {
        // eski yontem gecerli kalir
      }
      const customerLabel = payment.customer
        ? `${payment.customer.code} — ${payment.customer.name}`
        : '—';
      printPaymentReceipt({
          type: payment.type,
          amount: payment.amount,
          method: payment.method,
          receiptNo: payment.receiptNo,
          description: payment.description,
          createdAt: payment.createdAt,
          customerLabel,
          customerName: payment.customer?.name ?? null,
          partyLines: fullCustomer
            ? buildReceiptPartyLines(fullCustomer)
            : payment.customer
              ? [customerLabel]
              : [],
          safeName: payment.safe?.name ?? 'Kasasız (yalnızca cari)',
          balanceBefore,
          balanceAfter,
          tryRate: payment.tryRate ?? null,
        });
    },
    [printPaymentReceipt, selectedCustomer]
  );

  const handlePayment = async (type: 'GIRIS' | 'CIKIS') => {
    let customer = selectedCustomer;
    if (!customer) {
      customer = pickCustomerFromSearch(customerSearch, customerResults);
      if (customer) selectCustomer(customer);
    }

    const parsedAmount = Number(amount);
    const storedAmount = amountToStoredUsd(
      parsedAmount,
      amountCurrency,
      rates.usd,
      rates.eur
    );

    if (!customer || (!kasasiz && selectedSafe === '')) {
      onNotify?.('error', kasasiz ? 'Lütfen müşteri seçin.' : 'Lütfen müşteri ve kasa seçin.');
      return;
    }

    if (!storedAmount || storedAmount <= 0) {
      onNotify?.('error', 'Geçerli bir tutar girin.');
      return;
    }

    setSubmitting(true);
    try {
      if (savedPaymentId != null) {
        /*
         * AYNI HAREKETI GUNCELLE. Backend once eski tutari bakiyeden ve
         * kasadan GERI ALIR, sonra yeni tutari isler; tekrar tekrar basmak
         * bakiyeyi katlamaz.
         */
        const guncelleme = await axios.put(
          `${API_BASE}/api/customers/payment/${savedPaymentId}`,
          {
            amount: storedAmount,
            type,
            method: kasasiz ? undefined : paymentMethod,
            description: description.trim() || undefined,
            safeId: kasasiz ? null : Number(selectedSafe),
            kasasiz,
            customerId: customer.id,
            paymentDate,
          }
        );
        if (guncelleme.data.success) {
          onNotify?.(
            'success',
            `Kayıt güncellendi: ${formatUsd(storedAmount)}`
          );
          await Promise.all([
            refreshSelectedCustomer(customer.id),
            loadSafes(),
            loadPayments(),
          ]);
          onDataChange?.();
        }
        return;
      }

      const response = await axios.post(`${API_BASE}/api/customers/payment`, {
        customerId: customer.id,
        safeId: kasasiz ? null : Number(selectedSafe),
        kasasiz,
        amount: storedAmount,
        type,
        method: kasasiz ? undefined : paymentMethod,
        description: description.trim() || undefined,
        paymentDate,
      });

      if (response.data.success) {
        const label = kasasiz
          ? type === 'GIRIS'
            ? 'Alacak kaydı'
            : 'Borç kaydı'
          : type === 'GIRIS'
            ? 'Tahsilat'
            : 'Ödeme';
        const amountLabel =
          amountCurrency === 'USD'
            ? formatUsd(storedAmount)
            : `${parsedAmount.toLocaleString('tr-TR')} ${CURRENCY_SYMBOL[amountCurrency]} (≈ ${formatUsd(storedAmount)})`;
        onNotify?.('success', `${label} kaydedildi: ${amountLabel}`);

        const receipt: PaymentReceipt = {
          type,
          amount: storedAmount,
          method: paymentMethod,
          receiptNo:
            typeof response.data.data?.receiptNo === 'string'
              ? response.data.data.receiptNo
              : null,
          description:
            description.trim() ||
            (type === 'GIRIS'
              ? `${customer.code} cari tahsilat`
              : `${customer.code} cari ödeme`),
          /*
           * Fisin tarihi SUNUCUDAN gelir. Burada `new Date()` yazmak,
           * gecmis tarihli bir tahsilatin fisine BUGUNU basardi.
           */
          createdAt:
            typeof response.data.data?.createdAt === 'string'
              ? response.data.data.createdAt
              : new Date().toISOString(),
          customerLabel: `${customer.code} — ${customer.name}`,
          customerName: customer.name,
          partyLines: buildReceiptPartyLines(customer),
          safeName: selectedSafeData?.name ?? '—',
          tryRate:
            typeof response.data.data?.tryRate === 'number'
              ? response.data.data.tryRate
              : null,
          balanceBefore: roundPrice(customer.balance),
          balanceAfter:
            type === 'GIRIS'
              ? roundPrice(customer.balance - storedAmount)
              : roundPrice(customer.balance + storedAmount),
        };

        const olusanId = response.data.data?.id;
        if (typeof olusanId === 'number' && olusanId > 0) {
          setSavedPaymentId(olusanId);
        }

        /*
         * KUTULAR TEMIZLENMEZ (musteri istegi, 11 Eylul). Tutar, para
         * birimi ve aciklama yerinde kalir; kullanici rakami duzeltip
         * tekrar basarsa ayni kayit guncellenir.
         */
        const finishPayment = async () => {
          setShouldPrint(false);
          await Promise.all([
            refreshSelectedCustomer(customer.id),
            loadSafes(),
            loadPayments(),
          ]);
          onDataChange?.();
        };

        if (shouldPrint) {
          printPaymentReceipt(receipt);
          window.setTimeout(() => {
            void finishPayment();
          }, 400);
        } else {
          await finishPayment();
        }
      }
    } catch (error) {
      const message =
        axios.isAxiosError(error) && error.response?.data?.message
          ? String(error.response.data.message)
          : 'İşlem kaydedilemedi.';
      onNotify?.('error', message);
    } finally {
      setSubmitting(false);
    }
  };

  const openEditPayment = (payment: PaymentRow) => {
    if (!payment.customer) {
      onNotify?.('error', 'Bu kasa hareketi cari kaydı olmadığı için düzenlenemez.');
      return;
    }
    setEditingPayment(payment);
    setEditCustomer(payment.customer);
    setEditCustomerSearch(`${payment.customer.code} — ${payment.customer.name}`);
    setEditAmount(String(payment.amount));
    setEditAmountCurrency('USD');
    setEditEkTutar('');
    setEditEkCurrency('TRY');
    setEditMethod(
      PAYMENT_METHODS.includes(payment.method as PaymentMethod)
        ? (payment.method as PaymentMethod)
        : 'Nakit'
    );
    setEditDescription(payment.description);
    setEditType(payment.type);
    setEditSafeId(payment.safe?.id ?? '');
    setEditKasasiz(payment.safe == null);
  };

  const closeEditPayment = () => {
    setEditingPayment(null);
    setEditCustomer(null);
    setEditCustomerSearch('');
  };

  const selectEditCustomer = (customer: Customer) => {
    setEditCustomer({ id: customer.id, code: customer.code, name: customer.name });
    setEditCustomerSearch(`${customer.code} — ${customer.name}`);
  };

  const handleSaveEdit = async () => {
    if (!editingPayment) return;
    if (!editCustomer) {
      onNotify?.('error', 'Müşteri seçin.');
      return;
    }
    const parsedAmount = Number(editAmount);
    const ekUsd =
      Number(editEkTutar) > 0
        ? amountToStoredUsd(Number(editEkTutar), editEkCurrency, rates.usd, rates.eur)
        : 0;
    const storedAmount = roundPrice(
      amountToStoredUsd(parsedAmount, editAmountCurrency, rates.usd, rates.eur) + ekUsd
    );
    if (!storedAmount || storedAmount <= 0) {
      onNotify?.('error', 'Geçerli bir tutar girin.');
      return;
    }
    if (!editKasasiz && editSafeId === '') {
      onNotify?.('error', 'Kasa seçin.');
      return;
    }

    setEditSubmitting(true);
    try {
      const response = await axios.put(
        `${API_BASE}/api/customers/payment/${editingPayment.id}`,
        {
          amount: storedAmount,
          type: editType,
          method: editKasasiz ? undefined : editMethod,
          description: editDescription.trim() || undefined,
          safeId: editKasasiz ? null : Number(editSafeId),
          kasasiz: editKasasiz,
          customerId: editCustomer.id,
        }
      );
      if (response.data.success) {
        onNotify?.(
          'success',
          ekUsd > 0
            ? `Ödemeye ${formatUsd(ekUsd)} eklendi · yeni tutar ${formatUsd(storedAmount)}. Fiş yeniden basılıyor.`
            : 'Ödeme kaydı güncellendi.'
        );
        closeEditPayment();
        // Eklemede fis guncel tutar ve o anki bakiyeyle yeniden basilir
        if (ekUsd > 0 && response.data.data) {
          void printPaymentRow(response.data.data as PaymentRow);
        }
        if (selectedCustomer) await refreshSelectedCustomer(selectedCustomer.id);
        await Promise.all([loadSafes(), loadPayments()]);
        onDataChange?.();
      }
    } catch (error) {
      const message =
        axios.isAxiosError(error) && error.response?.data?.message
          ? String(error.response.data.message)
          : 'Güncelleme başarısız.';
      onNotify?.('error', message);
    } finally {
      setEditSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64 text-slate-400 text-sm">
        Yükleniyor...
      </div>
    );
  }

  const inputClass =
    'w-full rounded-xl border-slate-300 text-sm px-3 py-2.5 border focus:border-emerald-500 focus:ring-emerald-500';

  return (
    <div className="space-y-6 print:space-y-0">
      {printReceipt && (
        <>
          {/* A4 / PDF — ortak çerçeve: components/ReceiptSlip.tsx */}
          <ReceiptPdf
            partyLines={
              printReceipt.partyLines.length > 0
                ? printReceipt.partyLines
                : [printReceipt.customerLabel]
            }
            title={printReceipt.type === 'GIRIS' ? 'Tahsilat Fişi' : 'Ödeme Fişi'}
            metaLines={[
              printReceipt.receiptNo?.trim()
                ? `Fiş No: ${printReceipt.receiptNo.trim()}`
                : '',
              formatDate(printReceipt.createdAt),
              `Kasa: ${printReceipt.safeName}`,
              printReceipt.method ? `Ödeme yöntemi: ${printReceipt.method}` : '',
            ]}
            notes={printReceipt.description}
            tryRate={printReceipt.tryRate}
          >
            <div className="pdf-totals">
              {printReceipt.balanceBefore != null && (
                <PdfMoneyLine
                  label="Önceki bakiye"
                  amountUsd={printReceipt.balanceBefore}
                  tryRate={printReceipt.tryRate}
                />
              )}
              <PdfMoneyLine
                label="Tutar"
                amountUsd={printReceipt.amount}
                tryRate={printReceipt.tryRate}
                grand
              />
              {printReceipt.balanceAfter != null && (
                <PdfMoneyLine
                  label="Güncel bakiye"
                  amountUsd={printReceipt.balanceAfter}
                  tryRate={printReceipt.tryRate}
                  grand
                />
              )}
            </div>
          </ReceiptPdf>
          {/* Termal fiş — ortak çerçeve: components/ReceiptSlip.tsx */}
          <ReceiptSlip
            partyLines={
              printReceipt.partyLines.length > 0
                ? printReceipt.partyLines
                : [printReceipt.customerLabel]
            }
            title={printReceipt.type === 'GIRIS' ? 'TAHSİLAT FİŞİ' : 'ÖDEME FİŞİ'}
            metaLines={[
              printReceipt.receiptNo?.trim()
                ? `Fiş No: ${printReceipt.receiptNo.trim()}`
                : '',
              formatDate(printReceipt.createdAt),
              `Kasa: ${printReceipt.safeName}`,
              printReceipt.method ? `Ödeme yöntemi: ${printReceipt.method}` : '',
            ]}
            notes={printReceipt.description}
            tryRate={printReceipt.tryRate}
          >
            <div className="receipt-slip-divider" />

            {printReceipt.balanceBefore != null && (
              <ReceiptMoneyRow
                label="Önceki bakiye"
                amountUsd={printReceipt.balanceBefore}
                tryRate={printReceipt.tryRate}
              />
            )}
            <ReceiptMoneyRow
              label="Tutar"
              amountUsd={printReceipt.amount}
              tryRate={printReceipt.tryRate}
              grand
            />
            {printReceipt.balanceAfter != null && (
              <ReceiptMoneyRow
                label="Güncel bakiye"
                amountUsd={printReceipt.balanceAfter}
                tryRate={printReceipt.tryRate}
                grand
              />
            )}
          </ReceiptSlip>
        </>
      )}

      <div className="flex items-center gap-3 print:hidden">
        <div className="p-2.5 rounded-xl bg-emerald-600 text-white">
          <Wallet className="w-5 h-5" />
        </div>
        <div>
          <h1 className="page-title">Müşteri Ödeme İşlemleri</h1>
          <p className="text-sm text-slate-500">
            Cari tahsilat ve ödeme · Kod/isim ile ara veya F2 ile hızlı müşteri bul
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6 print:hidden">
        <section className="xl:col-span-2 bg-white rounded-2xl border border-slate-200/80 shadow-sm p-6 space-y-5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="relative">
              <label className="block text-sm font-medium text-slate-700 mb-1">Müşteri</label>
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
                accentClass="emerald"
              />
              <button
                type="button"
                onClick={openF2Modal}
                className="mt-2 inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 hover:text-emerald-800"
              >
                <Search className="w-3.5 h-3.5" />
                Hızlı Müşteri Bul (F2)
              </button>
              {selectedCustomer && (
                <div className="mt-2 flex items-center justify-between rounded-lg bg-slate-50 px-3 py-2">
                  <span className="text-xs font-medium text-slate-500">Cari bakiye</span>
                  <span
                    className={`text-sm font-bold ${balanceStyles(selectedCustomer.balance).text}`}
                  >
                    {formatMoney(selectedCustomer.balance)}
                  </span>
                </div>
              )}
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Kasa</label>
              <select
                value={kasasiz ? '' : selectedSafe}
                onChange={(e) => setSelectedSafe(e.target.value ? Number(e.target.value) : '')}
                className={inputClass}
                disabled={kasasiz}
              >
                <option value="">{kasasiz ? 'Kasaya işlenmez' : 'Kasa seçin'}</option>
                {safes.map((safe) => (
                  <option key={safe.id} value={safe.id}>
                    {safe.name} ({formatMoney(safe.balance, safe.currency)})
                  </option>
                ))}
              </select>
              <label className="mt-2 flex cursor-pointer items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm">
                <input
                  type="checkbox"
                  checked={kasasiz}
                  onChange={(e) => setKasasiz(e.target.checked)}
                  className="mt-0.5 rounded border-amber-400 text-amber-600 focus:ring-amber-500"
                />
                <span>
                  <span className="font-semibold text-amber-900">Kasaya işleme — yalnızca cari</span>
                  <span className="block text-caption text-amber-800">
                    Para el değiştirmeden müşterinin hesabına alacak / borç yazar (mahsup,
                    açılış bakiyesi, iskonto). Kasa raporunda görünmez.
                  </span>
                </span>
              </label>
            </div>
          </div>

          <div className="sm:max-w-xs">
            <label className="block text-sm font-medium text-slate-700 mb-1">
              İşlem Tarihi
            </label>
            <input
              type="date"
              value={paymentDate}
              onChange={(e) => setPaymentDate(e.target.value)}
              className={inputClass}
            />
            {/*
              Gecmis/ileri tarih sessiz kalmasin: kayit cari bakiyeyi ve
              kasayi degistiriyor, yanlis gune yazildigi fark edilmezse
              ekstre ve kasa raporu ayrisir.
            */}
            {paymentDate !== new Date().toLocaleDateString('en-CA') && (
              <p className="mt-1 text-caption text-amber-700">
                Bugünün tarihi değil — kayıt{' '}
                <strong>
                  {new Date(`${paymentDate}T12:00:00`).toLocaleDateString('tr-TR', {
                    day: 'numeric',
                    month: 'long',
                    year: 'numeric',
                  })}
                </strong>{' '}
                gününe yazılacak.
              </p>
            )}
          </div>

          {!kasasiz && (
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Ödeme Yöntemi</label>
            <div className="flex flex-wrap gap-2">
              {PAYMENT_METHODS.map((method) => (
                <button
                  key={method}
                  type="button"
                  onClick={() => setPaymentMethod(method)}
                  className={`rounded-xl border px-4 py-2.5 text-sm font-semibold transition-colors ${
                    paymentMethod === method
                      ? 'border-emerald-600 bg-emerald-600 text-white'
                      : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
                  }`}
                  aria-pressed={paymentMethod === method}
                >
                  {method}
                </button>
              ))}
            </div>
          </div>
          )}

          <PaymentAmountField
            label="Tutar"
            amount={amount}
            onAmountChange={setAmount}
            currency={amountCurrency}
            onCurrencyChange={setAmountCurrency}
            usdRate={rates.usd}
            eurRate={rates.eur}
            inputClass={inputClass}
          />

          {/*
            KUR UYARISI — yalnizca bilgi degil, para uyarisi.
            TL/EUR ile girilen tutar bu kurdan dolara cevrilip cariye
            yazilir (amountToStoredUsd). Kur bayatsa veya Harem'den
            gelmiyorsa personel bunu GORMELI; sessizce kaydedilirse
            yanlis bakiye olusur ve kimse fark etmez.
          */}
          {rates.uyari && amountCurrency !== 'USD' && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              <strong>Kur uyarısı:</strong> {rates.uyari}
              <div className="mt-0.5 text-xs">
                Kullanılan kur: {rates.source} · 1 USD ={' '}
                {rates.usd.toLocaleString('tr-TR', {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 4,
                })}{' '}
                TL. Tutar bu kurdan dolara çevrilip cariye yazılacak.
              </div>
            </div>
          )}

          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Açıklama</label>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={3}
              placeholder="İşlem açıklaması (opsiyonel)"
              className={`${inputClass} resize-none`}
            />
          </div>

          <label className="flex items-center gap-2 cursor-pointer text-sm font-medium text-slate-700">
            <input
              type="checkbox"
              checked={shouldPrint}
              onChange={(e) => setShouldPrint(e.target.checked)}
              className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
            />
            <Printer className="w-4 h-4" />
            Kayıttan sonra fiş yazdır
          </label>

          {savedPaymentId != null && (
            <div className="rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
              <strong>Kayıt yapıldı.</strong> Kutular dolu kaldı; rakamı
              değiştirip tekrar basarsan <strong>aynı kayıt güncellenir</strong>,
              yeni bir tahsilat açılmaz.
              <button
                type="button"
                onClick={yeniOdeme}
                className="ml-2 rounded-md border border-emerald-400 bg-white px-2 py-0.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100"
              >
                + Yeni Ödeme
              </button>
            </div>
          )}

          <div className="flex flex-wrap gap-3 pt-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => handlePayment('GIRIS')}
              className="btn btn-secondary flex-1 min-w-[200px]"
            >
              <ArrowDownLeft className="w-5 h-5" />
              {submitting
                ? 'Kaydediliyor...'
                : kasasiz
                  ? 'Alacak Yaz (müşteri lehine)'
                  : 'Tahsilat Al (Giriş)'}
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => handlePayment('CIKIS')}
              className="btn flex-1 min-w-[200px] bg-rose-600 text-white hover:bg-rose-500 disabled:bg-slate-400"
            >
              <ArrowUpRight className="w-5 h-5" />
              {submitting
                ? 'Kaydediliyor...'
                : kasasiz
                  ? 'Borç Yaz (müşteri aleyhine)'
                  : 'Ödeme Yap (Çıkış)'}
            </button>
          </div>
        </section>

        <aside className="bg-white rounded-2xl border border-slate-200/80 shadow-sm p-5 space-y-4 sticky top-0 h-fit max-h-[calc(100dvh-7rem)] overflow-y-auto">
          <h2 className="font-semibold text-slate-800">Anlık Durum</h2>

          {selectedCustomer && (
            <div className="rounded-xl border border-slate-100 p-4 space-y-2">
              <p className="text-xs text-slate-500 uppercase tracking-wide">Seçili Müşteri</p>
              <p className="text-sm font-semibold text-slate-900">{selectedCustomer.name}</p>
              <p className="text-xs text-slate-400">{selectedCustomer.code}</p>
              <div className="pt-2 flex items-center justify-between">
                <span className="text-sm text-slate-600">Cari Bakiye</span>
                <span
                  className={`text-sm font-bold ${balanceStyles(selectedCustomer.balance).text}`}
                >
                  {formatMoney(selectedCustomer.balance)}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-sm text-slate-600">Limit</span>
                <span className="text-sm text-slate-700">
                  {formatMoney(selectedCustomer.creditLimit)}
                </span>
              </div>
            </div>
          )}

          {selectedSafeData && (
            <div className="rounded-xl border border-slate-100 p-4 space-y-2">
              <p className="text-xs text-slate-500 uppercase tracking-wide">Seçili Kasa</p>
              <p className="text-sm font-semibold text-slate-900">{selectedSafeData.name}</p>
              <div className="pt-2 flex items-center justify-between">
                <span className="text-sm text-slate-600">Kasa Bakiyesi</span>
                <span className="text-sm font-bold text-emerald-700">
                  {formatMoney(selectedSafeData.balance, selectedSafeData.currency)}
                </span>
              </div>
            </div>
          )}
        </aside>
      </div>

      <section className="overflow-hidden rounded-2xl border border-slate-200/80 bg-white shadow-sm print:hidden">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-4">
          <h2 className="font-semibold text-slate-800">
            {selectedCustomer ? `${selectedCustomer.code} — Son Ödemeler` : 'Son Cari Ödemeler'}
          </h2>
          <button
            type="button"
            onClick={() => void loadPayments()}
            className="text-xs font-semibold text-emerald-700 hover:text-emerald-800"
          >
            Yenile
          </button>
        </div>
        {paymentsLoading ? (
          <p className="px-5 py-8 text-center text-sm text-slate-400">Yükleniyor...</p>
        ) : payments.length === 0 ? (
          <p className="px-5 py-8 text-center text-sm text-slate-400">Kayıt yok</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-100">
              <thead className="bg-slate-50">
                <tr>
                  <th className="px-4 py-3 text-left text-xs font-semibold uppercase text-slate-500">
                    Fiş No
                  </th>
                  <th className="px-4 py-3 text-left text-xs font-semibold uppercase text-slate-500">
                    Tarih
                  </th>
                  {!selectedCustomer && (
                    <th className="px-4 py-3 text-left text-xs font-semibold uppercase text-slate-500">
                      Müşteri
                    </th>
                  )}
                  <th className="px-4 py-3 text-left text-xs font-semibold uppercase text-slate-500">
                    Tip
                  </th>
                  <th className="px-4 py-3 text-left text-xs font-semibold uppercase text-slate-500">
                    Kasa
                  </th>
                  <th className="px-4 py-3 text-right text-xs font-semibold uppercase text-slate-500">
                    Tutar
                  </th>
                  <th className="px-4 py-3 text-left text-xs font-semibold uppercase text-slate-500">
                    Açıklama
                  </th>
                  <th className="w-24 px-4 py-3" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {payments.map((payment) => (
                  <tr key={payment.id} className="hover:bg-slate-50/60">
                    <td className="whitespace-nowrap px-4 py-3 font-mono text-xs font-medium text-emerald-700">
                      {payment.receiptNo?.trim() || `KH-${payment.id}`}
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-600">
                      {formatDate(payment.createdAt)}
                    </td>
                    {!selectedCustomer && (
                      <td className="px-4 py-3 text-sm text-slate-800">
                        {payment.customer ? (
                          <CustomerNameLink customerId={payment.customer.id}>
                            {payment.customer.name}
                          </CustomerNameLink>
                        ) : (
                          '—'
                        )}
                      </td>
                    )}
                    <td className="px-4 py-3">
                      <span
                        className={`rounded px-2 py-0.5 text-xs font-semibold ${
                          payment.type === 'GIRIS'
                            ? 'bg-emerald-100 text-emerald-800'
                            : 'bg-rose-100 text-rose-800'
                        }`}
                      >
                        {payment.safe == null
                          ? payment.type === 'GIRIS'
                            ? 'Alacak kaydı'
                            : 'Borç kaydı'
                          : payment.type === 'GIRIS'
                            ? 'Tahsilat'
                            : 'Ödeme'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-600">
                      <span className={payment.safe == null ? 'italic text-amber-700' : ''}>
                        {payment.safe?.name ?? 'Kasasız'}
                      </span>
                      {payment.method && (
                        <span className="mt-0.5 block text-xs text-slate-400">
                          {payment.method}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right text-sm font-semibold text-slate-900">
                      {formatMoney(payment.amount)}
                    </td>
                    <td className="max-w-[200px] truncate px-4 py-3 text-sm text-slate-500">
                      {payment.description}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void printPaymentRow(payment)}
                          className="rounded p-1.5 text-slate-400 hover:bg-indigo-50 hover:text-indigo-600"
                          title="Fiş yazdır"
                        >
                          <Printer className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditPayment(payment)}
                          className="rounded p-1.5 text-slate-400 hover:bg-indigo-50 hover:text-indigo-600"
                          title="Düzenle"
                        >
                          <Pencil className="h-4 w-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {editingPayment && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl">
            <div className="mb-4 flex items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-bold text-slate-900">Ödeme Düzenle</h3>
                <p className="mt-0.5 font-mono text-sm text-emerald-700">
                  Fiş: {editingPayment.receiptNo?.trim() || `KH-${editingPayment.id}`}
                </p>
              </div>
              <button
                type="button"
                onClick={closeEditPayment}
                className="rounded p-1 text-slate-400 hover:bg-slate-100"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="space-y-4">
              <div className="relative">
                <label className="field-label">Müşteri</label>
                <InlineCustomerSearchInput
                  value={editCustomerSearch}
                  onChange={(text) => {
                    setEditCustomerSearch(text);
                    if (!text.trim()) setEditCustomer(null);
                  }}
                  onSelect={selectEditCustomer}
                  selectedCustomer={
                    editCustomer
                      ? ({
                          ...editCustomer,
                          creditLimit: 0,
                          balance: 0,
                          createdAt: '',
                          updatedAt: '',
                        } as Customer)
                      : null
                  }
                  inputClassName="field-input"
                  accentClass="emerald"
                />
              </div>
              <div>
                <label className="field-label">İşlem Tipi</label>
                <select
                  value={editType}
                  onChange={(e) => setEditType(e.target.value as 'GIRIS' | 'CIKIS')}
                  className="field-input"
                >
                  <option value="GIRIS">{editKasasiz ? 'Alacak (müşteri lehine)' : 'Tahsilat (Giriş)'}</option>
                  <option value="CIKIS">{editKasasiz ? 'Borç (müşteri aleyhine)' : 'Ödeme (Çıkış)'}</option>
                </select>
              </div>
              <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm">
                <input
                  type="checkbox"
                  checked={editKasasiz}
                  onChange={(e) => setEditKasasiz(e.target.checked)}
                  className="rounded border-amber-400 text-amber-600 focus:ring-amber-500"
                />
                <span className="font-semibold text-amber-900">Kasaya işleme — yalnızca cari</span>
              </label>
              {!editKasasiz && (
                <>
                  <div>
                    <label className="field-label">Ödeme Yöntemi</label>
                    <select
                      value={editMethod}
                      onChange={(e) => setEditMethod(e.target.value as PaymentMethod)}
                      className="field-input"
                    >
                      {PAYMENT_METHODS.map((method) => (
                        <option key={method} value={method}>
                          {method}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="field-label">Kasa</label>
                    <select
                      value={editSafeId}
                      onChange={(e) =>
                        setEditSafeId(e.target.value ? Number(e.target.value) : '')
                      }
                      className="field-input"
                    >
                      <option value="">Kasa seçin</option>
                      {safes.map((safe) => (
                        <option key={safe.id} value={safe.id}>
                          {safe.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </>
              )}
              <PaymentAmountField
                label="Tutar"
                amount={editAmount}
                onAmountChange={setEditAmount}
                currency={editAmountCurrency}
                onCurrencyChange={setEditAmountCurrency}
                usdRate={rates.usd}
                eurRate={rates.eur}
                inputClass="field-input"
              />
              <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-3">
                <PaymentAmountField
                  label="Eklenecek tutar (müşteri sonradan getirdiyse)"
                  amount={editEkTutar}
                  onAmountChange={setEditEkTutar}
                  currency={editEkCurrency}
                  onCurrencyChange={setEditEkCurrency}
                  usdRate={rates.usd}
                  eurRate={rates.eur}
                  inputClass="field-input"
                />
                {Number(editEkTutar) > 0 && Number(editAmount) > 0 && (
                  <p className="mt-2 text-sm font-semibold text-emerald-800">
                    Yeni tutar:{' '}
                    {formatUsd(
                      roundPrice(
                        amountToStoredUsd(Number(editAmount), editAmountCurrency, rates.usd, rates.eur) +
                          amountToStoredUsd(Number(editEkTutar), editEkCurrency, rates.usd, rates.eur)
                      )
                    )}{' '}
                    · kaydedince fiş yeniden basılır
                  </p>
                )}
              </div>
              <div>
                <label className="field-label">Açıklama</label>
                <textarea
                  value={editDescription}
                  onChange={(e) => setEditDescription(e.target.value)}
                  rows={3}
                  className="field-input resize-none"
                />
              </div>
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={handleSaveEdit}
                  disabled={editSubmitting}
                  className="btn btn-secondary flex-1"
                >
                  {editSubmitting ? 'Kaydediliyor...' : 'Kaydet'}
                </button>
                <button
                  type="button"
                  onClick={closeEditPayment}
                  className="btn btn-outline flex-1"
                >
                  İptal
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ProductSearchPopover
        open={f2Modal}
        onClose={closeF2Modal}
        title="Hızlı Müşteri Arama"
        hint="↑↓ · PgUp/Dn · Enter · Esc"
        headerClassName="bg-emerald-600"
        searchQuery={f2.searchQuery}
        onSearchChange={f2.setSearchQuery}
        searchInputRef={f2.searchInputRef}
        listRef={f2.listRef}
        onListScroll={f2.handleListScroll}
        onKeyDown={handleModalKeyDown}
        searchLoading={f2.loading}
        loadingMore={f2.loadingMore}
        footer={
          f2.totalCount > 0
            ? `${f2.results.length} / ${f2.totalCount} müşteri`
            : undefined
        }
        emptyHint="Müşteri kodu veya adı yazın..."
        minKarakter={MUSTERI_ARAMA_MIN_KARAKTER}
        showEmpty={!f2.loading && f2.results.length === 0}
      >
        <F2CustomerList
          customers={f2.results}
          focusedIndex={f2.focusedIndex}
          onFocusIndex={f2.setFocusedIndex}
          onSelect={handleF2Select}
        />
      </ProductSearchPopover>
    </div>
  );
}
