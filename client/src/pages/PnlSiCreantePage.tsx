import { useEffect, useMemo, useState } from "react";
import { useLocation, useSearch } from "wouter";
import * as XLSX from "xlsx";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  Gavel,
  Loader2,
  Mail,
  MessageCircle,
  RefreshCw,
  Search,
  Send,
  TrendingUp,
  Users,
  X,
  Zap,
} from "lucide-react";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { toast } from "sonner";
import DocumentModalPreview from "@/components/DocumentModalPreview";
import {
  ClientPortalShareModal,
  type ClientPortalShareTarget,
} from "@/components/ClientPortalShareModal";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useTableSort } from "@/hooks/useTableSort";
import { trpc } from "@/lib/trpc";

// ─── Types ────────────────────────────────────────────────────────────────────

type ActiveModuleTab = "pnl" | "receivables" | "clients" | "hikes";

type ReceivableEscalationStage =
  | "upcoming"
  | "reminder"
  | "balance_confirm"
  | "late_notice"
  | "summons";

type ClientPaymentSpeedTier = "fast" | "normal" | "slow";

interface CurrencyAmountItem {
  currency: string;
  amount: number;
}

interface ReceivableOpenInvoiceItem {
  id: number;
  number: string;
  issueDate: string;
  dueDate: string;
  currency: string;
  total: number;
  paidAmount: number;
  remainingAmount: number;
  remainingRon: number;
  daysOverdue: number;
}

interface ClientReceivableEscalationRow {
  clientKey: string;
  clientId: number | null;
  clientName: string;
  clientCui: string | null;
  clientRegCom: string | null;
  clientAddress: string | null;
  clientCity: string | null;
  clientEmail: string | null;
  clientPhone: string | null;
  activeContractId: number | null;
  activeContractNumber: string | null;
  activeContractDate: string | null;
  openInvoices: ReceivableOpenInvoiceItem[];
  invoiceCount: number;
  maxDaysOverdue: number;
  totalOpenRon: number;
  openByCurrency: CurrencyAmountItem[];
  escalationStage: ReceivableEscalationStage;
  escalationLabel: string;
  lastNoticeAt: string | null;
  lastNoticeStage: string | null;
  lastNoticeChannel: string | null;
  noticesCount: number;
  whatsappText: string;
  whatsappUrl: string | null;
  emailSubject: string;
  emailBody: string;
}

interface MonthlyManagerialPnlRow {
  monthIndex: number;
  monthKey: string;
  monthLabel: string;
  monthShort: string;
  revenueNetRon: number;
  revenueVatRon: number;
  revenueGrossRon: number;
  revenueDocsCount: number;
  supplierNetRon: number;
  supplierVatRon: number;
  supplierGrossRon: number;
  supplierDocsCount: number;
  receiptsNetRon: number;
  receiptsVatRon: number;
  receiptsGrossRon: number;
  receiptsCount: number;
  bankFeesRon: number;
  bankFeesCount: number;
  totalExpensesNetRon: number;
  totalExpensesGrossRon: number;
  operatingProfitNetRon: number;
  profitMarginPct: number;
}

interface ClientPaymentSpeedRow {
  clientKey: string;
  clientId: number | null;
  clientName: string;
  clientCui: string | null;
  avgDaysToPay: number;
  hasPaidHistory: boolean;
  onTimeRatePct: number;
  paidInvoicesCount: number;
  openInvoicesCount: number;
  overdueInvoicesCount: number;
  totalBilledRon: number;
  openBalanceRon: number;
  speedTier: ClientPaymentSpeedTier;
}

interface SupplierPriceHikeRow {
  supplierKey: string;
  supplierName: string;
  supplierCui: string | null;
  currency: string;
  previousMonth: string;
  previousAmount: number;
  prior3MonthAvgAmount: number;
  latestMonth: string;
  latestAmount: number;
  deltaAmount: number;
  deltaPct: number;
  deltaRon: number;
  latestInvoiceId: number;
  latestInvoiceNumber: string;
}

// ─── Constants & Formatters ───────────────────────────────────────────────────

const MODULE_TABS: Array<{ id: ActiveModuleTab; label: string }> = [
  { id: "pnl", label: "P&L Live" },
  { id: "receivables", label: "Recuperare Creanțe" },
  { id: "clients", label: "Viteză Plată Clienți" },
  { id: "hikes", label: "Scumpiri Furnizori" },
];

const STAGE_META: Record<
  ReceivableEscalationStage,
  {
    shortLabel: string;
    badgeClass: string;
    priority: number;
  }
> = {
  upcoming: {
    shortLabel: "În termen",
    badgeClass:
      "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
    priority: 1,
  },
  reminder: {
    shortLabel: "Reamintire (1–7z)",
    badgeClass:
      "bg-[#0071e3]/12 text-[#0071e3] dark:bg-[#0a84ff]/20 dark:text-[#64d2ff]",
    priority: 2,
  },
  balance_confirm: {
    shortLabel: "Confirmare Sold (8–15z)",
    badgeClass:
      "bg-amber-500/15 text-amber-800 dark:bg-amber-500/22 dark:text-amber-300",
    priority: 3,
  },
  late_notice: {
    shortLabel: "Notificare (16–29z)",
    badgeClass:
      "bg-orange-500/15 text-orange-800 dark:bg-orange-500/22 dark:text-orange-300",
    priority: 4,
  },
  summons: {
    shortLabel: "Somație Plată (≥ 30z)",
    badgeClass:
      "bg-rose-500/15 text-rose-700 dark:bg-rose-500/24 dark:text-rose-300",
    priority: 5,
  },
};

const SPEED_TIER_META: Record<
  ClientPaymentSpeedTier,
  {
    label: string;
    badgeClass: string;
    rank: number;
  }
> = {
  fast: {
    label: "Rapid (≤ 7 zile)",
    badgeClass:
      "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
    rank: 1,
  },
  normal: {
    label: "Normal (8–21 zile)",
    badgeClass:
      "bg-[#0071e3]/12 text-[#0071e3] dark:bg-[#0a84ff]/20 dark:text-[#64d2ff]",
    rank: 2,
  },
  slow: {
    label: "Lent (> 21 zile)",
    badgeClass:
      "bg-amber-500/16 text-amber-800 dark:bg-amber-500/22 dark:text-amber-300",
    rank: 3,
  },
};

function parseValidTab(searchStr: string): ActiveModuleTab {
  try {
    const params = new URLSearchParams(searchStr || "");
    const raw = params.get("tab");
    if (
      raw === "pnl" ||
      raw === "receivables" ||
      raw === "clients" ||
      raw === "hikes"
    ) {
      return raw;
    }
  } catch {
    // ignore malformed query
  }
  return "pnl";
}

function formatMoneyRo(amount: number, currency = "RON"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatCompactRon(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 1_000_000) {
    return `${(val / 1_000_000).toLocaleString("ro-RO", {
      maximumFractionDigits: 1,
    })}M`;
  }
  if (abs >= 1_000) {
    return `${(val / 1_000).toLocaleString("ro-RO", {
      maximumFractionDigits: 0,
    })}k`;
  }
  return val.toLocaleString("ro-RO", { maximumFractionDigits: 0 });
}

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatDateTimeRo(iso?: string | null): string {
  if (!iso) return "Necontactat";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return formatDateRo(iso);
  return d.toLocaleString("ro-RO", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatMonthYmRo(ym?: string | null): string {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || "—";
  const [y, m] = ym.split("-").map(Number);
  const dt = new Date(y, m - 1, 1);
  const s = dt.toLocaleDateString("ro-RO", { month: "short", year: "numeric" });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function normalizeWaPhoneClient(raw?: string | null): string {
  if (!raw) return "";
  let cleaned = String(raw)
    .trim()
    .replace(/[\s\-().\u00A0]+/g, "");
  if (!cleaned) return "";
  const hadIntl = cleaned.startsWith("+") || cleaned.startsWith("00");
  if (cleaned.startsWith("+")) cleaned = cleaned.slice(1);
  else if (cleaned.startsWith("00")) cleaned = cleaned.slice(2);
  const digits = cleaned.replace(/\D/g, "");
  if (!digits) return "";
  if (/^400[237]\d{8}$/.test(digits)) return `40${digits.slice(3)}`;
  if (!hadIntl && /^0[237]\d{8}$/.test(digits)) return `40${digits.slice(1)}`;
  if (!hadIntl && /^7\d{8}$/.test(digits)) return `40${digits}`;
  return digits;
}

function orderCurrenciesWithRonFirst(
  items: CurrencyAmountItem[],
  fallbackRonAmount?: number
): CurrencyAmountItem[] {
  const map = new Map<string, number>();
  for (const it of items || []) {
    if (Math.abs(it.amount) >= 0.01) {
      map.set(it.currency, it.amount);
    }
  }
  if (!map.has("RON") && fallbackRonAmount !== undefined && map.size === 0) {
    map.set("RON", fallbackRonAmount);
  }
  const order = ["RON", "EUR", "USD", "GBP", "CHF"];
  return Array.from(map.entries())
    .map(([currency, amount]) => ({ currency, amount }))
    .sort((a, b) => {
      const ia = order.indexOf(a.currency);
      const ib = order.indexOf(b.currency);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
}

// ─── Main Page Component ──────────────────────────────────────────────────────

export default function PnlSiCreantePage() {
  const [, navigate] = useLocation();
  const searchString = useSearch();
  const api = (trpc as any).receivablesAndPnl;

  const [activeTab, setActiveTab] = useState<ActiveModuleTab>(() =>
    parseValidTab(searchString)
  );
  const [portalClientTarget, setPortalClientTarget] =
    useState<ClientPortalShareTarget | null>(null);
  const [selectedYear, setSelectedYear] = useState<number | undefined>(
    undefined
  );
  const [search, setSearch] = useState("");
  const [stageFilter, setStageFilter] = useState<
    "all" | ReceivableEscalationStage
  >("all");
  const [speedFilter, setSpeedFilter] = useState<
    "all" | ClientPaymentSpeedTier
  >("all");

  // PDF Preview Modal State
  const [pdfPreview, setPdfPreview] = useState<{
    open: boolean;
    title: string;
    url: string | null;
    filename: string;
  }>({
    open: false,
    title: "",
    url: null,
    filename: "Document.pdf",
  });

  // WhatsApp Collection Dialog State
  const [waDialogClient, setWaDialogClient] =
    useState<ClientReceivableEscalationRow | null>(null);
  const [waPhoneInput, setWaPhoneInput] = useState("");
  const [waMessageInput, setWaMessageInput] = useState("");

  // Email Collection Dialog State
  const [emailDialogClient, setEmailDialogClient] =
    useState<ClientReceivableEscalationRow | null>(null);
  const [emailRecipientInput, setEmailRecipientInput] = useState("");
  const [emailDocType, setEmailDocType] = useState<
    "balance_statement" | "payment_summons"
  >("balance_statement");
  const [emailNotesInput, setEmailNotesInput] = useState("");

  useEffect(() => {
    const urlTab = parseValidTab(searchString);
    setActiveTab(urlTab);
  }, [searchString]);

  const handleTabChange = (tab: ActiveModuleTab) => {
    setActiveTab(tab);
    navigate(`/pnl-si-creante?tab=${tab}`, { replace: true });
  };

  const pnlQuery = api.getPnlDashboard.useQuery(
    selectedYear ? { year: selectedYear } : undefined,
    { refetchOnWindowFocus: false }
  );

  const receivablesQuery = api.getReceivables.useQuery(undefined, {
    refetchOnWindowFocus: false,
  });

  const logActionMut = api.logCollectionAction.useMutation({
    onSuccess: () => {
      receivablesQuery.refetch();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Eroare la jurnalizarea acțiunii.");
    },
  });

  const sendEmailMut = api.sendEmailNotice.useMutation({
    onSuccess: (res: {
      sent: boolean;
      recipientEmail: string;
      providerError?: string;
    }) => {
      if (res.sent) {
        toast.success(
          `Notificarea cu PDF atașat a fost expediată către ${res.recipientEmail}.`
        );
      } else {
        toast.warning(
          `Notificarea către ${res.recipientEmail} a fost jurnalizată (${res.providerError || "serviciu email indisponibil momentan"}).`
        );
      }
      setEmailDialogClient(null);
      receivablesQuery.refetch();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Eroare la trimiterea notificării pe email.");
    },
  });

  const pnlData = pnlQuery.data;
  const recData = receivablesQuery.data;
  const isFetchingAny = pnlQuery.isFetching || receivablesQuery.isFetching;

  const effectiveYear =
    selectedYear || pnlData?.selectedYear || new Date().getFullYear();
  const availableYears: number[] = pnlData?.availableYears || [effectiveYear];

  const handleRefreshAll = () => {
    pnlQuery.refetch();
    receivablesQuery.refetch();
  };

  // ─── Filtered & Sorted Datasets ─────────────────────────────────────────────

  const normalizedQuery = search.trim().toLowerCase();

  const monthlyRows: MonthlyManagerialPnlRow[] = pnlData?.months || [];
  const filteredMonths = useMemo(() => {
    const descBase = [...monthlyRows].sort((a, b) =>
      b.monthKey.localeCompare(a.monthKey)
    );
    if (!normalizedQuery) return descBase;
    return descBase.filter(
      (m) =>
        m.monthLabel.toLowerCase().includes(normalizedQuery) ||
        m.monthKey.includes(normalizedQuery)
    );
  }, [monthlyRows, normalizedQuery]);

  const {
    sortedData: sortedMonths,
    handleSort: handleSortMonths,
    getSortIcon: getMonthsSortIcon,
  } = useTableSort(filteredMonths, "pnl_managerial_months");

  const receivableRows: ClientReceivableEscalationRow[] = useMemo(() => {
    const raw: ClientReceivableEscalationRow[] = recData?.rows || [];
    return raw.map((r) => ({
      ...r,
      stagePriority: STAGE_META[r.escalationStage]?.priority || 0,
    }));
  }, [recData?.rows]);

  const filteredReceivables = useMemo(() => {
    return receivableRows.filter((r) => {
      if (stageFilter !== "all" && r.escalationStage !== stageFilter) {
        return false;
      }
      if (!normalizedQuery) return true;
      return (
        r.clientName.toLowerCase().includes(normalizedQuery) ||
        String(r.clientCui || "")
          .toLowerCase()
          .includes(normalizedQuery) ||
        String(r.activeContractNumber || "")
          .toLowerCase()
          .includes(normalizedQuery) ||
        r.openInvoices.some((inv) =>
          inv.number.toLowerCase().includes(normalizedQuery)
        )
      );
    });
  }, [receivableRows, stageFilter, normalizedQuery]);

  const {
    sortedData: sortedReceivables,
    handleSort: handleSortReceivables,
    getSortIcon: getReceivablesSortIcon,
  } = useTableSort(filteredReceivables, "receivables_escalation_clients");

  const clientSpeedRows: ClientPaymentSpeedRow[] =
    pnlData?.clientPaymentScores || [];
  const filteredClientSpeeds = useMemo(() => {
    return clientSpeedRows.filter((c) => {
      if (speedFilter !== "all" && c.speedTier !== speedFilter) return false;
      if (!normalizedQuery) return true;
      return (
        c.clientName.toLowerCase().includes(normalizedQuery) ||
        String(c.clientCui || "")
          .toLowerCase()
          .includes(normalizedQuery)
      );
    });
  }, [clientSpeedRows, speedFilter, normalizedQuery]);

  const {
    sortedData: sortedClientSpeeds,
    handleSort: handleSortSpeeds,
    getSortIcon: getSpeedsSortIcon,
  } = useTableSort(filteredClientSpeeds, "client_payment_speed_scores");

  const supplierHikeRows: SupplierPriceHikeRow[] =
    pnlData?.supplierPriceHikes || [];
  const filteredHikes = useMemo(() => {
    if (!normalizedQuery) return supplierHikeRows;
    return supplierHikeRows.filter(
      (h) =>
        h.supplierName.toLowerCase().includes(normalizedQuery) ||
        String(h.supplierCui || "")
          .toLowerCase()
          .includes(normalizedQuery) ||
        h.latestInvoiceNumber.toLowerCase().includes(normalizedQuery) ||
        h.latestMonth.includes(normalizedQuery)
    );
  }, [supplierHikeRows, normalizedQuery]);

  const {
    sortedData: sortedHikes,
    handleSort: handleSortHikes,
    getSortIcon: getHikesSortIcon,
  } = useTableSort(filteredHikes, "supplier_price_hikes_detector");

  // ─── Derived KPIs ───────────────────────────────────────────────────────────

  const mrrCurrencies = useMemo(() => {
    const raw: CurrencyAmountItem[] = pnlData?.mrr?.mrrByCurrency || [];
    const hasRon = raw.some((c) => c.currency === "RON");
    if (hasRon) return orderCurrenciesWithRonFirst(raw);
    return [
      { currency: "RON", amount: pnlData?.mrr?.mrrNetRon || 0 },
      ...orderCurrenciesWithRonFirst(raw),
    ];
  }, [pnlData?.mrr]);

  const openReceivablesCurrencies = useMemo(() => {
    return orderCurrenciesWithRonFirst(
      recData?.summary?.openByCurrency || [],
      recData?.summary?.totalOpenRon || 0
    );
  }, [recData?.summary]);

  const speedSummary = useMemo(() => {
    const total = clientSpeedRows.length;
    const fastCount = clientSpeedRows.filter(
      (c) => c.speedTier === "fast"
    ).length;
    const withPaid = clientSpeedRows.filter((c) => c.hasPaidHistory);
    const avgDays =
      withPaid.length > 0
        ? withPaid.reduce((acc, c) => acc + c.avgDaysToPay, 0) / withPaid.length
        : 0;
    const avgOnTime =
      total > 0
        ? clientSpeedRows.reduce((acc, c) => acc + c.onTimeRatePct, 0) / total
        : 100;
    return {
      total,
      fastCount,
      avgDays: Math.round(avgDays * 10) / 10,
      avgOnTime: Math.round(avgOnTime * 10) / 10,
    };
  }, [clientSpeedRows]);

  const hikesSummary = useMemo(() => {
    const count = supplierHikeRows.length;
    const majorCount = supplierHikeRows.filter((h) => h.deltaPct >= 15).length;
    const monthlyDeltaRon = supplierHikeRows.reduce(
      (acc, h) => acc + h.deltaRon,
      0
    );
    return {
      count,
      majorCount,
      monthlyDeltaRon: Math.round(monthlyDeltaRon * 100) / 100,
      annualizedRon: Math.round(monthlyDeltaRon * 12 * 100) / 100,
    };
  }, [supplierHikeRows]);

  // ─── Action Handlers ────────────────────────────────────────────────────────

  const handleOpenReceivablePdf = (
    row: ClientReceivableEscalationRow,
    mode: "balance_statement" | "payment_summons"
  ) => {
    const endpoint =
      mode === "payment_summons"
        ? "/api/pdf/client-payment-summons"
        : "/api/pdf/client-balance-statement";
    const url = `${endpoint}?clientKey=${encodeURIComponent(row.clientKey)}`;
    const title =
      mode === "payment_summons"
        ? `Somație Comercială de Plată — ${row.clientName}`
        : `Extras / Confirmare de Sold — ${row.clientName}`;
    const filename =
      mode === "payment_summons"
        ? `Somatie_Plata_${row.clientKey}.pdf`
        : `Confirmare_Sold_${row.clientKey}.pdf`;

    setPdfPreview({ open: true, title, url, filename });

    logActionMut.mutate({
      clientKey: row.clientKey,
      clientId: row.clientId,
      clientName: row.clientName,
      clientCui: row.clientCui,
      stage: row.escalationStage,
      channel: "pdf",
      docType: mode,
      invoiceCount: row.invoiceCount,
      totalOpenRon: row.totalOpenRon,
      notes:
        mode === "payment_summons"
          ? "Generat PDF Somație Comercială de Plată"
          : "Generat PDF Confirmare de Sold Client",
    });
  };

  const handleOpenWhatsappDialog = (row: ClientReceivableEscalationRow) => {
    setWaDialogClient(row);
    setWaPhoneInput(row.clientPhone || "");
    setWaMessageInput(row.whatsappText);
  };

  const handleLaunchWhatsapp = () => {
    if (!waDialogClient) return;
    const cleanDigits = normalizeWaPhoneClient(waPhoneInput);
    const targetUrl = cleanDigits
      ? `https://wa.me/${cleanDigits}?text=${encodeURIComponent(waMessageInput)}`
      : `https://wa.me/?text=${encodeURIComponent(waMessageInput)}`;

    window.open(targetUrl, "_blank", "noopener,noreferrer");

    logActionMut.mutate({
      clientKey: waDialogClient.clientKey,
      clientId: waDialogClient.clientId,
      clientName: waDialogClient.clientName,
      clientCui: waDialogClient.clientCui,
      stage: waDialogClient.escalationStage,
      channel: "whatsapp",
      docType: "reminder",
      invoiceCount: waDialogClient.invoiceCount,
      totalOpenRon: waDialogClient.totalOpenRon,
      recipient: waPhoneInput.trim() || null,
      notes: "Deschis memento WhatsApp",
    });

    toast.success(
      `Memento WhatsApp pregătit și jurnalizat pentru ${waDialogClient.clientName}.`
    );
    setWaDialogClient(null);
  };

  const handleOpenEmailDialog = (row: ClientReceivableEscalationRow) => {
    setEmailDialogClient(row);
    setEmailRecipientInput(row.clientEmail || "");
    setEmailDocType(
      row.escalationStage === "summons"
        ? "payment_summons"
        : "balance_statement"
    );
    setEmailNotesInput("");
  };

  const handleSendEmailNotice = () => {
    if (!emailDialogClient) return;
    const cleanEmail = emailRecipientInput.trim();
    if (!cleanEmail || !cleanEmail.includes("@")) {
      toast.error("Introdu o adresă de email validă pentru destinatar.");
      return;
    }
    sendEmailMut.mutate({
      clientKey: emailDialogClient.clientKey,
      toEmail: cleanEmail,
      docType: emailDocType,
      customNotes: emailNotesInput.trim() || null,
    });
  };

  const handleExportXlsx = () => {
    if (!pnlData && !recData) {
      toast.info("Datele financiare se încarcă.");
      return;
    }

    const wb = XLSX.utils.book_new();

    // Sheet 1: P&L Lunar
    const pnlHeader = [
      "Luna",
      "Venituri Nete (RON)",
      "TVA Colectat (RON)",
      "Furnizori Net (RON)",
      "Bonuri Fiscale Net (RON)",
      "Comisioane Bancă (RON)",
      "Total Cheltuieli Nete (RON)",
      "Profit Operațional Net (RON)",
      "Marjă Profit (%)",
    ];
    const pnlAoA: any[][] = [pnlHeader];
    for (const m of monthlyRows) {
      pnlAoA.push([
        m.monthLabel,
        m.revenueNetRon,
        m.revenueVatRon,
        m.supplierNetRon,
        m.receiptsNetRon,
        m.bankFeesRon,
        m.totalExpensesNetRon,
        m.operatingProfitNetRon,
        m.profitMarginPct / 100,
      ]);
    }
    const wsPnl = XLSX.utils.aoa_to_sheet(pnlAoA);
    if (monthlyRows.length > 0) {
      const lastRow = monthlyRows.length + 1;
      const totRow = lastRow + 1;
      XLSX.utils.sheet_add_aoa(
        wsPnl,
        [
          [
            `TOTAL AN ${effectiveYear}`,
            { t: "n", f: `SUM(B2:B${lastRow})`, z: "#,##0.00" },
            { t: "n", f: `SUM(C2:C${lastRow})`, z: "#,##0.00" },
            { t: "n", f: `SUM(D2:D${lastRow})`, z: "#,##0.00" },
            { t: "n", f: `SUM(E2:E${lastRow})`, z: "#,##0.00" },
            { t: "n", f: `SUM(F2:F${lastRow})`, z: "#,##0.00" },
            { t: "n", f: `SUM(G2:G${lastRow})`, z: "#,##0.00" },
            { t: "n", f: `SUM(H2:H${lastRow})`, z: "#,##0.00" },
            {
              t: "n",
              f: `IF(B${totRow}>0,H${totRow}/B${totRow},0)`,
              z: "0.0%",
            },
          ],
        ],
        { origin: `A${totRow}` }
      );
      for (let r = 2; r <= lastRow; r++) {
        for (const col of ["B", "C", "D", "E", "F", "G", "H"]) {
          if (wsPnl[`${col}${r}`]) wsPnl[`${col}${r}`].z = "#,##0.00";
        }
        if (wsPnl[`I${r}`]) wsPnl[`I${r}`].z = "0.0%";
      }
    }
    wsPnl["!cols"] = [
      { wch: 20 },
      { wch: 20 },
      { wch: 18 },
      { wch: 20 },
      { wch: 22 },
      { wch: 22 },
      { wch: 24 },
      { wch: 24 },
      { wch: 16 },
    ];
    XLSX.utils.book_append_sheet(wb, wsPnl, `PnL Lunar ${effectiveYear}`);

    // Sheet 2: Recuperare Creanțe
    const recHeader = [
      "Client",
      "CIF / CUI",
      "Contract Activ",
      "Nr. Facturi Deschise",
      "Zile Întârziere Max.",
      "Stadiu Escaladare",
      "Sold Valută Originală",
      "Echivalent RON (BNR)",
      "Notificări Trimise",
    ];
    const recAoA: any[][] = [recHeader];
    for (const r of sortedReceivables) {
      recAoA.push([
        r.clientName,
        r.clientCui || "—",
        r.activeContractNumber
          ? `${r.activeContractNumber} (${formatDateRo(r.activeContractDate)})`
          : "—",
        r.invoiceCount,
        r.maxDaysOverdue,
        r.escalationLabel,
        r.openByCurrency
          .map((c) => formatMoneyRo(c.amount, c.currency))
          .join(" / "),
        r.totalOpenRon,
        r.noticesCount,
      ]);
    }
    const wsRec = XLSX.utils.aoa_to_sheet(recAoA);
    if (sortedReceivables.length > 0) {
      const lastRow = sortedReceivables.length + 1;
      const totRow = lastRow + 1;
      XLSX.utils.sheet_add_aoa(
        wsRec,
        [
          [
            "TOTAL CREANȚE DESCHISE",
            "",
            "",
            { t: "n", f: `SUM(D2:D${lastRow})`, z: "#,##0" },
            "",
            "",
            "",
            { t: "n", f: `SUM(H2:H${lastRow})`, z: "#,##0.00" },
            { t: "n", f: `SUM(I2:I${lastRow})`, z: "#,##0" },
          ],
        ],
        { origin: `A${totRow}` }
      );
      for (let r = 2; r <= lastRow; r++) {
        if (wsRec[`H${r}`]) wsRec[`H${r}`].z = "#,##0.00";
      }
    }
    wsRec["!cols"] = [
      { wch: 32 },
      { wch: 16 },
      { wch: 24 },
      { wch: 18 },
      { wch: 18 },
      { wch: 28 },
      { wch: 26 },
      { wch: 22 },
      { wch: 18 },
    ];
    XLSX.utils.book_append_sheet(wb, wsRec, "Recuperare Creante");

    // Sheet 3: Viteză Plată Clienți
    const speedHeader = [
      "Client",
      "CIF / CUI",
      "Medie Zile Plată",
      "Rată la Termen (%)",
      "Facturi Achitate",
      "Facturi Deschise",
      "Total Facturat (RON)",
      "Sold Deschis (RON)",
      "Clasificare",
    ];
    const speedAoA: any[][] = [speedHeader];
    for (const c of sortedClientSpeeds) {
      speedAoA.push([
        c.clientName,
        c.clientCui || "—",
        c.avgDaysToPay,
        c.onTimeRatePct / 100,
        c.paidInvoicesCount,
        c.openInvoicesCount,
        c.totalBilledRon,
        c.openBalanceRon,
        SPEED_TIER_META[c.speedTier]?.label || c.speedTier,
      ]);
    }
    const wsSpeed = XLSX.utils.aoa_to_sheet(speedAoA);
    for (let r = 2; r <= sortedClientSpeeds.length + 1; r++) {
      if (wsSpeed[`D${r}`]) wsSpeed[`D${r}`].z = "0.0%";
      if (wsSpeed[`G${r}`]) wsSpeed[`G${r}`].z = "#,##0.00";
      if (wsSpeed[`H${r}`]) wsSpeed[`H${r}`].z = "#,##0.00";
    }
    wsSpeed["!cols"] = [
      { wch: 32 },
      { wch: 16 },
      { wch: 18 },
      { wch: 18 },
      { wch: 16 },
      { wch: 16 },
      { wch: 22 },
      { wch: 22 },
      { wch: 22 },
    ];
    XLSX.utils.book_append_sheet(wb, wsSpeed, "Viteza Plata Clienti");

    // Sheet 4: Scumpiri Furnizori
    const hikeHeader = [
      "Furnizor",
      "CIF / CUI",
      "Monedă",
      "Luna Anterioară",
      "Suma Anterioară",
      "Ultima Lună",
      "Suma Actuală",
      "Creștere Valută",
      "Creștere (%)",
      "Impact Echivalent RON (BNR)",
      "Ultima Factură",
    ];
    const hikeAoA: any[][] = [hikeHeader];
    for (const h of sortedHikes) {
      hikeAoA.push([
        h.supplierName,
        h.supplierCui || "—",
        h.currency,
        h.previousMonth,
        h.previousAmount,
        h.latestMonth,
        h.latestAmount,
        h.deltaAmount,
        h.deltaPct / 100,
        h.deltaRon,
        h.latestInvoiceNumber,
      ]);
    }
    const wsHikes = XLSX.utils.aoa_to_sheet(hikeAoA);
    if (sortedHikes.length > 0) {
      const lastRow = sortedHikes.length + 1;
      const totRow = lastRow + 1;
      XLSX.utils.sheet_add_aoa(
        wsHikes,
        [
          [
            "TOTAL IMPACT SCUMPIRI",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            "",
            { t: "n", f: `SUM(J2:J${lastRow})`, z: "#,##0.00" },
            "",
          ],
        ],
        { origin: `A${totRow}` }
      );
      for (let r = 2; r <= lastRow; r++) {
        for (const col of ["E", "G", "H", "J"]) {
          if (wsHikes[`${col}${r}`]) wsHikes[`${col}${r}`].z = "#,##0.00";
        }
        if (wsHikes[`I${r}`]) wsHikes[`I${r}`].z = "0.0%";
      }
    }
    wsHikes["!cols"] = [
      { wch: 32 },
      { wch: 16 },
      { wch: 10 },
      { wch: 16 },
      { wch: 18 },
      { wch: 16 },
      { wch: 18 },
      { wch: 18 },
      { wch: 14 },
      { wch: 24 },
      { wch: 20 },
    ];
    XLSX.utils.book_append_sheet(wb, wsHikes, "Scumpiri Furnizori");

    const todayStr = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(wb, `PnL_Live_si_Creante_${effectiveYear}_${todayStr}.xlsx`);
    toast.success("Raportul financiar P&L & Creanțe (.xlsx) a fost descărcat.");
  };

  return (
    <div className="p-3 sm:p-5 max-w-[1440px] mx-auto space-y-3.5 font-sans min-w-0">
      {/* Header — clean title (NO count subtitle) + Year Select + circular icon-only buttons */}
      <div className="space-y-2.5 min-w-0">
        <div className="flex items-center justify-between gap-2.5 min-w-0">
          <h1 className="text-[21px] sm:text-[25px] font-bold tracking-[-0.024em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
            P&L Live & Recuperare Creanțe
          </h1>

          <div className="flex items-center gap-2 shrink-0">
            {activeTab === "pnl" && (
              <Select
                value={String(effectiveYear)}
                onValueChange={(v) => setSelectedYear(parseInt(v, 10))}
              >
                <SelectTrigger
                  aria-label="Selectează anul fiscal P&L"
                  className="h-9 min-w-[104px] font-sans tabular-nums text-[13px]"
                >
                  <SelectValue placeholder="An fiscal" />
                </SelectTrigger>
                <SelectContent>
                  {availableYears.map((yr) => (
                    <SelectItem
                      key={yr}
                      value={String(yr)}
                      className="font-sans tabular-nums"
                    >
                      An {yr}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}

            <button
              type="button"
              disabled={isFetchingAny}
              onClick={handleRefreshAll}
              title="Reîmprospătează datele P&L și Creanțe"
              aria-label="Reîmprospătează datele P&L și Creanțe"
              className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              <RefreshCw
                className={`w-4 h-4 ${isFetchingAny ? "animate-spin" : ""}`}
              />
            </button>

            <button
              type="button"
              onClick={handleExportXlsx}
              title="Exportă raportul P&L și Creanțe (.xlsx)"
              aria-label="Exportă raportul P&L și Creanțe (.xlsx)"
              style={{ backgroundColor: "var(--tenant-theme-color, #0071e3)" }}
              className="w-9 h-9 rounded-full text-white shadow-sm hover:opacity-95 inline-flex items-center justify-center cursor-pointer touch-manipulation"
            >
              <FileSpreadsheet className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Desktop Segmented Navigation (>= 768px) */}
        <div
          role="tablist"
          aria-label="Secțiuni P&L și Recuperare Creanțe"
          className="hidden md:inline-flex items-center p-1 rounded-full bg-black/[0.055] dark:bg-white/[0.08] max-w-full"
        >
          {MODULE_TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => handleTabChange(tab.id)}
                style={
                  active
                    ? { backgroundColor: "var(--tenant-theme-color, #0071e3)" }
                    : undefined
                }
                className={`h-8 px-4 rounded-full text-[12.5px] font-semibold transition-all cursor-pointer touch-manipulation whitespace-nowrap ${
                  active
                    ? "text-white shadow-xs"
                    : "text-[#3a3a3c] dark:text-[#d1d1d6] hover:text-[#1d1d1f] dark:hover:text-white"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Mobile 2x2 Compact Segmented Grid (< 768px — zero horizontal overflow on 320px..440px) */}
        <div
          role="tablist"
          aria-label="Secțiuni P&L și Recuperare Creanțe"
          className="grid grid-cols-2 gap-1.5 md:hidden p-1 rounded-2xl bg-black/[0.055] dark:bg-white/[0.08] min-w-0"
        >
          {MODULE_TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={`mob-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => handleTabChange(tab.id)}
                style={
                  active
                    ? { backgroundColor: "var(--tenant-theme-color, #0071e3)" }
                    : undefined
                }
                className={`h-9 px-2.5 rounded-xl text-[12px] font-semibold transition-all cursor-pointer touch-manipulation truncate min-w-0 ${
                  active
                    ? "text-white shadow-xs"
                    : "text-[#3a3a3c] dark:text-[#d1d1d6]"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* ═══════════════════════════════════════════════════════════════════════
          TAB 1: P&L LIVE (MINI-CFO)
      ═══════════════════════════════════════════════════════════════════════ */}
      {activeTab === "pnl" && (
        <div className="space-y-3.5 min-w-0">
          {/* 4 KPI Cards — Multi-currency strictly on vertical lines */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums min-w-0">
            {/* KPI 1: MRR & ARR Abonamente */}
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                MRR & ARR Abonamente
              </span>
              <div className="flex flex-col gap-0.5 min-w-0">
                {mrrCurrencies.map((c, idx) => (
                  <div
                    key={c.currency}
                    className={
                      idx === 0
                        ? "text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate"
                        : "text-[12.5px] font-semibold text-[#6e6e73] dark:text-[#d1d1d6] leading-tight truncate"
                    }
                  >
                    {formatMoneyRo(c.amount, c.currency)}/lună
                  </div>
                ))}
              </div>
              <div className="flex flex-col text-[11px] text-[#8e8e93] leading-snug min-w-0">
                <span className="truncate">
                  ARR: {formatMoneyRo(pnlData?.mrr?.arrNetRon || 0, "RON")}
                </span>
                <span className="truncate">
                  {pnlData?.mrr?.activeSubscriptionsCount || 0} tarife active
                </span>
              </div>
            </div>

            {/* KPI 2: Venituri Nete (fără TVA) */}
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Venituri Nete (fără TVA)
              </span>
              <div className="text-[16px] sm:text-[18px] font-bold text-[#0071e3] dark:text-[#64d2ff] tracking-[-0.02em] leading-tight truncate">
                {formatMoneyRo(pnlData?.totals?.revenueNetRon || 0, "RON")}
              </div>
              <div className="flex flex-col text-[11px] text-[#8e8e93] leading-snug min-w-0">
                <span className="truncate">
                  TVA: {formatMoneyRo(pnlData?.totals?.revenueVatRon || 0, "RON")}
                </span>
                <span className="truncate">
                  {pnlData?.totals?.revenueDocsCount || 0} facturi ({effectiveYear})
                </span>
              </div>
            </div>

            {/* KPI 3: Cheltuieli Nete & Comisioane */}
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Cheltuieli Nete & Comisioane
              </span>
              <div className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
                {formatMoneyRo(
                  pnlData?.totals?.totalExpensesNetRon || 0,
                  "RON"
                )}
              </div>
              <div className="flex flex-col text-[11px] text-[#8e8e93] leading-snug min-w-0">
                <span className="truncate">
                  Furnizori:{" "}
                  {formatMoneyRo(pnlData?.totals?.supplierNetRon || 0, "RON")}
                </span>
                <span className="truncate">
                  Bonuri & Bănci:{" "}
                  {formatMoneyRo(
                    (pnlData?.totals?.receiptsNetRon || 0) +
                      (pnlData?.totals?.bankFeesRon || 0),
                    "RON"
                  )}
                </span>
              </div>
            </div>

            {/* KPI 4: Profit Operațional & Marjă % */}
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Profit Operațional & Marjă %
              </span>
              <div
                className={`text-[16px] sm:text-[18px] font-bold tracking-[-0.02em] leading-tight truncate ${
                  (pnlData?.totals?.operatingProfitNetRon || 0) >= 0
                    ? "text-emerald-700 dark:text-emerald-400"
                    : "text-rose-600 dark:text-rose-400"
                }`}
              >
                {formatMoneyRo(
                  pnlData?.totals?.operatingProfitNetRon || 0,
                  "RON"
                )}
              </div>
              <div className="flex flex-col text-[11px] text-[#8e8e93] leading-snug min-w-0">
                <span className="truncate">
                  Marjă netă:{" "}
                  {(pnlData?.totals?.profitMarginPct || 0).toLocaleString(
                    "ro-RO",
                    {
                      minimumFractionDigits: 1,
                      maximumFractionDigits: 1,
                    }
                  )}
                  %
                </span>
                <span className="truncate">
                  Exercițiu financiar {effectiveYear}
                </span>
              </div>
            </div>
          </div>

          {/* Recharts Executive Monthly P&L Chart */}
          <div
            className="apple-surface p-4 space-y-3 min-w-0 font-sans tabular-nums"
            aria-label={`Evoluție lunară Venituri, Cheltuieli și Profit Net pentru anul ${effectiveYear}`}
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="min-w-0">
                <h2 className="text-[15px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Evoluție Lunară Venituri, Cheltuieli & Profit Net (
                  {effectiveYear})
                </h2>
                <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                   Valori nete fără TVA, convertite la cursul oficial BNR al datei documentului
                </p>
              </div>
              <div className="flex items-center gap-3 text-[11.5px] font-medium text-[#636366] dark:text-[#aeaeb2]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#0071e3]" />
                  Venituri
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#f59e0b]" />
                  Cheltuieli
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#10b981]" />
                  Profit Net
                </span>
              </div>
            </div>

            {pnlQuery.isLoading ? (
              <div className="h-[260px] flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
              </div>
            ) : (
              <div className="h-[260px] w-full min-w-0">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart
                    data={monthlyRows}
                    margin={{ top: 8, right: 10, left: 0, bottom: 0 }}
                  >
                    <CartesianGrid
                      strokeDasharray="3 3"
                      vertical={false}
                      stroke="rgba(142, 142, 147, 0.18)"
                    />
                    <XAxis
                      dataKey="monthShort"
                      tick={{ fontSize: 11.5, fill: "#8e8e93" }}
                      tickLine={false}
                      axisLine={false}
                    />
                    <YAxis
                      tickFormatter={formatCompactRon}
                      tick={{ fontSize: 11, fill: "#8e8e93" }}
                      tickLine={false}
                      axisLine={false}
                      width={52}
                    />
                    <ReferenceLine
                      y={0}
                      stroke="rgba(142, 142, 147, 0.4)"
                      strokeDasharray="3 3"
                    />
                    <Tooltip
                      formatter={(val: any, name: string) => [
                        formatMoneyRo(Number(val) || 0, "RON"),
                        name,
                      ]}
                      labelFormatter={(lbl, payload) =>
                        payload?.[0]?.payload?.monthLabel || lbl
                      }
                      contentStyle={{
                        borderRadius: "14px",
                        border: "1px solid rgba(142,142,147,0.22)",
                        backgroundColor: "rgba(255,255,255,0.96)",
                        color: "#1d1d1f",
                        fontSize: "12.5px",
                      }}
                    />
                    <Bar
                      dataKey="revenueNetRon"
                      name="Venituri Nete"
                      fill="#0071e3"
                      radius={[5, 5, 0, 0]}
                      maxBarSize={26}
                    />
                    <Bar
                      dataKey="totalExpensesNetRon"
                      name="Cheltuieli Nete"
                      fill="#f59e0b"
                      radius={[5, 5, 0, 0]}
                      maxBarSize={26}
                    />
                    <Line
                      type="monotone"
                      dataKey="operatingProfitNetRon"
                      name="Profit Net"
                      stroke="#10b981"
                      strokeWidth={2.5}
                      dot={{ r: 3.5, fill: "#10b981" }}
                      activeDot={{ r: 5 }}
                    />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            )}
          </div>

          {/* Search bar for P&L Months */}
          <div className="apple-surface p-2.5 min-w-0">
            <div className="relative min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                role="searchbox"
                name="pnl_receivables_q"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filtrează luna fiscală (ex. Ianuarie, 2026-11)..."
                className="apple-input w-full min-w-0 h-9 pl-9 pr-9 text-[16px] md:text-[13px] font-sans touch-manipulation"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  title="Șterge căutarea"
                  aria-label="Șterge căutarea"
                  className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[#8e8e93] hover:text-[#1d1d1f] dark:hover:text-white absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer touch-manipulation"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Desktop Sortable Monthly P&L Table */}
          <div className="hidden md:block apple-surface overflow-hidden font-sans tabular-nums">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-[12.5px]">
                <thead>
                  <tr className="border-b border-black/[0.06] dark:border-white/[0.08] text-[11px] font-semibold uppercase tracking-wide text-[#6e6e73] dark:text-[#98989d]">
                    <th
                      onClick={() => handleSortMonths("monthIndex")}
                      className="py-2.5 px-2.5 cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                    >
                      Lună {getMonthsSortIcon("monthIndex")}
                    </th>
                    <th
                      onClick={() => handleSortMonths("revenueNetRon")}
                      className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                    >
                      Venituri Nete {getMonthsSortIcon("revenueNetRon")}
                    </th>
                    <th
                      onClick={() => handleSortMonths("supplierNetRon")}
                      className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                    >
                      Furnizori (SPV/Arhivă) {getMonthsSortIcon("supplierNetRon")}
                    </th>
                    <th
                      onClick={() => handleSortMonths("receiptsNetRon")}
                      className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                    >
                      Bonuri Fiscale {getMonthsSortIcon("receiptsNetRon")}
                    </th>
                    <th
                      onClick={() => handleSortMonths("bankFeesRon")}
                      className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                    >
                      Comisioane Bănci {getMonthsSortIcon("bankFeesRon")}
                    </th>
                    <th
                      onClick={() => handleSortMonths("totalExpensesNetRon")}
                      className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                    >
                      Total Cheltuieli {getMonthsSortIcon("totalExpensesNetRon")}
                    </th>
                    <th
                      onClick={() => handleSortMonths("operatingProfitNetRon")}
                      className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                    >
                      Profit Net {getMonthsSortIcon("operatingProfitNetRon")}
                    </th>
                    <th
                      onClick={() => handleSortMonths("profitMarginPct")}
                      className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                    >
                      Marjă % {getMonthsSortIcon("profitMarginPct")}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                  {sortedMonths.map((m) => (
                    <tr
                      key={m.monthKey}
                      className="hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors"
                    >
                      <td className="py-2.5 px-2.5 font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] whitespace-nowrap">
                        {m.monthLabel}
                      </td>
                      <td className="py-2.5 px-2.5 text-right font-semibold text-[#0071e3] dark:text-[#64d2ff] whitespace-nowrap">
                        {formatMoneyRo(m.revenueNetRon, "RON")}
                      </td>
                      <td className="py-2.5 px-2.5 text-right text-[#3a3a3c] dark:text-[#d1d1d6] whitespace-nowrap">
                        {formatMoneyRo(m.supplierNetRon, "RON")}
                      </td>
                      <td className="py-2.5 px-2.5 text-right text-[#3a3a3c] dark:text-[#d1d1d6] whitespace-nowrap">
                        {formatMoneyRo(m.receiptsNetRon, "RON")}
                      </td>
                      <td className="py-2.5 px-2.5 text-right text-[#3a3a3c] dark:text-[#d1d1d6] whitespace-nowrap">
                        {formatMoneyRo(m.bankFeesRon, "RON")}
                      </td>
                      <td className="py-2.5 px-2.5 text-right font-medium text-[#1d1d1f] dark:text-[#e5e5ea] whitespace-nowrap">
                        {formatMoneyRo(m.totalExpensesNetRon, "RON")}
                      </td>
                      <td
                        className={`py-2.5 px-2.5 text-right font-bold whitespace-nowrap ${
                          m.operatingProfitNetRon >= 0
                            ? "text-emerald-700 dark:text-emerald-400"
                            : "text-rose-600 dark:text-rose-400"
                        }`}
                      >
                        {formatMoneyRo(m.operatingProfitNetRon, "RON")}
                      </td>
                      <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                            m.operatingProfitNetRon > 0
                              ? "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                              : m.operatingProfitNetRon < 0
                                ? "bg-rose-500/14 text-rose-700 dark:bg-rose-500/22 dark:text-rose-300"
                                : "bg-black/[0.05] text-[#6e6e73] dark:bg-white/[0.08] dark:text-[#98989d]"
                          }`}
                        >
                          {m.profitMarginPct.toLocaleString("ro-RO", {
                            minimumFractionDigits: 1,
                            maximumFractionDigits: 1,
                          })}
                          %
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
                {pnlData?.totals && (
                  <tfoot>
                    <tr className="border-t-2 border-black/[0.08] dark:border-white/[0.12] bg-black/[0.025] dark:bg-white/[0.04] font-bold text-[#1d1d1f] dark:text-white">
                      <td className="py-2.5 px-2.5">
                        TOTAL {effectiveYear}
                      </td>
                      <td className="py-2.5 px-2.5 text-right text-[#0071e3] dark:text-[#64d2ff]">
                        {formatMoneyRo(pnlData.totals.revenueNetRon, "RON")}
                      </td>
                      <td className="py-2.5 px-2.5 text-right">
                        {formatMoneyRo(pnlData.totals.supplierNetRon, "RON")}
                      </td>
                      <td className="py-2.5 px-2.5 text-right">
                        {formatMoneyRo(pnlData.totals.receiptsNetRon, "RON")}
                      </td>
                      <td className="py-2.5 px-2.5 text-right">
                        {formatMoneyRo(pnlData.totals.bankFeesRon, "RON")}
                      </td>
                      <td className="py-2.5 px-2.5 text-right">
                        {formatMoneyRo(
                          pnlData.totals.totalExpensesNetRon,
                          "RON"
                        )}
                      </td>
                      <td
                        className={`py-2.5 px-2.5 text-right ${
                          pnlData.totals.operatingProfitNetRon >= 0
                            ? "text-emerald-700 dark:text-emerald-400"
                            : "text-rose-600 dark:text-rose-400"
                        }`}
                      >
                        {formatMoneyRo(
                          pnlData.totals.operatingProfitNetRon,
                          "RON"
                        )}
                      </td>
                      <td className="py-2.5 px-2.5 text-right">
                        {pnlData.totals.profitMarginPct.toLocaleString("ro-RO", {
                          minimumFractionDigits: 1,
                          maximumFractionDigits: 1,
                        })}
                        %
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>

          {/* Mobile Monthly P&L Card List */}
          <div className="md:hidden space-y-2 font-sans tabular-nums min-w-0">
            {sortedMonths.map((m) => (
              <div
                key={`mob-pnl-${m.monthKey}`}
                className="apple-surface p-3 space-y-2 min-w-0"
              >
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                    {m.monthLabel}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded-full text-[11px] font-semibold shrink-0 ${
                      m.operatingProfitNetRon >= 0
                        ? "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                        : "bg-rose-500/14 text-rose-700 dark:bg-rose-500/22 dark:text-rose-300"
                    }`}
                  >
                    Marjă{" "}
                    {m.profitMarginPct.toLocaleString("ro-RO", {
                      minimumFractionDigits: 1,
                      maximumFractionDigits: 1,
                    })}
                    %
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2 text-[12px] min-w-0">
                  <div className="min-w-0">
                    <div className="text-[10.5px] text-[#8e8e93]">Venituri</div>
                    <div className="font-semibold text-[#0071e3] dark:text-[#64d2ff] truncate">
                      {formatMoneyRo(m.revenueNetRon, "RON")}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[10.5px] text-[#8e8e93]">
                      Cheltuieli
                    </div>
                    <div className="font-semibold text-[#1d1d1f] dark:text-[#e5e5ea] truncate">
                      {formatMoneyRo(m.totalExpensesNetRon, "RON")}
                    </div>
                  </div>
                  <div className="min-w-0 text-right">
                    <div className="text-[10.5px] text-[#8e8e93]">
                      Profit Net
                    </div>
                    <div
                      className={`font-bold truncate ${
                        m.operatingProfitNetRon >= 0
                          ? "text-emerald-700 dark:text-emerald-400"
                          : "text-rose-600 dark:text-rose-400"
                      }`}
                    >
                      {formatMoneyRo(m.operatingProfitNetRon, "RON")}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ═══════════════════════════════════════════════════════════════════════
          TAB 2: RECUPERARE CREANȚE, CONFIRMARE SOLD & SOMAȚIE PLATĂ
      ═══════════════════════════════════════════════════════════════════════ */}
      {activeTab === "receivables" && (
        <div className="space-y-3.5 min-w-0">
          {/* 4 Clickable Receivables KPIs */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums min-w-0">
            <button
              type="button"
              onClick={() => setStageFilter("all")}
              className={`apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0 text-left cursor-pointer touch-manipulation transition-all ${
                stageFilter === "all"
                  ? "ring-2 ring-[var(--tenant-theme-color,#0071e3)]/50"
                  : "hover:opacity-95"
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
                Total Creanțe Deschise
              </span>
              <div className="flex flex-col gap-0.5 min-w-0 w-full">
                {openReceivablesCurrencies.map((c, idx) => (
                  <div
                    key={c.currency}
                    className={
                      idx === 0
                        ? "text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate"
                        : "text-[12.5px] font-semibold text-[#6e6e73] dark:text-[#d1d1d6] leading-tight truncate"
                    }
                  >
                    {formatMoneyRo(c.amount, c.currency)}
                  </div>
                ))}
              </div>
              <span className="text-[11px] text-[#8e8e93] truncate w-full">
                {recData?.summary?.clientsCount || 0} clienți ·{" "}
                {recData?.summary?.openInvoicesCount || 0} facturi
              </span>
            </button>

            <button
              type="button"
              onClick={() =>
                setStageFilter((prev) =>
                  prev === "reminder" ? "all" : "reminder"
                )
              }
              className={`apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0 text-left cursor-pointer touch-manipulation transition-all ${
                stageFilter === "reminder"
                  ? "ring-2 ring-[#0071e3]/60"
                  : "hover:opacity-95"
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
                Restanțe Scadente (&gt; 0 zile)
              </span>
              <div className="text-[16px] sm:text-[18px] font-bold text-amber-700 dark:text-amber-400 tracking-[-0.02em] leading-tight truncate w-full">
                {formatMoneyRo(recData?.summary?.overdueOpenRon || 0, "RON")}
              </div>
              <span className="text-[11px] text-[#8e8e93] truncate w-full">
                {recData?.summary?.overdueClientsCount || 0} clienți cu scadența
                depășită
              </span>
            </button>

            <button
              type="button"
              onClick={() =>
                setStageFilter((prev) =>
                  prev === "balance_confirm" ? "all" : "balance_confirm"
                )
              }
              className={`apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0 text-left cursor-pointer touch-manipulation transition-all ${
                stageFilter === "balance_confirm" ||
                stageFilter === "late_notice"
                  ? "ring-2 ring-amber-500/60"
                  : "hover:opacity-95"
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
                Confirmări Sold (8–29 zile)
              </span>
              <div className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate w-full">
                {(recData?.summary?.stageCounts?.balance_confirm || 0) +
                  (recData?.summary?.stageCounts?.late_notice || 0)}
              </div>
              <span className="text-[11px] text-[#8e8e93] truncate w-full">
                Clienți eligibili confirmare sold
              </span>
            </button>

            <button
              type="button"
              onClick={() =>
                setStageFilter((prev) =>
                  prev === "summons" ? "all" : "summons"
                )
              }
              className={`apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0 text-left cursor-pointer touch-manipulation transition-all ${
                stageFilter === "summons"
                  ? "ring-2 ring-rose-500/60"
                  : "hover:opacity-95"
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
                Somații de Plată (≥ 30 zile)
              </span>
              <div
                className={`text-[16px] sm:text-[18px] font-bold tracking-[-0.02em] leading-tight truncate w-full ${
                  (recData?.summary?.summonsClientsCount || 0) > 0
                    ? "text-rose-600 dark:text-rose-400"
                    : "text-emerald-700 dark:text-emerald-400"
                }`}
              >
                {formatMoneyRo(recData?.summary?.summonsOpenRon || 0, "RON")}
              </div>
              <span className="text-[11px] text-[#8e8e93] truncate w-full">
                {recData?.summary?.summonsClientsCount || 0} clienți în stadiu de
                somație
              </span>
            </button>
          </div>

          {/* Search & Escalation Stage Filter Bar */}
          <div className="apple-surface p-2.5 space-y-2 min-w-0">
            <div className="flex flex-col md:flex-row items-stretch md:items-center gap-2 min-w-0">
              <div className="relative flex-1 min-w-0">
                <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  role="searchbox"
                  name="pnl_receivables_q"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-form-type="other"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Caută client, CUI, număr factură, contract sau cont..."
                  className="apple-input w-full min-w-0 h-9 pl-9 pr-9 text-[16px] md:text-[13px] font-sans touch-manipulation"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch("")}
                    title="Șterge căutarea"
                    aria-label="Șterge căutarea"
                    className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[#8e8e93] hover:text-[#1d1d1f] dark:hover:text-white absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer touch-manipulation"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {/* Mobile Stage Select */}
              <div className="md:hidden min-w-0">
                <Select
                  value={stageFilter}
                  onValueChange={(v) =>
                    setStageFilter(v as "all" | ReceivableEscalationStage)
                  }
                >
                  <SelectTrigger
                    aria-label="Filtrează după stadiu escaladare"
                    className="w-full h-9 text-[15px]"
                  >
                    <SelectValue placeholder="Stadiu escaladare" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Toate stadiile</SelectItem>
                    <SelectItem value="upcoming">În termen (≤ 0 zile)</SelectItem>
                    <SelectItem value="reminder">
                      Reamintire (1–7 zile)
                    </SelectItem>
                    <SelectItem value="balance_confirm">
                      Confirmare Sold (8–15 zile)
                    </SelectItem>
                    <SelectItem value="late_notice">
                      Notificare Întârziere (16–29 zile)
                    </SelectItem>
                    <SelectItem value="summons">
                      Somație de Plată (≥ 30 zile)
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* Desktop Stage Filter Pills */}
            <div className="hidden md:flex items-center gap-1.5 flex-wrap min-w-0">
              {(
                [
                  { value: "all", label: "Toate stadiile" },
                  { value: "upcoming", label: "În termen" },
                  { value: "reminder", label: "Reamintire (1–7z)" },
                  { value: "balance_confirm", label: "Confirmare Sold (8–15z)" },
                  { value: "late_notice", label: "Notificare (16–29z)" },
                  { value: "summons", label: "Somație Plată (≥ 30z)" },
                ] as const
              ).map((pill) => {
                const active = stageFilter === pill.value;
                return (
                  <button
                    key={pill.value}
                    type="button"
                    onClick={() => setStageFilter(pill.value)}
                    style={
                      active
                        ? {
                            backgroundColor:
                              "var(--tenant-theme-color, #0071e3)",
                          }
                        : undefined
                    }
                    className={`h-7 px-3 rounded-full text-[12px] font-semibold transition-all cursor-pointer touch-manipulation ${
                      active
                        ? "text-white shadow-xs"
                        : "bg-black/[0.045] dark:bg-white/[0.07] text-[#3a3a3c] dark:text-[#d1d1d6] hover:bg-black/[0.08] dark:hover:bg-white/[0.12]"
                    }`}
                  >
                    {pill.label}
                  </button>
                );
              })}
            </div>
          </div>

          {receivablesQuery.isLoading ? (
            <div className="apple-surface p-10 flex items-center justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
            </div>
          ) : sortedReceivables.length === 0 ? (
            <div className="apple-surface p-8 text-center space-y-1.5">
              <CheckCircle2 className="w-8 h-8 text-emerald-600 dark:text-emerald-400 mx-auto" />
              <div className="text-[15px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Nicio creanță deschisă pentru filtrul curent
              </div>
              <p className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                Toate facturile emise sunt încasate sau reconciliate cu extrasele
                bancare.
              </p>
            </div>
          ) : (
            <>
              {/* Desktop Sortable Receivables Table */}
              <div className="hidden md:block apple-surface overflow-hidden font-sans tabular-nums">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-[12.5px]">
                    <thead>
                      <tr className="border-b border-black/[0.06] dark:border-white/[0.08] text-[11px] font-semibold uppercase tracking-wide text-[#6e6e73] dark:text-[#98989d]">
                        <th
                          onClick={() => handleSortReceivables("clientName")}
                          className="py-2.5 px-2.5 cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Client & Contract {getReceivablesSortIcon("clientName")}
                        </th>
                        <th
                          onClick={() => handleSortReceivables("invoiceCount")}
                          className="py-2.5 px-2.5 cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Facturi Deschise {getReceivablesSortIcon("invoiceCount")}
                        </th>
                        <th
                          onClick={() =>
                            handleSortReceivables("maxDaysOverdue")
                          }
                          className="py-2.5 px-2.5 text-center cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Întârziere {getReceivablesSortIcon("maxDaysOverdue")}
                        </th>
                        <th
                          onClick={() =>
                            handleSortReceivables("stagePriority" as any)
                          }
                          className="py-2.5 px-2.5 cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Stadiu Escaladare{" "}
                          {getReceivablesSortIcon("stagePriority" as any)}
                        </th>
                        <th
                          onClick={() => handleSortReceivables("totalOpenRon")}
                          className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Sold Deschis {getReceivablesSortIcon("totalOpenRon")}
                        </th>
                        <th
                          onClick={() => handleSortReceivables("noticesCount")}
                          className="py-2.5 px-2.5 cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Jurnal {getReceivablesSortIcon("noticesCount")}
                        </th>
                        <th className="py-2.5 px-2.5 text-right">Acțiuni</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                      {sortedReceivables.map((row) => {
                        const stageInfo =
                          STAGE_META[row.escalationStage] || STAGE_META.upcoming;
                        return (
                          <tr
                            key={row.clientKey}
                            className="hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors"
                          >
                            <td className="py-2.5 px-2.5 max-w-[230px]">
                              <div className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                {row.clientName}
                              </div>
                              <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate">
                                {row.clientCui ? `CIF ${row.clientCui}` : "Fără CUI"}
                                {row.activeContractNumber
                                  ? ` · Ctr. ${row.activeContractNumber}`
                                  : ""}
                              </div>
                            </td>

                            <td className="py-2.5 px-2.5 max-w-[200px]">
                              <div className="font-medium text-[#1d1d1f] dark:text-[#e5e5ea] truncate">
                                {row.invoiceCount}{" "}
                                {row.invoiceCount === 1 ? "factură" : "facturi"}
                              </div>
                              <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate">
                                {row.openInvoices
                                  .slice(0, 2)
                                  .map((i) => i.number)
                                  .join(", ")}
                                {row.openInvoices.length > 2
                                  ? ` +${row.openInvoices.length - 2}`
                                  : ""}
                              </div>
                            </td>

                            <td className="py-2.5 px-2.5 text-center whitespace-nowrap">
                              <span
                                className={`font-bold ${
                                  row.maxDaysOverdue >= 30
                                    ? "text-rose-600 dark:text-rose-400"
                                    : row.maxDaysOverdue > 0
                                      ? "text-amber-700 dark:text-amber-400"
                                      : "text-emerald-700 dark:text-emerald-400"
                                }`}
                              >
                                {row.maxDaysOverdue > 0
                                  ? `+${row.maxDaysOverdue} zile`
                                  : row.maxDaysOverdue === 0
                                    ? "Scadent azi"
                                    : `în ${Math.abs(row.maxDaysOverdue)} z`}
                              </span>
                            </td>

                            <td className="py-2.5 px-2.5 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${stageInfo.badgeClass}`}
                              >
                                {row.escalationStage === "summons" ? (
                                  <AlertTriangle className="w-3 h-3 shrink-0" />
                                ) : row.escalationStage === "upcoming" ? (
                                  <CheckCircle2 className="w-3 h-3 shrink-0" />
                                ) : (
                                  <Clock className="w-3 h-3 shrink-0" />
                                )}
                                {stageInfo.shortLabel}
                              </span>
                            </td>

                            <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                              <div className="flex flex-col items-end gap-0.5">
                                {row.openByCurrency.map((c, idx) => (
                                  <span
                                    key={c.currency}
                                    className={
                                      idx === 0
                                        ? "font-bold text-[#1d1d1f] dark:text-white"
                                        : "text-[11px] font-semibold text-[#6e6e73] dark:text-[#d1d1d6]"
                                    }
                                  >
                                    {formatMoneyRo(c.amount, c.currency)}
                                  </span>
                                ))}
                                {(row.openByCurrency.length > 1 ||
                                  row.openByCurrency[0]?.currency !== "RON") && (
                                  <span className="text-[10.5px] text-[#8e8e93]">
                                    ≈ {formatMoneyRo(row.totalOpenRon, "RON")}
                                  </span>
                                )}
                              </div>
                            </td>

                            <td className="py-2.5 px-2.5 whitespace-nowrap">
                              <div className="text-[11.5px] font-medium text-[#1d1d1f] dark:text-[#e5e5ea]">
                                {row.noticesCount > 0
                                  ? `${row.noticesCount} acțiuni`
                                  : "Necontactat"}
                              </div>
                              {row.lastNoticeAt && (
                                <div className="text-[10.5px] text-[#8e8e93]">
                                  {formatDateTimeRo(row.lastNoticeAt)}
                                </div>
                              )}
                            </td>

                            <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                              <div className="inline-flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleOpenReceivablePdf(
                                      row,
                                      "balance_statement"
                                    )
                                  }
                                  title="Previzualizează Extras / Confirmare de Sold PDF"
                                  aria-label="Previzualizează Extras / Confirmare de Sold PDF"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                                >
                                  <FileText className="w-3.5 h-3.5" />
                                </button>

                                <button
                                  type="button"
                                  onClick={() =>
                                    handleOpenReceivablePdf(
                                      row,
                                      "payment_summons"
                                    )
                                  }
                                  title="Previzualizează Somație Comercială de Plată PDF"
                                  aria-label="Previzualizează Somație Comercială de Plată PDF"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-rose-600 dark:text-rose-400 cursor-pointer touch-manipulation"
                                >
                                  <Gavel className="w-3.5 h-3.5" />
                                </button>

                                <button
                                  type="button"
                                  onClick={() =>
                                    setPortalClientTarget({
                                      id: row.clientId,
                                      name: row.clientName,
                                      cui: row.clientCui,
                                      email: row.clientEmail,
                                      phone: row.clientPhone,
                                    })
                                  }
                                  title="Portal Client Self-Service"
                                  aria-label="Portal Client Self-Service"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                                >
                                  <ExternalLink className="w-3.5 h-3.5" />
                                </button>

                                <button
                                  type="button"
                                  onClick={() => handleOpenWhatsappDialog(row)}
                                  title="Trimite memento pe WhatsApp"
                                  aria-label="Trimite memento pe WhatsApp"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-emerald-700 dark:text-emerald-400 cursor-pointer touch-manipulation"
                                >
                                  <MessageCircle className="w-3.5 h-3.5" />
                                </button>

                                <button
                                  type="button"
                                  onClick={() => handleOpenEmailDialog(row)}
                                  title="Trimite notificare pe Email cu PDF atașat"
                                  aria-label="Trimite notificare pe Email cu PDF atașat"
                                  style={{
                                    backgroundColor:
                                      "var(--tenant-theme-color, #0071e3)",
                                  }}
                                  className="w-8 h-8 rounded-full inline-flex items-center justify-center text-white shadow-xs hover:opacity-95 cursor-pointer touch-manipulation"
                                >
                                  <Mail className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Mobile Receivables Card List */}
              <div className="md:hidden space-y-2.5 font-sans tabular-nums min-w-0">
                {sortedReceivables.map((row) => {
                  const stageInfo =
                    STAGE_META[row.escalationStage] || STAGE_META.upcoming;
                  return (
                    <div
                      key={`mob-rec-${row.clientKey}`}
                      className="apple-surface p-3.5 space-y-2.5 min-w-0"
                    >
                      <div className="flex items-start justify-between gap-2 min-w-0">
                        <div className="min-w-0">
                          <div className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                            {row.clientName}
                          </div>
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                            {row.clientCui ? `CIF ${row.clientCui}` : "Fără CUI"}
                            {row.activeContractNumber
                              ? ` · Ctr. ${row.activeContractNumber}`
                              : ""}
                          </div>
                        </div>
                        <span
                          className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold shrink-0 ${stageInfo.badgeClass}`}
                        >
                          {stageInfo.shortLabel}
                        </span>
                      </div>

                      <div className="flex items-end justify-between gap-2 min-w-0">
                        <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] min-w-0">
                          <div className="truncate">
                            {row.invoiceCount}{" "}
                            {row.invoiceCount === 1 ? "factură" : "facturi"} ·{" "}
                            {row.maxDaysOverdue > 0
                              ? `+${row.maxDaysOverdue} zile întârziere`
                              : "în termen"}
                          </div>
                          <div className="text-[11px] text-[#8e8e93] truncate">
                            {row.noticesCount > 0
                              ? `${row.noticesCount} notificări (${formatDateTimeRo(row.lastNoticeAt)})`
                              : "Necontactat"}
                          </div>
                        </div>

                        <div className="flex flex-col items-end shrink-0">
                          {row.openByCurrency.map((c, idx) => (
                            <span
                              key={c.currency}
                              className={
                                idx === 0
                                  ? "text-[15px] font-bold text-[#1d1d1f] dark:text-white"
                                  : "text-[12px] font-semibold text-[#6e6e73] dark:text-[#d1d1d6]"
                              }
                            >
                              {formatMoneyRo(c.amount, c.currency)}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div className="pt-2 border-t border-black/[0.06] dark:border-white/[0.08] flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() =>
                            handleOpenReceivablePdf(row, "balance_statement")
                          }
                          title="Extras / Confirmare de Sold PDF"
                          aria-label="Extras / Confirmare de Sold PDF"
                          className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                        >
                          <FileText className="w-4 h-4" />
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            handleOpenReceivablePdf(row, "payment_summons")
                          }
                          title="Somație Comercială de Plată PDF"
                          aria-label="Somație Comercială de Plată PDF"
                          className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-rose-600 dark:text-rose-400 cursor-pointer touch-manipulation"
                        >
                          <Gavel className="w-4 h-4" />
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            setPortalClientTarget({
                              id: row.clientId,
                              name: row.clientName,
                              cui: row.clientCui,
                              email: row.clientEmail,
                              phone: row.clientPhone,
                            })
                          }
                          title="Portal Client Self-Service"
                          aria-label="Portal Client Self-Service"
                          className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                        >
                          <ExternalLink className="w-4 h-4" />
                        </button>

                        <button
                          type="button"
                          onClick={() => handleOpenWhatsappDialog(row)}
                          title="Trimite memento WhatsApp"
                          aria-label="Trimite memento WhatsApp"
                          className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-emerald-700 dark:text-emerald-400 cursor-pointer touch-manipulation"
                        >
                          <MessageCircle className="w-4 h-4" />
                        </button>

                        <button
                          type="button"
                          onClick={() => handleOpenEmailDialog(row)}
                          title="Trimite notificare Email"
                          aria-label="Trimite notificare Email"
                          style={{
                            backgroundColor:
                              "var(--tenant-theme-color, #0071e3)",
                          }}
                          className="w-9 h-9 rounded-full inline-flex items-center justify-center text-white shadow-xs cursor-pointer touch-manipulation"
                        >
                          <Mail className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {/* ═══════════════════════════════════════════════════════════════════════
          TAB 3: VITEZĂ PLATĂ CLIENȚI
      ═══════════════════════════════════════════════════════════════════════ */}
      {activeTab === "clients" && (
        <div className="space-y-3.5 min-w-0">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums min-w-0">
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Clienți Analizați
              </span>
              <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
                {speedSummary.total}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                Corelați cu încasări și extrase
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Plătitori Rapizi (≤ 7 zile)
              </span>
              <span className="text-[16px] sm:text-[18px] font-bold text-emerald-700 dark:text-emerald-400 tracking-[-0.02em] leading-tight">
                {speedSummary.fastCount}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                Decontare rapidă a facturilor
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Medie Zile Încasare (DSO)
              </span>
              <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
                {speedSummary.avgDays.toLocaleString("ro-RO", {
                  maximumFractionDigits: 1,
                })}{" "}
                zile
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                De la data emiterii la încasare
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Rată Medie Plată la Termen
              </span>
              <span className="text-[16px] sm:text-[18px] font-bold text-[#0071e3] dark:text-[#64d2ff] tracking-[-0.02em] leading-tight">
                {speedSummary.avgOnTime.toLocaleString("ro-RO", {
                  maximumFractionDigits: 1,
                })}
                %
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                Respectare scadență contractuală
              </span>
            </div>
          </div>

          {/* Search & Speed Tier Filter */}
          <div className="apple-surface p-2.5 flex flex-col md:flex-row items-stretch md:items-center gap-2 min-w-0">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                role="searchbox"
                name="pnl_receivables_q"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută client sau CUI..."
                className="apple-input w-full min-w-0 h-9 pl-9 pr-9 text-[16px] md:text-[13px] font-sans touch-manipulation"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  title="Șterge căutarea"
                  aria-label="Șterge căutarea"
                  className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[#8e8e93] hover:text-[#1d1d1f] dark:hover:text-white absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer touch-manipulation"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="inline-flex items-center p-0.5 rounded-full bg-black/[0.055] dark:bg-white/[0.08] shrink-0 overflow-x-auto">
              {(
                [
                  { value: "all", label: "Toți" },
                  { value: "fast", label: "Rapizi (≤ 7z)" },
                  { value: "normal", label: "Normali (8–21z)" },
                  { value: "slow", label: "Lenți (> 21z)" },
                ] as const
              ).map((seg) => {
                const active = speedFilter === seg.value;
                return (
                  <button
                    key={seg.value}
                    type="button"
                    onClick={() => setSpeedFilter(seg.value)}
                    style={
                      active
                        ? {
                            backgroundColor:
                              "var(--tenant-theme-color, #0071e3)",
                          }
                        : undefined
                    }
                    className={`h-8 px-3 rounded-full text-[12px] font-semibold transition-all cursor-pointer touch-manipulation whitespace-nowrap ${
                      active
                        ? "text-white shadow-xs"
                        : "text-[#3a3a3c] dark:text-[#d1d1d6]"
                    }`}
                  >
                    {seg.label}
                  </button>
                );
              })}
            </div>
          </div>

          {pnlQuery.isLoading ? (
            <div className="apple-surface p-10 flex items-center justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
            </div>
          ) : sortedClientSpeeds.length === 0 ? (
            <div className="apple-surface p-8 text-center space-y-1.5">
              <Users className="w-8 h-8 text-[#8e8e93] mx-auto" />
              <div className="text-[15px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Niciun client găsit
              </div>
              <p className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                Scorurile de viteză de plată apar automat pe măsură ce emiți și
                încasezi facturi.
              </p>
            </div>
          ) : (
            <>
              <div className="hidden md:block apple-surface overflow-hidden font-sans tabular-nums">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-[12.5px]">
                    <thead>
                      <tr className="border-b border-black/[0.06] dark:border-white/[0.08] text-[11px] font-semibold uppercase tracking-wide text-[#6e6e73] dark:text-[#98989d]">
                        <th
                          onClick={() => handleSortSpeeds("clientName")}
                          className="py-2.5 px-2.5 cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Client {getSpeedsSortIcon("clientName")}
                        </th>
                        <th
                          onClick={() => handleSortSpeeds("avgDaysToPay")}
                          className="py-2.5 px-2.5 text-center cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Medie Zile Plată {getSpeedsSortIcon("avgDaysToPay")}
                        </th>
                        <th
                          onClick={() => handleSortSpeeds("onTimeRatePct")}
                          className="py-2.5 px-2.5 text-center cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          La Termen % {getSpeedsSortIcon("onTimeRatePct")}
                        </th>
                        <th
                          onClick={() => handleSortSpeeds("paidInvoicesCount")}
                          className="py-2.5 px-2.5 text-center cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Achitate {getSpeedsSortIcon("paidInvoicesCount")}
                        </th>
                        <th
                          onClick={() => handleSortSpeeds("openInvoicesCount")}
                          className="py-2.5 px-2.5 text-center cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Deschise {getSpeedsSortIcon("openInvoicesCount")}
                        </th>
                        <th
                          onClick={() => handleSortSpeeds("totalBilledRon")}
                          className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Total Facturat {getSpeedsSortIcon("totalBilledRon")}
                        </th>
                        <th
                          onClick={() => handleSortSpeeds("openBalanceRon")}
                          className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Sold Deschis {getSpeedsSortIcon("openBalanceRon")}
                        </th>
                        <th
                          onClick={() => handleSortSpeeds("speedTier")}
                          className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Comportament {getSpeedsSortIcon("speedTier")}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                      {sortedClientSpeeds.map((c) => {
                        const tierMeta =
                          SPEED_TIER_META[c.speedTier] || SPEED_TIER_META.normal;
                        return (
                          <tr
                            key={c.clientKey}
                            className="hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors"
                          >
                            <td className="py-2.5 px-2.5 max-w-[240px]">
                              <div className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                {c.clientName}
                              </div>
                              <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate">
                                {c.clientCui ? `CIF ${c.clientCui}` : "Fără CUI"}
                              </div>
                            </td>
                            <td className="py-2.5 px-2.5 text-center font-bold text-[#1d1d1f] dark:text-white whitespace-nowrap">
                              {c.hasPaidHistory
                                ? `${c.avgDaysToPay.toLocaleString("ro-RO", { maximumFractionDigits: 1 })} zile`
                                : `${c.avgDaysToPay.toLocaleString("ro-RO", { maximumFractionDigits: 0 })} z (neîncasat)`}
                            </td>
                            <td className="py-2.5 px-2.5 text-center whitespace-nowrap">
                              <span className="font-semibold text-[#1d1d1f] dark:text-[#e5e5ea]">
                                {c.onTimeRatePct.toLocaleString("ro-RO", {
                                  maximumFractionDigits: 1,
                                })}
                                %
                              </span>
                            </td>
                            <td className="py-2.5 px-2.5 text-center text-emerald-700 dark:text-emerald-400 font-semibold">
                              {c.paidInvoicesCount}
                            </td>
                            <td className="py-2.5 px-2.5 text-center text-[#3a3a3c] dark:text-[#d1d1d6]">
                              {c.openInvoicesCount}
                            </td>
                            <td className="py-2.5 px-2.5 text-right font-medium text-[#1d1d1f] dark:text-[#e5e5ea] whitespace-nowrap">
                              {formatMoneyRo(c.totalBilledRon, "RON")}
                            </td>
                            <td className="py-2.5 px-2.5 text-right font-semibold text-[#1d1d1f] dark:text-white whitespace-nowrap">
                              {formatMoneyRo(c.openBalanceRon, "RON")}
                            </td>
                            <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                              <span
                                className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${tierMeta.badgeClass}`}
                              >
                                {c.speedTier === "fast" ? (
                                  <Zap className="w-3 h-3 shrink-0" />
                                ) : (
                                  <Clock className="w-3 h-3 shrink-0" />
                                )}
                                {tierMeta.label}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Mobile Client Speed Cards */}
              <div className="md:hidden space-y-2 font-sans tabular-nums min-w-0">
                {sortedClientSpeeds.map((c) => {
                  const tierMeta =
                    SPEED_TIER_META[c.speedTier] || SPEED_TIER_META.normal;
                  return (
                    <div
                      key={`mob-spd-${c.clientKey}`}
                      className="apple-surface p-3 space-y-2 min-w-0"
                    >
                      <div className="flex items-start justify-between gap-2 min-w-0">
                        <div className="min-w-0">
                          <div className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                            {c.clientName}
                          </div>
                          <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate">
                            {c.clientCui ? `CIF ${c.clientCui}` : "Fără CUI"}
                          </div>
                        </div>
                        <span
                          className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold shrink-0 ${tierMeta.badgeClass}`}
                        >
                          {tierMeta.label}
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-2 text-[12px] min-w-0">
                        <div>
                          <div className="text-[10.5px] text-[#8e8e93]">
                            Medie plată
                          </div>
                          <div className="font-bold text-[#1d1d1f] dark:text-white">
                            {c.avgDaysToPay} zile
                          </div>
                        </div>
                        <div>
                          <div className="text-[10.5px] text-[#8e8e93]">
                            La termen
                          </div>
                          <div className="font-semibold text-[#0071e3] dark:text-[#64d2ff]">
                            {c.onTimeRatePct}%
                          </div>
                        </div>
                        <div className="text-right min-w-0">
                          <div className="text-[10.5px] text-[#8e8e93]">
                            Facturat
                          </div>
                          <div className="font-semibold text-[#1d1d1f] dark:text-white truncate">
                            {formatMoneyRo(c.totalBilledRon, "RON")}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {/* ═══════════════════════════════════════════════════════════════════════
          TAB 4: DETECTOR SCUMPIRI FURNIZORI
      ═══════════════════════════════════════════════════════════════════════ */}
      {activeTab === "hikes" && (
        <div className="space-y-3.5 min-w-0">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums min-w-0">
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Scumpiri Detectate (≥ 8%)
              </span>
              <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
                {hikesSummary.count}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                Comparativ cu luna anterioară
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Alerte Majore (≥ 15%)
              </span>
              <span
                className={`text-[16px] sm:text-[18px] font-bold tracking-[-0.02em] leading-tight ${
                  hikesSummary.majorCount > 0
                    ? "text-amber-700 dark:text-amber-400"
                    : "text-emerald-700 dark:text-emerald-400"
                }`}
              >
                {hikesSummary.majorCount}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                Sincronizate în Alerte Inteligente
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Impact Lunar Suplimentar
              </span>
              <span className="text-[16px] sm:text-[18px] font-bold text-rose-600 dark:text-rose-400 tracking-[-0.02em] leading-tight truncate">
                +{formatMoneyRo(hikesSummary.monthlyDeltaRon, "RON")}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                Cost suplimentar în ultima lună
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Impact Anualizat (12 luni)
              </span>
              <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
                +{formatMoneyRo(hikesSummary.annualizedRon, "RON")}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                Potențial de renegociere tarife
              </span>
            </div>
          </div>

          <div className="apple-surface p-2.5 min-w-0">
            <div className="relative min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                role="searchbox"
                name="pnl_receivables_q"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută furnizor, CUI sau număr factură..."
                className="apple-input w-full min-w-0 h-9 pl-9 pr-9 text-[16px] md:text-[13px] font-sans touch-manipulation"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  title="Șterge căutarea"
                  aria-label="Șterge căutarea"
                  className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[#8e8e93] hover:text-[#1d1d1f] dark:hover:text-white absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer touch-manipulation"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {pnlQuery.isLoading ? (
            <div className="apple-surface p-10 flex items-center justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
            </div>
          ) : sortedHikes.length === 0 ? (
            <div className="apple-surface p-8 text-center space-y-1.5">
              <CheckCircle2 className="w-8 h-8 text-emerald-600 dark:text-emerald-400 mx-auto" />
              <div className="text-[15px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Nicio scumpire semnificativă detectată la furnizori
              </div>
              <p className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                Detectorul compară automat facturile furnizorilor din ultimele
                luni în aceeași monedă (prag ≥ 8%).
              </p>
            </div>
          ) : (
            <>
              <div className="hidden md:block apple-surface overflow-hidden font-sans tabular-nums">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-[12.5px]">
                    <thead>
                      <tr className="border-b border-black/[0.06] dark:border-white/[0.08] text-[11px] font-semibold uppercase tracking-wide text-[#6e6e73] dark:text-[#98989d]">
                        <th
                          onClick={() => handleSortHikes("supplierName")}
                          className="py-2.5 px-2.5 cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Furnizor {getHikesSortIcon("supplierName")}
                        </th>
                        <th
                          onClick={() => handleSortHikes("previousMonth")}
                          className="py-2.5 px-2.5 cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Anterior {getHikesSortIcon("previousMonth")}
                        </th>
                        <th
                          onClick={() => handleSortHikes("latestMonth")}
                          className="py-2.5 px-2.5 cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Ultima Lună {getHikesSortIcon("latestMonth")}
                        </th>
                        <th
                          onClick={() => handleSortHikes("deltaPct")}
                          className="py-2.5 px-2.5 text-center cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Variație % {getHikesSortIcon("deltaPct")}
                        </th>
                        <th
                          onClick={() => handleSortHikes("deltaRon")}
                          className="py-2.5 px-2.5 text-right cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Diferență / Impact {getHikesSortIcon("deltaRon")}
                        </th>
                        <th
                          onClick={() => handleSortHikes("latestInvoiceNumber")}
                          className="py-2.5 px-2.5 cursor-pointer select-none hover:text-[#1d1d1f] dark:hover:text-white"
                        >
                          Factură {getHikesSortIcon("latestInvoiceNumber")}
                        </th>
                        <th className="py-2.5 px-2.5 text-right">Acțiuni</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                      {sortedHikes.map((h) => (
                        <tr
                          key={`${h.supplierKey}-${h.currency}-${h.latestMonth}`}
                          className="hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors"
                        >
                          <td className="py-2.5 px-2.5 max-w-[230px]">
                            <div className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                              {h.supplierName}
                            </div>
                            <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate">
                              {h.supplierCui ? `CIF ${h.supplierCui}` : "Fără CUI"}
                            </div>
                          </td>
                          <td className="py-2.5 px-2.5 whitespace-nowrap">
                            <div className="font-medium text-[#3a3a3c] dark:text-[#d1d1d6]">
                              {formatMoneyRo(h.previousAmount, h.currency)}
                            </div>
                            <div className="text-[11px] text-[#8e8e93]">
                              {formatMonthYmRo(h.previousMonth)}
                            </div>
                          </td>
                          <td className="py-2.5 px-2.5 whitespace-nowrap">
                            <div className="font-bold text-[#1d1d1f] dark:text-white">
                              {formatMoneyRo(h.latestAmount, h.currency)}
                            </div>
                            <div className="text-[11px] text-[#8e8e93]">
                              {formatMonthYmRo(h.latestMonth)}
                            </div>
                          </td>
                          <td className="py-2.5 px-2.5 text-center whitespace-nowrap">
                            <span
                              className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                                h.deltaPct >= 15
                                  ? "bg-rose-500/15 text-rose-700 dark:bg-rose-500/24 dark:text-rose-300"
                                  : "bg-amber-500/15 text-amber-800 dark:bg-amber-500/22 dark:text-amber-300"
                              }`}
                            >
                              <TrendingUp className="w-3 h-3 shrink-0" />+
                              {h.deltaPct.toLocaleString("ro-RO", {
                                minimumFractionDigits: 1,
                                maximumFractionDigits: 1,
                              })}
                              %
                            </span>
                          </td>
                          <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                            <div className="font-bold text-rose-600 dark:text-rose-400">
                              +{formatMoneyRo(h.deltaAmount, h.currency)}
                            </div>
                            {h.currency !== "RON" && (
                              <div className="text-[10.5px] text-[#8e8e93]">
                                ≈ +{formatMoneyRo(h.deltaRon, "RON")}
                              </div>
                            )}
                          </td>
                          <td className="py-2.5 px-2.5 font-medium text-[#1d1d1f] dark:text-[#e5e5ea] whitespace-nowrap">
                            {h.latestInvoiceNumber}
                          </td>
                          <td className="py-2.5 px-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() =>
                                setPdfPreview({
                                  open: true,
                                  title: `Factură Furnizor ${h.latestInvoiceNumber} — ${h.supplierName}`,
                                  url: `/api/pdf/archive/${h.latestInvoiceId}`,
                                  filename: `Factura_${h.latestInvoiceNumber}.pdf`,
                                })
                              }
                              title="Previzualizează ultima factură de la furnizor"
                              aria-label="Previzualizează ultima factură de la furnizor"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                            >
                              <FileText className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Mobile Supplier Hike Cards */}
              <div className="md:hidden space-y-2 font-sans tabular-nums min-w-0">
                {sortedHikes.map((h) => (
                  <div
                    key={`mob-hk-${h.supplierKey}-${h.currency}-${h.latestMonth}`}
                    className="apple-surface p-3.5 space-y-2 min-w-0"
                  >
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <div className="min-w-0">
                        <div className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                          {h.supplierName}
                        </div>
                        <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate">
                          Factură {h.latestInvoiceNumber}
                        </div>
                      </div>
                      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-rose-500/15 text-rose-700 dark:bg-rose-500/24 dark:text-rose-300 shrink-0">
                        <TrendingUp className="w-3 h-3 shrink-0" />+
                        {h.deltaPct.toLocaleString("ro-RO", {
                          maximumFractionDigits: 1,
                        })}
                        %
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2 text-[12px] min-w-0">
                      <div className="min-w-0">
                        <div className="text-[10.5px] text-[#8e8e93]">
                          {formatMonthYmRo(h.previousMonth)} →{" "}
                          {formatMonthYmRo(h.latestMonth)}
                        </div>
                        <div className="font-semibold text-[#1d1d1f] dark:text-white truncate">
                          {formatMoneyRo(h.previousAmount, h.currency)} →{" "}
                          {formatMoneyRo(h.latestAmount, h.currency)}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          setPdfPreview({
                            open: true,
                            title: `Factură Furnizor ${h.latestInvoiceNumber} — ${h.supplierName}`,
                            url: `/api/pdf/archive/${h.latestInvoiceId}`,
                            filename: `Factura_${h.latestInvoiceNumber}.pdf`,
                          })
                        }
                        title="Previzualizează factura furnizorului"
                        aria-label="Previzualizează factura furnizorului"
                        className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0 cursor-pointer touch-manipulation"
                      >
                        <FileText className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* ─── Document Modal Preview for Commercial Balance / Summons / Supplier PDF ─── */}
      <DocumentModalPreview
        isOpen={pdfPreview.open}
        onClose={() =>
          setPdfPreview((prev) => ({ ...prev, open: false, url: null }))
        }
        title={pdfPreview.title}
        pdfUrl={pdfPreview.url}
        filename={pdfPreview.filename}
        type="emitted"
      />

      {/* ─── WhatsApp Reminder Dialog (Radix Dialog, max-w-2xl, pr-14 header) ─── */}
      <Dialog
        open={Boolean(waDialogClient)}
        onOpenChange={(open) => {
          if (!open) setWaDialogClient(null);
        }}
      >
        <DialogContent className="max-w-2xl font-sans overscroll-contain">
          <DialogHeader className="pr-14">
            <DialogTitle className="text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
              Memento Plată pe WhatsApp — {waDialogClient?.clientName}
            </DialogTitle>
            <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
              Verifică numărul de telefon și textul precompletat cu soldul
              deschis înainte de deschiderea conversației WhatsApp.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-1">
            <div className="space-y-1">
              <label className="text-[12px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]">
                Telefon WhatsApp client
              </label>
              <input
                type="tel"
                value={waPhoneInput}
                onChange={(e) => setWaPhoneInput(e.target.value)}
                placeholder="Ex: 0722 123 456 sau +40722123456"
                className="apple-input w-full h-10 px-3 text-[16px] md:text-[13.5px] font-sans tabular-nums"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]">
                Mesaj comercial
              </label>
              <textarea
                rows={8}
                value={waMessageInput}
                onChange={(e) => setWaMessageInput(e.target.value)}
                className="apple-input w-full p-3 text-[16px] md:text-[13px] font-sans tabular-nums leading-relaxed resize-y"
              />
            </div>
          </div>

          <DialogFooter className="gap-2 sm:justify-between">
            <button
              type="button"
              onClick={() => {
                navigator.clipboard
                  ?.writeText(waMessageInput)
                  .then(() => toast.success("Textul a fost copiat."))
                  .catch(() => {});
              }}
              className="apple-btn-glass h-9 px-4 rounded-full inline-flex items-center justify-center gap-1.5 text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              <Copy className="w-3.5 h-3.5" />
              Copiază textul
            </button>

            <div className="flex items-center gap-2 justify-end">
              <button
                type="button"
                onClick={() => setWaDialogClient(null)}
                className="apple-btn-glass h-9 px-4 rounded-full text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="button"
                onClick={handleLaunchWhatsapp}
                className="h-9 px-4 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white text-[13px] font-semibold inline-flex items-center justify-center gap-1.5 shadow-xs cursor-pointer touch-manipulation"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Deschide WhatsApp
              </button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Email Notice Dialog (Radix Dialog, max-w-2xl, pr-14 header) ─── */}
      <Dialog
        open={Boolean(emailDialogClient)}
        onOpenChange={(open) => {
          if (!open) setEmailDialogClient(null);
        }}
      >
        <DialogContent className="max-w-2xl font-sans overscroll-contain">
          <DialogHeader className="pr-14">
            <DialogTitle className="text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
              Trimite Notificare Comercială pe Email —{" "}
              {emailDialogClient?.clientName}
            </DialogTitle>
            <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
              Atașează automat documentul PDF comercial cu tabelul facturilor
              deschise și codul QR bancar EPC / RoPay.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-1">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-[12px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]">
                  Email destinatar
                </label>
                <input
                  type="email"
                  value={emailRecipientInput}
                  onChange={(e) => setEmailRecipientInput(e.target.value)}
                  placeholder="financiar@client.ro"
                  className="apple-input w-full h-10 px-3 text-[16px] md:text-[13.5px] font-sans"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]">
                  Document PDF atașat
                </label>
                <Select
                  value={emailDocType}
                  onValueChange={(v) =>
                    setEmailDocType(
                      v as "balance_statement" | "payment_summons"
                    )
                  }
                >
                  <SelectTrigger className="w-full h-10 text-[13.5px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="balance_statement">
                      Extras / Confirmare de Sold Client
                    </SelectItem>
                    <SelectItem value="payment_summons">
                      Notificare / Somație Comercială de Plată
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]">
                Previzualizare conținut email
              </label>
              <div className="rounded-xl border border-black/[0.08] dark:border-white/[0.1] bg-black/[0.025] dark:bg-white/[0.04] p-3 text-[12.5px] text-[#3a3a3c] dark:text-[#d1d1d6] whitespace-pre-line max-h-[160px] overflow-y-auto tabular-nums">
                {emailDialogClient?.emailBody}
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]">
                Notă suplimentară (opțional)
              </label>
              <textarea
                rows={2}
                value={emailNotesInput}
                onChange={(e) => setEmailNotesInput(e.target.value)}
                placeholder="Mesaj opțional adăugat în finalul notificării..."
                className="apple-input w-full p-2.5 text-[16px] md:text-[13px] font-sans resize-none"
              />
            </div>
          </div>

          <DialogFooter className="gap-2">
            <button
              type="button"
              onClick={() => setEmailDialogClient(null)}
              className="apple-btn-glass h-9 px-4 rounded-full text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              Anulează
            </button>
            <button
              type="button"
              disabled={sendEmailMut.isPending}
              onClick={handleSendEmailNotice}
              style={{
                backgroundColor: "var(--tenant-theme-color, #0071e3)",
              }}
              className="h-9 px-4 rounded-full text-white text-[13px] font-semibold inline-flex items-center justify-center gap-1.5 shadow-xs hover:opacity-95 disabled:opacity-60 cursor-pointer touch-manipulation"
            >
              {sendEmailMut.isPending ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Send className="w-3.5 h-3.5" />
              )}
              Trimite & Jurnalizează
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ClientPortalShareModal
        open={Boolean(portalClientTarget)}
        onOpenChange={(open) => {
          if (!open) setPortalClientTarget(null);
        }}
        client={portalClientTarget}
      />
    </div>
  );
}
