import { useEffect, useMemo, useRef, useState } from "react";
import { useRoute } from "wouter";
import {
  Building2,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  CreditCard,
  Download,
  Eye,
  FileCode2,
  FileText,
  Loader2,
  Mail,
  Moon,
  Phone,
  QrCode,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sun,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { useIsMobile } from "@/hooks/useMobile";
import { useTableSort } from "@/hooks/useTableSort";
import { MobilePdfQuickLookSheet } from "@/components/MobilePdfCanvasViewer";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

// ─── Types ────────────────────────────────────────────────────────────────────

interface CurrencyTotalEntry {
  currency: string;
  amount: number;
}

interface PortalInvoiceRow {
  id: number;
  series: string;
  number: string;
  displayNumber: string;
  issueDate: string;
  dueDate: string | null;
  currency: string;
  subtotal: number;
  totalVAT: number;
  total: number;
  paidAmount: number;
  remainingAmount: number;
  paymentState: "paid" | "partial" | "unpaid" | "cancelled";
  status: string;
  isOverdue: boolean;
  spvStatus: string | null;
  spvIndex: string | null;
  notes: string | null;
  beneficiaryName: string;
  iban: string;
  bank: string;
  paymentReference: string;
  epcQrDataUrl: string | null;
  stripePaymentUrl: string | null;
  canCreateStripeCheckout: boolean;
  allowXmlDownload: boolean;
  pdfPreviewUrl: string;
  pdfDownloadUrl: string;
  xmlDownloadUrl: string | null;
}

interface PortalProformaRow {
  id: number;
  series: string;
  number: string;
  displayNumber: string;
  issueDate: string;
  dueDate: string | null;
  validUntil: string | null;
  currency: string;
  subtotal: number;
  totalVAT: number;
  total: number;
  status: string;
  convertedEmittedInvoiceId: number | null;
  notes: string | null;
  beneficiaryName: string;
  iban: string;
  bank: string;
  paymentReference: string;
  epcQrDataUrl: string | null;
  pdfPreviewUrl: string;
  pdfDownloadUrl: string;
}

interface PortalSubscriptionRow {
  id: number;
  serviceName: string;
  contractRef: string | null;
  quantity: number;
  unit: string;
  unitPrice: number;
  lineTotalNet: number;
  tariffCurrency: "EUR" | "RON" | "USD" | "GBP";
  billingCurrency: "RON" | "EUR" | "USD" | "GBP";
  vatRate: number;
  frequency: string;
  billingDay: number;
  nextBillingDate: string;
}

interface PaymentModalTarget {
  kind: "invoice" | "proforma";
  id: number;
  displayNumber: string;
  amountToPay: number;
  currency: string;
  beneficiaryName: string;
  iban: string;
  bank: string;
  paymentReference: string;
  epcQrDataUrl: string | null;
  stripePaymentUrl: string | null;
  canCreateStripeCheckout: boolean;
}

// ─── Formatting Helpers ───────────────────────────────────────────────────────

const FREQUENCY_LABELS_RO: Record<string, string> = {
  daily: "Zilnic",
  weekly: "Săptămânal",
  biweekly: "La 2 săptămâni",
  monthly: "Lunar",
  bimonthly: "La 2 luni",
  quarterly: "Trimestrial",
  semiannual: "Semestrial",
  yearly: "Anual",
};

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatMoneyRo(amount: number, currency = "RON"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatIbanSpaced(raw?: string | null): string {
  const clean = String(raw || "")
    .replace(/\s+/g, "")
    .toUpperCase();
  if (!clean) return "—";
  return clean.replace(/(.{4})/g, "$1 ").trim();
}

function extractTokenFromLocation(): string {
  if (typeof window === "undefined") return "";
  const m = window.location.pathname.match(/\/portal-client\/([^/?#]+)/);
  return m?.[1] ? decodeURIComponent(m[1]) : "";
}

// ─── Component ────────────────────────────────────────────────────────────────

export default function ClientSelfServicePortal() {
  const [, routeParams] = useRoute("/portal-client/:token");
  const token = useMemo(
    () => (routeParams?.token ? routeParams.token : extractTokenFromLocation()),
    [routeParams?.token]
  );

  const isMobile = useIsMobile();
  const portalApi = (trpc as any).clientPortal;

  // Standalone Light / Dark Mode management (works even outside dashboard ThemeProvider)
  const [isDark, setIsDark] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      const saved =
        localStorage.getItem("portal_client_theme") ||
        localStorage.getItem("theme");
      if (saved === "dark") return true;
      if (saved === "light") return false;
    } catch {
      /* ignore storage access */
    }
    return document.documentElement.classList.contains("dark");
  });

  useEffect(() => {
    const root = document.documentElement;
    if (isDark) {
      root.classList.add("dark");
    } else {
      root.classList.remove("dark");
    }
    try {
      localStorage.setItem("portal_client_theme", isDark ? "dark" : "light");
    } catch {
      /* ignore */
    }
  }, [isDark]);

  // URL Deep-link query params (?invoice=123, ?proforma=45, ?stripe=success)
  const initialUrlState = useMemo(() => {
    if (typeof window === "undefined") {
      return {
        focusInvoiceId: null as number | null,
        focusProformaId: null as number | null,
        stripeStatus: null as string | null,
      };
    }
    const qs = new URLSearchParams(window.location.search);
    const invId = parseInt(qs.get("invoice") || "", 10);
    const profId = parseInt(qs.get("proforma") || "", 10);
    return {
      focusInvoiceId: Number.isFinite(invId) && invId > 0 ? invId : null,
      focusProformaId: Number.isFinite(profId) && profId > 0 ? profId : null,
      stripeStatus: qs.get("stripe"),
    };
  }, []);

  const [activeTab, setActiveTab] = useState<"invoices" | "proformas">(() =>
    initialUrlState.focusProformaId && !initialUrlState.focusInvoiceId
      ? "proformas"
      : "invoices"
  );
  const [showStripeBanner, setShowStripeBanner] = useState<boolean>(
    initialUrlState.stripeStatus === "success"
  );
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<"all" | "open" | "paid">(
    "all"
  );
  const [page, setPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState(15);

  // Instant Payment Modal state
  const [paymentModal, setPaymentModal] = useState<PaymentModalTarget | null>(
    null
  );
  const [copiedField, setCopiedField] = useState<string | null>(null);

  // PDF Preview state (MobilePdfQuickLookSheet on <768px, clean Dialog on >=768px)
  const [pdfPreview, setPdfPreview] = useState<{
    isOpen: boolean;
    title: string;
    pdfUrl: string | null;
    filename: string;
    blob: Blob | null;
    blobUrl: string | null;
    loading: boolean;
    error: string | null;
  }>({
    isOpen: false,
    title: "",
    pdfUrl: null,
    filename: "Document.pdf",
    blob: null,
    blobUrl: null,
    loading: false,
    error: null,
  });
  const blobUrlRef = useRef<string | null>(null);

  // Queries & Mutations
  const overviewQuery = portalApi.getPublicOverview.useQuery(
    { token },
    {
      enabled: Boolean(token && token.length >= 10),
      retry: false,
      refetchOnWindowFocus: false,
    }
  );

  const stripeCheckoutMut = portalApi.createPublicStripeCheckout.useMutation({
    onSuccess: (res: { url: string }) => {
      if (res?.url) {
        window.location.assign(res.url);
      }
    },
    onError: (err: any) => {
      toast.error(
        err?.message || "Nu s-a putut deschide sesiunea de plată cu cardul."
      );
    },
  });

  const data = overviewQuery.data as
    | {
        portal: {
          token: string;
          allowXmlDownload: boolean;
          accessCount: number;
          todayIso: string;
        };
        supplier: {
          name: string;
          cui: string;
          regCom: string;
          address: string;
          city: string;
          county: string;
          country: string;
          phone: string;
          email: string;
          themeColor: string;
          logoUrl: string | null;
          logoHasBackground: boolean;
          logoBgColor: string;
          bankAccounts: Array<{ iban: string; bank: string; currency: string }>;
          stripeEnabled: boolean;
        };
        client: {
          id: number | null;
          name: string;
          cui: string | null;
          regCom: string | null;
          address: string | null;
          city: string | null;
          country: string | null;
          email: string | null;
          phone: string | null;
        };
        kpis: {
          unpaidByCurrency: CurrencyTotalEntry[];
          unpaidInvoicesCount: number;
          paidByCurrency: CurrencyTotalEntry[];
          paidInvoicesCount: number;
          activeSubscriptionsByCurrency: CurrencyTotalEntry[];
          activeSubscriptionsCount: number;
          latestInvoice: {
            id: number;
            displayNumber: string;
            issueDate: string;
            total: number;
            currency: string;
            paymentState: "paid" | "partial" | "unpaid" | "cancelled";
          } | null;
        };
        subscriptions: PortalSubscriptionRow[];
        invoices: PortalInvoiceRow[];
        proformas: PortalProformaRow[];
      }
    | undefined;

  const accentColor = data?.supplier?.themeColor || "#0071e3";

  // Unified rows for active tab (`Facturi Fiscale` | `Proforme`)
  const normalizedTableRows = useMemo(() => {
    if (!data) return [];
    if (activeTab === "invoices") {
      return (data.invoices || []).map((inv) => {
        const stateRank =
          inv.isOverdue
            ? 1
            : inv.paymentState === "partial"
              ? 2
              : inv.paymentState === "unpaid"
                ? 3
                : inv.paymentState === "paid"
                  ? 4
                  : 5;
        return {
          rowKind: "invoice" as const,
          id: inv.id,
          displayNumber: inv.displayNumber,
          issueDate: inv.issueDate,
          dueDate: inv.dueDate || "",
          currency: inv.currency,
          total: inv.total,
          remainingAmount: inv.remainingAmount,
          paidAmount: inv.paidAmount,
          stateRank,
          isFocused: initialUrlState.focusInvoiceId === inv.id,
          canPay:
            inv.paymentState !== "paid" &&
            inv.paymentState !== "cancelled" &&
            inv.remainingAmount > 0.05 &&
            Boolean(
              inv.iban || inv.stripePaymentUrl || inv.canCreateStripeCheckout
            ),
          rawInvoice: inv,
          rawProforma: null as PortalProformaRow | null,
        };
      });
    }

    return (data.proformas || []).map((prof) => {
      const remaining =
        prof.status === "converted" || prof.status === "cancelled"
          ? 0
          : prof.total;
      const stateRank =
        prof.status === "sent"
          ? 1
          : prof.status === "converted"
            ? 2
            : prof.status === "expired"
              ? 3
              : 4;
      return {
        rowKind: "proforma" as const,
        id: prof.id,
        displayNumber: prof.displayNumber,
        issueDate: prof.issueDate,
        dueDate: prof.validUntil || prof.dueDate || "",
        currency: prof.currency,
        total: prof.total,
        remainingAmount: remaining,
        paidAmount: prof.status === "converted" ? prof.total : 0,
        stateRank,
        isFocused: initialUrlState.focusProformaId === prof.id,
        canPay:
          prof.status !== "converted" &&
          prof.status !== "cancelled" &&
          prof.total > 0.05 &&
          Boolean(prof.iban),
        rawInvoice: null as PortalInvoiceRow | null,
        rawProforma: prof,
      };
    });
  }, [
    data,
    activeTab,
    initialUrlState.focusInvoiceId,
    initialUrlState.focusProformaId,
  ]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return normalizedTableRows.filter((row) => {
      if (statusFilter === "open" && row.remainingAmount <= 0.05) return false;
      if (statusFilter === "paid" && row.remainingAmount > 0.05) return false;
      if (!q) return true;
      return (
        row.displayNumber.toLowerCase().includes(q) ||
        row.issueDate.toLowerCase().includes(q) ||
        row.dueDate.toLowerCase().includes(q) ||
        row.currency.toLowerCase().includes(q)
      );
    });
  }, [normalizedTableRows, search, statusFilter]);

  useEffect(() => {
    setPage(1);
  }, [activeTab, search, statusFilter, rowsPerPage]);

  const { sortedData, handleSort, getSortIcon } = useTableSort(
    filteredRows,
    `client_portal_${activeTab}`
  );

  const totalPages = Math.max(1, Math.ceil(sortedData.length / rowsPerPage));
  const safePage = Math.min(page, totalPages);
  const paginatedRows = useMemo(() => {
    const start = (safePage - 1) * rowsPerPage;
    return sortedData.slice(start, start + rowsPerPage);
  }, [sortedData, safePage, rowsPerPage]);

  // Copy helper
  const handleCopyText = async (value: string, label: string, key: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(key);
      toast.success(`${label} a fost copiat.`);
      setTimeout(() => {
        setCopiedField((cur) => (cur === key ? null : cur));
      }, 1800);
    } catch {
      toast.error("Nu s-a putut copia în clipboard.");
    }
  };

  // PDF Preview & Download handlers
  const openPdfPreview = async (
    url: string,
    title: string,
    filename: string
  ) => {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    setPdfPreview({
      isOpen: true,
      title,
      pdfUrl: url,
      filename,
      blob: null,
      blobUrl: null,
      loading: true,
      error: null,
    });

    try {
      const res = await fetch(url);
      if (!res.ok) {
        let msg = `Documentul nu a putut fi încărcat (${res.status})`;
        try {
          const j = await res.json();
          if (j?.error) msg = j.error;
        } catch {
          /* ignore */
        }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      blobUrlRef.current = objUrl;
      setPdfPreview((prev) => ({
        ...prev,
        blob,
        blobUrl: objUrl,
        loading: false,
        error: null,
      }));
    } catch (err: any) {
      setPdfPreview((prev) => ({
        ...prev,
        loading: false,
        error: err?.message || "Eroare la generarea PDF-ului.",
      }));
    }
  };

  const closePdfPreview = () => {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    setPdfPreview((prev) => ({
      ...prev,
      isOpen: false,
      blob: null,
      blobUrl: null,
    }));
  };

  useEffect(() => {
    return () => {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
      }
    };
  }, []);

  const triggerDirectDownload = async (url: string, filename: string) => {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        let msg = "Fișierul nu a putut fi descărcat.";
        try {
          const j = await res.json();
          if (j?.error) msg = j.error;
        } catch {
          /* ignore */
        }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(objUrl);
    } catch (err: any) {
      toast.error(err?.message || "Descărcarea nu a reușit.");
    }
  };

  const openPaymentModalForRow = (row: (typeof normalizedTableRows)[number]) => {
    if (row.rowKind === "invoice" && row.rawInvoice) {
      const inv = row.rawInvoice;
      setPaymentModal({
        kind: "invoice",
        id: inv.id,
        displayNumber: inv.displayNumber,
        amountToPay: inv.remainingAmount,
        currency: inv.currency,
        beneficiaryName: inv.beneficiaryName,
        iban: inv.iban,
        bank: inv.bank,
        paymentReference: inv.paymentReference,
        epcQrDataUrl: inv.epcQrDataUrl,
        stripePaymentUrl: inv.stripePaymentUrl,
        canCreateStripeCheckout: inv.canCreateStripeCheckout,
      });
      return;
    }
    if (row.rowKind === "proforma" && row.rawProforma) {
      const prof = row.rawProforma;
      setPaymentModal({
        kind: "proforma",
        id: prof.id,
        displayNumber: prof.displayNumber,
        amountToPay: prof.total,
        currency: prof.currency,
        beneficiaryName: prof.beneficiaryName,
        iban: prof.iban,
        bank: prof.bank,
        paymentReference: prof.paymentReference,
        epcQrDataUrl: prof.epcQrDataUrl,
        stripePaymentUrl: null,
        canCreateStripeCheckout: false,
      });
    }
  };

  const handlePayWithStripe = (target: PaymentModalTarget) => {
    if (target.stripePaymentUrl) {
      window.location.assign(target.stripePaymentUrl);
      return;
    }
    if (target.kind === "invoice" && target.canCreateStripeCheckout) {
      stripeCheckoutMut.mutate({
        token,
        invoiceId: target.id,
        origin:
          typeof window !== "undefined" ? window.location.origin : undefined,
      });
    }
  };

  const renderStatusBadge = (row: (typeof normalizedTableRows)[number]) => {
    if (row.rowKind === "invoice" && row.rawInvoice) {
      const inv = row.rawInvoice;
      if (inv.paymentState === "cancelled") {
        return (
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-600 border border-slate-200 dark:bg-[#2c2c2e] dark:text-[#98989d] dark:border-white/10">
            Anulată
          </span>
        );
      }
      if (inv.paymentState === "paid") {
        return (
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/45 dark:text-emerald-300 dark:border-emerald-800/70">
            Achitată
          </span>
        );
      }
      if (inv.isOverdue) {
        return (
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950/45 dark:text-rose-300 dark:border-rose-800/70">
            Scadență depășită
          </span>
        );
      }
      if (inv.paymentState === "partial") {
        return (
          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/45 dark:text-amber-300 dark:border-amber-800/70">
            Achitată parțial
          </span>
        );
      }
      return (
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-blue-50 text-blue-700 border border-blue-200 dark:bg-blue-950/45 dark:text-blue-300 dark:border-blue-800/70">
          De plată
        </span>
      );
    }

    const prof = row.rawProforma!;
    if (prof.status === "converted") {
      return (
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/45 dark:text-emerald-300 dark:border-emerald-800/70">
          Facturată
        </span>
      );
    }
    if (prof.status === "cancelled") {
      return (
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-slate-100 text-slate-600 border border-slate-200 dark:bg-[#2c2c2e] dark:text-[#98989d] dark:border-white/10">
          Anulată
        </span>
      );
    }
    if (prof.status === "expired") {
      return (
        <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950/45 dark:text-amber-300 dark:border-amber-800/70">
          Expirată
        </span>
      );
    }
    return (
      <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-blue-50 text-blue-700 border border-blue-200 dark:bg-blue-950/45 dark:text-blue-300 dark:border-blue-800/70">
        Activă
      </span>
    );
  };

  // Loading & Error States
  if (!token || token.length < 10) {
    return (
      <div className="min-h-screen apple-canvas flex items-center justify-center p-4 font-sans">
        <div className="apple-surface max-w-md w-full p-6 text-center space-y-3">
          <div className="w-11 h-11 rounded-full bg-rose-500/10 text-rose-600 dark:text-rose-400 mx-auto flex items-center justify-center">
            <ShieldAlert className="w-5 h-5" />
          </div>
          <h1 className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
            Link portal invalid
          </h1>
          <p className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
            Solicită furnizorului tău un link actualizat de acces la Portalul
            Client.
          </p>
        </div>
      </div>
    );
  }

  if (overviewQuery.isLoading) {
    return (
      <div className="min-h-screen apple-canvas flex items-center justify-center p-4 font-sans">
        <div className="flex flex-col items-center gap-2.5 text-[#6e6e73] dark:text-[#98989d]">
          <Loader2 className="w-7 h-7 animate-spin text-[#0071e3]" />
          <span className="text-[13px] font-medium">
            Se încarcă Portalul Client…
          </span>
        </div>
      </div>
    );
  }

  if (overviewQuery.error || !data) {
    return (
      <div className="min-h-screen apple-canvas flex items-center justify-center p-4 font-sans">
        <div className="apple-surface max-w-md w-full p-6 text-center space-y-3">
          <div className="w-11 h-11 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 mx-auto flex items-center justify-center">
            <ShieldAlert className="w-5 h-5" />
          </div>
          <h1 className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
            Portal indisponibil
          </h1>
          <p className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
            {overviewQuery.error?.message ||
              "Link-ul de acces a fost dezactivat sau regenerat de furnizor."}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      style={{ "--tenant-theme-color": accentColor } as React.CSSProperties}
      className="min-h-screen apple-canvas text-[#1d1d1f] dark:text-[#f5f5f7] font-sans"
    >
      {/* Top Bar: Supplier Identity + Client Welcome Badge + Circular Icon-Only Controls */}
      <header className="sticky top-0 z-30 glass-sm border-b border-black/[0.06] dark:border-white/[0.08]">
        <div
          className="max-w-[1320px] mx-auto px-3.5 sm:px-6 py-3 flex items-center justify-between gap-3 flex-wrap"
          style={{
            paddingTop: "calc(env(safe-area-inset-top, 0px) + 12px)",
          }}
        >
          <div className="flex items-center gap-3 min-w-0">
            {data.supplier.logoUrl ? (
              <div
                className="w-10 h-10 rounded-xl shrink-0 flex items-center justify-center overflow-hidden border border-black/[0.06] dark:border-white/[0.1]"
                style={{
                  backgroundColor: data.supplier.logoHasBackground
                    ? data.supplier.logoBgColor
                    : "#ffffff",
                }}
              >
                <img
                  src={data.supplier.logoUrl}
                  alt={data.supplier.name}
                  className="max-w-full max-h-full object-contain p-1"
                />
              </div>
            ) : (
              <div
                className="w-10 h-10 rounded-xl shrink-0 flex items-center justify-center text-white shadow-xs"
                style={{ backgroundColor: accentColor }}
              >
                <Building2 className="w-5 h-5" />
              </div>
            )}

            <div className="min-w-0">
              <h1 className="text-[17px] sm:text-[20px] font-bold tracking-[-0.02em] text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                {data.supplier.name}
              </h1>
              <div className="flex items-center flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
                {data.supplier.cui && <span>CIF {data.supplier.cui}</span>}
                {data.supplier.phone && (
                  <a
                    href={`tel:${data.supplier.phone}`}
                    className="inline-flex items-center gap-1 hover:text-[#1d1d1f] dark:hover:text-white"
                  >
                    <Phone className="w-3 h-3" />
                    <span>{data.supplier.phone}</span>
                  </a>
                )}
                {data.supplier.email && (
                  <a
                    href={`mailto:${data.supplier.email}`}
                    className="inline-flex items-center gap-1 hover:text-[#1d1d1f] dark:hover:text-white truncate max-w-[220px]"
                  >
                    <Mail className="w-3 h-3 shrink-0" />
                    <span className="truncate">{data.supplier.email}</span>
                  </a>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 ml-auto">
            <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white/80 dark:bg-[#2c2c2e]/90 border border-black/[0.06] dark:border-white/[0.1] text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] max-w-[230px] sm:max-w-[320px]">
              <ShieldCheck
                className="w-3.5 h-3.5 shrink-0"
                style={{ color: accentColor }}
              />
              <span className="truncate">{data.client.name}</span>
            </div>

            <button
              type="button"
              onClick={() => overviewQuery.refetch()}
              disabled={overviewQuery.isFetching}
              title="Actualizează datele portalului"
              aria-label="Actualizează datele portalului"
              className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              <RefreshCw
                className={`w-4 h-4 ${overviewQuery.isFetching ? "animate-spin" : ""}`}
              />
            </button>

            <button
              type="button"
              onClick={() => setIsDark((prev) => !prev)}
              title={
                isDark
                  ? "Comută pe modul luminos"
                  : "Comută pe modul întunecat"
              }
              aria-label={
                isDark
                  ? "Comută pe modul luminos"
                  : "Comută pe modul întunecat"
              }
              className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              {isDark ? (
                <Sun className="w-4 h-4" />
              ) : (
                <Moon className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-[1320px] mx-auto px-3.5 sm:px-6 py-4 sm:py-6 space-y-4 min-w-0">
        {/* Stripe Return Confirmation Banner */}
        {showStripeBanner && (
          <div className="apple-surface px-4 py-3 flex items-center justify-between gap-3 border-emerald-500/30 bg-emerald-500/[0.07] dark:bg-emerald-500/[0.14]">
            <div className="flex items-center gap-2.5 min-w-0">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span className="text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                Plata cu cardul a fost procesată. Soldul facturii se
                actualizează automat.
              </span>
            </div>
            <button
              type="button"
              onClick={() => setShowStripeBanner(false)}
              title="Închide notificarea"
              aria-label="Închide notificarea"
              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0 cursor-pointer touch-manipulation"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* 4 KPI Cards — Multi-currency totals rendered strictly on separate vertical lines */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3 font-sans tabular-nums">
          {/* KPI 1: Sold de plată curent */}
          <div className="apple-surface px-3.5 py-3 flex flex-col justify-between gap-1 min-w-0">
            <span className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
              Sold de plată curent
            </span>
            <div className="space-y-0.5 min-w-0">
              {data.kpis.unpaidByCurrency.map((entry) => (
                <div
                  key={entry.currency}
                  className={`text-[16px] sm:text-[18px] font-bold tracking-[-0.02em] leading-tight truncate ${
                    entry.amount > 0.05
                      ? "text-[#1d1d1f] dark:text-white"
                      : "text-emerald-700 dark:text-emerald-400"
                  }`}
                >
                  {formatMoneyRo(entry.amount, entry.currency)}
                </div>
              ))}
            </div>
            <span className="text-[11px] text-[#8e8e93] truncate">
              {data.kpis.unpaidInvoicesCount === 0
                ? "La zi, fără restanțe"
                : data.kpis.unpaidInvoicesCount === 1
                  ? "1 factură deschisă"
                  : `${data.kpis.unpaidInvoicesCount} facturi deschise`}
            </span>
          </div>

          {/* KPI 2: Facturi achitate */}
          <div className="apple-surface px-3.5 py-3 flex flex-col justify-between gap-1 min-w-0">
            <span className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
              Facturi achitate
            </span>
            <div className="space-y-0.5 min-w-0">
              {data.kpis.paidByCurrency.map((entry) => (
                <div
                  key={entry.currency}
                  className="text-[16px] sm:text-[18px] font-bold text-emerald-700 dark:text-emerald-400 tracking-[-0.02em] leading-tight truncate"
                >
                  {formatMoneyRo(entry.amount, entry.currency)}
                </div>
              ))}
            </div>
            <span className="text-[11px] text-[#8e8e93] truncate">
              {data.kpis.paidInvoicesCount === 1
                ? "1 factură încasată"
                : `${data.kpis.paidInvoicesCount} facturi încasate`}
            </span>
          </div>

          {/* KPI 3: Abonament activ */}
          <div className="apple-surface px-3.5 py-3 flex flex-col justify-between gap-1 min-w-0">
            <span className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
              Abonament activ
            </span>
            {data.kpis.activeSubscriptionsCount > 0 ? (
              <div className="space-y-0.5 min-w-0">
                {data.kpis.activeSubscriptionsByCurrency.map((entry) => (
                  <div
                    key={entry.currency}
                    className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate"
                  >
                    {formatMoneyRo(entry.amount, entry.currency)}
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-[15px] sm:text-[16px] font-semibold text-[#6e6e73] dark:text-[#98989d] leading-tight truncate">
                Fără abonament
              </div>
            )}
            <span className="text-[11px] text-[#8e8e93] truncate">
              {data.kpis.activeSubscriptionsCount === 0
                ? "Facturare per comandă"
                : data.kpis.activeSubscriptionsCount === 1
                  ? "1 serviciu recurent fără TVA"
                  : `${data.kpis.activeSubscriptionsCount} servicii recurente fără TVA`}
            </span>
          </div>

          {/* KPI 4: Ultima factură emisă */}
          <div className="apple-surface px-3.5 py-3 flex flex-col justify-between gap-1 min-w-0">
            <span className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
              Ultima factură emisă
            </span>
            {data.kpis.latestInvoice ? (
              <div className="space-y-0.5 min-w-0">
                <div className="text-[15px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
                  {data.kpis.latestInvoice.displayNumber}
                </div>
                <div className="text-[12.5px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6] truncate">
                  {formatMoneyRo(
                    data.kpis.latestInvoice.total,
                    data.kpis.latestInvoice.currency
                  )}
                </div>
              </div>
            ) : (
              <div className="text-[16px] font-bold text-[#6e6e73] dark:text-[#98989d]">
                —
              </div>
            )}
            <span className="text-[11px] text-[#8e8e93] truncate">
              {data.kpis.latestInvoice
                ? `Emisă la ${formatDateRo(data.kpis.latestInvoice.issueDate)}`
                : "Nicio factură emisă"}
            </span>
          </div>
        </div>

        {/* Active Subscriptions Section (when client has active tariffs) */}
        {data.subscriptions.length > 0 && (
          <section className="apple-surface overflow-hidden min-w-0 font-sans tabular-nums">
            <div className="px-4 py-3 border-b border-black/[0.05] dark:border-white/[0.07] flex items-center justify-between gap-2">
              <h2 className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Servicii și abonamente active
              </h2>
              <span className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                Facturare automată conform contractului
              </span>
            </div>

            {/* Mobile Subscriptions Layout (< 768px) */}
            <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07]">
              {data.subscriptions.map((sub) => (
                <div key={sub.id} className="p-3.5 space-y-1 min-w-0">
                  <div className="flex items-start justify-between gap-2.5 min-w-0">
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                        {sub.serviceName}
                      </div>
                      {sub.contractRef && (
                        <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] break-words">
                          {sub.contractRef}
                        </div>
                      )}
                    </div>
                    <div className="text-right shrink-0">
                      <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-white">
                        {formatMoneyRo(sub.lineTotalNet, sub.tariffCurrency)}
                      </div>
                      <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                        fără TVA ({sub.vatRate}%)
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center justify-between text-[11.5px] text-[#6e6e73] dark:text-[#98989d] pt-0.5">
                    <span>
                      {FREQUENCY_LABELS_RO[sub.frequency] || sub.frequency} ·{" "}
                      {sub.quantity} {sub.unit}
                    </span>
                    <span>
                      Următoarea emitere: {formatDateRo(sub.nextBillingDate)}
                    </span>
                  </div>
                </div>
              ))}
            </div>

            {/* Desktop Subscriptions Table (>= 768px) */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                  <tr>
                    <th className="px-4 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                      Serviciu activ
                    </th>
                    <th className="px-3.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                      Perioadă
                    </th>
                    <th className="px-3.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                      Cantitate
                    </th>
                    <th className="px-3.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                      Tarif fără TVA
                    </th>
                    <th className="px-4 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                      Următoarea facturare
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                  {data.subscriptions.map((sub) => (
                    <tr
                      key={sub.id}
                      className="hover:bg-black/[0.015] dark:hover:bg-white/[0.025]"
                    >
                      <td className="px-4 py-3 min-w-0">
                        <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {sub.serviceName}
                        </div>
                        {sub.contractRef && (
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                            {sub.contractRef}
                          </div>
                        )}
                      </td>
                      <td className="px-3.5 py-3 text-[13px] text-[#3a3a3c] dark:text-[#d1d1d6] whitespace-nowrap">
                        {FREQUENCY_LABELS_RO[sub.frequency] || sub.frequency}
                      </td>
                      <td className="px-3.5 py-3 text-right text-[13px] text-[#3a3a3c] dark:text-[#d1d1d6] whitespace-nowrap">
                        {sub.quantity} {sub.unit}
                      </td>
                      <td className="px-3.5 py-3 text-right whitespace-nowrap">
                        <div className="text-[13px] font-bold text-[#1d1d1f] dark:text-white">
                          {formatMoneyRo(sub.lineTotalNet, sub.tariffCurrency)}
                        </div>
                        <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                          TVA {sub.vatRate}% · Facturare în {sub.billingCurrency}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] whitespace-nowrap">
                        {formatDateRo(sub.nextBillingDate)} (ziua{" "}
                        {sub.billingDay})
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Segmented Tabs (`Facturi Fiscale` | `Proforme`) + Search & Filter Bar */}
        <div className="apple-surface p-2.5 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5 min-w-0">
          <div
            role="tablist"
            aria-label="Tip documente"
            className="inline-flex p-1 rounded-full bg-[#f2f2f7] dark:bg-[#2c2c2e] shrink-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "invoices"}
              onClick={() => setActiveTab("invoices")}
              style={
                activeTab === "invoices"
                  ? { backgroundColor: accentColor }
                  : undefined
              }
              className={`h-8 px-4 rounded-full text-[12.5px] font-semibold transition-colors cursor-pointer touch-manipulation ${
                activeTab === "invoices"
                  ? "text-white shadow-xs"
                  : "text-[#3a3a3c] dark:text-[#d1d1d6] hover:text-[#1d1d1f] dark:hover:text-white"
              }`}
            >
              Facturi Fiscale ({data.invoices.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "proformas"}
              onClick={() => setActiveTab("proformas")}
              style={
                activeTab === "proformas"
                  ? { backgroundColor: accentColor }
                  : undefined
              }
              className={`h-8 px-4 rounded-full text-[12.5px] font-semibold transition-colors cursor-pointer touch-manipulation ${
                activeTab === "proformas"
                  ? "text-white shadow-xs"
                  : "text-[#3a3a3c] dark:text-[#d1d1d6] hover:text-[#1d1d1f] dark:hover:text-white"
              }`}
            >
              Proforme ({data.proformas.length})
            </button>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 flex-1 sm:max-w-[520px] min-w-0">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută număr document, dată, monedă..."
                className="apple-input w-full min-w-0 h-9 pl-9 pr-3 text-[16px] md:text-[13px] touch-manipulation"
              />
            </div>

            <select
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as "all" | "open" | "paid")
              }
              aria-label="Filtrează după stare"
              className="apple-input h-9 px-3 text-[16px] md:text-[12.5px] min-w-0 sm:w-[165px] touch-manipulation"
            >
              <option value="all">Toate documentele</option>
              <option value="open">De plată</option>
              <option value="paid">Achitate / Facturate</option>
            </select>
          </div>
        </div>

        {/* Standard Sortable Documents Table (`apple-surface`, Mobile < 768px + Desktop >= 768px) */}
        <section className="apple-surface overflow-hidden min-w-0 font-sans tabular-nums">
          {sortedData.length === 0 ? (
            <div className="py-12 px-4 text-center text-[13px] text-[#6e6e73] dark:text-[#98989d]">
              {activeTab === "invoices"
                ? "Nu există facturi fiscale pentru filtrele selectate."
                : "Nu există facturi proforme pentru filtrele selectate."}
            </div>
          ) : (
            <>
              {/* Mobile Clean Row Layout (< 768px) */}
              <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07]">
                {paginatedRows.map((row) => {
                  const inv = row.rawInvoice;
                  const prof = row.rawProforma;
                  const previewUrl = inv
                    ? inv.pdfPreviewUrl
                    : prof!.pdfPreviewUrl;
                  const downloadUrl = inv
                    ? inv.pdfDownloadUrl
                    : prof!.pdfDownloadUrl;
                  const pdfFilename = inv
                    ? `Factura_${inv.displayNumber}.pdf`
                    : `Proforma_${prof!.displayNumber}.pdf`;

                  return (
                    <div
                      key={`${row.rowKind}-${row.id}`}
                      className={`p-3.5 space-y-2.5 min-w-0 ${
                        row.isFocused
                          ? "bg-[#0071e3]/[0.06] dark:bg-[#0a84ff]/[0.12]"
                          : ""
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2.5 min-w-0">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[14px] font-bold text-[#1d1d1f] dark:text-white">
                              {row.displayNumber}
                            </span>
                            {renderStatusBadge(row)}
                          </div>
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                            Emisă: {formatDateRo(row.issueDate)}
                            {row.dueDate
                              ? ` · Scadență: ${formatDateRo(row.dueDate)}`
                              : ""}
                          </div>
                        </div>

                        <div className="text-right shrink-0">
                          <div className="text-[14px] font-bold text-[#1d1d1f] dark:text-white">
                            {formatMoneyRo(row.total, row.currency)}
                          </div>
                          {row.remainingAmount > 0.05 && (
                            <div className="text-[11.5px] font-semibold text-rose-600 dark:text-rose-400">
                              Rest:{" "}
                              {formatMoneyRo(row.remainingAmount, row.currency)}
                            </div>
                          )}
                        </div>
                      </div>

                      {/* Circular icon-only row actions */}
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            openPdfPreview(
                              previewUrl,
                              `${inv ? "Factura" : "Proforma"} ${row.displayNumber}`,
                              pdfFilename
                            )
                          }
                          title="Previzualizează PDF"
                          aria-label="Previzualizează PDF"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            triggerDirectDownload(downloadUrl, pdfFilename)
                          }
                          title="Descarcă PDF"
                          aria-label="Descarcă PDF"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>

                        {inv?.xmlDownloadUrl && (
                          <button
                            type="button"
                            onClick={() =>
                              triggerDirectDownload(
                                inv.xmlDownloadUrl!,
                                `eFactura_${inv.displayNumber}.xml`
                              )
                            }
                            title="Descarcă XML e-Factura"
                            aria-label="Descarcă XML e-Factura"
                            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                          >
                            <FileCode2 className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {row.canPay && (
                          <button
                            type="button"
                            onClick={() => openPaymentModalForRow(row)}
                            title="Plătește acum"
                            aria-label="Plătește acum"
                            style={{ backgroundColor: accentColor }}
                            className="w-8 h-8 rounded-full text-white shadow-xs inline-flex items-center justify-center cursor-pointer touch-manipulation"
                          >
                            {inv &&
                            !inv.iban &&
                            (inv.stripePaymentUrl ||
                              inv.canCreateStripeCheckout) ? (
                              <CreditCard className="w-3.5 h-3.5" />
                            ) : (
                              <QrCode className="w-3.5 h-3.5" />
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Desktop Sortable Table (>= 768px) */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-sm border-collapse">
                  <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                    <tr>
                      <th
                        onClick={() => handleSort("displayNumber")}
                        className="px-4 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                      >
                        Document {getSortIcon("displayNumber")}
                      </th>
                      <th
                        onClick={() => handleSort("issueDate")}
                        className="px-3.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                      >
                        Dată emitere {getSortIcon("issueDate")}
                      </th>
                      <th
                        onClick={() => handleSort("dueDate")}
                        className="px-3.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                      >
                        Scadență {getSortIcon("dueDate")}
                      </th>
                      <th
                        onClick={() => handleSort("total")}
                        className="px-3.5 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                      >
                        Total {getSortIcon("total")}
                      </th>
                      <th
                        onClick={() => handleSort("remainingAmount")}
                        className="px-3.5 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                      >
                        Rămas de plată {getSortIcon("remainingAmount")}
                      </th>
                      <th
                        onClick={() => handleSort("stateRank")}
                        className="px-3.5 py-3 text-center text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                      >
                        Stare {getSortIcon("stateRank")}
                      </th>
                      <th className="px-4 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                        Acțiuni
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                    {paginatedRows.map((row) => {
                      const inv = row.rawInvoice;
                      const prof = row.rawProforma;
                      const previewUrl = inv
                        ? inv.pdfPreviewUrl
                        : prof!.pdfPreviewUrl;
                      const downloadUrl = inv
                        ? inv.pdfDownloadUrl
                        : prof!.pdfDownloadUrl;
                      const pdfFilename = inv
                        ? `Factura_${inv.displayNumber}.pdf`
                        : `Proforma_${prof!.displayNumber}.pdf`;

                      return (
                        <tr
                          key={`${row.rowKind}-${row.id}`}
                          className={`hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors ${
                            row.isFocused
                              ? "bg-[#0071e3]/[0.06] dark:bg-[#0a84ff]/[0.12]"
                              : ""
                          }`}
                        >
                          <td className="px-4 py-3 whitespace-nowrap">
                            <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-white">
                              {row.displayNumber}
                            </div>
                            {inv?.spvIndex && (
                              <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                                SPV {inv.spvIndex}
                              </div>
                            )}
                          </td>
                          <td className="px-3.5 py-3 text-[13px] text-[#3a3a3c] dark:text-[#d1d1d6] whitespace-nowrap">
                            {formatDateRo(row.issueDate)}
                          </td>
                          <td className="px-3.5 py-3 text-[13px] text-[#3a3a3c] dark:text-[#d1d1d6] whitespace-nowrap">
                            {formatDateRo(row.dueDate)}
                          </td>
                          <td className="px-3.5 py-3 text-right text-[13.5px] font-semibold text-[#1d1d1f] dark:text-white whitespace-nowrap">
                            {formatMoneyRo(row.total, row.currency)}
                          </td>
                          <td className="px-3.5 py-3 text-right whitespace-nowrap">
                            <span
                              className={`text-[13.5px] font-bold ${
                                row.remainingAmount > 0.05
                                  ? "text-[#1d1d1f] dark:text-white"
                                  : "text-emerald-700 dark:text-emerald-400"
                              }`}
                            >
                              {formatMoneyRo(row.remainingAmount, row.currency)}
                            </span>
                          </td>
                          <td className="px-3.5 py-3 text-center whitespace-nowrap">
                            {renderStatusBadge(row)}
                          </td>
                          <td className="px-4 py-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() =>
                                  openPdfPreview(
                                    previewUrl,
                                    `${inv ? "Factura" : "Proforma"} ${row.displayNumber}`,
                                    pdfFilename
                                  )
                                }
                                title="Previzualizează PDF"
                                aria-label="Previzualizează PDF"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </button>

                              <button
                                type="button"
                                onClick={() =>
                                  triggerDirectDownload(downloadUrl, pdfFilename)
                                }
                                title="Descarcă PDF"
                                aria-label="Descarcă PDF"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                              >
                                <Download className="w-3.5 h-3.5" />
                              </button>

                              {inv?.xmlDownloadUrl && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    triggerDirectDownload(
                                      inv.xmlDownloadUrl!,
                                      `eFactura_${inv.displayNumber}.xml`
                                    )
                                  }
                                  title="Descarcă XML e-Factura"
                                  aria-label="Descarcă XML e-Factura"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                                >
                                  <FileCode2 className="w-3.5 h-3.5" />
                                </button>
                              )}

                              {row.canPay && (
                                <button
                                  type="button"
                                  onClick={() => openPaymentModalForRow(row)}
                                  title="Plătește acum"
                                  aria-label="Plătește acum"
                                  style={{ backgroundColor: accentColor }}
                                  className="w-8 h-8 rounded-full text-white shadow-xs hover:opacity-95 inline-flex items-center justify-center cursor-pointer touch-manipulation"
                                >
                                  {inv &&
                                  !inv.iban &&
                                  (inv.stripePaymentUrl ||
                                    inv.canCreateStripeCheckout) ? (
                                    <CreditCard className="w-3.5 h-3.5" />
                                  ) : (
                                    <QrCode className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Pagination Footer */}
              <div className="px-4 py-2.5 bg-[#fafafa] dark:bg-white/[0.025] border-t border-black/[0.05] dark:border-white/[0.07] flex items-center justify-between gap-3 flex-wrap text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                <span>
                  Total:{" "}
                  <strong className="text-[#1d1d1f] dark:text-white">
                    {sortedData.length}
                  </strong>{" "}
                  {sortedData.length === 1 ? "document" : "documente"}
                </span>

                <div className="flex items-center gap-2">
                  <select
                    value={rowsPerPage}
                    onChange={(e) => setRowsPerPage(Number(e.target.value))}
                    aria-label="Rânduri pe pagină"
                    className="apple-input h-7 px-2 text-[12px]"
                  >
                    <option value={15}>15 / pag.</option>
                    <option value={30}>30 / pag.</option>
                    <option value={50}>50 / pag.</option>
                  </select>

                  <button
                    type="button"
                    disabled={safePage <= 1}
                    onClick={() => setPage((p) => Math.max(1, p - 1))}
                    title="Pagina anterioară"
                    aria-label="Pagina anterioară"
                    className="apple-btn-glass w-7 h-7 rounded-full inline-flex items-center justify-center disabled:opacity-40 cursor-pointer"
                  >
                    <ChevronLeft className="w-3.5 h-3.5" />
                  </button>
                  <span>
                    {safePage} / {totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={safePage >= totalPages}
                    onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                    title="Pagina următoare"
                    aria-label="Pagina următoare"
                    className="apple-btn-glass w-7 h-7 rounded-full inline-flex items-center justify-center disabled:opacity-40 cursor-pointer"
                  >
                    <ChevronRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      </main>

      {/* Instant Payment Modal (RoPay / EPC Bank QR + 1-Click Copy IBAN/Amount/Reference + Stripe Card) */}
      <Dialog
        open={Boolean(paymentModal)}
        onOpenChange={(open) => {
          if (!open) setPaymentModal(null);
        }}
      >
        <DialogContent className="w-[94vw] sm:max-w-[500px] max-h-[90vh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl font-sans tabular-nums">
          <div className="p-4 sm:p-5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
            <DialogHeader className="text-left">
              <DialogTitle className="text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Plată rapidă — {paymentModal?.displayNumber}
              </DialogTitle>
              <DialogDescription className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                Scanează codul QR din aplicația bancară sau copiază datele cu o
                singură atingere.
              </DialogDescription>
            </DialogHeader>
          </div>

          {paymentModal && (
            <div className="p-4 sm:p-5 space-y-3.5">
              {/* Live EPC / RoPay QR Card */}
              {paymentModal.epcQrDataUrl && (
                <div className="apple-surface p-4 flex flex-col items-center text-center space-y-2.5">
                  <div className="p-2.5 rounded-2xl bg-white border border-black/[0.07] shadow-xs">
                    <img
                      src={paymentModal.epcQrDataUrl}
                      alt={`Cod QR plată ${paymentModal.displayNumber}`}
                      className="w-44 h-44 object-contain"
                    />
                  </div>
                  <div className="space-y-0.5">
                    <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      Cod QR Transfer Bancar (EPC / RoPay)
                    </div>
                    <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] max-w-[360px]">
                      Compatibil cu BT Pay, George BCR, ING Home&apos;Bank,
                      UniCredit Mobile, Raiffeisen, Salt și Revolut.
                    </p>
                  </div>
                </div>
              )}

              {/* 1-Click Copy Payment Fields (font-sans tabular-nums) */}
              <div className="apple-surface divide-y divide-black/[0.05] dark:divide-white/[0.07]">
                {/* Beneficiary */}
                <div className="p-3 flex items-center justify-between gap-2.5 min-w-0">
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                      Beneficiar
                    </div>
                    <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                      {paymentModal.beneficiaryName}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      handleCopyText(
                        paymentModal.beneficiaryName,
                        "Beneficiarul",
                        "beneficiary"
                      )
                    }
                    title="Copiază beneficiarul"
                    aria-label="Copiază beneficiarul"
                    className="apple-btn-glass w-8 h-8 rounded-full shrink-0 inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                  >
                    {copiedField === "beneficiary" ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>

                {/* IBAN */}
                {paymentModal.iban && (
                  <div className="p-3 flex items-center justify-between gap-2.5 min-w-0">
                    <div className="min-w-0">
                      <div className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        Cont IBAN{" "}
                        {paymentModal.bank ? `(${paymentModal.bank})` : ""}
                      </div>
                      <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums break-all">
                        {formatIbanSpaced(paymentModal.iban)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        handleCopyText(
                          paymentModal.iban,
                          "Codul IBAN",
                          "iban"
                        )
                      }
                      title="Copiază IBAN"
                      aria-label="Copiază IBAN"
                      className="apple-btn-glass w-8 h-8 rounded-full shrink-0 inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                    >
                      {copiedField === "iban" ? (
                        <Check className="w-3.5 h-3.5 text-emerald-600" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                )}

                {/* Amount */}
                <div className="p-3 flex items-center justify-between gap-2.5 min-w-0">
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                      Sumă de plată
                    </div>
                    <div className="text-[15px] font-bold text-[#1d1d1f] dark:text-white font-sans tabular-nums">
                      {formatMoneyRo(
                        paymentModal.amountToPay,
                        paymentModal.currency
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      handleCopyText(
                        paymentModal.amountToPay.toFixed(2),
                        "Suma de plată",
                        "amount"
                      )
                    }
                    title="Copiază suma de plată"
                    aria-label="Copiază suma de plată"
                    className="apple-btn-glass w-8 h-8 rounded-full shrink-0 inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                  >
                    {copiedField === "amount" ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>

                {/* Payment Reference */}
                <div className="p-3 flex items-center justify-between gap-2.5 min-w-0">
                  <div className="min-w-0">
                    <div className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                      Detalii / Referință plată
                    </div>
                    <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums break-words">
                      {paymentModal.paymentReference}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      handleCopyText(
                        paymentModal.paymentReference,
                        "Referința de plată",
                        "reference"
                      )
                    }
                    title="Copiază referința de plată"
                    aria-label="Copiază referința de plată"
                    className="apple-btn-glass w-8 h-8 rounded-full shrink-0 inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                  >
                    {copiedField === "reference" ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>

              {/* Footer Actions (Optional Stripe Card Checkout + Close) */}
              <DialogFooter className="gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setPaymentModal(null)}
                  className="apple-btn-glass h-9 px-4 rounded-full text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                >
                  Închide
                </button>

                {(paymentModal.stripePaymentUrl ||
                  paymentModal.canCreateStripeCheckout) && (
                  <button
                    type="button"
                    disabled={stripeCheckoutMut.isPending}
                    onClick={() => handlePayWithStripe(paymentModal)}
                    style={{ backgroundColor: accentColor }}
                    className="h-9 px-5 rounded-full text-[13px] font-semibold text-white shadow-sm hover:opacity-95 inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation disabled:opacity-60"
                  >
                    {stripeCheckoutMut.isPending ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <CreditCard className="w-4 h-4" />
                    )}
                    <span>Plătește cu cardul</span>
                  </button>
                )}
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* PDF Preview: Mobile Canvas Sheet (< 768px) or Desktop Modal (>= 768px) */}
      {isMobile ? (
        <MobilePdfQuickLookSheet
          isOpen={pdfPreview.isOpen}
          onClose={closePdfPreview}
          title={pdfPreview.title}
          blob={pdfPreview.blob}
          pdfUrl={pdfPreview.pdfUrl}
          filename={pdfPreview.filename}
          loading={pdfPreview.loading}
          error={pdfPreview.error}
          onRetry={() => {
            if (pdfPreview.pdfUrl) {
              openPdfPreview(
                pdfPreview.pdfUrl,
                pdfPreview.title,
                pdfPreview.filename
              );
            }
          }}
        />
      ) : (
        <Dialog
          open={pdfPreview.isOpen}
          onOpenChange={(open) => {
            if (!open) closePdfPreview();
          }}
        >
          <DialogContent
            showCloseButton={false}
            className="w-[94vw] sm:max-w-5xl h-[90vh] p-0 gap-0 flex flex-col overflow-hidden bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl font-sans"
          >
            <div className="px-4 py-2.5 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <FileText className="w-4 h-4 text-[#6e6e73] shrink-0" />
                <DialogTitle className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                  {pdfPreview.title}
                </DialogTitle>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {pdfPreview.blobUrl && (
                  <a
                    href={pdfPreview.blobUrl}
                    download={pdfPreview.filename}
                    title="Descarcă PDF"
                    aria-label="Descarcă PDF"
                    className="w-8 h-8 rounded-full apple-btn-glass inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7]"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </a>
                )}
                <button
                  type="button"
                  onClick={closePdfPreview}
                  title="Închide previzualizarea"
                  aria-label="Închide previzualizarea"
                  className="w-8 h-8 rounded-full apple-btn-glass inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 bg-[#ebebf0] dark:bg-[#101014] relative">
              {pdfPreview.loading && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-[#6e6e73] dark:text-[#98989d]">
                  <Loader2 className="w-6 h-6 animate-spin" />
                  <span className="text-[12.5px]">Se generează PDF-ul…</span>
                </div>
              )}
              {pdfPreview.error && !pdfPreview.loading && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center">
                  <p className="text-[13.5px] font-semibold text-[#ff3b30]">
                    {pdfPreview.error}
                  </p>
                </div>
              )}
              {pdfPreview.blobUrl && !pdfPreview.loading && (
                <iframe
                  title={pdfPreview.title}
                  src={pdfPreview.blobUrl}
                  className="w-full h-full border-0"
                />
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
