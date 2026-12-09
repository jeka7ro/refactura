import { useEffect, useMemo, useState } from "react";
import {
  Banknote,
  BellRing,
  Calendar,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  Download,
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
import InvoicePartialPaymentsModal from "@/components/InvoicePartialPaymentsModal";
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
  description: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  vatRate: string;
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
  frequency: "weekly" | "monthly" | "quarterly" | "yearly";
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
  weekly: "Săptămânal",
  monthly: "Lunar",
  quarterly: "Trimestrial",
  yearly: "Anual",
};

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
  };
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
  const bnrQuery = trpc.system.getBnrRates.useQuery(undefined, {
    staleTime: 5 * 60 * 1000,
  });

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

  const eurRate = bnrQuery.data?.rates?.EUR || 4.977;
  const usdRate = bnrQuery.data?.rates?.USD || 4.55;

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
        r.frequency === "weekly"
          ? 52 / 12
          : r.frequency === "quarterly"
            ? 1 / 3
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
              description: String(l.description || ""),
              quantity: String(l.quantity ?? 1),
              unit: String(l.unit || "buc"),
              unitPrice: String(l.unitPrice ?? 0),
              vatRate: String(l.vatRate ?? 21),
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
        description: l.description.trim(),
        quantity: parseFloat(String(l.quantity).replace(",", ".")) || 0,
        unit: l.unit.trim() || "buc",
        unitPrice: parseFloat(String(l.unitPrice).replace(",", ".")) || 0,
        vatRate:
          l.vatRate.trim() === ""
            ? 21
            : parseFloat(String(l.vatRate).replace(",", ".")) || 0,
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
              className="apple-btn-prominent rounded-full h-9 px-4 text-[12.5px] font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation"
            >
              <Plus className="w-4 h-4" />
              <span>Abonament recurent</span>
            </button>
          )}

          {activeTab === "suppliers" && (
            <button
              type="button"
              disabled={exportBatchMut.isPending}
              onClick={() => handleExportSupplierBatch("pain001")}
              className="apple-btn-prominent rounded-full h-9 px-4 text-[12.5px] font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation disabled:opacity-60"
            >
              {exportBatchMut.isPending ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Download className="w-4 h-4" />
              )}
              <span>Exportă Plăți Selectate</span>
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
                  ? "Niciun abonament recurent configurat încă. Apasă pe «Abonament recurent» pentru a automatiza facturarea lunară."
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
                              Ziua {tpl.dayOfMonth} · Scad. {tpl.dueDays} zile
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
                  style={{ paddingLeft: 36, paddingRight: search ? 36 : 14 }}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Caută furnizor, factură, IBAN..."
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
                    style={{ paddingLeft: 34, paddingRight: search ? 32 : 14 }}
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Caută furnizor, factură, IBAN..."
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
        <DialogContent className="sm:max-w-[680px] max-h-[90vh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] font-sans">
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
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 min-w-0">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Frecvență
                  </label>
                  <select
                    value={recurringForm.frequency}
                    onChange={(e) =>
                      setRecurringForm((p) => ({
                        ...p,
                        frequency: e.target.value as any,
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                  >
                    <option value="weekly">Săptămânal</option>
                    <option value="monthly">Lunar</option>
                    <option value="quarterly">Trimestrial</option>
                    <option value="yearly">Anual</option>
                  </select>
                </div>

                <div className="min-w-0">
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
                  className="apple-btn-glass h-8 px-3 rounded-full text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1 shrink-0 cursor-pointer touch-manipulation"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Linie</span>
                </button>
              </div>

              <div className="space-y-2.5">
                {recurringForm.lines.map((line, idx) => (
                  <div
                    key={line.uid}
                    className="rounded-xl bg-[#f5f5f7] dark:bg-[#2c2c2e]/70 p-2.5 space-y-2"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <input
                        type="text"
                        required
                        value={line.description}
                        onChange={(e) =>
                          setRecurringForm((p) => ({
                            ...p,
                            lines: p.lines.map((item, i) =>
                              i === idx
                                ? { ...item, description: e.target.value }
                                : item
                            ),
                          }))
                        }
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
                                  ? { ...item, unitPrice: e.target.value }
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
    </div>
  );
}
