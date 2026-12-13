import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import axios from 'axios';
import { ArrowLeft, Menu } from 'lucide-react';
import Sidebar from './components/Sidebar';
import CurrencyConverter from './components/CurrencyConverter';
import { API_BASE, AUTH_STORAGE_KEY, AUTH_TOKEN_KEY } from './lib/api';
import {
  buildPageUrl,
  formatDocumentTitle,
  getCategoryForPage,
  getDocumentTitle,
  getPageLabel,
  menuCategories,
  parsePageFromUrl,
  type InvoiceFilter,
  type MenuCategoryId,
  type NavigateFn,
  type PageId,
} from './lib/navigation';
import Dashboard from './pages/Dashboard';
import SalesCreate from './pages/SalesCreate';
import Invoices from './pages/Invoices';
import DeletedInvoices from './pages/DeletedInvoices';
import ExpenseCreate from './pages/ExpenseCreate';
import ExpenseList from './pages/ExpenseList';
import ExpenseReport from './pages/ExpenseReport';
import ExpenseCategories from './pages/ExpenseCategories';
import DeletedProducts from './pages/DeletedProducts';
import StockList from './pages/StockList';
import BarcodePrint from './pages/BarcodePrint';
import CustomerList from './pages/CustomerList';
import CustomerCreate from './pages/CustomerCreate';
import CustomerPayment from './pages/CustomerPayment';
import CustomerBalances from './pages/CustomerBalances';
import ProfitReport from './pages/ProfitReport';
import CategoryManager from './pages/CategoryManager';
import BrandModelDefinitions from './pages/BrandModelDefinitions';
import SafeManager from './pages/SafeManager';
import PersonnelManager from './pages/PersonnelManager';
import ProductCreate from './pages/ProductCreate';
import SalesReturn from './pages/SalesReturn';
import PurchaseCreate from './pages/PurchaseCreate';
import StockTransfer from './pages/StockTransfer';
import StockMovements from './pages/StockMovements';
import StockValueReport from './pages/StockValueReport';
import CashFlowReport from './pages/CashFlowReport';
import CustomerStatement from './pages/CustomerStatement';
import CustomerDetail from './pages/CustomerDetail';
import AnalyticsReport from './pages/AnalyticsReport';
import SalesBreakdownReport from './pages/SalesBreakdownReport';
import CompanySettings from './pages/CompanySettings';
import Login from './pages/Login';
import { yetkileriTemizle, yetkileriYukle } from './lib/yetki';
import { AppNavigationContext } from './context/AppNavigationContext';

const F2_ENABLED_PAGES: PageId[] = [
  'sales',
  'invoice-purchase',
  'sales-return',
  'customer-payments',
  'report-customer-statement',
];

const initialOpenMenus = menuCategories.reduce(
  (acc, cat) => {
    acc[cat.id] = false;
    return acc;
  },
  {} as Record<MenuCategoryId, boolean>
);

/**
 * Arayuzde gorunen surum. Derleme sirasinda imaj etiketinden gelir
 * (frontend/Dockerfile -> VITE_APP_VERSION), yerelde calisirken 'dev'.
 *
 * Onceden burada sabit bir yazi vardi ve surum cikarken guncellenmeyi
 * unutuluyordu: v1.9.2 calisirken ekranda v1.8.61 yaziyordu.
 */
const FRONTEND_VERSION =
  (import.meta.env.VITE_APP_VERSION as string | undefined)?.trim() || 'dev';

function App() {
  const initialUrl = parsePageFromUrl();
  const [isLoggedIn, setIsLoggedIn] = useState(
    () => localStorage.getItem(AUTH_STORAGE_KEY) === 'true'
  );
  const [activePage, setActivePage] = useState<PageId>(initialUrl.page);
  const [activeCustomerId, setActiveCustomerId] = useState<number | undefined>(
    initialUrl.customerId
  );
  const [editInvoiceId, setEditInvoiceId] = useState<number | undefined>(
    initialUrl.editInvoiceId
  );
  const [invoiceFilter, setInvoiceFilter] = useState<InvoiceFilter>(initialUrl.invoiceFilter);
  const [preOrderOnly, setPreOrderOnly] = useState(initialUrl.preOrderOnly);
  const [openMenus, setOpenMenus] =
    useState<Record<MenuCategoryId, boolean>>(() => {
      const menus = { ...initialOpenMenus };
      const category = getCategoryForPage(initialUrl.page === 'pre-orders' ? 'sales' : initialUrl.page);
      if (category) menus[category] = true;
      return menus;
    });
  /*
   * Yetkiler yuklendi mi. Sol menu role gore suzuldugu icin yukleme
   * bitmeden cizilirse BOS gorunur: bu sayac yuklenince bir kez artar ve
   * menu yeniden cizilir. Yetkiler bos baslar — ag hatasinda kullaniciya
   * yapamayacagi dugmeler gosterilmesin.
   */
  const [yetkiSurumu, setYetkiSurumu] = useState(0);
  const [f2Trigger, setF2Trigger] = useState(0);
  const [embeddedSalesEditorOpen, setEmbeddedSalesEditorOpen] = useState(false);
  const [dashboardRefreshKey, setDashboardRefreshKey] = useState(0);
  const [notification, setNotification] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [apiVersion, setApiVersion] = useState<string | null>(null);

  const applyRoute = useCallback(
    (parsed: ReturnType<typeof parsePageFromUrl>) => {
      setActivePage(parsed.page);
      setActiveCustomerId(parsed.customerId);
      setEditInvoiceId(parsed.editInvoiceId);
      setMobileNavOpen(false);

      if (parsed.page === 'invoices') {
        setInvoiceFilter(parsed.invoiceFilter);
        setPreOrderOnly(false);
      } else if (parsed.page === 'pre-orders') {
        setPreOrderOnly(true);
        setInvoiceFilter('SATIS');
      } else {
        setPreOrderOnly(parsed.preOrderOnly);
      }

      const category = getCategoryForPage(
        parsed.page === 'pre-orders' ? 'sales' : parsed.page
      );
      if (category) {
        setOpenMenus((prev) => ({ ...prev, [category]: true }));
      }
    },
    []
  );

  const navigateTo: NavigateFn = useCallback(
    (page, options) => {
      if (page === 'dashboard') {
        setDashboardRefreshKey((prev) => prev + 1);
      }

      const mergedOptions: Parameters<typeof buildPageUrl>[1] = {
        invoiceFilter: options?.invoiceFilter,
        preOrderOnly: page === 'pre-orders' || options?.preOrderOnly,
        customerId: options?.customerId,
        editInvoiceId: options?.editInvoiceId,
      };

      if (page === 'invoices') {
        mergedOptions.invoiceFilter = options?.invoiceFilter ?? 'ALL';
        mergedOptions.preOrderOnly = false;
      } else if (page === 'pre-orders') {
        mergedOptions.preOrderOnly = true;
      }

      const nextUrl = buildPageUrl(page, mergedOptions);
      const parsed = parsePageFromUrl();
      const currentParams = new URL(window.location.href).searchParams;
      const nextParams = new URL(nextUrl).searchParams;
      const sameRoute =
        currentParams.get('page') === nextParams.get('page') &&
        (currentParams.get('filter') ?? '') === (nextParams.get('filter') ?? '') &&
        (currentParams.get('preOrder') ?? '') === (nextParams.get('preOrder') ?? '') &&
        (currentParams.get('customerId') ?? '') === (nextParams.get('customerId') ?? '') &&
        (currentParams.get('invoiceId') ?? '') === (nextParams.get('invoiceId') ?? '');

      applyRoute({
        page,
        invoiceFilter:
          page === 'invoices'
            ? (options?.invoiceFilter ?? 'ALL')
            : page === 'pre-orders'
              ? 'SATIS'
              : parsed.invoiceFilter,
        preOrderOnly: page === 'pre-orders' || (options?.preOrderOnly ?? false),
        customerId: options?.customerId,
        editInvoiceId: options?.editInvoiceId,
      });

      if (options?.replace || sameRoute) {
        window.history.replaceState({ app: true }, '', nextUrl);
      } else {
        window.history.pushState({ app: true }, '', nextUrl);
      }
    },
    [applyRoute]
  );

  /**
   * Sayfa içi gömülü görünüm açıkken geri tuşunu o görünüme bağlar.
   * Aksi hâlde `history.back()` sayfayı tamamen değiştiriyor, iade ekranındaki
   * müşteri/ürün seçimi kayboluyor ve kullanıcı ana sayfaya düşüyordu.
   */
  const backHandlerRef = useRef<(() => boolean) | null>(null);
  const registerBackHandler = useCallback(
    (handler: (() => boolean) | null) => {
      backHandlerRef.current = handler;
    },
    []
  );

  const goBack = useCallback(() => {
    if (backHandlerRef.current?.()) return;
    if (window.history.length > 1) {
      window.history.back();
      return;
    }
    if (activePage !== 'dashboard' || editInvoiceId) {
      navigateTo('dashboard', { replace: true });
    }
  }, [activePage, editInvoiceId, navigateTo]);

  const showBackButton =
    activePage !== 'dashboard' || editInvoiceId != null;

  const formattedDateLong = useMemo(
    () =>
      new Intl.DateTimeFormat('tr-TR', {
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      }).format(new Date()),
    []
  );

  const formattedDateShort = useMemo(
    () =>
      new Intl.DateTimeFormat('tr-TR', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }).format(new Date()),
    []
  );

  const showNotification = useCallback(
    (type: 'success' | 'error', message: string) => {
      setNotification({ type, message });
      setTimeout(() => setNotification(null), 4000);
    },
    []
  );

  const navigationValue = useMemo(
    () => ({
      navigateTo,
      navigateToCustomer: (customerId: number) => {
        navigateTo('customer-detail', { customerId });
      },
      goBack,
      registerBackHandler,
      f2Trigger,
      setF2ContextActive: setEmbeddedSalesEditorOpen,
    }),
    [navigateTo, goBack, registerBackHandler, f2Trigger]
  );

  const toggleMenu = useCallback((id: MenuCategoryId) => {
    setOpenMenus((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);

  const handleLoginSuccess = useCallback(() => {
    localStorage.setItem(AUTH_STORAGE_KEY, 'true');
    setIsLoggedIn(true);
  }, []);

  const handleLogout = useCallback(() => {
    localStorage.removeItem(AUTH_STORAGE_KEY);
    localStorage.removeItem(AUTH_TOKEN_KEY);
    setIsLoggedIn(false);
    navigateTo('dashboard', { replace: true });
  }, [navigateTo]);

  useEffect(() => {
    if (!isLoggedIn) {
      document.title = formatDocumentTitle('Giriş');
      return;
    }

    document.title = getDocumentTitle(activePage, {
      invoiceFilter,
      preOrderOnly,
      editInvoiceId,
    });
  }, [isLoggedIn, activePage, invoiceFilter, preOrderOnly, editInvoiceId]);

  useEffect(() => {
    if (!isLoggedIn) {
      yetkileriTemizle();
      return;
    }
    let iptal = false;
    void yetkileriYukle().then(() => {
      if (!iptal) setYetkiSurumu((n) => n + 1);
    });
    return () => {
      iptal = true;
    };
  }, [isLoggedIn]);

  useEffect(() => {
    if (!isLoggedIn) return;

    let cancelled = false;
    void axios
      .get<{ success: boolean; data: { version: string } }>(`${API_BASE}/api/version`)
      .then((response) => {
        if (!cancelled && response.data.success) {
          setApiVersion(response.data.data.version);
        }
      })
      .catch(() => {
        if (!cancelled) setApiVersion(null);
      });

    return () => {
      cancelled = true;
    };
  }, [isLoggedIn]);

  useEffect(() => {
    if (!isLoggedIn) return;

    const handlePopState = () => {
      applyRoute(parsePageFromUrl());
    };

    window.addEventListener('popstate', handlePopState);
    window.history.replaceState({ app: true }, '', window.location.href);

    return () => window.removeEventListener('popstate', handlePopState);
  }, [isLoggedIn, applyRoute]);

  useEffect(() => {
    if (!isLoggedIn) return;

    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'F2') {
        event.preventDefault();
        if (!F2_ENABLED_PAGES.includes(activePage) && !embeddedSalesEditorOpen) {
          showNotification(
            'error',
            'F2 yalnızca Satış, Alış, Satış İade, Tahsilat/Ödeme ve Müşteri Ekstre ekranlarında çalışır.'
          );
          return;
        }
        setF2Trigger((prev) => prev + 1);
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [isLoggedIn, activePage, embeddedSalesEditorOpen, showNotification]);

  useEffect(() => {
    if (!mobileNavOpen) {
      document.body.style.overflow = '';
      return;
    }

    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, [mobileNavOpen]);

  const handleDataChange = useCallback(() => {
    setDashboardRefreshKey((prev) => prev + 1);
  }, []);

  const pageContent = useMemo(() => {
    switch (activePage) {
      case 'dashboard':
        return (
          <Dashboard
            refreshKey={dashboardRefreshKey}
            initialEditInvoiceId={editInvoiceId}
            onNotify={showNotification}
            onDataChange={handleDataChange}
          />
        );
      case 'sales':
        return (
          <SalesCreate
            f2Trigger={f2Trigger}
            onNotify={showNotification}
            onDataChange={handleDataChange}
          />
        );
      case 'sales-return':
        return (
          <SalesReturn
            f2Trigger={f2Trigger}
            onNotify={showNotification}
            onDataChange={handleDataChange}
          />
        );
      case 'product-create':
        return <ProductCreate onNotify={showNotification} />;
      case 'invoice-purchase':
        return (
          <PurchaseCreate
            f2Trigger={f2Trigger}
            onNotify={showNotification}
            onDataChange={handleDataChange}
          />
        );
      case 'invoices':
        return (
          <Invoices
            key={`${invoiceFilter}-${preOrderOnly}-${dashboardRefreshKey}`}
            pageId="invoices"
            refreshKey={dashboardRefreshKey}
            initialFilter={invoiceFilter}
            preOrderOnly={preOrderOnly}
            initialEditInvoiceId={editInvoiceId}
            title={preOrderOnly ? 'Ön Siparişler' : 'Fatura Listesi'}
            description={
              preOrderOnly
                ? 'Stok düşümü yapılmamış bekleyen satış siparişleri'
                : 'Satış, alış ve iade faturaları — görüntüle ve düzenle'
            }
            onNotify={showNotification}
            onDataChange={handleDataChange}
          />
        );
      case 'expense-create':
        return <ExpenseCreate onNotify={showNotification} onNavigate={navigateTo} />;
      case 'expenses':
        return <ExpenseList onNotify={showNotification} onNavigate={navigateTo} />;
      case 'expense-report':
        return <ExpenseReport onNotify={showNotification} />;
      case 'expense-categories':
        return <ExpenseCategories onNotify={showNotification} />;
      case 'deleted-invoices':
        return (
          <DeletedInvoices
            onNotify={showNotification}
            onDataChange={handleDataChange}
          />
        );
      case 'deleted-products':
        return (
          <DeletedProducts
            onNotify={showNotification}
            onDataChange={handleDataChange}
          />
        );
      case 'pre-orders':
        return (
          <Invoices
            key={`pre-orders-${dashboardRefreshKey}`}
            pageId="pre-orders"
            refreshKey={dashboardRefreshKey}
            preOrderOnly
            initialEditInvoiceId={editInvoiceId}
            initialFilter="SATIS"
            title="Ön Siparişler"
            description="Stok düşümü yapılmamış bekleyen satış siparişleri"
            onNotify={showNotification}
            onDataChange={handleDataChange}
          />
        );
      case 'stock-list':
        return <StockList onNotify={showNotification} />;
      case 'stock-transfer':
        return (
          <StockTransfer
            onNotify={showNotification}
            onDataChange={handleDataChange}
          />
        );
      case 'stock-movements':
        return <StockMovements />;
      case 'barcode-label':
        return <BarcodePrint />;
      case 'customer-list':
        return <CustomerList onNotify={showNotification} />;
      case 'customer-create':
        return (
          <CustomerCreate onNotify={showNotification} onNavigate={navigateTo} />
        );
      case 'customer-detail':
        if (!activeCustomerId) {
          return <CustomerList onNotify={showNotification} />;
        }
        return (
          <CustomerDetail
            customerId={activeCustomerId}
            initialEditInvoiceId={editInvoiceId}
            onNavigate={navigateTo}
            onNotify={showNotification}
            onDataChange={handleDataChange}
          />
        );
      case 'customer-payments':
        return (
          <CustomerPayment
            f2Trigger={f2Trigger}
            initialCustomerId={activeCustomerId}
            onNotify={showNotification}
            onDataChange={handleDataChange}
          />
        );
      case 'customer-balance':
        return <CustomerBalances />;
      case 'report-sales':
        return <ProfitReport />;
      case 'report-sales-breakdown':
        return <SalesBreakdownReport onNotify={showNotification} />;
      case 'report-analytics':
        return <AnalyticsReport />;
      case 'report-stock-value':
        return <StockValueReport />;
      case 'report-cash-flow':
        return <CashFlowReport />;
      case 'report-customer-statement':
        return (
          <CustomerStatement
            initialCustomerId={activeCustomerId}
            f2Trigger={f2Trigger}
            onNotify={showNotification}
          />
        );
      case 'def-products':
        return (
          <StockList
            onNotify={showNotification}
            title="Ürün Tanımları"
            subtitle="Ürün adı, fiyat ve stok düzenleme · silme · Excel isteğe bağlı"
          />
        );
      case 'def-categories':
        return <CategoryManager onNotify={showNotification} />;
      case 'def-brands':
        return <BrandModelDefinitions kind="MARKA" onNotify={showNotification} />;
      case 'def-models':
        return <BrandModelDefinitions kind="MODEL" onNotify={showNotification} />;
      case 'def-safes':
        return <SafeManager />;
      case 'settings-company':
        return <CompanySettings />;
      case 'def-users':
        return <PersonnelManager />;
      default:
        return null;
    }
  }, [
    activePage,
    activeCustomerId,
    f2Trigger,
    showNotification,
    dashboardRefreshKey,
    handleDataChange,
    navigateTo,
    invoiceFilter,
    preOrderOnly,
    editInvoiceId,
  ]);

  if (!isLoggedIn) {
    return <Login onLoginSuccess={handleLoginSuccess} />;
  }

  return (
    <AppNavigationContext.Provider value={navigationValue}>
    <div className="flex h-[100dvh] overflow-hidden bg-slate-100 text-slate-900 print:block print:h-auto print:overflow-visible print:bg-white">
      {notification && (
        <div
          className={`fixed z-[60] px-4 py-3 text-sm font-medium text-white shadow-lg print:hidden sm:text-base ${
            notification.type === 'success' ? 'bg-emerald-600' : 'bg-red-600'
          } bottom-4 left-4 right-4 rounded-lg sm:bottom-auto sm:left-auto sm:right-4 sm:top-4 sm:max-w-md`}
        >
          {notification.message}
        </div>
      )}

      {mobileNavOpen && (
        <button
          type="button"
          className="fixed inset-0 z-40 bg-slate-950/60 backdrop-blur-[2px] lg:hidden"
          aria-label="Menüyü kapat"
          onClick={() => setMobileNavOpen(false)}
        />
      )}

      <Sidebar
        /* Yetkiler gelince menu yeniden cizilsin — kalemler role gore suzuluyor */
        key={`menu-${yetkiSurumu}`}
        activePage={activePage}
        openMenus={openMenus}
        mobileOpen={mobileNavOpen}
        appVersion={FRONTEND_VERSION}
        apiVersion={apiVersion}
        onToggleMenu={toggleMenu}
        onLogout={handleLogout}
        onMobileClose={() => setMobileNavOpen(false)}
        onNavigateHome={() => navigateTo('dashboard')}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col print:block print:min-w-0">
        <header className="sticky top-0 z-30 shrink-0 border-b border-slate-200 bg-white shadow-sm print:hidden">
          <div className="flex flex-col gap-3 px-3 py-2 sm:px-5 sm:py-2">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <button
                  type="button"
                  onClick={() => setMobileNavOpen(true)}
                  className="rounded-lg border border-slate-200 p-2 text-slate-600 hover:bg-slate-50 lg:hidden"
                  aria-label="Menüyü aç"
                >
                  <Menu className="h-5 w-5" />
                </button>
                {showBackButton && (
                  <button
                    type="button"
                    onClick={goBack}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
                    title="Geri"
                  >
                    <ArrowLeft className="h-4 w-4" />
                    <span className="hidden sm:inline">Geri</span>
                  </button>
                )}
                <div className="min-w-0">
                  {showBackButton && activePage !== 'dashboard' && (
                    <p className="truncate text-sm font-semibold text-slate-800">
                      {getPageLabel(activePage)}
                    </p>
                  )}
                  <p className="truncate text-xs text-slate-500 sm:hidden">
                    {formattedDateShort}
                  </p>
                  <p className="hidden truncate text-sm text-slate-500 sm:block">
                    {formattedDateLong}
                  </p>
                </div>
              </div>

              <div className="flex flex-col items-end gap-1 sm:flex-row sm:items-center sm:gap-2">
                <CurrencyConverter />
                {/* Sürüm bilgisi buradan kaldırıldı; sol menünün altında
                    tek yerde gösteriliyor. Üst şerit günlük işte kullanılan
                    bilgilere ayrıldı. */}
                <div className="hidden rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-center lg:block lg:px-4 lg:py-2">
                  <span className="text-xs font-semibold text-emerald-700 lg:text-sm">
                    Tutarlar: USD ($)
                  </span>
                </div>
              </div>
            </div>
          </div>
        </header>

        {/* Tek dikey kaydırma alanı — pencere kaydırma çubuğu oluşmaz */}
        <main className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-3 sm:p-4 lg:p-5 print:h-auto print:overflow-visible print:p-0">
          {pageContent}
        </main>
      </div>
    </div>
    </AppNavigationContext.Provider>
  );
}

export default App;
