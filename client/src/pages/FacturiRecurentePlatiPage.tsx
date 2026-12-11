import { useEffect, useMemo, useState } from "react";
import { Link, useLocation } from "wouter";
import {
  Banknote,
  BellRing,
  Calendar,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  Download,
  ExternalLink,
  FileCode2,
  FileSpreadsheet,
  Loader2,
  Mail,
  Pause,
  Pencil,
  Play,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  Wallet,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import {
  adaptRecurringDescriptionPeriod,
  canonicalizeRecurringProductKey,
  computeDynamicClientProductPrice,
  type RecurringBillingFrequency,
} from "@shared/clientRecurringProducts";
import InvoicePartialPaymentsModal from "@/components/InvoicePartialPaymentsModal";
import {
  ClientPortalShareModal,
  type ClientPortalShareTarget,
} from "@/components/ClientPortalShareModal";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

type AutomationTab = "recurring" | "reminders" | "suppliers";

interface RecurringLineDraft {
  uid: string;
  tariffId?: number | null;
  description: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  vatRate: string;
  baseForeignCurrency?: "EUR" | "USD" | "GBP" | null;
  baseForeignPrice?: number | null;
}

interface RecurringFormState {
  id: number | null;
  docKind: "invoice" | "proforma";
  title: string;
  series: string;
  clientId: number | null;
  clientName: string;
  clientCUI: string;
  clientRegCom: string;
  clientAddress: string;
  clientCity: string;
  clientCountry: string;
  clientEmail: string;
  currency: string;
  billInRonAtBnr: boolean;
  frequency: RecurringBillingFrequency;
  dayOfMonth: number;
  dueDays: number;
  nextRunDate: string;
  endDate: string;
  createAsDraft: boolean;
  autoSendEmail: boolean;
  isActive: boolean;
  notes: string;
  lines: RecurringLineDraft[];
}

const FREQUENCY_LABELS: Record<string, string> = {
  daily: "Zilnic",
  weekly: "Săptămânal",
  biweekly: "La 2 săptămâni",
  monthly: "Lunar",
  bimonthly: "La 2 luni",
  quarterly: "Trimestrial (3 luni)",
  semiannual: "Semestrial (6 luni)",
  yearly: "Anual (12 luni)",
};

const FREQUENCY_SHORT_PILLS: Array<{
  value: RecurringBillingFrequency;
  label: string;
}> = [
  { value: "weekly", label: "Săptămânal" },
  { value: "biweekly", label: "La 2 săpt." },
  { value: "monthly", label: "Lunar" },
  { value: "quarterly", label: "Trimestrial" },
  { value: "semiannual", label: "Semestrial" },
  { value: "yearly", label: "Anual" },
  { value: "daily", label: "Zilnic" },
];

const WEEKDAY_LABELS: Record<number, string> = {
  1: "Luni",
  2: "Marți",
  3: "Miercuri",
  4: "Joi",
  5: "Vineri",
  6: "Sâmbătă",
  7: "Duminică",
};

function getIsoWeekdayFromDateStr(dateIso: string): number {
  const m = String(dateIso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  const dt = m
    ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
    : new Date();
  const wd = dt.getUTCDay(); // 0 = Sun, 1..6 = Mon..Sat
  return wd === 0 ? 7 : wd;
}

function alignIsoDateToWeekday(baseDateIso: string, targetIsoWeekday: number): string {
  const m = String(baseDateIso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  const dt = m
    ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
    : new Date();
  const curWd = dt.getUTCDay() === 0 ? 7 : dt.getUTCDay();
  const diff = (targetIsoWeekday - curWd + 7) % 7;
  dt.setUTCDate(dt.getUTCDate() + diff);
  return dt.toISOString().split("T")[0];
}

function formatRecurringScheduleSubline(tpl: {
  frequency: string;
  dayOfMonth: number;
  dueDays: number;
}): string {
  if (tpl.frequency === "daily") {
    return `În fiecare zi · Scad. ${tpl.dueDays} zile`;
  }
  if (tpl.frequency === "weekly" || tpl.frequency === "biweekly") {
    const wdName = WEEKDAY_LABELS[tpl.dayOfMonth] || "Luni";
    return `${wdName} · Scad. ${tpl.dueDays} zile`;
  }
  return `Ziua ${tpl.dayOfMonth} · Scad. ${tpl.dueDays} zile`;
}

function formatMoneyRo(amount: number, currency = "RON"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatDateRo(raw?: string | null): string {
  if (!raw) return "—";
  const clean = String(raw).split("T")[0];
  const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  const d = new Date(raw);
  if (!isNaN(d.getTime())) {
    return d.toLocaleDateString("ro-RO", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
  }
  return String(raw);
}

function makeEmptyLine(): RecurringLineDraft {
  return {
    uid: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    description: "",
    quantity: "1",
    unit: "buc",
    unitPrice: "",
    vatRate: "21",
    baseForeignCurrency: null,
    baseForeignPrice: null,
  };
}

function deriveSubscriptionTitleFromDescription(desc: string): string {
  const cleaned = String(desc || "")
    .trim()
    .replace(
      /\s*[-–—]\s*\d{2}\.\d{2}\.20\d{2}(?:\s*[–—-]\s*\d{2}\.\d{2}\.20\d{2})?\s*$/i,
      ""
    )
    .replace(
      /\s*[-–—]\s*(?:abonament\s+|luna\s+)?(?:ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie|january|february|march|april|may|june|july|august|september|octom?ber|november|december)(?:\s+20\d{2})?(?:\s*[–—-]\s*(?:ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie|january|february|march|april|may|june|july|august|september|octom?ber|november|december)\s+20\d{2})?\s*$/i,
      ""
    )
    .trim();
  return cleaned || String(desc || "").trim();
}

function makeDefaultRecurringForm(): RecurringFormState {
  const today = new Date().toISOString().split("T")[0];
  const day = Math.min(28, Math.max(1, new Date().getDate()));
  return {
    id: null,
    docKind: "invoice",
    title: "",
    series: "FACT",
    clientId: null,
    clientName: "",
    clientCUI: "",
    clientRegCom: "",
    clientAddress: "",
    clientCity: "",
    clientCountry: "RO",
    clientEmail: "",
    currency: "RON",
    billInRonAtBnr: false,
    frequency: "monthly",
    dayOfMonth: day,
    dueDays: 15,
    nextRunDate: today,
    endDate: "",
    createAsDraft: false,
    autoSendEmail: true,
    isActive: true,
    notes: "",
    lines: [makeEmptyLine()],
  };
}

function triggerBrowserFileDownload(
  content: string,
  filename: string,
  mimeType: string
) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export default function FacturiRecurentePlatiPage() {
  const [, navigate] = useLocation();
  const billingApi = (trpc as any).billingAutomation;
  const utils = trpc.useUtils();

  const [activeTab, setActiveTab] = useState<AutomationTab>("recurring");
  const [search, setSearch] = useState("");
  const [recurringFilter, setRecurringFilter] = useState<string>("all");
  const [reminderFilter, setReminderFilter] = useState<string>("all");
  const [supplierIbanFilter, setSupplierIbanFilter] = useState<string>("all");

  // Modals & action targets
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [showRecurringModal, setShowRecurringModal] = useState(false);
  const [recurringForm, setRecurringForm] = useState<RecurringFormState>(() =>
    makeDefaultRecurringForm()
  );
  const [deleteRecurringTarget, setDeleteRecurringTarget] = useState<{
    id: number;
    title: string;
  } | null>(null);

  const [partialModalTarget, setPartialModalTarget] = useState<{
    targetType: "emitted" | "received";
    targetId: number;
    invoiceNumber: string;
    partnerName: string;
    total: number;
    currency: string;
  } | null>(null);
  const [portalClientTarget, setPortalClientTarget] = useState<
    (ClientPortalShareTarget & { focusInvoiceId?: number }) | null
  >(null);

  const [supplierQrTarget, setSupplierQrTarget] = useState<{
    id: number;
    invoiceNumber: string;
    supplierName: string;
    iban: string;
    remainingAmount: number;
    currency: string;
  } | null>(null);

  // Tab 3 Batch Selection & Inline IBAN edits
  const [selectedSupplierIds, setSelectedSupplierIds] = useState<Set<number>>(
    new Set()
  );
  const [inlineSupplierIbans, setInlineSupplierIbans] = useState<
    Record<number, string>
  >({});
  const [selectedDebtorIban, setSelectedDebtorIban] = useState<string>("");
  const [executionDate, setExecutionDate] = useState<string>(
    () => new Date().toISOString().split("T")[0]
  );

  // Queries
  const recurringQuery = billingApi.listRecurring.useQuery();
  const overdueQuery = billingApi.listOverdueAndUpcoming.useQuery();
  const reminderConfigQuery = billingApi.getReminderConfig.useQuery();
  const payableSuppliersQuery = billingApi.listPayableSupplierInvoices.useQuery();
  const paymentLinksQuery = billingApi.getPaymentLinksConfig.useQuery();
  const clientsQuery = trpc.clients.list.useQuery();
  const productsQuery = trpc.products.list.useQuery();
  const bnrQuery = trpc.system.getBnrRates.useQuery(undefined, {
    staleTime: 5 * 60 * 1000,
  });

  // Per-client recurring products & catalog dropdown state in Recurring Modal
  const [focusedRecurringLineUid, setFocusedRecurringLineUid] = useState<
    string | null
  >(null);
  const [recurringCatalogQuery, setRecurringCatalogQuery] = useState("");
  const [showAllRecurringCatalog, setShowAllRecurringCatalog] = useState(false);
  const [recurringCatalogPage, setRecurringCatalogPage] = useState(1);

  const hasRecurringClientFilter = Boolean(
    recurringForm.clientId ||
      recurringForm.clientCUI.trim().replace(/^RO/i, "").length >= 3 ||
      recurringForm.clientName.trim().length >= 3
  );

  const clientProductsQuery = trpc.emittedInvoice.clientProducts.useQuery(
    {
      clientId: recurringForm.clientId || undefined,
      clientCUI: recurringForm.clientCUI.trim() || undefined,
      clientName: recurringForm.clientName.trim() || undefined,
    },
    {
      enabled: showRecurringModal && hasRecurringClientFilter,
      staleTime: 30 * 1000,
    }
  );

  // Reminder Config Local Form
  const [remEnabled, setRemEnabled] = useState(false);
  const [remBeforeDays, setRemBeforeDays] = useState("2");
  const [remOverdueCsv, setRemOverdueCsv] = useState("3,7,15");
  const [remCcAccountant, setRemCcAccountant] = useState(false);

  useEffect(() => {
    if (reminderConfigQuery.data) {
      setRemEnabled(Boolean(reminderConfigQuery.data.enabled));
      setRemBeforeDays(String(reminderConfigQuery.data.remindBeforeDays ?? 2));
      setRemOverdueCsv(
        String(reminderConfigQuery.data.overdueDaysCsv || "3,7,15")
      );
      setRemCcAccountant(Boolean(reminderConfigQuery.data.ccAccountant));
    }
  }, [reminderConfigQuery.data]);

  // QR & Stripe Config Local Form
  const [cfgQrOnPdf, setCfgQrOnPdf] = useState(true);
  const [cfgEnableStripe, setCfgEnableStripe] = useState(false);
  const [cfgIbanRon, setCfgIbanRon] = useState("");
  const [cfgIbanEur, setCfgIbanEur] = useState("");
  const [cfgStripeSecret, setCfgStripeSecret] = useState("");
  const [cfgWebhookSecret, setCfgWebhookSecret] = useState("");
  const [copiedWebhook, setCopiedWebhook] = useState(false);

  useEffect(() => {
    if (paymentLinksQuery.data) {
      const d = paymentLinksQuery.data;
      setCfgQrOnPdf(Boolean(d.enableQrOnPdf));
      setCfgEnableStripe(Boolean(d.enableStripe));
      setCfgIbanRon(d.defaultIbanRon || "");
      setCfgIbanEur(d.defaultIbanEur || "");
      if (!selectedDebtorIban) {
        const firstAcc = d.debtorAccounts?.[0]?.iban || d.defaultIbanRon || "";
        if (firstAcc) setSelectedDebtorIban(firstAcc);
      }
    }
  }, [paymentLinksQuery.data, selectedDebtorIban]);

  // Supplier Mobile QR Query
  const supplierQrQuery = billingApi.getPaymentQr.useQuery(
    {
      targetType: "received",
      targetId: supplierQrTarget?.id || 0,
      overrideIban: supplierQrTarget?.iban || undefined,
    },
    { enabled: Boolean(supplierQrTarget?.id) }
  );

  // Mutations
  const createRecurringMut = billingApi.createRecurring.useMutation({
    onSuccess: async () => {
      toast.success("Abonamentul recurent a fost creat.");
      setShowRecurringModal(false);
      await recurringQuery.refetch();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la salvarea abonamentului."),
  });

  const updateRecurringMut = billingApi.updateRecurring.useMutation({
    onSuccess: async () => {
      toast.success("Abonamentul recurent a fost actualizat.");
      setShowRecurringModal(false);
      await recurringQuery.refetch();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la actualizarea abonamentului."),
  });

  const toggleRecurringMut = billingApi.toggleRecurring.useMutation({
    onSuccess: async (res: { isActive: boolean }) => {
      toast.success(
        res.isActive
          ? "Abonamentul a fost reactivat."
          : "Abonamentul a fost pus pe pauză."
      );
      await recurringQuery.refetch();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la schimbarea stării."),
  });

  const deleteRecurringMut = billingApi.deleteRecurring.useMutation({
    onSuccess: async () => {
      toast.success("Abonamentul recurent a fost șters.");
      setDeleteRecurringTarget(null);
      await recurringQuery.refetch();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la ștergerea abonamentului."),
  });

  const runRecurringNowMut = billingApi.runRecurringNow.useMutation({
    onSuccess: async (res: any) => {
      const bnrNote = res.bnrRate
        ? ` (curs BNR ${Number(res.bnrRate).toFixed(4)})`
        : "";
      toast.success(
        `Documentul ${res.generatedNumber} (${formatMoneyRo(res.total, res.currency)})${bnrNote} a fost emis.`
      );
      await Promise.all([
        recurringQuery.refetch(),
        overdueQuery.refetch(),
        utils.emittedInvoice.list.invalidate().catch(() => {}),
      ]);
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la emiterea documentului recurent."),
  });

  const saveReminderConfigMut = billingApi.saveReminderConfig.useMutation({
    onSuccess: async (res: any) => {
      setRemOverdueCsv(res.overdueDaysCsv || remOverdueCsv);
      toast.success("Regulile pentru somații automate au fost salvate.");
      await reminderConfigQuery.refetch();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la salvarea regulilor de somație."),
  });

  const sendReminderNowMut = billingApi.sendReminderNow.useMutation({
    onSuccess: async (res: { recipientEmail: string }) => {
      toast.success(
        `Mementoul de plată cu PDF atașat a fost trimis la ${res.recipientEmail}.`
      );
      await Promise.all([
        overdueQuery.refetch(),
        reminderConfigQuery.refetch(),
      ]);
    },
    onError: (err: any) =>
      toast.error(err?.message || "Nu s-a putut trimite mementoul pe email."),
  });

  const saveSupplierIbanMut = billingApi.saveSupplierIban.useMutation({
    onSuccess: async () => {
      toast.success("IBAN-ul furnizorului a fost salvat.");
      await payableSuppliersQuery.refetch();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Format IBAN invalid."),
  });

  const exportBatchMut = billingApi.exportSupplierPaymentBatch.useMutation({
    onSuccess: (res: {
      content: string;
      filename: string;
      mimeType: string;
      count: number;
      totalAmount: number;
      currency: string;
      format: string;
    }) => {
      triggerBrowserFileDownload(res.content, res.filename, res.mimeType);
      toast.success(
        `Fișierul ${res.filename} (${res.count} plăți · ${formatMoneyRo(res.totalAmount, res.currency)}) a fost descărcat.`
      );
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la generarea fișierului de plăți."),
  });

  const savePaymentLinksMut = billingApi.savePaymentLinksConfig.useMutation({
    onSuccess: async () => {
      toast.success("Configurarea QR & Stripe a fost salvată.");
      setCfgStripeSecret("");
      setCfgWebhookSecret("");
      setShowSettingsModal(false);
      await paymentLinksQuery.refetch();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la salvarea configurării."),
  });

  const markSupplierQrPaidMut = billingApi.addInvoicePayment.useMutation({
    onSuccess: async () => {
      toast.success("Factura de furnizor a fost marcată ca achitată.");
      setSupplierQrTarget(null);
      await Promise.all([
        payableSuppliersQuery.refetch(),
        utils.invoiceArchive.list.invalidate().catch(() => {}),
      ]);
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la înregistrarea plății."),
  });

  // ─── Computed Data & KPIs ───────────────────────────────────────────────────

  const recurringList: any[] = recurringQuery.data || [];
  const overdueList: any[] = overdueQuery.data || [];
  const supplierList: any[] = payableSuppliersQuery.data || [];
  const clientsList: any[] = (clientsQuery.data as any[]) || [];
  const savedProductsList: any[] = (productsQuery.data as any[]) || [];

  const eurRate = bnrQuery.data?.rates?.EUR || 5.337;
  const usdRate = bnrQuery.data?.rates?.USD || 4.7571;
  const gbpRate = bnrQuery.data?.rates?.GBP || 6.3104;

  const bnrRatesForNextRun = useMemo(() => {
    const bnrData: any = bnrQuery.data;
    const targetDate = recurringForm.nextRunDate;
    const resolveCur = (cur: "EUR" | "USD" | "GBP", fallback: number) => {
      if (!bnrData) return fallback;
      let r = Number(bnrData.rates?.[cur]) || fallback;
      if (
        targetDate &&
        Array.isArray(bnrData.history) &&
        bnrData.history.length > 0
      ) {
        let matched = bnrData.history.find((h: any) => h.date === targetDate);
        if (!matched) {
          const sortedPrior = [...bnrData.history]
            .filter((h: any) => h.date <= targetDate)
            .sort((a: any, b: any) => b.date.localeCompare(a.date));
          if (sortedPrior.length > 0) matched = sortedPrior[0];
        }
        if (matched && Number(matched[cur]) > 0) {
          r = Number(matched[cur]);
        }
      }
      return r;
    };
    return {
      EUR: resolveCur("EUR", eurRate),
      USD: resolveCur("USD", usdRate),
      GBP: resolveCur("GBP", gbpRate),
    } as Record<string, number | undefined>;
  }, [
    bnrQuery.data,
    recurringForm.nextRunDate,
    eurRate,
    usdRate,
    gbpRate,
  ]);

  useEffect(() => {
    setShowAllRecurringCatalog(false);
    setRecurringCatalogPage(1);
  }, [
    recurringForm.clientId,
    recurringForm.clientCUI,
    recurringForm.clientName,
  ]);

  useEffect(() => {
    setRecurringCatalogPage(1);
  }, [recurringCatalogQuery, focusedRecurringLineUid]);

  // Keep recurring line periods & EUR/USD/GBP base prices dynamically synced when nextRunDate, frequency, currency, or BNR rate changes
  useEffect(() => {
    if (!showRecurringModal) return;
    setRecurringForm((prev) => {
      let changed = false;
      const nextLines = prev.lines.map((l) => {
        let nextDesc = l.description;
        let nextPrice = l.unitPrice;
        if (l.description && l.description.trim()) {
          const adapted = adaptRecurringDescriptionPeriod(
            l.description,
            prev.nextRunDate,
            prev.frequency
          );
          if (
            adapted.hadMonthPattern &&
            adapted.updatedDescription !== l.description
          ) {
            nextDesc = adapted.updatedDescription;
            changed = true;
          }
        }
        if (
          l.baseForeignCurrency &&
          l.baseForeignPrice &&
          l.baseForeignPrice > 0
        ) {
          const dyn = computeDynamicClientProductPrice({
            candidate: {
              lastUnitPrice:
                parseFloat(String(l.unitPrice).replace(",", ".")) || 0,
              lastInvoiceCurrency: prev.currency,
              baseForeignCurrency: l.baseForeignCurrency,
              baseForeignPrice: l.baseForeignPrice,
            },
            targetCurrency: prev.currency,
            ratesToRon: bnrRatesForNextRun,
          });
          const curNum = parseFloat(String(l.unitPrice).replace(",", ".")) || 0;
          if (Math.abs(curNum - dyn.unitPrice) >= 0.005) {
            nextPrice = String(dyn.unitPrice);
            changed = true;
          }
        }
        return nextDesc !== l.description || nextPrice !== l.unitPrice
          ? { ...l, description: nextDesc, unitPrice: nextPrice }
          : l;
      });
      return changed ? { ...prev, lines: nextLines } : prev;
    });
  }, [
    showRecurringModal,
    recurringForm.nextRunDate,
    recurringForm.frequency,
    recurringForm.currency,
    bnrRatesForNextRun,
  ]);

  const enrichedClientProducts = useMemo(() => {
    const raw = clientProductsQuery.data?.products || [];
    return raw.map((item: any) => {
      const adapted = adaptRecurringDescriptionPeriod(
        item.rawDescription,
        recurringForm.nextRunDate,
        recurringForm.frequency
      );
      const dynamicPrice = computeDynamicClientProductPrice({
        candidate: item,
        targetCurrency: recurringForm.currency,
        ratesToRon: bnrRatesForNextRun,
      });
      return {
        ...item,
        adaptedDescription: adapted.updatedDescription,
        hadMonthPattern: adapted.hadMonthPattern,
        dynamicPrice,
      };
    });
  }, [
    clientProductsQuery.data?.products,
    recurringForm.nextRunDate,
    recurringForm.frequency,
    recurringForm.currency,
    bnrRatesForNextRun,
  ]);

  const filteredClientProducts = useMemo(() => {
    const q = (recurringCatalogQuery || "").trim().toLowerCase();
    if (!q) return enrichedClientProducts;
    return enrichedClientProducts.filter(
      (item: any) =>
        item.adaptedDescription.toLowerCase().includes(q) ||
        item.rawDescription.toLowerCase().includes(q) ||
        (item.unit && item.unit.toLowerCase().includes(q))
    );
  }, [enrichedClientProducts, recurringCatalogQuery]);

  const filteredCatalogProducts = useMemo(() => {
    const q = (recurringCatalogQuery || "").trim().toLowerCase();
    if (!q) return savedProductsList;
    return savedProductsList.filter(
      (p: any) =>
        (p.name && p.name.toLowerCase().includes(q)) ||
        (p.unit && p.unit.toLowerCase().includes(q)) ||
        (p.category && p.category.toLowerCase().includes(q))
    );
  }, [savedProductsList, recurringCatalogQuery]);

  const RECURRING_CATALOG_PER_PAGE = 8;
  const totalRecurringCatalogPages =
    Math.ceil(filteredCatalogProducts.length / RECURRING_CATALOG_PER_PAGE) || 1;
  const paginatedRecurringCatalog = useMemo(() => {
    const start = (recurringCatalogPage - 1) * RECURRING_CATALOG_PER_PAGE;
    return filteredCatalogProducts.slice(
      start,
      start + RECURRING_CATALOG_PER_PAGE
    );
  }, [filteredCatalogProducts, recurringCatalogPage]);

  const handleSelectClientProductForRecurringLine = (
    lineUid: string,
    item: any
  ) => {
    const chosenVat =
      item.vatRate !== undefined &&
      item.vatRate !== null &&
      !isNaN(Number(item.vatRate))
        ? String(Math.round(Number(item.vatRate)))
        : "21";

    setRecurringForm((prev) => {
      const autoTitle = prev.title.trim()
        ? prev.title
        : deriveSubscriptionTitleFromDescription(
            item.serviceName || item.adaptedDescription
          );
      const adoptFreq =
        item.frequency && !prev.id ? item.frequency : prev.frequency;
      const adoptDay =
        item.billingDay && !prev.id ? Number(item.billingDay) : prev.dayOfMonth;
      const adoptCur =
        item.billingCurrency &&
        ["RON", "EUR", "USD"].includes(item.billingCurrency) &&
        prev.lines.every((l) => l.uid === lineUid || !l.description.trim())
          ? item.billingCurrency
          : prev.currency;
      const effectiveDyn =
        adoptCur !== prev.currency
          ? computeDynamicClientProductPrice({
              candidate: item,
              targetCurrency: adoptCur,
              ratesToRon: bnrRatesForNextRun,
            })
          : item.dynamicPrice;
      const effectiveDesc =
        adoptFreq !== prev.frequency
          ? adaptRecurringDescriptionPeriod(
              item.rawDescription,
              prev.nextRunDate,
              adoptFreq
            ).updatedDescription
          : item.adaptedDescription;

      return {
        ...prev,
        title: autoTitle,
        frequency: adoptFreq,
        dayOfMonth: adoptDay,
        currency: adoptCur,
        lines: prev.lines.map((l) =>
          l.uid === lineUid
            ? {
                ...l,
                tariffId: item.tariffId || null,
                description: effectiveDesc,
                quantity: String(item.defaultQuantity || 1),
                unit: item.unit || "buc",
                unitPrice: String(effectiveDyn.unitPrice),
                vatRate: chosenVat,
                baseForeignCurrency: item.baseForeignCurrency || null,
                baseForeignPrice: item.baseForeignPrice || null,
              }
            : l
        ),
      };
    });
    setFocusedRecurringLineUid(null);
    setRecurringCatalogQuery("");
  };

  const handleSelectCatalogProductForRecurringLine = (
    lineUid: string,
    p: any
  ) => {
    const matchedClientItem = enrichedClientProducts.find(
      (ci: any) =>
        canonicalizeRecurringProductKey(ci.rawDescription) ===
        canonicalizeRecurringProductKey(p.name || "")
    );
    if (matchedClientItem) {
      handleSelectClientProductForRecurringLine(lineUid, matchedClientItem);
      return;
    }

    const adaptedName = adaptRecurringDescriptionPeriod(
      p.name || "",
      recurringForm.nextRunDate,
      recurringForm.frequency
    ).updatedDescription;
    const baseCur = (p.baseForeignCurrency || null) as
      | "EUR"
      | "USD"
      | "GBP"
      | null;
    const basePrice = Number(p.baseForeignPrice || 0);
    const catDyn =
      baseCur && basePrice > 0
        ? computeDynamicClientProductPrice({
            candidate: {
              lastUnitPrice: parseFloat(p.defaultPrice) || 0,
              lastInvoiceCurrency: String(p.currency || "RON"),
              baseForeignCurrency: baseCur,
              baseForeignPrice: basePrice,
            },
            targetCurrency: recurringForm.currency,
            ratesToRon: bnrRatesForNextRun,
          })
        : null;

    const chosenVat =
      p.defaultVatRate !== undefined &&
      p.defaultVatRate !== null &&
      !isNaN(Number(p.defaultVatRate))
        ? String(Math.round(Number(p.defaultVatRate)))
        : "21";

    setRecurringForm((prev) => {
      const autoTitle = prev.title.trim()
        ? prev.title
        : deriveSubscriptionTitleFromDescription(adaptedName);
      return {
        ...prev,
        title: autoTitle,
        lines: prev.lines.map((l) =>
          l.uid === lineUid
            ? {
                ...l,
                description: adaptedName,
                unit: p.unit || "buc",
                unitPrice: String(
                  catDyn ? catDyn.unitPrice : parseFloat(p.defaultPrice) || 0
                ),
                vatRate: chosenVat,
                baseForeignCurrency: baseCur && basePrice > 0 ? baseCur : null,
                baseForeignPrice: baseCur && basePrice > 0 ? basePrice : null,
              }
            : l
        ),
      };
    });
    setFocusedRecurringLineUid(null);
    setRecurringCatalogQuery("");
  };

  const handleApplyAllLatestClientLinesToRecurring = () => {
    const latest = clientProductsQuery.data?.latestInvoice;
    if (!latest || !Array.isArray(latest.lines) || latest.lines.length === 0)
      return;

    setRecurringForm((prev) => {
      const targetCur =
        latest.currency &&
        ["RON", "EUR", "USD", "GBP"].includes(latest.currency)
          ? latest.currency
          : prev.currency;
      const builtLines: RecurringLineDraft[] = latest.lines.map(
        (item: any, idx: number) => {
          const adapted = adaptRecurringDescriptionPeriod(
            item.rawDescription,
            prev.nextRunDate,
            prev.frequency
          );
          const dyn = computeDynamicClientProductPrice({
            candidate: item,
            targetCurrency: targetCur,
            ratesToRon: bnrRatesForNextRun,
          });
          return {
            uid: `latest-${Date.now()}-${idx}`,
            description: adapted.updatedDescription,
            quantity: String(item.defaultQuantity || 1),
            unit: item.unit || "buc",
            unitPrice: String(dyn.unitPrice),
            vatRate: String(
              Number.isFinite(Number(item.vatRate))
                ? Math.round(Number(item.vatRate))
                : 21
            ),
            baseForeignCurrency: item.baseForeignCurrency || null,
            baseForeignPrice: item.baseForeignPrice || null,
          };
        }
      );
      const firstDesc = builtLines[0]?.description || "";
      return {
        ...prev,
        currency: targetCur,
        title: prev.title.trim()
          ? prev.title
          : deriveSubscriptionTitleFromDescription(firstDesc),
        lines: builtLines,
      };
    });
  };

  const recurringStats = useMemo(() => {
    const active = recurringList.filter((r) => r.isActive);
    let monthlyRon = 0;
    let nextDate: string | null = null;
    let totalGenerated = 0;

    for (const r of recurringList) {
      totalGenerated += Number(r.runsCount || 0);
      if (!r.isActive) continue;

      if (r.nextRunDate && (!nextDate || r.nextRunDate < nextDate)) {
        nextDate = r.nextRunDate;
      }

      const mult =
        r.frequency === "daily"
          ? 365 / 12
          : r.frequency === "weekly"
            ? 52 / 12
            : r.frequency === "biweekly"
              ? 26 / 12
              : r.frequency === "bimonthly"
                ? 1 / 2
                : r.frequency === "quarterly"
                  ? 1 / 3
                  : r.frequency === "semiannual"
                    ? 1 / 6
                    : r.frequency === "yearly"
                      ? 1 / 12
                      : 1;
      const fx =
        r.currency === "EUR"
          ? eurRate
          : r.currency === "USD"
            ? usdRate
            : 1;
      monthlyRon += Number(r.total || 0) * mult * fx;
    }

    return {
      activeCount: active.length,
      monthlyRon: Math.round(monthlyRon * 100) / 100,
      nextDate,
      totalGenerated,
    };
  }, [recurringList, eurRate, usdRate]);

  const reminderStats = useMemo(() => {
    let overdueTotalRon = 0;
    let overdueCount = 0;
    let due7TotalRon = 0;
    let due7Count = 0;
    let partialCount = 0;

    for (const inv of overdueList) {
      const fx =
        inv.currency === "EUR"
          ? eurRate
          : inv.currency === "USD"
            ? usdRate
            : 1;
      const remRon = Number(inv.remainingAmount || 0) * fx;

      if (inv.daysOverdue > 0) {
        overdueCount++;
        overdueTotalRon += remRon;
      } else if (inv.daysRemaining <= 7) {
        due7Count++;
        due7TotalRon += remRon;
      }
      if (inv.paymentState === "partial") {
        partialCount++;
      }
    }

    return {
      overdueCount,
      overdueTotalRon: Math.round(overdueTotalRon * 100) / 100,
      due7Count,
      due7TotalRon: Math.round(due7TotalRon * 100) / 100,
      partialCount,
      sentReminders: Number(reminderConfigQuery.data?.totalSentCount || 0),
    };
  }, [overdueList, eurRate, usdRate, reminderConfigQuery.data?.totalSentCount]);

  // Filtered rows per tab
  const qLower = search.trim().toLowerCase();

  const filteredRecurring = useMemo(() => {
    return recurringList.filter((r) => {
      if (recurringFilter === "active" && !r.isActive) return false;
      if (recurringFilter === "paused" && r.isActive) return false;
      if (recurringFilter === "proforma" && r.docKind !== "proforma")
        return false;
      if (!qLower) return true;
      return (
        String(r.title || "").toLowerCase().includes(qLower) ||
        String(r.clientName || "").toLowerCase().includes(qLower) ||
        String(r.clientCUI || "").toLowerCase().includes(qLower) ||
        String(r.series || "").toLowerCase().includes(qLower)
      );
    });
  }, [recurringList, recurringFilter, qLower]);

  const filteredReminders = useMemo(() => {
    return overdueList.filter((inv) => {
      if (reminderFilter === "overdue" && inv.daysOverdue <= 0) return false;
      if (
        reminderFilter === "due7" &&
        !(inv.daysOverdue <= 0 && inv.daysRemaining <= 7)
      )
        return false;
      if (reminderFilter === "partial" && inv.paymentState !== "partial")
        return false;
      if (!qLower) return true;
      return (
        String(inv.number || "").toLowerCase().includes(qLower) ||
        String(inv.clientName || "").toLowerCase().includes(qLower) ||
        String(inv.clientCUI || "").toLowerCase().includes(qLower) ||
        String(inv.clientEmail || "").toLowerCase().includes(qLower)
      );
    });
  }, [overdueList, reminderFilter, qLower]);

  const getEffectiveSupplierIban = (row: any): string => {
    if (inlineSupplierIbans[row.id] !== undefined) {
      return inlineSupplierIbans[row.id];
    }
    return row.supplierIban || "";
  };

  const filteredSuppliers = useMemo(() => {
    return supplierList.filter((row) => {
      const effIban =
        inlineSupplierIbans[row.id] !== undefined
          ? inlineSupplierIbans[row.id]
          : row.supplierIban || "";
      if (supplierIbanFilter === "with_iban" && !effIban.trim()) return false;
      if (supplierIbanFilter === "missing_iban" && effIban.trim()) return false;
      if (!qLower) return true;
      return (
        String(row.supplierName || "").toLowerCase().includes(qLower) ||
        String(row.supplierCUI || "").toLowerCase().includes(qLower) ||
        String(row.invoiceNumber || "").toLowerCase().includes(qLower) ||
        effIban.toLowerCase().includes(qLower)
      );
    });
  }, [supplierList, supplierIbanFilter, qLower, inlineSupplierIbans]);

  const selectedSuppliersSummary = useMemo(() => {
    let count = 0;
    let sumRon = 0;
    const currencies = new Set<string>();
    let rawSum = 0;

    for (const row of supplierList) {
      if (!selectedSupplierIds.has(row.id)) continue;
      count++;
      currencies.add(row.currency || "RON");
      rawSum += Number(row.remainingAmount || 0);
      const fx =
        row.currency === "EUR"
          ? eurRate
          : row.currency === "USD"
            ? usdRate
            : 1;
      sumRon += Number(row.remainingAmount || 0) * fx;
    }

    const singleCurrency =
      currencies.size === 1 ? Array.from(currencies)[0] : null;
    return {
      count,
      displayAmount: singleCurrency
        ? formatMoneyRo(Math.round(rawSum * 100) / 100, singleCurrency)
        : formatMoneyRo(Math.round(sumRon * 100) / 100, "RON"),
    };
  }, [supplierList, selectedSupplierIds, eurRate, usdRate]);

  // ─── Handlers ───────────────────────────────────────────────────────────────

  const openCreateRecurring = () => {
    setRecurringForm(makeDefaultRecurringForm());
    setShowRecurringModal(true);
  };

  const openEditRecurring = (tpl: any) => {
    setRecurringForm({
      id: tpl.id,
      docKind: tpl.docKind === "proforma" ? "proforma" : "invoice",
      title: tpl.title || "",
      series: tpl.series || "FACT",
      clientId: tpl.clientId || null,
      clientName: tpl.clientName || "",
      clientCUI: tpl.clientCUI || "",
      clientRegCom: tpl.clientRegCom || "",
      clientAddress: tpl.clientAddress || "",
      clientCity: tpl.clientCity || "",
      clientCountry: tpl.clientCountry || "RO",
      clientEmail: tpl.clientEmail || "",
      currency: tpl.currency || "RON",
      billInRonAtBnr: Boolean(tpl.billInRonAtBnr),
      frequency: tpl.frequency || "monthly",
      dayOfMonth: Number(tpl.dayOfMonth || 1),
      dueDays: Number(tpl.dueDays ?? 15),
      nextRunDate: tpl.nextRunDate || new Date().toISOString().split("T")[0],
      endDate: tpl.endDate || "",
      createAsDraft: Boolean(tpl.createAsDraft),
      autoSendEmail: Boolean(tpl.autoSendEmail),
      isActive: Boolean(tpl.isActive),
      notes: tpl.notes || "",
      lines:
        Array.isArray(tpl.lines) && tpl.lines.length > 0
          ? tpl.lines.map((l: any, idx: number) => ({
              uid: `edit-${tpl.id}-${idx}`,
              tariffId: Number(l.tariffId) > 0 ? Number(l.tariffId) : null,
              description: String(l.description || ""),
              quantity: String(l.quantity ?? 1),
              unit: String(l.unit || "buc"),
              unitPrice: String(l.unitPrice ?? 0),
              vatRate: String(l.vatRate ?? 21),
              baseForeignCurrency:
                l.baseForeignCurrency === "EUR" ||
                l.baseForeignCurrency === "USD" ||
                l.baseForeignCurrency === "GBP"
                  ? l.baseForeignCurrency
                  : null,
              baseForeignPrice:
                Number(l.baseForeignPrice) > 0
                  ? Number(l.baseForeignPrice)
                  : null,
            }))
          : [makeEmptyLine()],
    });
    setShowRecurringModal(true);
  };

  const handleSelectClientInForm = (clientIdStr: string) => {
    if (clientIdStr === "manual") {
      setRecurringForm((prev) => ({ ...prev, clientId: null }));
      return;
    }
    const cid = parseInt(clientIdStr, 10);
    const found = clientsList.find((c) => Number(c.id) === cid);
    if (!found) return;
    setRecurringForm((prev) => ({
      ...prev,
      clientId: found.id,
      clientName: found.name || prev.clientName,
      clientCUI: found.cui || "",
      clientRegCom: found.regCom || "",
      clientAddress: found.address || "",
      clientCity: found.city || "",
      clientCountry: found.country || "RO",
      clientEmail: found.email || "",
    }));
  };

  const recurringDraftTotals = useMemo(() => {
    let net = 0;
    let vat = 0;
    for (const l of recurringForm.lines) {
      const q = parseFloat(String(l.quantity).replace(",", ".")) || 0;
      const p = parseFloat(String(l.unitPrice).replace(",", ".")) || 0;
      const v = parseFloat(String(l.vatRate).replace(",", ".")) || 0;
      const rowNet = Math.round(q * p * 100) / 100;
      const rowVat = Math.round(rowNet * (v / 100) * 100) / 100;
      net += rowNet;
      vat += rowVat;
    }
    return {
      subtotal: Math.round(net * 100) / 100,
      totalVAT: Math.round(vat * 100) / 100,
      total: Math.round((net + vat) * 100) / 100,
    };
  }, [recurringForm.lines]);

  const handleSaveRecurringForm = (e: React.FormEvent) => {
    e.preventDefault();
    if (!recurringForm.title.trim()) {
      toast.error("Completează denumirea abonamentului recurent.");
      return;
    }
    if (!recurringForm.clientName.trim()) {
      toast.error("Selectează sau introdu numele clientului.");
      return;
    }

    const parsedLines = recurringForm.lines
      .map((l) => ({
        tariffId: l.tariffId && l.tariffId > 0 ? l.tariffId : null,
        description: l.description.trim(),
        quantity: parseFloat(String(l.quantity).replace(",", ".")) || 0,
        unit: l.unit.trim() || "buc",
        unitPrice: parseFloat(String(l.unitPrice).replace(",", ".")) || 0,
        vatRate:
          l.vatRate.trim() === ""
            ? 21
            : parseFloat(String(l.vatRate).replace(",", ".")) || 0,
        baseForeignCurrency:
          l.baseForeignCurrency && l.baseForeignPrice && l.baseForeignPrice > 0
            ? l.baseForeignCurrency
            : null,
        baseForeignPrice:
          l.baseForeignCurrency && l.baseForeignPrice && l.baseForeignPrice > 0
            ? Number(l.baseForeignPrice)
            : null,
      }))
      .filter((l) => l.description.length > 0 && l.quantity > 0);

    if (parsedLines.length === 0) {
      toast.error("Adaugă cel puțin o linie validă de produs sau serviciu.");
      return;
    }

    const payload = {
      docKind: recurringForm.docKind,
      title: recurringForm.title.trim(),
      series:
        recurringForm.series.trim().toUpperCase() ||
        (recurringForm.docKind === "proforma" ? "PROF" : "FACT"),
      clientId: recurringForm.clientId,
      clientName: recurringForm.clientName.trim(),
      clientCUI: recurringForm.clientCUI.trim() || null,
      clientRegCom: recurringForm.clientRegCom.trim() || null,
      clientAddress: recurringForm.clientAddress.trim() || null,
      clientCity: recurringForm.clientCity.trim() || null,
      clientCountry: recurringForm.clientCountry.trim().toUpperCase() || "RO",
      clientEmail: recurringForm.clientEmail.trim() || null,
      currency: recurringForm.currency,
      billInRonAtBnr:
        recurringForm.currency !== "RON" ? recurringForm.billInRonAtBnr : false,
      lines: parsedLines,
      frequency: recurringForm.frequency,
      dayOfMonth: Math.min(31, Math.max(1, Number(recurringForm.dayOfMonth) || 1)),
      dueDays: Math.max(0, Number(recurringForm.dueDays) || 0),
      nextRunDate: recurringForm.nextRunDate,
      endDate: recurringForm.endDate.trim() || null,
      createAsDraft: recurringForm.createAsDraft,
      autoSendEmail: recurringForm.autoSendEmail,
      isActive: recurringForm.isActive,
      notes: recurringForm.notes.trim() || null,
    };

    if (recurringForm.id) {
      updateRecurringMut.mutate({ ...payload, id: recurringForm.id });
    } else {
      createRecurringMut.mutate(payload);
    }
  };

  const toggleSelectSupplier = (id: number) => {
    setSelectedSupplierIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllSuppliers = () => {
    if (
      filteredSuppliers.length > 0 &&
      filteredSuppliers.every((r) => selectedSupplierIds.has(r.id))
    ) {
      setSelectedSupplierIds(new Set());
    } else {
      setSelectedSupplierIds(new Set(filteredSuppliers.map((r) => r.id)));
    }
  };

  const handleExportSupplierBatch = (format: "pain001" | "csv") => {
    const ids = Array.from(selectedSupplierIds);
    if (ids.length === 0) {
      toast.error("Bifează cel puțin o factură de furnizor pentru plată.");
      return;
    }
    if (!selectedDebtorIban.trim()) {
      toast.error(
        "Selectează sau introdu contul IBAN plătitor al firmei tale."
      );
      return;
    }
    const overrides: Record<string, string> = {};
    for (const id of ids) {
      const val = inlineSupplierIbans[id];
      if (val && val.trim()) {
        overrides[String(id)] = val.trim();
      }
    }
    exportBatchMut.mutate({
      invoiceIds: ids,
      debtorIban: selectedDebtorIban.trim(),
      format,
      executionDate,
      ibanOverrides: overrides,
    });
  };

  const hasActiveFilters =
    search.trim() !== "" ||
    (activeTab === "recurring" && recurringFilter !== "all") ||
    (activeTab === "reminders" && reminderFilter !== "all") ||
    (activeTab === "suppliers" && supplierIbanFilter !== "all");

  const resetFilters = () => {
    setSearch("");
    setRecurringFilter("all");
    setReminderFilter("all");
    setSupplierIbanFilter("all");
  };

  const debtorAccounts: Array<{
    iban: string;
    bankName: string;
    currency: string;
  }> = paymentLinksQuery.data?.debtorAccounts || [];

  const fullWebhookUrl = useMemo(() => {
    const path = paymentLinksQuery.data?.webhookPath || "/api/webhooks/stripe";
    if (typeof window !== "undefined") {
      return `${window.location.origin}${path}`;
    }
    return path;
  }, [paymentLinksQuery.data?.webhookPath]);

  return (
    <div className="p-3 sm:p-5 max-w-full space-y-4 overflow-x-hidden font-sans">
      {/* Header — Apple HIG Window Title + Segmented Control + Circular Settings + Single Prominent CTA */}
      <div className="flex items-center justify-between gap-3 flex-wrap px-0.5">
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <div className="min-w-0">
            <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
              Automatizări & Plăți
            </h1>
          </div>

          <div className="apple-segmented max-w-full overflow-x-auto no-scrollbar shrink-0">
            {[
              { id: "recurring" as const, label: "Facturi Recurente" },
              { id: "reminders" as const, label: "Scadențar & Somații" },
              { id: "suppliers" as const, label: "Plăți Furnizori" },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                data-active={activeTab === tab.id}
                onClick={() => setActiveTab(tab.id)}
                className="apple-segmented-item px-3 shrink-0"
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => navigate("/tarife-abonamente")}
            title="Tarife & Setări Abonamente per Client"
            aria-label="Tarife & Setări Abonamente per Client"
            className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
          >
            <Banknote className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={() => setShowSettingsModal(true)}
            title="Configurare QR & Stripe"
            aria-label="Configurare QR & Stripe"
            className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
          >
            <Settings className="w-4 h-4" />
          </button>

          {activeTab === "recurring" && (
            <button
              type="button"
              onClick={openCreateRecurring}
              title="Abonament recurent nou"
              aria-label="Abonament recurent nou"
              className="apple-btn-prominent w-9 h-9 rounded-full text-white inline-flex items-center justify-center cursor-pointer touch-manipulation"
            >
              <Plus className="w-4 h-4" />
            </button>
          )}

          {activeTab === "suppliers" && (
            <button
              type="button"
              disabled={exportBatchMut.isPending}
              onClick={() => handleExportSupplierBatch("pain001")}
              title="Exportă plățile selectate (XML pain.001)"
              aria-label="Exportă plățile selectate"
              className="apple-btn-prominent w-9 h-9 rounded-full text-white inline-flex items-center justify-center cursor-pointer touch-manipulation disabled:opacity-60"
            >
              {exportBatchMut.isPending ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
            </button>
          )}
        </div>
      </div>

      {/* ═══════════════════════════════════════════════════════════════════════
          TAB 1: FACTURI RECURENTE
      ═══════════════════════════════════════════════════════════════════════ */}
      {activeTab === "recurring" && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Abonamente active
              </span>
              <span className="text-[17px] sm:text-[19px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
                {recurringStats.activeCount}
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Valoare lunară recurentă
              </span>
              <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
                {formatMoneyRo(recurringStats.monthlyRon, "RON")}
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Următoarea emitere
              </span>
              <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
                {formatDateRo(recurringStats.nextDate)}
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Facturi generate
              </span>
              <span className="text-[17px] sm:text-[19px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
                {recurringStats.totalGenerated}
              </span>
            </div>
          </div>

          {/* Filter Toolbar (Mobile 2-Row + Desktop Single-Row) */}
          <div className="apple-surface px-3 py-2.5">
            <div className="md:hidden space-y-2">
              <div className="flex items-center gap-1.5 w-full min-w-0">
                <div className="relative flex-1 min-w-0">
                  <Search className="w-4 h-4 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    style={{ paddingLeft: 36, paddingRight: search ? 36 : 14 }}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Caută abonament, client, CUI..."
                    className="apple-pill-control rounded-full w-full h-[38px] outline-none text-[16px] text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93] touch-manipulation"
                  />
                  {search && (
                    <button
                      type="button"
                      aria-label="Șterge căutarea"
                      onClick={() => setSearch("")}
                      className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full flex items-center justify-center"
                    >
                      <X className="w-3.5 h-3.5 text-[#6e6e73]" />
                    </button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-1.5 w-full min-w-0">
                <Select
                  value={recurringFilter}
                  onValueChange={setRecurringFilter}
                >
                  <SelectTrigger
                    data-filtered={recurringFilter !== "all"}
                    className="apple-pill-control h-[34px] w-full min-w-0 px-3 text-[12px] [&>span]:truncate"
                  >
                    <SelectValue placeholder="Stare abonamente" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Toate abonamentele</SelectItem>
                    <SelectItem value="active">Doar active</SelectItem>
                    <SelectItem value="paused">În pauză</SelectItem>
                    <SelectItem value="proforma">Doar proforme</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="hidden md:flex items-center justify-between gap-2 w-full min-w-0">
              <div className="apple-segmented shrink-0">
                {[
                  { id: "all", label: "Toate" },
                  { id: "active", label: "Active" },
                  { id: "paused", label: "În pauză" },
                  { id: "proforma", label: "Proforme" },
                ].map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    data-active={recurringFilter === f.id}
                    onClick={() => setRecurringFilter(f.id)}
                    className="apple-segmented-item px-3"
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5 min-w-0 flex-1 justify-end">
                <div className="relative flex-1 max-w-[260px] min-w-[140px]">
                  <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    style={{ paddingLeft: 34, paddingRight: search ? 32 : 14 }}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Caută abonament, client, CUI..."
                    className="apple-pill-control rounded-full w-full h-[34px] outline-none text-[13px] text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93]"
                  />
                  {search && (
                    <button
                      type="button"
                      aria-label="Șterge căutarea"
                      onClick={() => setSearch("")}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full flex items-center justify-center"
                    >
                      <X className="w-3 h-3 text-[#6e6e73]" />
                    </button>
                  )}
                </div>

                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={resetFilters}
                    title="Elimină toate filtrele"
                    aria-label="Elimină toate filtrele"
                    className="apple-pill-control w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Recurring List Surface */}
          <div className="apple-surface overflow-hidden">
            {recurringQuery.isLoading ? (
              <div className="py-14 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
              </div>
            ) : filteredRecurring.length === 0 ? (
              <div className="py-12 px-4 text-center text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                {recurringList.length === 0
                  ? "Niciun abonament recurent configurat încă."
                  : "Niciun abonament găsit pentru filtrele selectate."}
              </div>
            ) : (
              <>
                {/* Mobile Cards (< 768px) */}
                <div className="md:hidden divide-y divide-black/[0.06] dark:divide-white/[0.08]">
                  {filteredRecurring.map((tpl) => (
                    <div key={`m-rec-${tpl.id}`} className="p-3.5 space-y-2.5">
                      <div className="flex items-start justify-between gap-2.5 min-w-0">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                              {tpl.title}
                            </span>
                            <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-black/[0.05] dark:bg-white/[0.09] text-[#3a3a3c] dark:text-[#d1d1d6]">
                              {tpl.docKind === "proforma"
                                ? "Proformă"
                                : "Factură"}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                                tpl.isActive
                                  ? "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                                  : "bg-black/[0.06] text-[#636366] dark:bg-white/[0.08] dark:text-[#98989d]"
                              }`}
                            >
                              {tpl.isActive ? "Activ" : "Pauză"}
                            </span>
                          </div>
                          <div className="text-[13px] font-medium text-[#1d1d1f] dark:text-[#e5e5ea] truncate mt-0.5">
                            {tpl.clientName}
                          </div>
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums mt-0.5">
                            {FREQUENCY_LABELS[tpl.frequency] || tpl.frequency} ·
                            Urm. {formatDateRo(tpl.nextRunDate)}
                            {tpl.billInRonAtBnr && tpl.currency !== "RON"
                              ? ` · ${tpl.currency} → RON BNR`
                              : ""}
                          </div>
                        </div>

                        <div className="text-right shrink-0 font-sans tabular-nums">
                          <div className="text-[14px] font-bold text-[#1d1d1f] dark:text-white">
                            {formatMoneyRo(tpl.total, tpl.currency)}
                          </div>
                          <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                            {tpl.runsCount} emise
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center justify-end gap-1.5 pt-1">
                        <button
                          type="button"
                          disabled={runRecurringNowMut.isPending}
                          onClick={() =>
                            runRecurringNowMut.mutate({ id: tpl.id })
                          }
                          title="Emite acum"
                          aria-label="Emite acum"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                        >
                          <Play className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            toggleRecurringMut.mutate({ id: tpl.id })
                          }
                          title={
                            tpl.isActive
                              ? "Pune pe pauză"
                              : "Reactivează abonamentul"
                          }
                          aria-label={
                            tpl.isActive
                              ? "Pune pe pauză"
                              : "Reactivează abonamentul"
                          }
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                        >
                          {tpl.isActive ? (
                            <Pause className="w-3.5 h-3.5" />
                          ) : (
                            <RefreshCw className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditRecurring(tpl)}
                          title="Editează abonamentul"
                          aria-label="Editează abonamentul"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setDeleteRecurringTarget({
                              id: tpl.id,
                              title: tpl.title,
                            })
                          }
                          title="Șterge abonamentul"
                          aria-label="Șterge abonamentul"
                          className="apple-btn-destructive-soft w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer touch-manipulation"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Desktop Table (>= 768px) */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-black/[0.06] dark:border-white/[0.08] text-[11px] font-semibold uppercase tracking-wider text-[#6e6e73] dark:text-[#98989d]">
                        <th className="py-2.5 px-4">Abonament</th>
                        <th className="py-2.5 px-3">Client</th>
                        <th className="py-2.5 px-3">Frecvență</th>
                        <th className="py-2.5 px-3">Următoarea emitere</th>
                        <th className="py-2.5 px-3 text-right">Valoare</th>
                        <th className="py-2.5 px-3">Stare</th>
                        <th className="py-2.5 px-4 text-right">Acțiuni</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.05] dark:divide-white/[0.07] text-[13px]">
                      {filteredRecurring.map((tpl) => (
                        <tr
                          key={tpl.id}
                          className="hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors"
                        >
                          <td className="py-3 px-4">
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {tpl.title}
                              </span>
                              <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-black/[0.05] dark:bg-white/[0.08] text-[#3a3a3c] dark:text-[#d1d1d6]">
                                {tpl.docKind === "proforma"
                                  ? "Proformă"
                                  : `Serie ${tpl.series}`}
                              </span>
                            </div>
                            <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                              {tpl.autoSendEmail
                                ? "Trimitere automată pe email"
                                : "Fără trimitere email"}
                              {tpl.lastGeneratedNumber
                                ? ` · Ultima: ${tpl.lastGeneratedNumber}`
                                : ""}
                            </div>
                          </td>
                          <td className="py-3 px-3">
                            <div className="font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {tpl.clientName}
                            </div>
                            {tpl.clientCUI && (
                              <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
                                CUI {tpl.clientCUI}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3 font-sans tabular-nums">
                            <div className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {FREQUENCY_LABELS[tpl.frequency] || tpl.frequency}
                            </div>
                            <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                              {formatRecurringScheduleSubline(tpl)}
                            </div>
                          </td>
                          <td className="py-3 px-3 font-sans tabular-nums">
                            <div className="font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {formatDateRo(tpl.nextRunDate)}
                            </div>
                            <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                              {tpl.runsCount} emise
                            </div>
                          </td>
                          <td className="py-3 px-3 text-right font-sans tabular-nums">
                            <div className="font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {formatMoneyRo(tpl.total, tpl.currency)}
                            </div>
                            {tpl.billInRonAtBnr && tpl.currency !== "RON" && (
                              <div className="text-[11px] font-medium text-blue-600 dark:text-blue-400">
                                În RON la curs BNR
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3">
                            <span
                              className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                                tpl.isActive
                                  ? "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                                  : "bg-black/[0.06] text-[#636366] dark:bg-white/[0.08] dark:text-[#98989d]"
                              }`}
                            >
                              {tpl.isActive ? "Activ" : "În pauză"}
                            </span>
                          </td>
                          <td className="py-3 px-4">
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                disabled={runRecurringNowMut.isPending}
                                onClick={() =>
                                  runRecurringNowMut.mutate({ id: tpl.id })
                                }
                                title="Emite acum"
                                aria-label="Emite acum"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                              >
                                <Play className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  toggleRecurringMut.mutate({ id: tpl.id })
                                }
                                title={
                                  tpl.isActive
                                    ? "Pune pe pauză"
                                    : "Reactivează abonamentul"
                                }
                                aria-label={
                                  tpl.isActive
                                    ? "Pune pe pauză"
                                    : "Reactivează abonamentul"
                                }
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                              >
                                {tpl.isActive ? (
                                  <Pause className="w-3.5 h-3.5" />
                                ) : (
                                  <RefreshCw className="w-3.5 h-3.5" />
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => openEditRecurring(tpl)}
                                title="Editează abonamentul"
                                aria-label="Editează abonamentul"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  setDeleteRecurringTarget({
                                    id: tpl.id,
                                    title: tpl.title,
                                  })
                                }
                                title="Șterge abonamentul"
                                aria-label="Șterge abonamentul"
                                className="apple-btn-destructive-soft w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </>
      )}

      {/* ═══════════════════════════════════════════════════════════════════════
          TAB 2: SCADENȚAR & SOMAȚII
      ═══════════════════════════════════════════════════════════════════════ */}
      {activeTab === "reminders" && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Restanțe la încasare
              </span>
              <span
                className={`text-[16px] sm:text-[18px] font-bold tracking-[-0.02em] leading-tight truncate ${
                  reminderStats.overdueTotalRon > 0
                    ? "text-[#ff3b30] dark:text-[#ff453a]"
                    : "text-[#1d1d1f] dark:text-white"
                }`}
              >
                {formatMoneyRo(reminderStats.overdueTotalRon, "RON")}
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Scadente în 7 zile
              </span>
              <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
                {formatMoneyRo(reminderStats.due7TotalRon, "RON")}
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Încasate parțial
              </span>
              <span className="text-[17px] sm:text-[19px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
                {reminderStats.partialCount}
              </span>
            </div>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Somații trimise
              </span>
              <span className="text-[17px] sm:text-[19px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
                {reminderStats.sentReminders}
              </span>
            </div>
          </div>

          {/* Inline Automatic Email Reminders Configuration Bar */}
          <div className="apple-surface p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 min-w-0">
            <div className="flex items-center gap-2.5 min-w-0">
              <Switch
                checked={remEnabled}
                onCheckedChange={setRemEnabled}
                aria-label="Activează somații automate pe email"
              />
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] flex items-center gap-1.5">
                  <BellRing className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">
                    Memento-uri automate pe email (cu PDF-ul facturii atașat)
                  </span>
                </div>
                <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                  Rulare zilnică la 09:30 (ora României), fără dubluri pentru
                  același prag.
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[12px] text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                  Cu
                </span>
                <input
                  type="number"
                  min={0}
                  max={30}
                  value={remBeforeDays}
                  onChange={(e) => setRemBeforeDays(e.target.value)}
                  aria-label="Zile înainte de scadență"
                  className="apple-input w-16 h-8 px-2 text-center text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
                <span className="text-[12px] text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                  zile înainte
                </span>
              </div>

              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[12px] text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                  Întârziere (+zile):
                </span>
                <input
                  type="text"
                  value={remOverdueCsv}
                  onChange={(e) => setRemOverdueCsv(e.target.value)}
                  placeholder="3,7,15"
                  aria-label="Praguri zile întârziere"
                  className="apple-input w-24 h-8 px-2.5 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>

              <label className="inline-flex items-center gap-1.5 text-[12px] text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer select-none">
                <Switch
                  checked={remCcAccountant}
                  onCheckedChange={setRemCcAccountant}
                />
                <span>CC Contabil</span>
              </label>

              <button
                type="button"
                disabled={saveReminderConfigMut.isPending}
                onClick={() =>
                  saveReminderConfigMut.mutate({
                    enabled: remEnabled,
                    remindBeforeDays: Math.max(
                      0,
                      parseInt(remBeforeDays, 10) || 0
                    ),
                    overdueDaysCsv: remOverdueCsv,
                    ccAccountant: remCcAccountant,
                  })
                }
                className="apple-btn-glass h-8 px-3.5 rounded-full text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
              >
                {saveReminderConfigMut.isPending ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Check className="w-3.5 h-3.5" />
                )}
                <span>Salvează reguli</span>
              </button>
            </div>
          </div>

          {/* Filter Toolbar */}
          <div className="apple-surface px-3 py-2.5">
            <div className="md:hidden space-y-2">
              <div className="relative w-full min-w-0">
                <Search className="w-4 h-4 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  style={{ paddingLeft: 36, paddingRight: search ? 36 : 14 }}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Caută factură, client, email..."
                  className="apple-pill-control rounded-full w-full h-[38px] outline-none text-[16px] text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93] touch-manipulation"
                />
                {search && (
                  <button
                    type="button"
                    aria-label="Șterge căutarea"
                    onClick={() => setSearch("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full flex items-center justify-center"
                  >
                    <X className="w-3.5 h-3.5 text-[#6e6e73]" />
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 gap-1.5 w-full min-w-0">
                <Select
                  value={reminderFilter}
                  onValueChange={setReminderFilter}
                >
                  <SelectTrigger
                    data-filtered={reminderFilter !== "all"}
                    className="apple-pill-control h-[34px] w-full min-w-0 px-3 text-[12px] [&>span]:truncate"
                  >
                    <SelectValue placeholder="Filtru scadență" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Toate neîncasatele</SelectItem>
                    <SelectItem value="overdue">Doar restante</SelectItem>
                    <SelectItem value="due7">Scadente în 7 zile</SelectItem>
                    <SelectItem value="partial">Încasate parțial</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="hidden md:flex items-center justify-between gap-2 w-full min-w-0">
              <div className="apple-segmented shrink-0">
                {[
                  { id: "all", label: "Toate deschise" },
                  { id: "overdue", label: "Restanțe" },
                  { id: "due7", label: "Scadente ≤ 7 zile" },
                  { id: "partial", label: "Încasate parțial" },
                ].map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    data-active={reminderFilter === f.id}
                    onClick={() => setReminderFilter(f.id)}
                    className="apple-segmented-item px-3"
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5 min-w-0 flex-1 justify-end">
                <div className="relative flex-1 max-w-[260px] min-w-[140px]">
                  <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    style={{ paddingLeft: 34, paddingRight: search ? 32 : 14 }}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Caută factură, client, email..."
                    className="apple-pill-control rounded-full w-full h-[34px] outline-none text-[13px] text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93]"
                  />
                  {search && (
                    <button
                      type="button"
                      aria-label="Șterge căutarea"
                      onClick={() => setSearch("")}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full flex items-center justify-center"
                    >
                      <X className="w-3 h-3 text-[#6e6e73]" />
                    </button>
                  )}
                </div>
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={resetFilters}
                    title="Elimină toate filtrele"
                    aria-label="Elimină toate filtrele"
                    className="apple-pill-control w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Overdue & Open Invoices List */}
          <div className="apple-surface overflow-hidden">
            {overdueQuery.isLoading ? (
              <div className="py-14 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
              </div>
            ) : filteredReminders.length === 0 ? (
              <div className="py-12 px-4 text-center text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                Nicio factură restantă sau în așteptarea încasării.
              </div>
            ) : (
              <>
                {/* Mobile Cards (< 768px) */}
                <div className="md:hidden divide-y divide-black/[0.06] dark:divide-white/[0.08]">
                  {filteredReminders.map((inv) => (
                    <div key={`m-rem-${inv.id}`} className="p-3.5 space-y-2.5">
                      <div className="flex items-start justify-between gap-2.5 min-w-0">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[14px] font-bold text-[#1d1d1f] dark:text-white font-sans tabular-nums">
                              {inv.number}
                            </span>
                            {inv.daysOverdue > 0 ? (
                              <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-rose-500/12 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300 font-sans tabular-nums">
                                +{inv.daysOverdue} zile întârziere
                              </span>
                            ) : inv.daysOverdue === 0 ? (
                              <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-amber-500/12 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300">
                                Scadentă azi
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-black/[0.05] dark:bg-white/[0.08] text-[#636366] dark:text-[#98989d] font-sans tabular-nums">
                                În {inv.daysRemaining} zile
                              </span>
                            )}
                          </div>
                          <div className="text-[13px] font-medium text-[#1d1d1f] dark:text-[#e5e5ea] truncate mt-0.5">
                            {inv.clientName}
                          </div>
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums truncate mt-0.5">
                            Scad. {formatDateRo(inv.dueDate)}
                            {inv.clientEmail ? ` · ${inv.clientEmail}` : ""}
                          </div>
                        </div>

                        <div className="text-right shrink-0 font-sans tabular-nums">
                          <div className="text-[14px] font-bold text-[#1d1d1f] dark:text-white">
                            {formatMoneyRo(inv.remainingAmount, inv.currency)}
                          </div>
                          {inv.paidAmount > 0 && (
                            <div className="text-[11px] text-amber-600 dark:text-amber-400">
                              Încasat {inv.percent}%
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 pt-1">
                        <span className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate font-sans tabular-nums">
                          {inv.lastReminderAt
                            ? `Ultima somație: ${formatDateRo(inv.lastReminderAt)}`
                            : "Nicio somație trimisă"}
                        </span>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() =>
                              setPortalClientTarget({
                                id: inv.clientId || null,
                                name: inv.clientName || "Client",
                                cui: inv.clientCUI || null,
                                email: inv.clientEmail || null,
                                focusInvoiceId: inv.id,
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
                            onClick={() =>
                              setPartialModalTarget({
                                targetType: "emitted",
                                targetId: inv.id,
                                invoiceNumber: inv.number,
                                partnerName: inv.clientName,
                                total: inv.total,
                                currency: inv.currency,
                              })
                            }
                            title="Înregistrează tranșă / Cod QR / Stripe"
                            aria-label="Înregistrează tranșă / Cod QR / Stripe"
                            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                          >
                            <QrCode className="w-3.5 h-3.5" />
                          </button>

                          <button
                            type="button"
                            disabled={sendReminderNowMut.isPending}
                            onClick={() =>
                              sendReminderNowMut.mutate({
                                emittedInvoiceId: inv.id,
                              })
                            }
                            title="Trimite memento email acum"
                            aria-label="Trimite memento email acum"
                            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                          >
                            <Mail className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Desktop Table (>= 768px) */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-black/[0.06] dark:border-white/[0.08] text-[11px] font-semibold uppercase tracking-wider text-[#6e6e73] dark:text-[#98989d]">
                        <th className="py-2.5 px-4">Factură</th>
                        <th className="py-2.5 px-3">Client</th>
                        <th className="py-2.5 px-3">Scadență</th>
                        <th className="py-2.5 px-3 text-right">
                          Progres & Rest de încasat
                        </th>
                        <th className="py-2.5 px-3">Ultima somație</th>
                        <th className="py-2.5 px-4 text-right">Acțiuni</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.05] dark:divide-white/[0.07] text-[13px]">
                      {filteredReminders.map((inv) => (
                        <tr
                          key={inv.id}
                          className="hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors"
                        >
                          <td className="py-3 px-4 font-sans tabular-nums">
                            <div className="font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {inv.number}
                            </div>
                            <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                              Emisă {formatDateRo(inv.issueDate)}
                            </div>
                          </td>
                          <td className="py-3 px-3">
                            <div className="font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {inv.clientName}
                            </div>
                            <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate max-w-[220px]">
                              {inv.clientEmail || "Fără email configurat"}
                            </div>
                          </td>
                          <td className="py-3 px-3 font-sans tabular-nums">
                            <div className="font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {formatDateRo(inv.dueDate)}
                            </div>
                            {inv.daysOverdue > 0 ? (
                              <span className="inline-block mt-0.5 px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-rose-500/12 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300">
                                +{inv.daysOverdue} zile restanță
                              </span>
                            ) : inv.daysOverdue === 0 ? (
                              <span className="inline-block mt-0.5 px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-amber-500/12 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300">
                                Scadentă astăzi
                              </span>
                            ) : (
                              <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                                În {inv.daysRemaining} zile
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right font-sans tabular-nums">
                            <div className="font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {formatMoneyRo(inv.remainingAmount, inv.currency)}
                            </div>
                            {inv.paidAmount > 0 ? (
                              <div className="text-[11px] text-amber-600 dark:text-amber-400">
                                Încasat{" "}
                                {formatMoneyRo(inv.paidAmount, inv.currency)} (
                                {inv.percent}%)
                              </div>
                            ) : (
                              <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                                Total {formatMoneyRo(inv.total, inv.currency)}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3 font-sans tabular-nums">
                            {inv.lastReminderAt ? (
                              <div>
                                <div className="text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7]">
                                  {formatDateRo(inv.lastReminderAt)}
                                </div>
                                <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                                  {inv.remindersCount}{" "}
                                  {inv.remindersCount === 1
                                    ? "memento"
                                    : "memento-uri"}
                                </div>
                              </div>
                            ) : (
                              <span className="text-[12px] text-[#8e8e93]">
                                Netrimisă
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4">
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() =>
                                  setPortalClientTarget({
                                    id: inv.clientId || null,
                                    name: inv.clientName || "Client",
                                    cui: inv.clientCUI || null,
                                    email: inv.clientEmail || null,
                                    focusInvoiceId: inv.id,
                                  })
                                }
                                title="Portal Client Self-Service"
                                aria-label="Portal Client Self-Service"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                              >
                                <ExternalLink className="w-3.5 h-3.5" />
                              </button>

                              <button
                                type="button"
                                onClick={() =>
                                  setPartialModalTarget({
                                    targetType: "emitted",
                                    targetId: inv.id,
                                    invoiceNumber: inv.number,
                                    partnerName: inv.clientName,
                                    total: inv.total,
                                    currency: inv.currency,
                                  })
                                }
                                title="Înregistrează tranșă / Cod QR / Stripe"
                                aria-label="Înregistrează tranșă / Cod QR / Stripe"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                              >
                                <QrCode className="w-3.5 h-3.5" />
                              </button>

                              <button
                                type="button"
                                disabled={sendReminderNowMut.isPending}
                                onClick={() =>
                                  sendReminderNowMut.mutate({
                                    emittedInvoiceId: inv.id,
                                  })
                                }
                                title="Trimite memento email acum"
                                aria-label="Trimite memento email acum"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                              >
                                <Mail className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </>
      )}

      {/* ═══════════════════════════════════════════════════════════════════════
          TAB 3: PLĂȚI FURNIZORI (LOTURI PAIN.001 / CSV / QR MOBIL)
      ═══════════════════════════════════════════════════════════════════════ */}
      {activeTab === "suppliers" && (
        <>
          {/* Debtor Account & Batch Export Bar */}
          <div className="apple-surface p-3.5 space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end min-w-0">
              <div className="min-w-0 md:col-span-1">
                <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Cont IBAN plătitor (firma ta)
                </label>
                {debtorAccounts.length > 0 ? (
                  <select
                    value={selectedDebtorIban}
                    onChange={(e) => setSelectedDebtorIban(e.target.value)}
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  >
                    {debtorAccounts.map((acc) => (
                      <option key={acc.iban} value={acc.iban}>
                        {acc.bankName} ({acc.currency}) — {acc.iban}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={selectedDebtorIban}
                    onChange={(e) =>
                      setSelectedDebtorIban(e.target.value.toUpperCase())
                    }
                    placeholder="RO49AAAA1B31007593840000"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                )}
              </div>

              <div className="min-w-0">
                <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Data execuției bancare
                </label>
                <input
                  type="date"
                  value={executionDate}
                  onChange={(e) => setExecutionDate(e.target.value)}
                  className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between md:justify-end gap-2 min-w-0">
                <button
                  type="button"
                  disabled={exportBatchMut.isPending}
                  onClick={() => handleExportSupplierBatch("pain001")}
                  className="apple-btn-glass h-9 px-3.5 rounded-full text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
                >
                  <FileCode2 className="w-3.5 h-3.5" />
                  <span>XML Bancar pain.001</span>
                </button>

                <button
                  type="button"
                  disabled={exportBatchMut.isPending}
                  onClick={() => handleExportSupplierBatch("csv")}
                  className="apple-btn-glass h-9 px-3.5 rounded-full text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  <span>CSV Plăți Grupate</span>
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 flex-wrap pt-1 border-t border-black/[0.05] dark:border-white/[0.07] text-[12px] text-[#6e6e73] dark:text-[#98989d]">
              <span>
                Compatibil cu UniCredit BusinessNet, Banca Transilvania, ING
                Business, BCR George și Raiffeisen.
              </span>
              <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums">
                Selectate: {selectedSuppliersSummary.count} facturi ·{" "}
                {selectedSuppliersSummary.displayAmount}
              </span>
            </div>
          </div>

          {/* Filter Toolbar */}
          <div className="apple-surface px-3 py-2.5">
            <div className="md:hidden space-y-2">
              <div className="relative w-full min-w-0">
                <Search className="w-4 h-4 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  role="searchbox"
                  name="supplier_batch_filter_q_m"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-form-type="other"
                  style={{ paddingLeft: 36, paddingRight: search ? 36 : 14 }}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Caută furnizor, factură, cont..."
                  className="apple-pill-control rounded-full w-full h-[38px] outline-none text-[16px] text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93] touch-manipulation"
                />
                {search && (
                  <button
                    type="button"
                    aria-label="Șterge căutarea"
                    onClick={() => setSearch("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full flex items-center justify-center"
                  >
                    <X className="w-3.5 h-3.5 text-[#6e6e73]" />
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 gap-1.5 w-full min-w-0">
                <Select
                  value={supplierIbanFilter}
                  onValueChange={setSupplierIbanFilter}
                >
                  <SelectTrigger
                    data-filtered={supplierIbanFilter !== "all"}
                    className="apple-pill-control h-[34px] w-full min-w-0 px-3 text-[12px] [&>span]:truncate"
                  >
                    <SelectValue placeholder="Filtru IBAN" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Toți furnizorii</SelectItem>
                    <SelectItem value="with_iban">Cu IBAN extras</SelectItem>
                    <SelectItem value="missing_iban">IBAN lipsă</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="hidden md:flex items-center justify-between gap-2 w-full min-w-0">
              <div className="apple-segmented shrink-0">
                {[
                  { id: "all", label: "Toate de plată" },
                  { id: "with_iban", label: "Cu IBAN gata de export" },
                  { id: "missing_iban", label: "IBAN necompletat" },
                ].map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    data-active={supplierIbanFilter === f.id}
                    onClick={() => setSupplierIbanFilter(f.id)}
                    className="apple-segmented-item px-3"
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1.5 min-w-0 flex-1 justify-end">
                <div className="relative flex-1 max-w-[260px] min-w-[140px]">
                  <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    role="searchbox"
                    name="supplier_batch_filter_q"
                    autoComplete="off"
                    autoCorrect="off"
                    spellCheck={false}
                    data-lpignore="true"
                    data-1p-ignore="true"
                    data-form-type="other"
                    style={{ paddingLeft: 34, paddingRight: search ? 32 : 14 }}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Caută furnizor, factură, cont..."
                    className="apple-pill-control rounded-full w-full h-[34px] outline-none text-[13px] text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93]"
                  />
                  {search && (
                    <button
                      type="button"
                      aria-label="Șterge căutarea"
                      onClick={() => setSearch("")}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full flex items-center justify-center"
                    >
                      <X className="w-3 h-3 text-[#6e6e73]" />
                    </button>
                  )}
                </div>
                {hasActiveFilters && (
                  <button
                    type="button"
                    onClick={resetFilters}
                    title="Elimină toate filtrele"
                    aria-label="Elimină toate filtrele"
                    className="apple-pill-control w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Supplier Payable Invoices List */}
          <div className="apple-surface overflow-hidden">
            {payableSuppliersQuery.isLoading ? (
              <div className="py-14 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
              </div>
            ) : filteredSuppliers.length === 0 ? (
              <div className="py-12 px-4 text-center text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                Nicio factură de furnizor neachitată în evidență.
              </div>
            ) : (
              <>
                {/* Mobile Cards (< 768px) */}
                <div className="md:hidden divide-y divide-black/[0.06] dark:divide-white/[0.08]">
                  {filteredSuppliers.map((row) => {
                    const effIban = getEffectiveSupplierIban(row);
                    const isDirty =
                      inlineSupplierIbans[row.id] !== undefined &&
                      inlineSupplierIbans[row.id] !== (row.supplierIban || "");
                    return (
                      <div
                        key={`m-sup-${row.id}`}
                        className="p-3.5 space-y-2.5"
                      >
                        <div className="flex items-start gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={selectedSupplierIds.has(row.id)}
                            onChange={() => toggleSelectSupplier(row.id)}
                            aria-label={`Selectează factura ${row.invoiceNumber}`}
                            className="mt-1 w-4 h-4 shrink-0 cursor-pointer"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-white truncate">
                                {row.supplierName}
                              </span>
                              <span className="text-[14px] font-bold text-[#1d1d1f] dark:text-white font-sans tabular-nums shrink-0">
                                {formatMoneyRo(
                                  row.remainingAmount,
                                  row.currency
                                )}
                              </span>
                            </div>
                            <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums mt-0.5">
                              Factura {row.invoiceNumber} · Scad.{" "}
                              {formatDateRo(row.dueDate)}
                            </div>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 min-w-0">
                          <input
                            type="text"
                            value={effIban}
                            onChange={(e) =>
                              setInlineSupplierIbans((prev) => ({
                                ...prev,
                                [row.id]: e.target.value
                                  .toUpperCase()
                                  .replace(/\s+/g, ""),
                              }))
                            }
                            placeholder="Completează IBAN furnizor..."
                            className="apple-input flex-1 min-w-0 h-8 px-2.5 text-[16px] font-sans tabular-nums touch-manipulation"
                          />
                          {isDirty && (
                            <button
                              type="button"
                              onClick={() =>
                                saveSupplierIbanMut.mutate({
                                  supplierCUI: row.supplierCUI,
                                  supplierName: row.supplierName,
                                  iban: effIban,
                                })
                              }
                              title="Salvează IBAN-ul furnizorului"
                              aria-label="Salvează IBAN-ul furnizorului"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation"
                            >
                              <Check className="w-3.5 h-3.5 text-emerald-600" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() =>
                              setSupplierQrTarget({
                                id: row.id,
                                invoiceNumber: row.invoiceNumber,
                                supplierName: row.supplierName,
                                iban: effIban,
                                remainingAmount: row.remainingAmount,
                                currency: row.currency,
                              })
                            }
                            title="QR Plată Mobilă"
                            aria-label="QR Plată Mobilă"
                            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation"
                          >
                            <QrCode className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setPartialModalTarget({
                                targetType: "received",
                                targetId: row.id,
                                invoiceNumber: row.invoiceNumber,
                                partnerName: row.supplierName,
                                total: row.total,
                                currency: row.currency,
                              })
                            }
                            title="Înregistrează plată / tranșă"
                            aria-label="Înregistrează plată / tranșă"
                            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation"
                          >
                            <Wallet className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Desktop Table (>= 768px) */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-black/[0.06] dark:border-white/[0.08] text-[11px] font-semibold uppercase tracking-wider text-[#6e6e73] dark:text-[#98989d]">
                        <th className="py-2.5 pl-4 pr-2 w-9">
                          <input
                            type="checkbox"
                            checked={
                              filteredSuppliers.length > 0 &&
                              filteredSuppliers.every((r) =>
                                selectedSupplierIds.has(r.id)
                              )
                            }
                            onChange={toggleSelectAllSuppliers}
                            aria-label="Selectează toate facturile afișate"
                            className="w-4 h-4 cursor-pointer"
                          />
                        </th>
                        <th className="py-2.5 px-3">Furnizor & Factură</th>
                        <th className="py-2.5 px-3">Scadență</th>
                        <th className="py-2.5 px-3">
                          IBAN Furnizor (extras automat din e-Factura XML)
                        </th>
                        <th className="py-2.5 px-3 text-right">Rest de plată</th>
                        <th className="py-2.5 px-4 text-right">Acțiuni</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.05] dark:divide-white/[0.07] text-[13px]">
                      {filteredSuppliers.map((row) => {
                        const effIban = getEffectiveSupplierIban(row);
                        const isDirty =
                          inlineSupplierIbans[row.id] !== undefined &&
                          inlineSupplierIbans[row.id] !==
                            (row.supplierIban || "");

                        return (
                          <tr
                            key={row.id}
                            className="hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors"
                          >
                            <td className="py-3 pl-4 pr-2">
                              <input
                                type="checkbox"
                                checked={selectedSupplierIds.has(row.id)}
                                onChange={() => toggleSelectSupplier(row.id)}
                                aria-label={`Selectează factura ${row.invoiceNumber}`}
                                className="w-4 h-4 cursor-pointer"
                              />
                            </td>
                            <td className="py-3 px-3">
                              <div className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {row.supplierName}
                              </div>
                              <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
                                Factura {row.invoiceNumber}
                                {row.supplierCUI
                                  ? ` · CUI ${row.supplierCUI}`
                                  : ""}
                              </div>
                            </td>
                            <td className="py-3 px-3 font-sans tabular-nums">
                              <div className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {formatDateRo(row.dueDate)}
                              </div>
                              {row.daysOverdue > 0 && (
                                <span className="text-[11px] font-medium text-[#ff3b30] dark:text-[#ff453a]">
                                  +{row.daysOverdue} zile
                                </span>
                              )}
                            </td>
                            <td className="py-3 px-3">
                              <div className="flex items-center gap-1.5 max-w-[310px]">
                                <input
                                  type="text"
                                  value={effIban}
                                  onChange={(e) =>
                                    setInlineSupplierIbans((prev) => ({
                                      ...prev,
                                      [row.id]: e.target.value
                                        .toUpperCase()
                                        .replace(/\s+/g, ""),
                                    }))
                                  }
                                  placeholder="Completează IBAN furnizor..."
                                  className="apple-input flex-1 min-w-0 h-8 px-2.5 text-[13px] font-sans tabular-nums"
                                />
                                {isDirty && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      saveSupplierIbanMut.mutate({
                                        supplierCUI: row.supplierCUI,
                                        supplierName: row.supplierName,
                                        iban: effIban,
                                      })
                                    }
                                    title="Salvează IBAN-ul pentru acest furnizor"
                                    aria-label="Salvează IBAN-ul pentru acest furnizor"
                                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 cursor-pointer"
                                  >
                                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                                  </button>
                                )}
                              </div>
                              {row.ibanSource === "ubl_xml" && !isDirty && (
                                <div className="text-[10.5px] text-emerald-600 dark:text-emerald-400 mt-0.5">
                                  Extras din XML e-Factura ANAF
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-3 text-right font-sans tabular-nums">
                              <div className="font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {formatMoneyRo(
                                  row.remainingAmount,
                                  row.currency
                                )}
                              </div>
                              {row.paidAmount > 0 && (
                                <div className="text-[11px] text-amber-600 dark:text-amber-400">
                                  Achitat {row.percent}%
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-4">
                              <div className="flex items-center justify-end gap-1.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSupplierQrTarget({
                                      id: row.id,
                                      invoiceNumber: row.invoiceNumber,
                                      supplierName: row.supplierName,
                                      iban: effIban,
                                      remainingAmount: row.remainingAmount,
                                      currency: row.currency,
                                    })
                                  }
                                  title="QR Plată Mobilă"
                                  aria-label="QR Plată Mobilă"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                                >
                                  <QrCode className="w-3.5 h-3.5" />
                                </button>

                                <button
                                  type="button"
                                  onClick={() =>
                                    setPartialModalTarget({
                                      targetType: "received",
                                      targetId: row.id,
                                      invoiceNumber: row.invoiceNumber,
                                      partnerName: row.supplierName,
                                      total: row.total,
                                      currency: row.currency,
                                    })
                                  }
                                  title="Înregistrează plată / tranșă"
                                  aria-label="Înregistrează plată / tranșă"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                                >
                                  <Wallet className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </>
      )}

      {/* ═══════════════════════════════════════════════════════════════════════
          MODAL 1: CREATE / EDIT RECURRING SUBSCRIPTION
      ═══════════════════════════════════════════════════════════════════════ */}
      <Dialog open={showRecurringModal} onOpenChange={setShowRecurringModal}>
        <DialogContent className="sm:max-w-[740px] max-h-[90vh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] font-sans">
          <div className="p-4 sm:p-5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
            <DialogHeader className="text-left">
              <DialogTitle className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                {recurringForm.id
                  ? "Editează abonamentul recurent"
                  : "Abonament recurent nou"}
              </DialogTitle>
              <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                Configurează emiterea automată de facturi fiscale sau proforme,
                cu actualizarea automată a lunii pe linii și conversie opțională
                la cursul BNR.
              </DialogDescription>
            </DialogHeader>
          </div>

          <form
            onSubmit={handleSaveRecurringForm}
            className="p-4 sm:p-5 space-y-4"
          >
            {/* Document Type & Title */}
            <div className="apple-surface p-3.5 sm:p-4 space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Tip document generat
                </span>
                <div className="apple-segmented">
                  <button
                    type="button"
                    data-active={recurringForm.docKind === "invoice"}
                    onClick={() =>
                      setRecurringForm((p) => ({
                        ...p,
                        docKind: "invoice",
                        series: p.series === "PROF" ? "FACT" : p.series,
                      }))
                    }
                    className="apple-segmented-item px-3"
                  >
                    Factură fiscală
                  </button>
                  <button
                    type="button"
                    data-active={recurringForm.docKind === "proforma"}
                    onClick={() =>
                      setRecurringForm((p) => ({
                        ...p,
                        docKind: "proforma",
                        series: p.series === "FACT" ? "PROF" : p.series,
                      }))
                    }
                    className="apple-segmented-item px-3"
                  >
                    Proformă
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 min-w-0">
                <div className="sm:col-span-2 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Titlu abonament
                  </label>
                  <input
                    type="text"
                    required
                    value={recurringForm.title}
                    onChange={(e) =>
                      setRecurringForm((p) => ({ ...p, title: e.target.value }))
                    }
                    placeholder="Ex: Mentenanță IT lunară / Chirie birou"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Serie
                  </label>
                  <input
                    type="text"
                    required
                    value={recurringForm.series}
                    onChange={(e) =>
                      setRecurringForm((p) => ({
                        ...p,
                        series: e.target.value.toUpperCase(),
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>
              </div>
            </div>

            {/* Client Selection */}
            <div className="apple-surface p-3.5 sm:p-4 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 min-w-0">
                <div className="sm:col-span-2 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Alege client din nomenclator
                  </label>
                  <select
                    value={
                      recurringForm.clientId
                        ? String(recurringForm.clientId)
                        : "manual"
                    }
                    onChange={(e) => handleSelectClientInForm(e.target.value)}
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  >
                    <option value="manual">
                      — Introducere manuală / Client nou —
                    </option>
                    {clientsList
                      .filter((c) => !c.isSupplier)
                      .map((c) => (
                        <option key={c.id} value={String(c.id)}>
                          {c.name} {c.cui ? `(${c.cui})` : ""}
                        </option>
                      ))}
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Denumire client
                  </label>
                  <input
                    type="text"
                    required
                    value={recurringForm.clientName}
                    onChange={(e) =>
                      setRecurringForm((p) => ({
                        ...p,
                        clientName: e.target.value,
                      }))
                    }
                    placeholder="SC Exemplu SRL"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    CUI / CIF
                  </label>
                  <input
                    type="text"
                    value={recurringForm.clientCUI}
                    onChange={(e) =>
                      setRecurringForm((p) => ({
                        ...p,
                        clientCUI: e.target.value.toUpperCase(),
                      }))
                    }
                    placeholder="RO12345678"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>

                <div className="sm:col-span-2 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Email client (pentru expediere automată PDF)
                  </label>
                  <input
                    type="email"
                    value={recurringForm.clientEmail}
                    onChange={(e) =>
                      setRecurringForm((p) => ({
                        ...p,
                        clientEmail: e.target.value,
                      }))
                    }
                    placeholder="contabilitate@client.ro"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
              </div>
            </div>

            {/* Recurrence Schedule & Currency / BNR Switch */}
            <div className="apple-surface p-3.5 sm:p-4 space-y-3">
              <div className="space-y-1.5">
                <span className="block text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Perioadă abonament
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {FREQUENCY_SHORT_PILLS.map((opt) => {
                    const active = recurringForm.frequency === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() =>
                          setRecurringForm((p) => {
                            const wasWeekly =
                              p.frequency === "weekly" ||
                              p.frequency === "biweekly";
                            const nowWeekly =
                              opt.value === "weekly" ||
                              opt.value === "biweekly";
                            let nextDay = p.dayOfMonth;
                            if (nowWeekly && !wasWeekly) {
                              nextDay = getIsoWeekdayFromDateStr(p.nextRunDate);
                            } else if (!nowWeekly && wasWeekly) {
                              const m = String(p.nextRunDate || "").match(
                                /^(\d{4})-(\d{2})-(\d{2})/
                              );
                              nextDay = m
                                ? Math.min(31, Math.max(1, Number(m[3])))
                                : 1;
                            }
                            const nextTitle = p.title.trim()
                              ? adaptRecurringDescriptionPeriod(
                                  p.title,
                                  p.nextRunDate,
                                  opt.value
                                ).updatedDescription
                              : p.title;
                            return {
                              ...p,
                              frequency: opt.value,
                              dayOfMonth: nextDay,
                              title: nextTitle,
                            };
                          })
                        }
                        className={`h-7 px-2.5 rounded-full text-[11.5px] font-semibold transition-colors cursor-pointer touch-manipulation ${
                          active
                            ? "bg-[var(--tenant-theme-color,#0071e3)] text-white shadow-xs"
                            : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] hover:bg-black/[0.08] dark:hover:bg-white/[0.12]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 min-w-0">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Perioadă facturare
                  </label>
                  <select
                    value={recurringForm.frequency}
                    onChange={(e) => {
                      const nextFreq = e.target
                        .value as RecurringBillingFrequency;
                      setRecurringForm((p) => {
                        const wasWeekly =
                          p.frequency === "weekly" ||
                          p.frequency === "biweekly";
                        const nowWeekly =
                          nextFreq === "weekly" || nextFreq === "biweekly";
                        let nextDay = p.dayOfMonth;
                        if (nowWeekly && !wasWeekly) {
                          nextDay = getIsoWeekdayFromDateStr(p.nextRunDate);
                        } else if (!nowWeekly && wasWeekly) {
                          const m = String(p.nextRunDate || "").match(
                            /^(\d{4})-(\d{2})-(\d{2})/
                          );
                          nextDay = m
                            ? Math.min(31, Math.max(1, Number(m[3])))
                            : 1;
                        }
                        const nextTitle = p.title.trim()
                          ? adaptRecurringDescriptionPeriod(
                              p.title,
                              p.nextRunDate,
                              nextFreq
                            ).updatedDescription
                          : p.title;
                        return {
                          ...p,
                          frequency: nextFreq,
                          dayOfMonth: nextDay,
                          title: nextTitle,
                        };
                      });
                    }}
                    className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                  >
                    <option value="daily">Zilnic</option>
                    <option value="weekly">Săptămânal</option>
                    <option value="biweekly">La 2 săptămâni (Bilunar)</option>
                    <option value="monthly">Lunar</option>
                    <option value="bimonthly">La 2 luni</option>
                    <option value="quarterly">Trimestrial (3 luni)</option>
                    <option value="semiannual">Semestrial (6 luni)</option>
                    <option value="yearly">Anual (12 luni)</option>
                  </select>
                </div>

                <div className="min-w-0">
                  {recurringForm.frequency === "weekly" ||
                  recurringForm.frequency === "biweekly" ? (
                    <>
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Ziua săptămânii
                      </label>
                      <select
                        value={String(
                          recurringForm.dayOfMonth >= 1 &&
                            recurringForm.dayOfMonth <= 7
                            ? recurringForm.dayOfMonth
                            : getIsoWeekdayFromDateStr(
                                recurringForm.nextRunDate
                              )
                        )}
                        onChange={(e) => {
                          const wd = parseInt(e.target.value, 10) || 1;
                          setRecurringForm((p) => ({
                            ...p,
                            dayOfMonth: wd,
                            nextRunDate: alignIsoDateToWeekday(
                              p.nextRunDate,
                              wd
                            ),
                          }));
                        }}
                        className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                      >
                        <option value="1">Luni</option>
                        <option value="2">Marți</option>
                        <option value="3">Miercuri</option>
                        <option value="4">Joi</option>
                        <option value="5">Vineri</option>
                        <option value="6">Sâmbătă</option>
                        <option value="7">Duminică</option>
                      </select>
                    </>
                  ) : recurringForm.frequency === "daily" ? (
                    <>
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Recurență
                      </label>
                      <input
                        type="text"
                        readOnly
                        value="În fiecare zi"
                        className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] text-[#6e6e73] dark:text-[#98989d]"
                      />
                    </>
                  ) : (
                    <>
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Ziua lunii
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={31}
                        value={recurringForm.dayOfMonth}
                        onChange={(e) =>
                          setRecurringForm((p) => ({
                            ...p,
                            dayOfMonth: parseInt(e.target.value, 10) || 1,
                          }))
                        }
                        className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                      />
                    </>
                  )}
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Scadență (zile)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={365}
                    value={recurringForm.dueDays}
                    onChange={(e) =>
                      setRecurringForm((p) => ({
                        ...p,
                        dueDays: parseInt(e.target.value, 10) || 0,
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Monedă contract
                  </label>
                  <select
                    value={recurringForm.currency}
                    onChange={(e) =>
                      setRecurringForm((p) => ({
                        ...p,
                        currency: e.target.value,
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] font-sans touch-manipulation"
                  >
                    <option value="RON">RON</option>
                    <option value="EUR">EUR</option>
                    <option value="USD">USD</option>
                  </select>
                </div>

                <div className="col-span-2 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Următoarea emitere
                  </label>
                  <input
                    type="date"
                    required
                    value={recurringForm.nextRunDate}
                    onChange={(e) =>
                      setRecurringForm((p) => ({
                        ...p,
                        nextRunDate: e.target.value,
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>

                <div className="col-span-2 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Dată încheiere (opțional)
                  </label>
                  <input
                    type="date"
                    value={recurringForm.endDate}
                    onChange={(e) =>
                      setRecurringForm((p) => ({
                        ...p,
                        endDate: e.target.value,
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>
              </div>

              {recurringForm.currency !== "RON" && (
                <div className="rounded-xl bg-[#f5f5f7] dark:bg-[#2c2c2e] p-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      Facturează în RON la cursul BNR al zilei
                    </div>
                    <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                      Convertește automat prețurile din {recurringForm.currency}{" "}
                      în RON la cursul BNR oficial din ziua emiterii și înscrie
                      cursul pe factură.
                    </div>
                  </div>
                  <Switch
                    checked={recurringForm.billInRonAtBnr}
                    onCheckedChange={(v) =>
                      setRecurringForm((p) => ({ ...p, billInRonAtBnr: v }))
                    }
                  />
                </div>
              )}

              <div className="flex flex-wrap items-center gap-5 pt-1">
                <label className="inline-flex items-center gap-2 text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer">
                  <Switch
                    checked={recurringForm.autoSendEmail}
                    onCheckedChange={(v) =>
                      setRecurringForm((p) => ({ ...p, autoSendEmail: v }))
                    }
                  />
                  <span>Trimite automat factura PDF pe email</span>
                </label>

                <label className="inline-flex items-center gap-2 text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer">
                  <Switch
                    checked={recurringForm.createAsDraft}
                    onCheckedChange={(v) =>
                      setRecurringForm((p) => ({ ...p, createAsDraft: v }))
                    }
                  />
                  <span>Emite doar ca ciornă</span>
                </label>
              </div>
            </div>

            {/* Product / Service Lines */}
            <div className="apple-surface p-3.5 sm:p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Linii produse / servicii
                  </div>
                  <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                    Dacă incluzi luna în descriere (ex. „Abonament Decembrie
                    2026”), aceasta se actualizează automat la fiecare emitere.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setRecurringForm((p) => ({
                      ...p,
                      lines: [...p.lines, makeEmptyLine()],
                    }))
                  }
                  title="Adaugă linie"
                  aria-label="Adaugă linie"
                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0 cursor-pointer touch-manipulation"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>

              {hasRecurringClientFilter && enrichedClientProducts.length > 0 && (
                <div className="rounded-xl bg-[#0071e3]/[0.06] dark:bg-[#0a84ff]/[0.12] border border-[#0071e3]/15 dark:border-[#0a84ff]/25 p-2.5 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      Tarife abonament pentru {recurringForm.clientName || "client"} (
                      {enrichedClientProducts.length})
                    </span>
                    <div className="flex items-center gap-3">
                      {(clientProductsQuery.data?.latestInvoice?.lines?.length ??
                        0) > 1 && (
                        <button
                          type="button"
                          onClick={handleApplyAllLatestClientLinesToRecurring}
                          className="text-[11px] font-semibold text-[#0071e3] dark:text-[#409cff] hover:underline cursor-pointer"
                        >
                          Preia toate ({enrichedClientProducts.length})
                        </button>
                      )}
                      <Link
                        href="/tarife-abonamente"
                        className="text-[11px] font-semibold text-[#0071e3] dark:text-[#409cff] hover:underline"
                      >
                        Editează tarife &rarr;
                      </Link>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {enrichedClientProducts.map((cp: any) => {
                      const targetUid =
                        focusedRecurringLineUid ||
                        recurringForm.lines.find((l) => !l.description.trim())
                          ?.uid ||
                        recurringForm.lines[recurringForm.lines.length - 1]
                          ?.uid;
                      return (
                        <button
                          key={`quick-cp-${cp.key}`}
                          type="button"
                          onClick={() => {
                            if (targetUid) {
                              handleSelectClientProductForRecurringLine(
                                targetUid,
                                cp
                              );
                            }
                          }}
                          className="text-left px-2.5 py-1.5 rounded-xl bg-white dark:bg-[#1c1c1e] border border-black/[0.07] dark:border-white/[0.10] hover:border-[#0071e3] transition-colors cursor-pointer max-w-full min-w-0"
                        >
                          <div className="text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] break-words leading-snug">
                            {cp.adaptedDescription}
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5 text-[11px] font-sans tabular-nums flex-wrap">
                            <span className="text-[#0071e3] dark:text-[#409cff] font-medium">
                              {cp.defaultQuantity} {cp.unit || "buc"}
                            </span>
                            <span className="text-[#8e8e93]">·</span>
                            {cp.dynamicPrice.recalculatedFromForeign &&
                            cp.dynamicPrice.foreignUnitPrice &&
                            cp.dynamicPrice.foreignCurrency ? (
                              <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                                {cp.dynamicPrice.foreignUnitPrice.toLocaleString(
                                  "ro-RO",
                                  {
                                    minimumFractionDigits: 2,
                                    maximumFractionDigits: 2,
                                  }
                                )}{" "}
                                {cp.dynamicPrice.foreignCurrency}
                                {cp.dynamicPrice.appliedRate &&
                                cp.dynamicPrice.appliedRate !== 1
                                  ? ` × ${cp.dynamicPrice.appliedRate.toFixed(4)} = `
                                  : " → "}
                                {cp.dynamicPrice.unitPrice.toLocaleString(
                                  "ro-RO",
                                  {
                                    minimumFractionDigits: 2,
                                    maximumFractionDigits: 2,
                                  }
                                )}{" "}
                                {recurringForm.currency}
                              </span>
                            ) : (
                              <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {cp.dynamicPrice.unitPrice.toLocaleString(
                                  "ro-RO",
                                  {
                                    minimumFractionDigits: 2,
                                    maximumFractionDigits: 2,
                                  }
                                )}{" "}
                                {recurringForm.currency}
                              </span>
                            )}
                            <span className="text-[#8e8e93]">
                              · TVA {cp.vatRate}%
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="space-y-2.5">
                {recurringForm.lines.map((line, idx) => (
                  <div
                    key={line.uid}
                    className="rounded-xl bg-[#f5f5f7] dark:bg-[#2c2c2e]/70 p-2.5 space-y-2"
                  >
                    <div className="relative flex items-center gap-2 min-w-0">
                      <input
                        type="text"
                        required
                        value={line.description}
                        onFocus={() => {
                          setFocusedRecurringLineUid(line.uid);
                          setRecurringCatalogQuery("");
                        }}
                        onBlur={() =>
                          setTimeout(() => {
                            setFocusedRecurringLineUid((cur) =>
                              cur === line.uid ? null : cur
                            );
                          }, 200)
                        }
                        onChange={(e) => {
                          const val = e.target.value;
                          setFocusedRecurringLineUid(line.uid);
                          setRecurringCatalogQuery(val);
                          setRecurringForm((p) => ({
                            ...p,
                            lines: p.lines.map((item, i) =>
                              i === idx ? { ...item, description: val } : item
                            ),
                          }));
                        }}
                        placeholder="Descriere serviciu / produs..."
                        className="apple-input bg-white dark:bg-[#1c1c1e] flex-1 min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                      />
                      {recurringForm.lines.length > 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            setRecurringForm((p) => ({
                              ...p,
                              lines: p.lines.filter((_, i) => i !== idx),
                            }))
                          }
                          title="Elimină linia"
                          aria-label="Elimină linia"
                          className="apple-btn-destructive-soft w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}

                      {focusedRecurringLineUid === line.uid &&
                        ((hasRecurringClientFilter &&
                          enrichedClientProducts.length > 0) ||
                          filteredCatalogProducts.length > 0) && (
                          <div
                            onMouseDown={(e) => e.stopPropagation()}
                            className="absolute top-10 left-0 right-0 z-50 bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.12] shadow-2xl rounded-2xl overflow-hidden flex flex-col"
                          >
                            {hasRecurringClientFilter &&
                            enrichedClientProducts.length > 0 &&
                            !showAllRecurringCatalog ? (
                              <div className="flex flex-col">
                                <div className="px-3.5 py-2 bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] flex items-center justify-between gap-2 border-b border-black/[0.06] dark:border-white/[0.08] select-none flex-wrap">
                                  <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                    Produse pentru{" "}
                                    {recurringForm.clientName || "client"} (
                                    {filteredClientProducts.length})
                                  </span>
                                  <button
                                    type="button"
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      setShowAllRecurringCatalog(true);
                                      setRecurringCatalogPage(1);
                                    }}
                                    className="text-[11px] font-semibold text-[#0071e3] dark:text-[#409cff] hover:underline cursor-pointer shrink-0"
                                  >
                                    Vezi tot catalogul (
                                    {filteredCatalogProducts.length})
                                  </button>
                                </div>

                                {filteredClientProducts.length === 0 ? (
                                  <div className="p-3.5 text-[12.5px] text-[#6e6e73] dark:text-[#98989d] flex items-center justify-between gap-2 flex-wrap">
                                    <span>
                                      Niciun produs al clientului nu corespunde
                                      căutării.
                                    </span>
                                    <button
                                      type="button"
                                      onMouseDown={(e) => {
                                        e.preventDefault();
                                        setShowAllRecurringCatalog(true);
                                      }}
                                      className="text-[#0071e3] dark:text-[#409cff] font-semibold hover:underline cursor-pointer shrink-0"
                                    >
                                      Caută în tot catalogul
                                    </button>
                                  </div>
                                ) : (
                                  <div className="divide-y divide-black/[0.045] dark:divide-white/[0.06] max-h-64 overflow-y-auto overscroll-contain">
                                    {filteredClientProducts.map((cp: any) => (
                                      <button
                                        key={`rec-cp-${cp.key}`}
                                        type="button"
                                        onMouseDown={(e) => {
                                          e.preventDefault();
                                          handleSelectClientProductForRecurringLine(
                                            line.uid,
                                            cp
                                          );
                                        }}
                                        className="w-full text-left px-3.5 py-2.5 hover:bg-[#f2f2f7] dark:hover:bg-[#2c2c2e] transition-colors flex items-center justify-between gap-3 group cursor-pointer"
                                      >
                                        <div className="flex-1 min-w-0">
                                          <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] whitespace-normal break-words leading-snug">
                                            {cp.adaptedDescription}
                                          </div>
                                          <div className="flex items-center gap-2 mt-1 text-[11.5px] text-[#6e6e73] dark:text-[#98989d] flex-wrap font-sans tabular-nums">
                                            <span className="inline-flex items-center px-1.5 py-0.5 rounded-md text-[10.5px] font-medium bg-[#0071e3]/10 text-[#0071e3] dark:text-[#409cff] border border-[#0071e3]/20">
                                              Cant: {cp.defaultQuantity}{" "}
                                              {cp.unit || "buc"}
                                            </span>
                                            {cp.dynamicPrice
                                              .recalculatedFromForeign &&
                                            cp.dynamicPrice.foreignUnitPrice &&
                                            cp.dynamicPrice.foreignCurrency ? (
                                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20">
                                                {cp.dynamicPrice.foreignUnitPrice.toLocaleString(
                                                  "ro-RO",
                                                  {
                                                    minimumFractionDigits: 2,
                                                    maximumFractionDigits: 2,
                                                  }
                                                )}{" "}
                                                {cp.dynamicPrice.foreignCurrency}
                                                {cp.dynamicPrice.appliedRate &&
                                                cp.dynamicPrice.appliedRate !== 1
                                                  ? ` × ${cp.dynamicPrice.appliedRate.toFixed(4)} = `
                                                  : " → "}
                                                {cp.dynamicPrice.unitPrice.toLocaleString(
                                                  "ro-RO",
                                                  {
                                                    minimumFractionDigits: 2,
                                                    maximumFractionDigits: 2,
                                                  }
                                                )}{" "}
                                                {recurringForm.currency}
                                              </span>
                                            ) : (
                                              <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                                Preț:{" "}
                                                {cp.dynamicPrice.unitPrice.toLocaleString(
                                                  "ro-RO",
                                                  {
                                                    minimumFractionDigits: 2,
                                                    maximumFractionDigits: 2,
                                                  }
                                                )}{" "}
                                                {recurringForm.currency}
                                              </span>
                                            )}
                                            <span>TVA: {cp.vatRate}%</span>
                                            {cp.lastInvoiceNumber && (
                                              <span className="text-[11px] text-[#8e8e93]">
                                                din {cp.lastInvoiceNumber}
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                        <span className="text-[11.5px] text-[#0071e3] dark:text-[#409cff] font-semibold whitespace-nowrap px-2.5 py-1 rounded-full bg-[#0071e3]/10 border border-[#0071e3]/20 group-hover:bg-[#0071e3] group-hover:text-white transition-colors shrink-0">
                                          Selectează &rarr;
                                        </span>
                                      </button>
                                    ))}
                                  </div>
                                )}
                              </div>
                            ) : (
                              filteredCatalogProducts.length > 0 && (
                                <div className="flex flex-col">
                                  <div className="px-3.5 py-2 bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] flex items-center justify-between gap-2 border-b border-black/[0.06] dark:border-white/[0.08] select-none flex-wrap">
                                    <span className="flex items-center gap-1.5">
                                      <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                        Toate produsele salvate (
                                        {filteredCatalogProducts.length})
                                      </span>
                                      {totalRecurringCatalogPages > 1 && (
                                        <span className="text-[#8e8e93] font-normal text-[11px] font-sans tabular-nums">
                                          (pag. {recurringCatalogPage}/
                                          {totalRecurringCatalogPages})
                                        </span>
                                      )}
                                    </span>
                                    {hasRecurringClientFilter &&
                                      enrichedClientProducts.length > 0 && (
                                        <button
                                          type="button"
                                          onMouseDown={(e) => {
                                            e.preventDefault();
                                            setShowAllRecurringCatalog(false);
                                          }}
                                          className="text-[11px] font-semibold text-[#0071e3] dark:text-[#409cff] hover:underline cursor-pointer shrink-0"
                                        >
                                          Doar produsele clientului (
                                          {enrichedClientProducts.length})
                                        </button>
                                      )}
                                  </div>

                                  <div className="divide-y divide-black/[0.045] dark:divide-white/[0.06] max-h-64 overflow-y-auto overscroll-contain">
                                    {paginatedRecurringCatalog.map((p: any) => {
                                      const adaptedCatalogName =
                                        adaptRecurringDescriptionPeriod(
                                          p.name || "",
                                          recurringForm.nextRunDate,
                                          recurringForm.frequency
                                        ).updatedDescription;
                                      const catDyn =
                                        p.baseForeignCurrency &&
                                        Number(p.baseForeignPrice) > 0
                                          ? computeDynamicClientProductPrice({
                                              candidate: {
                                                lastUnitPrice:
                                                  parseFloat(p.defaultPrice) ||
                                                  0,
                                                lastInvoiceCurrency: String(
                                                  p.currency || "RON"
                                                ),
                                                baseForeignCurrency:
                                                  p.baseForeignCurrency,
                                                baseForeignPrice: Number(
                                                  p.baseForeignPrice
                                                ),
                                              },
                                              targetCurrency:
                                                recurringForm.currency,
                                              ratesToRon: bnrRatesForNextRun,
                                            })
                                          : null;
                                      return (
                                        <button
                                          key={`rec-cat-${p.id}`}
                                          type="button"
                                          onMouseDown={(e) => {
                                            e.preventDefault();
                                            handleSelectCatalogProductForRecurringLine(
                                              line.uid,
                                              p
                                            );
                                          }}
                                          className="w-full text-left px-3.5 py-2.5 hover:bg-[#f2f2f7] dark:hover:bg-[#2c2c2e] transition-colors flex items-center justify-between gap-3 group cursor-pointer"
                                        >
                                          <div className="flex-1 min-w-0">
                                            <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] whitespace-normal break-words leading-snug">
                                              {adaptedCatalogName}
                                            </div>
                                            <div className="flex items-center gap-2 mt-1 text-[11.5px] text-[#6e6e73] dark:text-[#98989d] flex-wrap font-sans tabular-nums">
                                              <span className="inline-flex items-center px-1.5 py-0.5 rounded-md text-[10.5px] font-medium bg-[#0071e3]/10 text-[#0071e3] dark:text-[#409cff] border border-[#0071e3]/20">
                                                U.M: {p.unit || "buc"}
                                              </span>
                                              {catDyn &&
                                              catDyn.recalculatedFromForeign &&
                                              catDyn.foreignUnitPrice &&
                                              catDyn.foreignCurrency ? (
                                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20">
                                                  {catDyn.foreignUnitPrice.toLocaleString(
                                                    "ro-RO",
                                                    {
                                                      minimumFractionDigits: 2,
                                                      maximumFractionDigits: 2,
                                                    }
                                                  )}{" "}
                                                  {catDyn.foreignCurrency}
                                                  {catDyn.appliedRate &&
                                                  catDyn.appliedRate !== 1
                                                    ? ` × ${catDyn.appliedRate.toFixed(4)} = `
                                                    : " → "}
                                                  {catDyn.unitPrice.toLocaleString(
                                                    "ro-RO",
                                                    {
                                                      minimumFractionDigits: 2,
                                                      maximumFractionDigits: 2,
                                                    }
                                                  )}{" "}
                                                  {recurringForm.currency}
                                                </span>
                                              ) : (
                                                <span className="font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                                                  Preț salvat: {p.defaultPrice}{" "}
                                                  {recurringForm.currency}
                                                </span>
                                              )}
                                              {p.defaultVatRate !==
                                                undefined && (
                                                <span>
                                                  TVA: {p.defaultVatRate}%
                                                </span>
                                              )}
                                            </div>
                                          </div>
                                          <span className="text-[11.5px] text-[#0071e3] dark:text-[#409cff] font-semibold whitespace-nowrap px-2.5 py-1 rounded-full bg-[#0071e3]/10 border border-[#0071e3]/20 group-hover:bg-[#0071e3] group-hover:text-white transition-colors shrink-0">
                                            Selectează &rarr;
                                          </span>
                                        </button>
                                      );
                                    })}
                                  </div>

                                  {totalRecurringCatalogPages > 1 && (
                                    <div className="px-3.5 py-2 bg-[#f2f2f7] dark:bg-[#2c2c2e] border-t border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between text-[11.5px] font-sans tabular-nums">
                                      <button
                                        type="button"
                                        disabled={recurringCatalogPage <= 1}
                                        onMouseDown={(e) => {
                                          e.preventDefault();
                                          setRecurringCatalogPage((p) =>
                                            Math.max(1, p - 1)
                                          );
                                        }}
                                        className="font-semibold text-[#0071e3] dark:text-[#409cff] disabled:opacity-40 cursor-pointer"
                                      >
                                        &larr; Precedenta
                                      </button>
                                      <span className="text-[#6e6e73] dark:text-[#98989d]">
                                        Pagina {recurringCatalogPage} din{" "}
                                        {totalRecurringCatalogPages}
                                      </span>
                                      <button
                                        type="button"
                                        disabled={
                                          recurringCatalogPage >=
                                          totalRecurringCatalogPages
                                        }
                                        onMouseDown={(e) => {
                                          e.preventDefault();
                                          setRecurringCatalogPage((p) =>
                                            Math.min(
                                              totalRecurringCatalogPages,
                                              p + 1
                                            )
                                          );
                                        }}
                                        className="font-semibold text-[#0071e3] dark:text-[#409cff] disabled:opacity-40 cursor-pointer"
                                      >
                                        Următoarea &rarr;
                                      </button>
                                    </div>
                                  )}
                                </div>
                              )
                            )}
                          </div>
                        )}
                    </div>

                    <div className="grid grid-cols-4 gap-2 min-w-0">
                      <div className="min-w-0">
                        <label className="block text-[10.5px] text-[#6e6e73] dark:text-[#98989d] mb-0.5">
                          Cant.
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={line.quantity}
                          onChange={(e) =>
                            setRecurringForm((p) => ({
                              ...p,
                              lines: p.lines.map((item, i) =>
                                i === idx
                                  ? { ...item, quantity: e.target.value }
                                  : item
                              ),
                            }))
                          }
                          className="apple-input bg-white dark:bg-[#1c1c1e] w-full min-w-0 h-8 px-2.5 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                        />
                      </div>

                      <div className="min-w-0">
                        <label className="block text-[10.5px] text-[#6e6e73] dark:text-[#98989d] mb-0.5">
                          UM
                        </label>
                        <input
                          type="text"
                          value={line.unit}
                          onChange={(e) =>
                            setRecurringForm((p) => ({
                              ...p,
                              lines: p.lines.map((item, i) =>
                                i === idx
                                  ? { ...item, unit: e.target.value }
                                  : item
                              ),
                            }))
                          }
                          className="apple-input bg-white dark:bg-[#1c1c1e] w-full min-w-0 h-8 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                        />
                      </div>

                      <div className="min-w-0">
                        <label className="block text-[10.5px] text-[#6e6e73] dark:text-[#98989d] mb-0.5">
                          Preț fără TVA
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          required
                          value={line.unitPrice}
                          onChange={(e) =>
                            setRecurringForm((p) => ({
                              ...p,
                              lines: p.lines.map((item, i) =>
                                i === idx
                                  ? {
                                      ...item,
                                      unitPrice: e.target.value,
                                      baseForeignCurrency: null,
                                      baseForeignPrice: null,
                                    }
                                  : item
                              ),
                            }))
                          }
                          placeholder="0.00"
                          className="apple-input bg-white dark:bg-[#1c1c1e] w-full min-w-0 h-8 px-2.5 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                        />
                      </div>

                      <div className="min-w-0">
                        <label className="block text-[10.5px] text-[#6e6e73] dark:text-[#98989d] mb-0.5">
                          TVA %
                        </label>
                        <select
                          value={line.vatRate}
                          onChange={(e) =>
                            setRecurringForm((p) => ({
                              ...p,
                              lines: p.lines.map((item, i) =>
                                i === idx
                                  ? { ...item, vatRate: e.target.value }
                                  : item
                              ),
                            }))
                          }
                          className="apple-input bg-white dark:bg-[#1c1c1e] w-full min-w-0 h-8 px-2 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                        >
                          <option value="21">21%</option>
                          <option value="19">19%</option>
                          <option value="11">11%</option>
                          <option value="9">9%</option>
                          <option value="5">5%</option>
                          <option value="0">0%</option>
                        </select>
                      </div>
                    </div>

                    {line.baseForeignCurrency &&
                      line.baseForeignPrice &&
                      line.baseForeignPrice > 0 &&
                      recurringForm.currency === "RON" && (
                        <div className="flex items-center justify-between gap-2 px-2.5 py-1 rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20 text-[11px] font-medium font-sans tabular-nums">
                          <span>
                            Preț contractual:{" "}
                            <strong>
                              {Number(line.baseForeignPrice).toLocaleString(
                                "ro-RO",
                                {
                                  minimumFractionDigits: 2,
                                  maximumFractionDigits: 2,
                                }
                              )}{" "}
                              {line.baseForeignCurrency}
                            </strong>{" "}
                            · se recalculează automat în RON la cursul BNR din
                            ziua fiecărei emiteri
                          </span>
                        </div>
                      )}
                  </div>
                ))}
              </div>

              <div className="flex items-center justify-between pt-2 border-t border-black/[0.06] dark:border-white/[0.08] font-sans tabular-nums text-[13px]">
                <span className="text-[#6e6e73] dark:text-[#98989d]">
                  Fără TVA:{" "}
                  {formatMoneyRo(
                    recurringDraftTotals.subtotal,
                    recurringForm.currency
                  )}{" "}
                  · TVA:{" "}
                  {formatMoneyRo(
                    recurringDraftTotals.totalVAT,
                    recurringForm.currency
                  )}
                </span>
                <span className="text-[15px] font-bold text-[#1d1d1f] dark:text-white">
                  Total:{" "}
                  {formatMoneyRo(
                    recurringDraftTotals.total,
                    recurringForm.currency
                  )}
                </span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setShowRecurringModal(false)}
                className="apple-btn-glass h-9 px-4 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="submit"
                disabled={
                  createRecurringMut.isPending || updateRecurringMut.isPending
                }
                className="apple-btn-prominent rounded-full h-9 px-5 text-[12.5px] font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer touch-manipulation disabled:opacity-60"
              >
                {(createRecurringMut.isPending ||
                  updateRecurringMut.isPending) && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>Salvează abonamentul</span>
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* ═══════════════════════════════════════════════════════════════════════
          MODAL 2: CONFIGURARE QR & STRIPE PER TENANT
      ═══════════════════════════════════════════════════════════════════════ */}
      <Dialog open={showSettingsModal} onOpenChange={setShowSettingsModal}>
        <DialogContent className="sm:max-w-[540px] max-h-[88vh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] font-sans">
          <div className="p-4 sm:p-5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
            <DialogHeader className="text-left">
              <DialogTitle className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Configurare Cod QR Bancar & Stripe
              </DialogTitle>
              <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                Setările și cheile secrete sunt izolate 100% exclusiv pentru
                firma activă.
              </DialogDescription>
            </DialogHeader>
          </div>

          <div className="p-4 sm:p-5 space-y-4">
            <div className="apple-surface p-3.5 sm:p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Cod QR Bancar (EPC / RoPay) pe facturi
                  </div>
                  <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                    Permite clienților să scaneze și să achite instant din
                    aplicația lor bancară.
                  </div>
                </div>
                <Switch checked={cfgQrOnPdf} onCheckedChange={setCfgQrOnPdf} />
              </div>

              <div className="grid grid-cols-1 gap-2.5 min-w-0">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    IBAN implicit încasări RON
                  </label>
                  <input
                    type="text"
                    value={cfgIbanRon}
                    onChange={(e) =>
                      setCfgIbanRon(
                        e.target.value.toUpperCase().replace(/\s+/g, "")
                      )
                    }
                    placeholder="RO49AAAA1B31007593840000"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    IBAN implicit încasări EUR
                  </label>
                  <input
                    type="text"
                    value={cfgIbanEur}
                    onChange={(e) =>
                      setCfgIbanEur(
                        e.target.value.toUpperCase().replace(/\s+/g, "")
                      )
                    }
                    placeholder="RO49AAAA1B31007593840001"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>
              </div>
            </div>

            <div className="apple-surface p-3.5 sm:p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Încasare online cu cardul (Stripe Checkout)
                  </div>
                  <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                    Generează linkuri de plată pentru soldul exact al facturilor
                    emise.
                  </div>
                </div>
                <Switch
                  checked={cfgEnableStripe}
                  onCheckedChange={setCfgEnableStripe}
                />
              </div>

              <div className="space-y-2.5 min-w-0">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Stripe Secret Key{" "}
                    {paymentLinksQuery.data?.hasStripeSecretKey && (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        (Configurată:{" "}
                        {paymentLinksQuery.data.stripeSecretKeyMasked})
                      </span>
                    )}
                  </label>
                  <input
                    type="password"
                    value={cfgStripeSecret}
                    onChange={(e) => setCfgStripeSecret(e.target.value)}
                    placeholder={
                      paymentLinksQuery.data?.hasStripeSecretKey
                        ? "Lasă gol pentru a păstra cheia actuală"
                        : "sk_live_... sau sk_test_..."
                    }
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Stripe Webhook Signing Secret{" "}
                    {paymentLinksQuery.data?.hasStripeWebhookSecret && (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        (Configurat:{" "}
                        {paymentLinksQuery.data.stripeWebhookSecretMasked})
                      </span>
                    )}
                  </label>
                  <input
                    type="password"
                    value={cfgWebhookSecret}
                    onChange={(e) => setCfgWebhookSecret(e.target.value)}
                    placeholder={
                      paymentLinksQuery.data?.hasStripeWebhookSecret
                        ? "Lasă gol pentru a păstra secretul actual"
                        : "whsec_..."
                    }
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>

                <div className="rounded-xl bg-[#f5f5f7] dark:bg-[#2c2c2e] p-2.5 flex items-center justify-between gap-2 min-w-0">
                  <div className="min-w-0 flex-1">
                    <div className="text-[10.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                      URL Webhook Stripe (eveniment checkout.session.completed)
                    </div>
                    <div className="text-[12px] text-[#1d1d1f] dark:text-[#f5f5f7] truncate font-sans">
                      {fullWebhookUrl}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(fullWebhookUrl);
                        setCopiedWebhook(true);
                        setTimeout(() => setCopiedWebhook(false), 2000);
                        toast.success("URL-ul Webhook a fost copiat.");
                      } catch {}
                    }}
                    title="Copiază URL Webhook"
                    aria-label="Copiază URL Webhook"
                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 cursor-pointer"
                  >
                    {copiedWebhook ? (
                      <Check className="w-3.5 h-3.5 text-emerald-600" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowSettingsModal(false)}
                className="apple-btn-glass h-9 px-4 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
              >
                Anulează
              </button>
              <button
                type="button"
                disabled={savePaymentLinksMut.isPending}
                onClick={() =>
                  savePaymentLinksMut.mutate({
                    enableQrOnPdf: cfgQrOnPdf,
                    enableStripe: cfgEnableStripe,
                    defaultIbanRon: cfgIbanRon || null,
                    defaultIbanEur: cfgIbanEur || null,
                    stripeSecretKey: cfgStripeSecret || undefined,
                    stripeWebhookSecret: cfgWebhookSecret || undefined,
                  })
                }
                className="apple-btn-prominent rounded-full h-9 px-5 text-[12.5px] font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer"
              >
                {savePaymentLinksMut.isPending && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>Salvează configurarea</span>
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ═══════════════════════════════════════════════════════════════════════
          MODAL 3: QR PLATĂ MOBILĂ FURNIZOR
      ═══════════════════════════════════════════════════════════════════════ */}
      <Dialog
        open={Boolean(supplierQrTarget)}
        onOpenChange={(open) => {
          if (!open) setSupplierQrTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-[420px] overscroll-contain font-sans">
          <DialogHeader className="text-left">
            <DialogTitle className="text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
              QR Plată Mobilă Furnizor
            </DialogTitle>
            <DialogDescription className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
              Scanează din aplicația ta de mobile banking pentru a precompleta
              ordinul de plată.
            </DialogDescription>
          </DialogHeader>

          {supplierQrQuery.isLoading ? (
            <div className="py-10 flex items-center justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
            </div>
          ) : supplierQrQuery.data?.available &&
            supplierQrQuery.data?.qrDataUrl ? (
            <div className="flex flex-col items-center gap-3 py-2">
              <div className="p-3 rounded-2xl bg-white border border-black/[0.08] shadow-xs">
                <img
                  src={supplierQrQuery.data.qrDataUrl}
                  alt="Cod QR Plată Furnizor"
                  className="w-44 h-44 object-contain"
                />
              </div>

              <div className="w-full rounded-2xl bg-[#f5f5f7] dark:bg-[#2c2c2e] p-3 text-[12.5px] space-y-1 font-sans tabular-nums">
                <div className="flex justify-between gap-2">
                  <span className="text-[#6e6e73] dark:text-[#98989d]">
                    Beneficiar:
                  </span>
                  <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] text-right truncate">
                    {supplierQrTarget?.supplierName}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-[#6e6e73] dark:text-[#98989d]">
                    IBAN:
                  </span>
                  <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] text-right break-all">
                    {supplierQrQuery.data.iban}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-[#6e6e73] dark:text-[#98989d]">
                    Sumă:
                  </span>
                  <span className="font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    {formatMoneyRo(
                      supplierQrQuery.data.amount,
                      supplierQrQuery.data.currency
                    )}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2 w-full pt-1">
                <button
                  type="button"
                  onClick={() => {
                    if (!supplierQrQuery.data?.qrDataUrl) return;
                    const a = document.createElement("a");
                    a.href = supplierQrQuery.data.qrDataUrl;
                    a.download = `QR_Furnizor_${supplierQrTarget?.invoiceNumber || "plata"}.png`;
                    document.body.appendChild(a);
                    a.click();
                    document.body.removeChild(a);
                  }}
                  className="apple-btn-glass flex-1 h-9 px-3 rounded-full text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Descarcă QR</span>
                </button>

                <button
                  type="button"
                  disabled={markSupplierQrPaidMut.isPending}
                  onClick={() => {
                    if (!supplierQrTarget) return;
                    markSupplierQrPaidMut.mutate({
                      targetType: "received",
                      targetId: supplierQrTarget.id,
                      paymentDate: new Date().toISOString().split("T")[0],
                      amount: supplierQrTarget.remainingAmount,
                      currency: supplierQrTarget.currency,
                      method: "bank",
                      reference: "Plată QR Mobile Banking",
                    });
                  }}
                  className="apple-btn-prominent flex-1 h-9 px-3 rounded-full text-[12px] font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>Marchează achitată</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-xl bg-[#f5f5f7] dark:bg-[#2c2c2e] p-3.5 text-[13px] text-[#6e6e73] dark:text-[#98989d]">
              {supplierQrQuery.data?.reason ||
                "Completează mai întâi IBAN-ul furnizorului în tabel."}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* ═══════════════════════════════════════════════════════════════════════
          MODAL 4: REUSABLE PARTIAL PAYMENTS & QR / STRIPE MODAL
      ═══════════════════════════════════════════════════════════════════════ */}
      {partialModalTarget && (
        <InvoicePartialPaymentsModal
          isOpen={Boolean(partialModalTarget)}
          onClose={() => setPartialModalTarget(null)}
          targetType={partialModalTarget.targetType}
          targetId={partialModalTarget.targetId}
          invoiceNumber={partialModalTarget.invoiceNumber}
          partnerName={partialModalTarget.partnerName}
          total={partialModalTarget.total}
          currency={partialModalTarget.currency}
          onUpdated={() => {
            overdueQuery.refetch();
            payableSuppliersQuery.refetch();
          }}
        />
      )}

      {/* ═══════════════════════════════════════════════════════════════════════
          MODAL 5: DELETE RECURRING CONFIRMATION (ZERO NATIVE POPUPS)
      ═══════════════════════════════════════════════════════════════════════ */}
      <AlertDialog
        open={Boolean(deleteRecurringTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteRecurringTarget(null);
        }}
      >
        <AlertDialogContent className="font-sans">
          <AlertDialogHeader>
            <AlertDialogTitle>Ștergi acest abonament recurent?</AlertDialogTitle>
            <AlertDialogDescription>
              Abonamentul „{deleteRecurringTarget?.title}” nu va mai genera
              documente viitoare. Facturile deja emise rămân neschimbate.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Anulează</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleteRecurringTarget) {
                  deleteRecurringMut.mutate({ id: deleteRecurringTarget.id });
                }
              }}
              className="bg-[#ff3b30] hover:bg-[#d70015] text-white"
            >
              Șterge abonamentul
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ClientPortalShareModal
        open={Boolean(portalClientTarget)}
        onOpenChange={(open) => {
          if (!open) setPortalClientTarget(null);
        }}
        client={portalClientTarget}
        focusInvoiceId={portalClientTarget?.focusInvoiceId}
      />
    </div>
  );
}
