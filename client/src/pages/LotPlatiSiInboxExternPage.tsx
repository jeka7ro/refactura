import React, { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useSearch } from "wouter";
import {
  AlertTriangle,
  Building2,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CreditCard,
  Download,
  Eye,
  FileCheck2,
  Inbox,
  Loader2,
  Mail,
  Pencil,
  RefreshCw,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Upload,
  X,
} from "lucide-react";
import { toast } from "sonner";
import DocumentModalPreview from "@/components/DocumentModalPreview";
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

type ActiveModuleTab = "batch" | "imap";
type BankBatchProfile =
  | "unicredit_pain001"
  | "unicredit_businessnet_csv"
  | "standard_ro_csv";
type IbanSecurityStatus =
  | "verified"
  | "iban_mismatch"
  | "first_time"
  | "missing_iban";
type BatchGuardFilter =
  | "all"
  | "verified"
  | "iban_mismatch"
  | "first_time"
  | "missing_iban";
type ImapMatchFilter = "all" | "matched" | "unmatched";

interface DebtorBankAccountItem {
  iban: string;
  bankName: string;
  currency: string;
  balance: number | null;
  source: "psd2" | "statement" | "settings";
  bic: string | null;
}

interface PayableRowItem {
  id: number;
  invoiceNumber: string;
  supplierName: string;
  supplierCui: string | null;
  supplierKey: string;
  issueDate: string;
  dueDate: string;
  daysOverdue: number;
  total: number;
  paidAmount: number;
  remainingAmount: number;
  currency: string;
  source: string;
  fileUrl: string | null;
  fileName: string | null;
  invoiceIban: string | null;
  trustedIban: string | null;
  trustedIbanSource: string | null;
  effectiveIban: string;
  effectiveBankName: string | null;
  effectiveBic: string | null;
  ibanMod97Valid: boolean;
  ibanSecurityStatus: IbanSecurityStatus;
  alreadyExportedInBatchRef: string | null;
}

interface ExportedBatchHistoryItem {
  id: number;
  batchRef: string;
  bankProfile: BankBatchProfile;
  debtorIban: string;
  debtorBank: string | null;
  currency: string;
  paymentsCount: number;
  totalAmount: number;
  invoiceIds: number[];
  filename: string;
  createdByEmail: string | null;
  createdAt: string | null;
}

interface ImapLogRowItem {
  id: number;
  messageUid: string;
  fromAddress: string | null;
  subject: string | null;
  receivedDate: string | null;
  attachmentName: string;
  invoiceArchiveId: number | null;
  fileUrl: string | null;
  supplierName: string;
  invoiceNumber: string | null;
  issueDate: string;
  amount: number;
  currency: string;
  bnrRate: number;
  amountRon: number;
  status: string;
  notes: string | null;
  matchedBankTxId: number | null;
  matchedTx: {
    id: number;
    bankName: string;
    txDate: string;
    amount: number;
    currency: string;
    operationType: string;
    rawDescription: string;
  } | null;
  createdAt: string | null;
}

const IMAP_PROVIDER_PRESETS = [
  { label: "Gmail", host: "imap.gmail.com", port: 993 },
  { label: "Microsoft 365 / Outlook", host: "outlook.office365.com", port: 993 },
  { label: "Yahoo Mail", host: "imap.mail.yahoo.com", port: 993 },
  { label: "Zoho Mail EU", host: "imappro.zoho.eu", port: 993 },
];

function todayLocalIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatMoneyRo(amount: number, currency = "RON"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const clean = String(iso).split("T")[0];
  const parts = clean.split("-");
  if (parts.length === 3) {
    return `${parts[2]}.${parts[1]}.${parts[0]}`;
  }
  return clean;
}

function formatDateTimeRo(iso?: string | null): string {
  if (!iso) return "Nesincronizat";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "Nesincronizat";
  return dt.toLocaleString("ro-RO", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatAccountBlocks(raw?: string | null): string {
  const clean = String(raw || "")
    .replace(/\s+/g, "")
    .toUpperCase();
  if (!clean) return "—";
  return clean.replace(/(.{4})(?=.)/g, "$1 ");
}

function formatCompactAccount(raw?: string | null): string {
  const clean = String(raw || "")
    .replace(/\s+/g, "")
    .toUpperCase();
  if (clean.length <= 14) return clean || "—";
  return `${clean.slice(0, 8)}…${clean.slice(-4)}`;
}

function isValidIbanMod97Client(raw?: string | null): boolean {
  const clean = String(raw || "")
    .replace(/[\s-]+/g, "")
    .toUpperCase();
  if (clean.length < 15 || clean.length > 34) return false;
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(clean)) return false;
  if (clean.startsWith("RO") && clean.length !== 24) return false;

  const rearranged = clean.slice(4) + clean.slice(0, 4);
  let rem = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const c = rearranged.charCodeAt(i);
    if (c >= 48 && c <= 57) rem = (rem * 10 + (c - 48)) % 97;
    else if (c >= 65 && c <= 90) rem = (rem * 100 + (c - 55)) % 97;
    else return false;
  }
  return rem === 1;
}

function trustedSourceLabel(source?: string | null): string {
  if (source === "bank_history") return "Istoric bancar";
  if (source === "manual_verified") return "Confirmat manual";
  if (source === "paid_spv_history") return "Istoric SPV achitat";
  if (source === "tenant_settings") return "Profil furnizor";
  return "Verificat";
}

function bankProfileLabel(profile: BankBatchProfile): string {
  if (profile === "unicredit_pain001") return "UniCredit XML pain.001";
  if (profile === "unicredit_businessnet_csv") return "UniCredit BusinessNet CSV";
  return "CSV Standard Bănci RO";
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || "");
      const idx = res.indexOf("base64,");
      resolve(idx >= 0 ? res.slice(idx + 7) : res);
    };
    reader.onerror = () =>
      reject(new Error(`Nu s-a putut citi fișierul ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

function StackedCurrencyAmounts({
  totalsByCurrency,
  primaryRonOverride,
}: {
  totalsByCurrency: Record<string, number>;
  primaryRonOverride?: number;
}) {
  const ronAmount =
    primaryRonOverride !== undefined
      ? primaryRonOverride
      : Number(totalsByCurrency.RON || 0);

  const foreignEntries = Object.entries(totalsByCurrency)
    .filter(([cur, val]) => cur !== "RON" && Number(val) > 0)
    .sort(([a], [b]) => {
      const rank = (c: string) => (c === "EUR" ? 0 : c === "USD" ? 1 : 2);
      return rank(a) - rank(b);
    });

  return (
    <div className="flex flex-col gap-0.5 min-w-0 font-sans tabular-nums">
      <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
        {formatMoneyRo(ronAmount, "RON")}
      </span>
      {foreignEntries.map(([cur, val]) => (
        <span
          key={cur}
          className="text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#aeaeb2] leading-tight truncate"
        >
          {formatMoneyRo(Number(val), cur)}
        </span>
      ))}
    </div>
  );
}

export default function LotPlatiSiInboxExternPage() {
  const [, navigate] = useLocation();
  const searchString = useSearch();
  const utils = trpc.useUtils();
  const api = (trpc as any).imapAndBatchPay;

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [activeTab, setActiveTab] = useState<ActiveModuleTab>(() => {
    try {
      const p = new URLSearchParams(searchString || "");
      return p.get("tab") === "imap" ? "imap" : "batch";
    } catch {
      return "batch";
    }
  });

  useEffect(() => {
    try {
      const p = new URLSearchParams(searchString || "");
      const tabParam = p.get("tab");
      if (tabParam === "imap" || tabParam === "batch") {
        setActiveTab(tabParam);
      }
    } catch {}
  }, [searchString]);

  const handleSwitchTab = (tab: ActiveModuleTab) => {
    setActiveTab(tab);
    navigate(`/lot-plati-si-inbox-extern?tab=${tab}`, { replace: true });
  };

  // Shared search box state (strictly anti-autofill compliant)
  const [searchQuery, setSearchQuery] = useState("");

  // Batch tab states
  const [guardFilter, setGuardFilter] = useState<BatchGuardFilter>("all");
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [selectedDebtorIban, setSelectedDebtorIban] = useState<string>("");
  const [customDebtorModalOpen, setCustomDebtorModalOpen] = useState(false);
  const [customDebtorDraft, setCustomDebtorDraft] = useState("");
  const [bankProfile, setBankProfile] =
    useState<BankBatchProfile>("unicredit_pain001");
  const [executionDate, setExecutionDate] = useState<string>(todayLocalIso);
  const [showExportHistory, setShowExportHistory] = useState<boolean>(false);
  const [duplicateExportAlertOpen, setDuplicateExportAlertOpen] =
    useState<boolean>(false);

  // Anti-fraud supplier account dialog state
  const [ibanDialogRow, setIbanDialogRow] = useState<PayableRowItem | null>(
    null
  );
  const [ibanDraftValue, setIbanDraftValue] = useState<string>("");
  const [applyInvoiceOverride, setApplyInvoiceOverride] =
    useState<boolean>(false);

  // IMAP tab states
  const [imapFilter, setImapFilter] = useState<ImapMatchFilter>("all");
  const [imapConfigOpen, setImapConfigOpen] = useState<boolean>(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState<boolean>(false);
  const [imapForm, setImapForm] = useState({
    host: "imap.gmail.com",
    port: "993",
    useTls: true,
    username: "",
    password: "",
    mailbox: "INBOX",
    senderFilter: "",
    subjectFilter: "",
    lookbackDays: "30",
    isEnabled: true,
  });
  const [imapTestResultMsg, setImapTestResultMsg] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  // PDF Preview modal state
  const [previewDoc, setPreviewDoc] = useState<{
    title: string;
    pdfUrl: string;
    filename?: string;
  } | null>(null);

  // ─── Queries & Mutations ────────────────────────────────────────────────────

  const batchQuery = api.getBatchPayables.useQuery(undefined, {
    refetchOnWindowFocus: false,
  });

  const imapQuery = api.getImapStatus.useQuery(undefined, {
    refetchOnWindowFocus: false,
  });

  const payables: PayableRowItem[] = batchQuery.data?.payables || [];
  const debtorAccounts: DebtorBankAccountItem[] =
    batchQuery.data?.debtorAccounts || [];
  const recentBatches: ExportedBatchHistoryItem[] =
    batchQuery.data?.recentBatches || [];

  const imapConfig = imapQuery.data?.config;
  const imapLogs: ImapLogRowItem[] = imapQuery.data?.logs || [];

  // Pre-fill debtor account automatically when real tenant bank accounts load
  useEffect(() => {
    if (!selectedDebtorIban && debtorAccounts.length > 0) {
      setSelectedDebtorIban(debtorAccounts[0].iban);
    }
  }, [debtorAccounts, selectedDebtorIban]);

  // Pre-fill IMAP settings form when opening modal or receiving server config
  useEffect(() => {
    if (imapConfig) {
      setImapForm((prev) => ({
        ...prev,
        host: imapConfig.host || "imap.gmail.com",
        port: String(imapConfig.port || 993),
        useTls: imapConfig.useTls !== false,
        username: imapConfig.username || "",
        password: "",
        mailbox: imapConfig.mailbox || "INBOX",
        senderFilter: imapConfig.senderFilter || "",
        subjectFilter: imapConfig.subjectFilter || "",
        lookbackDays: String(imapConfig.lookbackDays || 30),
        isEnabled: imapConfig.isEnabled !== false,
      }));
    }
  }, [imapConfig]);

  // Clean up selectedIds if payables change
  useEffect(() => {
    if (payables.length === 0) {
      if (selectedIds.length > 0) setSelectedIds([]);
      return;
    }
    const validSet = new Set(payables.map((p) => p.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => validSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [payables]);

  const invalidateAll = async () => {
    await Promise.all([
      batchQuery.refetch(),
      imapQuery.refetch(),
      (utils as any).smartAlerts?.listSmartAlerts
        ?.invalidate?.()
        .catch(() => {}),
      (utils as any).smartAlerts?.list?.invalidate?.().catch(() => {}),
      (utils as any).missingBankDocs?.list?.invalidate?.().catch(() => {}),
    ]);
  };

  const confirmIbanMut = api.confirmSupplierIban.useMutation({
    onSuccess: async (res: { trustedIban: string; bankName?: string | null }) => {
      toast.success(
        `Contul ${formatAccountBlocks(res.trustedIban)}${res.bankName ? ` (${res.bankName})` : ""} a fost confirmat și salvat.`
      );
      setIbanDialogRow(null);
      setIbanDraftValue("");
      await invalidateAll();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Nu s-a putut confirma contul furnizorului.");
    },
  });

  const triggerBrowserFileDownload = (
    content: string,
    filename: string,
    mimeType: string
  ) => {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  const exportBatchMut = api.exportBatch.useMutation({
    onSuccess: async (res: {
      batchRef: string;
      filename: string;
      mimeType: string;
      content: string;
      paymentsCount: number;
      totalAmount: number;
      currency: string;
    }) => {
      triggerBrowserFileDownload(res.content, res.filename, res.mimeType);
      toast.success(
        `Lotul ${res.batchRef} (${res.paymentsCount} plăți · ${formatMoneyRo(res.totalAmount, res.currency)}) a fost descărcat.`
      );
      setSelectedIds([]);
      setDuplicateExportAlertOpen(false);
      await invalidateAll();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Eroare la generarea lotului bancar.");
    },
  });

  const saveImapMut = api.saveImapConfig.useMutation({
    onSuccess: async () => {
      toast.success(
        "Configurarea IMAP4rev1 TLS a fost salvată cu criptare AES-256-GCM."
      );
      setImapConfigOpen(false);
      setImapTestResultMsg(null);
      await imapQuery.refetch();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Nu s-a putut salva configurarea IMAP.");
    },
  });

  const testImapMut = api.testImap.useMutation({
    onSuccess: (res: { message: string }) => {
      setImapTestResultMsg({ ok: true, text: res.message });
      toast.success(res.message);
    },
    onError: (err: any) => {
      const msg = err?.message || "Testarea conexiunii IMAP a eșuat.";
      setImapTestResultMsg({ ok: false, text: msg });
      toast.error(msg);
    },
  });

  const syncImapMut = api.syncImapNow.useMutation({
    onSuccess: async (res: { message: string }) => {
      toast.success(res.message);
      await invalidateAll();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Eroare la sincronizarea IMAP.");
    },
  });

  const uploadInboxMut = api.uploadEmlOrPdfToInbox.useMutation({
    onSuccess: async (res: { message: string; matchedPaidCount: number }) => {
      if (res.matchedPaidCount > 0) {
        toast.success(res.message);
      } else {
        toast.info(res.message);
      }
      await invalidateAll();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Eroare la procesarea fișierelor .eml / .pdf.");
    },
  });

  // ─── Derived Data & Sorting (Batch Tab) ─────────────────────────────────────

  const enrichedPayables = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return payables
      .filter((row) => {
        if (!q) return true;
        return (
          row.supplierName.toLowerCase().includes(q) ||
          (row.supplierCui || "").toLowerCase().includes(q) ||
          row.invoiceNumber.toLowerCase().includes(q) ||
          row.effectiveIban.toLowerCase().includes(q) ||
          (row.trustedIban || "").toLowerCase().includes(q)
        );
      })
      .map((row) => ({
        ...row,
        guardSortRank:
          row.ibanSecurityStatus === "iban_mismatch"
            ? 0
            : row.ibanSecurityStatus === "missing_iban"
              ? 1
              : row.ibanSecurityStatus === "first_time"
                ? 2
                : 3,
      }));
  }, [payables, searchQuery]);

  const filteredPayables = useMemo(() => {
    if (guardFilter === "all") return enrichedPayables;
    return enrichedPayables.filter((r) => r.ibanSecurityStatus === guardFilter);
  }, [enrichedPayables, guardFilter]);

  const {
    sortedData: sortedPayables,
    handleSort: handleSortPayables,
    getSortIcon: getPayablesSortIcon,
  } = useTableSort(filteredPayables, "supplier_batch_payables_guard");

  const selectedPayableRows = useMemo(() => {
    const idSet = new Set(selectedIds);
    return payables.filter((p) => idSet.has(p.id));
  }, [payables, selectedIds]);

  const batchTotalsForKpi = useMemo(() => {
    const sourceRows =
      selectedPayableRows.length > 0 ? selectedPayableRows : enrichedPayables;
    const totals: Record<string, number> = {};
    for (const r of sourceRows) {
      totals[r.currency] =
        Math.round(((totals[r.currency] || 0) + r.remainingAmount) * 100) / 100;
    }
    return totals;
  }, [selectedPayableRows, enrichedPayables]);

  const batchKpiCounts = useMemo(() => {
    let verified = 0;
    let mismatch = 0;
    let firstTime = 0;
    let missing = 0;
    for (const r of enrichedPayables) {
      if (r.ibanSecurityStatus === "verified") verified += 1;
      else if (r.ibanSecurityStatus === "iban_mismatch") mismatch += 1;
      else if (r.ibanSecurityStatus === "first_time") firstTime += 1;
      else missing += 1;
    }
    return { verified, mismatch, firstTime, missing };
  }, [enrichedPayables]);

  // Auto-switch debtor account when user selects invoices in a specific currency (e.g. EUR -> UniCredit EUR)
  useEffect(() => {
    if (selectedPayableRows.length === 0 || debtorAccounts.length === 0) return;
    const selCurrency = selectedPayableRows[0].currency;
    const currentAcc = debtorAccounts.find(
      (a) => a.iban === selectedDebtorIban
    );
    if (currentAcc && currentAcc.currency !== selCurrency) {
      const matchingAcc = debtorAccounts.find(
        (a) => a.currency === selCurrency
      );
      if (matchingAcc) {
        setSelectedDebtorIban(matchingAcc.iban);
      }
    }
  }, [selectedPayableRows, debtorAccounts, selectedDebtorIban]);

  const selectableVisibleRows = useMemo(
    () =>
      sortedPayables.filter(
        (r) =>
          r.effectiveIban &&
          r.ibanMod97Valid &&
          r.ibanSecurityStatus !== "iban_mismatch"
      ),
    [sortedPayables]
  );

  const allVisibleSelected =
    selectableVisibleRows.length > 0 &&
    selectableVisibleRows.every((r) => selectedIds.includes(r.id));

  const toggleSelectAllVisible = () => {
    if (allVisibleSelected) {
      const removeSet = new Set(selectableVisibleRows.map((r) => r.id));
      setSelectedIds((prev) => prev.filter((id) => !removeSet.has(id)));
      return;
    }
    const targetCurrency =
      selectedPayableRows[0]?.currency ||
      selectableVisibleRows[0]?.currency ||
      "RON";
    const matchingCurrencyIds = selectableVisibleRows
      .filter((r) => r.currency === targetCurrency)
      .map((r) => r.id);
    setSelectedIds((prev) =>
      Array.from(new Set([...prev, ...matchingCurrencyIds]))
    );
  };

  const toggleRowSelection = (row: PayableRowItem) => {
    if (selectedIds.includes(row.id)) {
      setSelectedIds((prev) => prev.filter((id) => id !== row.id));
      return;
    }
    if (
      selectedPayableRows.length > 0 &&
      selectedPayableRows[0].currency !== row.currency
    ) {
      toast.warning(
        `Lotul curent conține facturi în ${selectedPayableRows[0].currency}. Exportă separat facturile în ${row.currency}.`
      );
      return;
    }
    setSelectedIds((prev) => [...prev, row.id]);
  };

  const openIbanVerificationModal = (row: PayableRowItem) => {
    setIbanDialogRow(row);
    setIbanDraftValue(row.invoiceIban || row.trustedIban || "");
    setApplyInvoiceOverride(false);
  };

  const handleRequestBatchExport = () => {
    if (selectedPayableRows.length === 0) {
      toast.info("Bifează cel puțin o factură din tabel pentru exportul lotului.");
      return;
    }
    if (!selectedDebtorIban) {
      setCustomDebtorModalOpen(true);
      return;
    }
    const mismatchRow = selectedPayableRows.find(
      (r) => r.ibanSecurityStatus === "iban_mismatch"
    );
    if (mismatchRow) {
      openIbanVerificationModal(mismatchRow);
      toast.warning(
        `Confirmă mai întâi noul cont pentru «${mismatchRow.supplierName}» înainte de export.`
      );
      return;
    }
    const missingRow = selectedPayableRows.find(
      (r) => !r.effectiveIban || !r.ibanMod97Valid
    );
    if (missingRow) {
      openIbanVerificationModal(missingRow);
      toast.warning(
        `Completează un cont valid Mod-97 pentru «${missingRow.supplierName}».`
      );
      return;
    }

    const hasAlreadyExported = selectedPayableRows.some(
      (r) => Boolean(r.alreadyExportedInBatchRef)
    );
    if (hasAlreadyExported) {
      setDuplicateExportAlertOpen(true);
      return;
    }

    exportBatchMut.mutate({
      invoiceIds: selectedPayableRows.map((r) => r.id),
      debtorIban: selectedDebtorIban,
      bankProfile,
      executionDate,
    });
  };

  // ─── Derived Data & Sorting (IMAP Tab) ──────────────────────────────────────

  const filteredImapLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return imapLogs
      .filter((item) => {
        if (imapFilter === "matched" && !item.matchedBankTxId) return false;
        if (imapFilter === "unmatched" && item.matchedBankTxId) return false;
        if (!q) return true;
        return (
          item.supplierName.toLowerCase().includes(q) ||
          (item.invoiceNumber || "").toLowerCase().includes(q) ||
          (item.fromAddress || "").toLowerCase().includes(q) ||
          (item.subject || "").toLowerCase().includes(q) ||
          item.attachmentName.toLowerCase().includes(q)
        );
      })
      .map((item) => ({
        ...item,
        matchedSortRank: item.matchedBankTxId ? 1 : 0,
      }));
  }, [imapLogs, imapFilter, searchQuery]);

  const {
    sortedData: sortedImapLogs,
    handleSort: handleSortImap,
    getSortIcon: getImapSortIcon,
  } = useTableSort(filteredImapLogs, "imap_external_invoices_inbox");

  const imapDynamicStats = useMemo(() => {
    const totalsByCurrency: Record<string, number> = {};
    let totalRon = 0;
    let matched = 0;
    for (const l of imapLogs) {
      if (l.amount > 0) {
        totalsByCurrency[l.currency] =
          Math.round(((totalsByCurrency[l.currency] || 0) + l.amount) * 100) /
          100;
        totalRon = Math.round((totalRon + l.amountRon) * 100) / 100;
      }
      if (l.matchedBankTxId) matched += 1;
    }
    return {
      totalCount: imapLogs.length,
      matchedCount: matched,
      unmatchedCount: Math.max(0, imapLogs.length - matched),
      totalRon,
      totalsByCurrency,
    };
  }, [imapLogs]);

  const handleFilesSelected = async (fileList: FileList | File[]) => {
    const arr = Array.from(fileList || []).filter((f) =>
      /\.(eml|pdf)$/i.test(f.name)
    );
    if (arr.length === 0) {
      toast.warning("Selectează fișiere email (.eml) sau facturi (.pdf).");
      return;
    }
    try {
      const encoded = await Promise.all(
        arr.slice(0, 15).map(async (file) => ({
          fileName: file.name,
          mimeType: file.type || undefined,
          base64Content: await readFileAsBase64(file),
        }))
      );
      uploadInboxMut.mutate({ files: encoded });
    } catch (err: any) {
      toast.error(err?.message || "Fișierul nu a putut fi citit.");
    }
  };

  // ─── Render Helpers ─────────────────────────────────────────────────────────

  const renderGuardStatusBadge = (row: PayableRowItem) => {
    if (row.ibanSecurityStatus === "iban_mismatch") {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-red-500/15 text-red-700 dark:bg-red-500/25 dark:text-red-300">
          <ShieldAlert className="w-3 h-3 shrink-0" />
          IBAN Schimbat!
        </span>
      );
    }
    if (row.ibanSecurityStatus === "verified" && row.ibanMod97Valid) {
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300">
          <ShieldCheck className="w-3 h-3 shrink-0" />
          Verificat
        </span>
      );
    }
    if (row.ibanSecurityStatus === "first_time") {
      if (!row.ibanMod97Valid) {
        return (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-red-500/15 text-red-700 dark:bg-red-500/25 dark:text-red-300">
            <AlertTriangle className="w-3 h-3 shrink-0" />
            Mod-97 Invalid
          </span>
        );
      }
      return (
        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-[#0071e3]/10 text-[#0071e3] dark:bg-[#0a84ff]/20 dark:text-[#64b5f6]">
          Furnizor nou
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/15 text-amber-800 dark:bg-amber-500/25 dark:text-amber-300">
        <AlertTriangle className="w-3 h-3 shrink-0" />
        Fără cont
      </span>
    );
  };

  const draftCleanIban = ibanDraftValue.replace(/[\s-]+/g, "").toUpperCase();
  const draftMod97Ok = isValidIbanMod97Client(draftCleanIban);

  return (
    <div className="p-3 sm:p-5 max-w-[1440px] mx-auto space-y-3.5 font-sans min-w-0">
      {/* Hidden file picker for .eml / .pdf inbox import */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".eml,.pdf,message/rfc822,application/pdf"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            void handleFilesSelected(e.target.files);
            e.target.value = "";
          }
        }}
      />

      {/* Top Header — Clean H1 (NO count subtitle) + Segmented Tabs + Circular Icon-Only Buttons */}
      <div className="flex items-center justify-between gap-2.5 flex-wrap min-w-0">
        <h1 className="text-[20px] sm:text-[24px] font-bold tracking-[-0.02em] text-[#1d1d1f] dark:text-[#f5f5f7] truncate order-1">
          Lot Plăți & Inbox Facturi Externe
        </h1>

        <div className="inline-flex items-center p-0.5 rounded-full bg-[#f2f2f7] dark:bg-[#2c2c2e] max-w-full overflow-x-auto order-3 md:order-2 md:mr-auto">
          <button
            type="button"
            onClick={() => handleSwitchTab("batch")}
            style={
              activeTab === "batch"
                ? { backgroundColor: "var(--tenant-theme-color, #0071e3)" }
                : undefined
            }
            className={`h-8 px-3.5 rounded-full text-[12.5px] font-semibold transition-colors cursor-pointer whitespace-nowrap touch-manipulation ${
              activeTab === "batch"
                ? "text-white shadow-xs"
                : "text-[#636366] dark:text-[#aeaeb2] hover:text-[#1d1d1f] dark:hover:text-white"
            }`}
          >
            Lot Plăți Furnizori
          </button>
          <button
            type="button"
            onClick={() => handleSwitchTab("imap")}
            style={
              activeTab === "imap"
                ? { backgroundColor: "var(--tenant-theme-color, #0071e3)" }
                : undefined
            }
            className={`h-8 px-3.5 rounded-full text-[12.5px] font-semibold transition-colors cursor-pointer whitespace-nowrap touch-manipulation ${
              activeTab === "imap"
                ? "text-white shadow-xs"
                : "text-[#636366] dark:text-[#aeaeb2] hover:text-[#1d1d1f] dark:hover:text-white"
            }`}
          >
            Inbox Email Facturi Externe
          </button>
        </div>

        {/* Circular Icon-Only Header Action Buttons */}
        <div className="flex items-center gap-2 shrink-0 order-2 md:order-3">
          {activeTab === "batch" ? (
            <>
              <button
                type="button"
                disabled={batchQuery.isFetching}
                onClick={() => batchQuery.refetch()}
                title="Reîncarcă facturile de plată și verificarea anti-fraudă"
                aria-label="Reîncarcă facturile de plată și verificarea anti-fraudă"
                className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                <RefreshCw
                  className={`w-4 h-4 ${batchQuery.isFetching ? "animate-spin" : ""}`}
                />
              </button>

              <button
                type="button"
                disabled={exportBatchMut.isPending}
                onClick={handleRequestBatchExport}
                title="Exportă lotul de plăți selectat (UniCredit / pain.001 / CSV)"
                aria-label="Exportă lotul de plăți selectat"
                style={{
                  backgroundColor: "var(--tenant-theme-color, #0071e3)",
                }}
                className="w-9 h-9 rounded-full text-white shadow-sm hover:opacity-95 disabled:opacity-60 inline-flex items-center justify-center cursor-pointer touch-manipulation"
              >
                {exportBatchMut.isPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4" />
                )}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => {
                  setImapTestResultMsg(null);
                  setImapConfigOpen(true);
                }}
                title="Configurare conexiune email IMAP4rev1 TLS"
                aria-label="Configurare conexiune email IMAP4rev1 TLS"
                className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                <Settings2 className="w-4 h-4" />
              </button>

              <button
                type="button"
                disabled={uploadInboxMut.isPending}
                onClick={() => fileInputRef.current?.click()}
                title="Încarcă email .eml sau factură externă .pdf"
                aria-label="Încarcă email .eml sau factură externă .pdf"
                className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                {uploadInboxMut.isPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Upload className="w-4 h-4" />
                )}
              </button>

              <button
                type="button"
                disabled={syncImapMut.isPending}
                onClick={() => {
                  if (!imapConfig?.configured) {
                    setImapConfigOpen(true);
                    toast.info(
                      "Configurează mai întâi serverul IMAP și parola de aplicație."
                    );
                    return;
                  }
                  syncImapMut.mutate();
                }}
                title="Sincronizează acum inbox-ul IMAP și cuplează cu cardul PSD2"
                aria-label="Sincronizează acum inbox-ul IMAP"
                style={{
                  backgroundColor: "var(--tenant-theme-color, #0071e3)",
                }}
                className="w-9 h-9 rounded-full text-white shadow-sm hover:opacity-95 disabled:opacity-60 inline-flex items-center justify-center cursor-pointer touch-manipulation"
              >
                <RefreshCw
                  className={`w-4 h-4 ${syncImapMut.isPending ? "animate-spin" : ""}`}
                />
              </button>
            </>
          )}
        </div>
      </div>

      {/* ═══════════════════════════════════════════════════════════════════════ */}
      {/* TAB 1: LOT PLĂȚI FURNIZORI (UniCredit BusinessNet + Gardian Anti-Fraudă) */}
      {/* ═══════════════════════════════════════════════════════════════════════ */}
      {activeTab === "batch" && (
        <>
          {/* 4 KPI Cards (Stacked multi-currency totals — RON on line 1, EUR/USD below) */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
            <button
              type="button"
              onClick={() => setGuardFilter("all")}
              className={`apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 text-left transition-all cursor-pointer touch-manipulation ${
                guardFilter === "all"
                  ? "ring-2 ring-[var(--tenant-theme-color,#0071e3)]/50"
                  : "hover:opacity-95"
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
                {selectedPayableRows.length > 0
                  ? `De plată selectate (${selectedPayableRows.length}/${enrichedPayables.length})`
                  : `De plată total (${enrichedPayables.length} facturi)`}
              </span>
              <StackedCurrencyAmounts totalsByCurrency={batchTotalsForKpi} />
            </button>

            <button
              type="button"
              onClick={() =>
                setGuardFilter((prev) =>
                  prev === "verified" ? "all" : "verified"
                )
              }
              className={`apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 text-left transition-all cursor-pointer touch-manipulation ${
                guardFilter === "verified"
                  ? "ring-2 ring-emerald-500/60"
                  : "hover:opacity-95"
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
                Verificate cu istoric bancar
              </span>
              <span className="text-[17px] sm:text-[19px] font-bold text-emerald-700 dark:text-emerald-400 tracking-[-0.02em] leading-tight">
                {batchKpiCounts.verified}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate w-full">
                Mod-97 valid · cont confirmat
              </span>
            </button>

            <button
              type="button"
              onClick={() =>
                setGuardFilter((prev) =>
                  prev === "iban_mismatch" ? "all" : "iban_mismatch"
                )
              }
              className={`apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 text-left transition-all cursor-pointer touch-manipulation ${
                guardFilter === "iban_mismatch"
                  ? "ring-2 ring-red-500/60"
                  : "hover:opacity-95"
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
                Alerte IBAN schimbat
              </span>
              <span
                className={`text-[17px] sm:text-[19px] font-bold tracking-[-0.02em] leading-tight ${
                  batchKpiCounts.mismatch > 0
                    ? "text-red-600 dark:text-red-400"
                    : "text-[#1d1d1f] dark:text-white"
                }`}
              >
                {batchKpiCounts.mismatch}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate w-full">
                Gardian anti-fraudă furnizori
              </span>
            </button>

            <button
              type="button"
              onClick={() => setShowExportHistory((prev) => !prev)}
              className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 text-left hover:opacity-95 transition-all cursor-pointer touch-manipulation"
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
                Loturi exportate
              </span>
              <span className="text-[17px] sm:text-[19px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
                {recentBatches.length}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate w-full">
                {recentBatches[0]
                  ? `Ultimul: ${recentBatches[0].batchRef}`
                  : "UniCredit pain.001 / CSV"}
              </span>
            </button>
          </div>

          {/* Bank Export Configuration Strip (Debtor Account + Format + Execution Date) */}
          <div className="apple-surface p-2.5 space-y-2.5 min-w-0 font-sans tabular-nums">
            <div className="grid grid-cols-1 md:grid-cols-12 gap-2 items-center min-w-0">
              <div className="md:col-span-5 min-w-0">
                <label className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 px-1">
                  Cont plătitor (firmă activă)
                </label>
                {debtorAccounts.length > 0 ? (
                  <Select
                    value={selectedDebtorIban}
                    onValueChange={(val) => {
                      if (val === "__custom__") {
                        setCustomDebtorDraft(selectedDebtorIban);
                        setCustomDebtorModalOpen(true);
                      } else {
                        setSelectedDebtorIban(val);
                      }
                    }}
                  >
                    <SelectTrigger className="w-full min-w-0 h-9 text-[13px] font-sans tabular-nums">
                      <SelectValue placeholder="Selectează contul plătitor" />
                    </SelectTrigger>
                    <SelectContent>
                      {debtorAccounts.map((acc) => (
                        <SelectItem key={acc.iban} value={acc.iban}>
                          {acc.bankName} ({acc.currency}) ·{" "}
                          {formatAccountBlocks(acc.iban)}
                          {acc.balance !== null
                            ? ` · Sold ${formatMoneyRo(acc.balance, acc.currency)}`
                            : ""}
                        </SelectItem>
                      ))}
                      <SelectItem value="__custom__">
                        Introdu alt cont plătitor…
                      </SelectItem>
                    </SelectContent>
                  </Select>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setCustomDebtorDraft(selectedDebtorIban);
                      setCustomDebtorModalOpen(true);
                    }}
                    className="apple-input w-full min-w-0 h-9 px-3 text-left text-[13px] flex items-center justify-between cursor-pointer touch-manipulation"
                  >
                    <span className="truncate">
                      {selectedDebtorIban
                        ? formatAccountBlocks(selectedDebtorIban)
                        : "Setează contul plătitor al firmei…"}
                    </span>
                    <Building2 className="w-4 h-4 text-[#8e8e93] shrink-0" />
                  </button>
                )}
              </div>

              <div className="md:col-span-4 min-w-0">
                <label className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 px-1">
                  Format fișier bancar
                </label>
                <Select
                  value={bankProfile}
                  onValueChange={(v) => setBankProfile(v as BankBatchProfile)}
                >
                  <SelectTrigger className="w-full min-w-0 h-9 text-[13px] font-sans">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="unicredit_pain001">
                      UniCredit BusinessNet XML pain.001
                    </SelectItem>
                    <SelectItem value="unicredit_businessnet_csv">
                      UniCredit BusinessNet CSV
                    </SelectItem>
                    <SelectItem value="standard_ro_csv">
                      CSV Standard Bănci RO (BT / ING / Raiffeisen)
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="md:col-span-3 min-w-0">
                <label className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 px-1">
                  Data execuției bancare
                </label>
                <input
                  type="date"
                  value={executionDate}
                  onChange={(e) => setExecutionDate(e.target.value)}
                  className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>
            </div>

            {/* Search & Guard Status Segmented Filter */}
            <div className="flex flex-col md:flex-row items-stretch md:items-center gap-2 pt-0.5 min-w-0">
              <div className="relative flex-1 min-w-0">
                <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  role="searchbox"
                  name="batch_imap_q"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-form-type="other"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Caută furnizor, CUI, factură sau cont..."
                  className="apple-input w-full min-w-0 h-9 pl-9 pr-9 text-[16px] md:text-[13px] font-sans touch-manipulation"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    title="Șterge căutarea"
                    aria-label="Șterge căutarea"
                    className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[#8e8e93] hover:text-[#1d1d1f] dark:hover:text-white absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer touch-manipulation"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 md:pb-0 min-w-0">
                {(
                  [
                    { value: "all", label: "Toate" },
                    { value: "verified", label: "Verificate" },
                    { value: "iban_mismatch", label: "IBAN Schimbat!" },
                    { value: "first_time", label: "Furnizor nou" },
                    { value: "missing_iban", label: "Fără cont" },
                  ] as Array<{ value: BatchGuardFilter; label: string }>
                ).map((pill) => {
                  const active = guardFilter === pill.value;
                  return (
                    <button
                      key={pill.value}
                      type="button"
                      onClick={() => setGuardFilter(pill.value)}
                      style={
                        active
                          ? {
                              backgroundColor:
                                pill.value === "iban_mismatch"
                                  ? "#dc2626"
                                  : "var(--tenant-theme-color, #0071e3)",
                            }
                          : undefined
                      }
                      className={`h-7 px-3 rounded-full text-[12px] font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 touch-manipulation ${
                        active
                          ? "text-white shadow-xs"
                          : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] hover:opacity-85"
                      }`}
                    >
                      {pill.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Sortable Payables Surface */}
          <div className="apple-surface overflow-hidden min-w-0">
            {batchQuery.isLoading ? (
              <div className="py-12 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
              </div>
            ) : sortedPayables.length === 0 ? (
              <div className="py-12 px-4 text-center text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                Nu există facturi furnizor neachitate pentru filtrele selectate.
              </div>
            ) : (
              <>
                {/* Mobile Card List (< 768px) */}
                <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07] font-sans tabular-nums">
                  {sortedPayables.map((row) => {
                    const checked = selectedIds.includes(row.id);
                    const disabledSelect =
                      row.ibanSecurityStatus === "iban_mismatch" ||
                      !row.effectiveIban ||
                      !row.ibanMod97Valid;

                    return (
                      <div
                        key={row.id}
                        className={`p-3.5 space-y-2 min-w-0 ${
                          row.ibanSecurityStatus === "iban_mismatch"
                            ? "bg-red-500/[0.04] dark:bg-red-500/[0.08]"
                            : checked
                              ? "bg-[#0071e3]/[0.04] dark:bg-[#0a84ff]/[0.08]"
                              : ""
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2 min-w-0">
                          <label className="flex items-start gap-2.5 min-w-0 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={disabledSelect}
                              onChange={() => toggleRowSelection(row)}
                              className="mt-1 w-4 h-4 rounded accent-[#0071e3] shrink-0"
                            />
                            <div className="min-w-0">
                              <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                                {row.supplierName}
                              </div>
                              <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                                {row.supplierCui
                                  ? `CUI ${row.supplierCui} · `
                                  : ""}
                                Factura {row.invoiceNumber}
                              </div>
                            </div>
                          </label>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {row.ibanSecurityStatus === "iban_mismatch" ? (
                              <button
                                type="button"
                                onClick={() => openIbanVerificationModal(row)}
                                title="Verifică și confirmă contul schimbat"
                                aria-label="Verifică și confirmă contul schimbat"
                                className="w-8 h-8 rounded-full bg-red-600 text-white inline-flex items-center justify-center shadow-xs cursor-pointer touch-manipulation"
                              >
                                <ShieldCheck className="w-3.5 h-3.5" />
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => openIbanVerificationModal(row)}
                                title="Editează sau confirmă contul furnizorului"
                                aria-label="Editează sau confirmă contul furnizorului"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                            )}

                            {row.fileUrl && (
                              <button
                                type="button"
                                onClick={() =>
                                  setPreviewDoc({
                                    title: `${row.supplierName} — ${row.invoiceNumber}`,
                                    pdfUrl: row.fileUrl!,
                                    filename:
                                      row.fileName ||
                                      `Factura_${row.invoiceNumber}.pdf`,
                                  })
                                }
                                title="Previzualizează PDF-ul facturii"
                                aria-label="Previzualizează PDF-ul facturii"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation"
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {renderGuardStatusBadge(row)}
                          {row.effectiveBankName && (
                            <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-black/[0.045] text-[#3a3a3c] dark:bg-white/[0.07] dark:text-[#d1d1d6]">
                              {row.effectiveBankName}
                            </span>
                          )}
                          {row.alreadyExportedInBatchRef && (
                            <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-amber-500/15 text-amber-800 dark:bg-amber-500/25 dark:text-amber-300">
                              Exportat: {row.alreadyExportedInBatchRef}
                            </span>
                          )}
                        </div>

                        {row.ibanSecurityStatus === "iban_mismatch" ? (
                          <div className="rounded-xl p-2.5 bg-red-500/10 dark:bg-red-500/15 text-[11.5px] space-y-1 min-w-0">
                            <div className="text-red-800 dark:text-red-200 font-semibold break-all">
                              Cont nou pe factură:{" "}
                              {formatAccountBlocks(row.invoiceIban)}
                            </div>
                            <div className="text-[#6e6e73] dark:text-[#d1d1d6] break-all">
                              Cont istoric plătit:{" "}
                              {formatAccountBlocks(row.trustedIban)}
                            </div>
                          </div>
                        ) : (
                          <div className="text-[12px] text-[#3a3a3c] dark:text-[#d1d1d6] break-all">
                            {row.effectiveIban
                              ? formatAccountBlocks(row.effectiveIban)
                              : "Niciun cont asociat furnizorului"}
                          </div>
                        )}

                        <div className="flex items-center justify-between gap-2 pt-0.5 text-[12px]">
                          <span
                            className={
                              row.daysOverdue > 0
                                ? "text-red-600 dark:text-red-400 font-semibold"
                                : "text-[#6e6e73] dark:text-[#98989d]"
                            }
                          >
                            Scadență {formatDateRo(row.dueDate)}
                            {row.daysOverdue > 0
                              ? ` (+${row.daysOverdue}z)`
                              : ""}
                          </span>
                          <span className="text-[14px] font-bold text-[#1d1d1f] dark:text-white">
                            {formatMoneyRo(row.remainingAmount, row.currency)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Desktop Sortable Table (>= 768px) — compact px-2.5 cells */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-sm border-collapse font-sans tabular-nums">
                    <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                      <tr>
                        <th className="px-2.5 py-2.5 w-9 text-center">
                          <input
                            type="checkbox"
                            checked={allVisibleSelected}
                            onChange={toggleSelectAllVisible}
                            aria-label="Selectează toate facturile verificate din listă"
                            className="w-4 h-4 rounded accent-[#0071e3] cursor-pointer"
                          />
                        </th>
                        <th
                          onClick={() => handleSortPayables("supplierName")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Furnizor {getPayablesSortIcon("supplierName")}
                        </th>
                        <th
                          onClick={() => handleSortPayables("invoiceNumber")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Factură {getPayablesSortIcon("invoiceNumber")}
                        </th>
                        <th
                          onClick={() => handleSortPayables("dueDate")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Scadență {getPayablesSortIcon("dueDate")}
                        </th>
                        <th
                          onClick={() => handleSortPayables("effectiveIban")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Cont Beneficiar {getPayablesSortIcon("effectiveIban")}
                        </th>
                        <th
                          onClick={() => handleSortPayables("guardSortRank")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Gardian Cont {getPayablesSortIcon("guardSortRank")}
                        </th>
                        <th
                          onClick={() => handleSortPayables("remainingAmount")}
                          className="px-2.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Rest Plată {getPayablesSortIcon("remainingAmount")}
                        </th>
                        <th className="px-2.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                          Acțiuni
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                      {sortedPayables.map((row) => {
                        const checked = selectedIds.includes(row.id);
                        const disabledSelect =
                          row.ibanSecurityStatus === "iban_mismatch" ||
                          !row.effectiveIban ||
                          !row.ibanMod97Valid;

                        return (
                          <tr
                            key={row.id}
                            className={`transition-colors ${
                              row.ibanSecurityStatus === "iban_mismatch"
                                ? "bg-red-500/[0.04] hover:bg-red-500/[0.07] dark:bg-red-500/[0.08]"
                                : checked
                                  ? "bg-[#0071e3]/[0.04] dark:bg-[#0a84ff]/[0.08]"
                                  : "hover:bg-black/[0.015] dark:hover:bg-white/[0.02]"
                            }`}
                          >
                            <td className="px-2.5 py-2.5 text-center align-middle">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={disabledSelect}
                                onChange={() => toggleRowSelection(row)}
                                aria-label={`Selectează factura ${row.invoiceNumber}`}
                                className="w-4 h-4 rounded accent-[#0071e3] cursor-pointer disabled:opacity-40"
                              />
                            </td>

                            <td className="px-2 py-2.5 align-middle max-w-[185px] xl:max-w-[210px]">
                              <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                {row.supplierName}
                              </div>
                              <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                                {row.supplierCui
                                  ? `CUI ${row.supplierCui}`
                                  : "Partener extern / fără CUI"}
                              </div>
                            </td>

                            <td className="px-2.5 py-2.5 align-middle whitespace-nowrap">
                              <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {row.invoiceNumber}
                              </div>
                              <div className="flex items-center gap-1.5 mt-0.5">
                                <span className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                                  Emisă {formatDateRo(row.issueDate)}
                                </span>
                                {row.alreadyExportedInBatchRef && (
                                  <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-800 dark:bg-amber-500/25 dark:text-amber-300">
                                    {row.alreadyExportedInBatchRef}
                                  </span>
                                )}
                              </div>
                            </td>

                            <td className="px-2.5 py-2.5 align-middle whitespace-nowrap">
                              <div className="text-[12.5px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {formatDateRo(row.dueDate)}
                              </div>
                              <div
                                className={`text-[11px] ${
                                  row.daysOverdue > 0
                                    ? "text-red-600 dark:text-red-400 font-semibold"
                                    : "text-[#6e6e73] dark:text-[#98989d]"
                                }`}
                              >
                                {row.daysOverdue > 0
                                  ? `Restantă +${row.daysOverdue} zile`
                                  : row.daysOverdue === 0
                                    ? "Scadentă azi"
                                    : `În ${Math.abs(row.daysOverdue)} zile`}
                              </div>
                            </td>

                            <td className="px-2 py-2.5 align-middle max-w-[235px] xl:max-w-[260px]">
                              {row.ibanSecurityStatus === "iban_mismatch" ? (
                                <div className="space-y-0.5">
                                  <div className="text-[12px] font-semibold text-red-700 dark:text-red-300 truncate">
                                    Nou: {formatAccountBlocks(row.invoiceIban)}
                                  </div>
                                  <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate">
                                    Istoric:{" "}
                                    {formatAccountBlocks(row.trustedIban)}
                                  </div>
                                </div>
                              ) : row.effectiveIban ? (
                                <div>
                                  <div className="text-[12.5px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                    {formatAccountBlocks(row.effectiveIban)}
                                  </div>
                                  <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate">
                                    {row.effectiveBankName || "Bancă SEPA"}
                                    {row.effectiveBic
                                      ? ` · BIC ${row.effectiveBic}`
                                      : ""}
                                  </div>
                                </div>
                              ) : (
                                <span className="text-[12px] text-[#8e8e93]">
                                  Cont nesetat
                                </span>
                              )}
                            </td>

                            <td className="px-2.5 py-2.5 align-middle whitespace-nowrap">
                              <div className="flex flex-col items-start gap-0.5">
                                {renderGuardStatusBadge(row)}
                                {row.trustedIbanSource &&
                                  row.ibanSecurityStatus === "verified" && (
                                    <span className="text-[10.5px] text-[#6e6e73] dark:text-[#98989d] pl-1">
                                      {trustedSourceLabel(row.trustedIbanSource)}
                                    </span>
                                  )}
                              </div>
                            </td>

                            <td className="px-2.5 py-2.5 align-middle text-right whitespace-nowrap">
                              <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-white">
                                {formatMoneyRo(
                                  row.remainingAmount,
                                  row.currency
                                )}
                              </div>
                              {row.paidAmount > 0 && (
                                <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                                  Achitat parțial{" "}
                                  {formatMoneyRo(row.paidAmount, row.currency)}
                                </div>
                              )}
                            </td>

                            <td className="px-2.5 py-2.5 align-middle text-right whitespace-nowrap">
                              <div className="inline-flex items-center justify-end gap-1.5">
                                {row.ibanSecurityStatus === "iban_mismatch" ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openIbanVerificationModal(row)
                                    }
                                    title="Verifică și confirmă contul schimbat (Anti-Fraudă)"
                                    aria-label="Verifică și confirmă contul schimbat"
                                    className="w-8 h-8 rounded-full bg-red-600 hover:bg-red-700 text-white inline-flex items-center justify-center shadow-xs cursor-pointer touch-manipulation"
                                  >
                                    <ShieldCheck className="w-3.5 h-3.5" />
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openIbanVerificationModal(row)
                                    }
                                    title="Editează sau verifică contul furnizorului"
                                    aria-label="Editează sau verifică contul furnizorului"
                                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>
                                )}

                                {row.fileUrl && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPreviewDoc({
                                        title: `${row.supplierName} — ${row.invoiceNumber}`,
                                        pdfUrl: row.fileUrl!,
                                        filename:
                                          row.fileName ||
                                          `Factura_${row.invoiceNumber}.pdf`,
                                      })
                                    }
                                    title="Previzualizează factura PDF"
                                    aria-label="Previzualizează factura PDF"
                                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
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
              </>
            )}
          </div>

          {/* Collapsible Recent Exported Batches History */}
          {recentBatches.length > 0 && (
            <div className="apple-surface overflow-hidden min-w-0 font-sans tabular-nums">
              <button
                type="button"
                onClick={() => setShowExportHistory((prev) => !prev)}
                className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-black/[0.015] dark:hover:bg-white/[0.02] cursor-pointer touch-manipulation"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <FileCheck2 className="w-4 h-4 text-[#0071e3] shrink-0" />
                  <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                    Istoric loturi bancare exportate ({recentBatches.length})
                  </span>
                </div>
                {showExportHistory ? (
                  <ChevronUp className="w-4 h-4 text-[#8e8e93] shrink-0" />
                ) : (
                  <ChevronDown className="w-4 h-4 text-[#8e8e93] shrink-0" />
                )}
              </button>

              {showExportHistory && (
                <div className="border-t border-black/[0.05] dark:border-white/[0.07]">
                  {/* Mobile list */}
                  <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07]">
                    {recentBatches.slice(0, 12).map((b) => (
                      <div key={b.id} className="p-3 space-y-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[13px] font-bold text-[#1d1d1f] dark:text-white">
                            {b.batchRef}
                          </span>
                          <span className="text-[13px] font-bold text-[#1d1d1f] dark:text-white">
                            {formatMoneyRo(b.totalAmount, b.currency)}
                          </span>
                        </div>
                        <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] break-words">
                          {bankProfileLabel(b.bankProfile)} · {b.paymentsCount}{" "}
                          plăți · {formatCompactAccount(b.debtorIban)}
                        </div>
                        <div className="text-[11px] text-[#8e8e93]">
                          {formatDateTimeRo(b.createdAt)}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Desktop table */}
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-sm border-collapse">
                      <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                        <tr>
                          <th className="px-2.5 py-2 text-left text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Referință Lot
                          </th>
                          <th className="px-2.5 py-2 text-left text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Format Bancar
                          </th>
                          <th className="px-2.5 py-2 text-left text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Cont Plătitor
                          </th>
                          <th className="px-2.5 py-2 text-center text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Plăți
                          </th>
                          <th className="px-2.5 py-2 text-right text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Valoare Lot
                          </th>
                          <th className="px-2.5 py-2 text-right text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Exportat la
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                        {recentBatches.slice(0, 15).map((b) => (
                          <tr key={b.id}>
                            <td className="px-2.5 py-2 text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {b.batchRef}
                            </td>
                            <td className="px-2.5 py-2 text-[12px] text-[#3a3a3c] dark:text-[#d1d1d6]">
                              {bankProfileLabel(b.bankProfile)}
                            </td>
                            <td className="px-2.5 py-2 text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                              {b.debtorBank ? `${b.debtorBank} · ` : ""}
                              {formatAccountBlocks(b.debtorIban)}
                            </td>
                            <td className="px-2.5 py-2 text-center text-[12.5px] font-medium">
                              {b.paymentsCount}
                            </td>
                            <td className="px-2.5 py-2 text-right text-[12.5px] font-bold text-[#1d1d1f] dark:text-white">
                              {formatMoneyRo(b.totalAmount, b.currency)}
                            </td>
                            <td className="px-2.5 py-2 text-right text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                              {formatDateTimeRo(b.createdAt)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}

      {/* ═══════════════════════════════════════════════════════════════════════ */}
      {/* TAB 2: INBOX EMAIL FACTURI EXTERNE (IMAP4rev1 TLS + Cuplare Card PSD2)  */}
      {/* ═══════════════════════════════════════════════════════════════════════ */}
      {activeTab === "imap" && (
        <>
          {/* Connection Status & Dropzone Strip */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingFiles(true);
            }}
            onDragLeave={() => setIsDraggingFiles(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingFiles(false);
              if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                void handleFilesSelected(e.dataTransfer.files);
              }
            }}
            className={`apple-surface p-3 transition-all min-w-0 ${
              isDraggingFiles
                ? "ring-2 ring-[var(--tenant-theme-color,#0071e3)] bg-[#0071e3]/[0.04]"
                : ""
            }`}
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 min-w-0">
              <div className="flex items-start sm:items-center gap-2.5 min-w-0">
                <div
                  className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 ${
                    imapConfig?.configured
                      ? "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                      : "bg-[#0071e3]/10 text-[#0071e3] dark:bg-[#0a84ff]/20 dark:text-[#409cff]"
                  }`}
                >
                  <Mail className="w-4 h-4" />
                </div>

                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                      {imapConfig?.configured
                        ? `${imapConfig.username} (${imapConfig.host}:${imapConfig.port} TLS)`
                        : "Conexiune IMAP4rev1 TLS neconfigurată încă"}
                    </span>
                    {imapConfig?.configured && (
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                          imapConfig.lastSyncStatus === "error"
                            ? "bg-red-500/15 text-red-700 dark:bg-red-500/25 dark:text-red-300"
                            : "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                        }`}
                      >
                        {imapConfig.lastSyncStatus === "error"
                          ? "Eroare ultimul sync"
                          : `Folder ${imapConfig.mailbox}`}
                      </span>
                    )}
                  </div>
                  <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] break-words">
                    {imapConfig?.lastSyncedAt
                      ? `Ultima sincronizare: ${formatDateTimeRo(imapConfig.lastSyncedAt)}${imapConfig.lastSyncMessage ? ` — ${imapConfig.lastSyncMessage}` : ""}`
                      : "Trage direct aici fișiere .eml / .pdf (OpenAI, Meta, Google, AWS, UltraMsg, Apple) sau conectează căsuța IMAP."}
                  </div>
                </div>
              </div>

              <div className="text-[11.5px] font-medium text-[#0071e3] dark:text-[#409cff] shrink-0">
                Dropzone .eml / .pdf activ
              </div>
            </div>
          </div>

          {/* 3 KPI Cards (Multi-currency stacked vertically) */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 font-sans tabular-nums">
            <button
              type="button"
              onClick={() => setImapFilter("all")}
              className={`apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 text-left transition-all cursor-pointer touch-manipulation ${
                imapFilter === "all"
                  ? "ring-2 ring-[var(--tenant-theme-color,#0071e3)]/50"
                  : "hover:opacity-95"
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
                Facturi preluate din email
              </span>
              <span className="text-[17px] sm:text-[19px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
                {imapDynamicStats.totalCount}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate w-full">
                Deduplicate SHA-256 · salvate în Arhivă
              </span>
            </button>

            <button
              type="button"
              onClick={() =>
                setImapFilter((prev) =>
                  prev === "matched" ? "all" : "matched"
                )
              }
              className={`apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 text-left transition-all cursor-pointer touch-manipulation ${
                imapFilter === "matched"
                  ? "ring-2 ring-emerald-500/60"
                  : "hover:opacity-95"
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
                Cuplate automat cu cardul PSD2
              </span>
              <span className="text-[17px] sm:text-[19px] font-bold text-emerald-700 dark:text-emerald-400 tracking-[-0.02em] leading-tight">
                {imapDynamicStats.matchedCount}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate w-full">
                Marcate Achitat & stinse din Documente Lipsă
              </span>
            </button>

            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 text-left">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
                Valoare echivalent RON (BNR)
              </span>
              <StackedCurrencyAmounts
                totalsByCurrency={imapDynamicStats.totalsByCurrency}
                primaryRonOverride={imapDynamicStats.totalRon}
              />
            </div>
          </div>

          {/* Search & Filter Toolbar */}
          <div className="apple-surface p-2.5 flex flex-col md:flex-row items-stretch md:items-center gap-2 min-w-0">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                role="searchbox"
                name="batch_imap_q"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Caută furnizor SaaS, subiect email, număr factură..."
                className="apple-input w-full min-w-0 h-9 pl-9 pr-9 text-[16px] md:text-[13px] font-sans touch-manipulation"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  title="Șterge căutarea"
                  aria-label="Șterge căutarea"
                  className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[#8e8e93] hover:text-[#1d1d1f] dark:hover:text-white absolute right-1.5 top-1/2 -translate-y-1/2 cursor-pointer touch-manipulation"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5 overflow-x-auto min-w-0">
              {(
                [
                  { value: "all", label: "Toate" },
                  { value: "matched", label: "Cuplate cu cardul PSD2" },
                  { value: "unmatched", label: "În așteptare cuplare" },
                ] as Array<{ value: ImapMatchFilter; label: string }>
              ).map((pill) => {
                const active = imapFilter === pill.value;
                return (
                  <button
                    key={pill.value}
                    type="button"
                    onClick={() => setImapFilter(pill.value)}
                    style={
                      active
                        ? {
                            backgroundColor:
                              "var(--tenant-theme-color, #0071e3)",
                          }
                        : undefined
                    }
                    className={`h-7 px-3 rounded-full text-[12px] font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 touch-manipulation ${
                      active
                        ? "text-white shadow-xs"
                        : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] hover:opacity-85"
                    }`}
                  >
                    {pill.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Imported Email Invoices Table / Mobile List */}
          <div className="apple-surface overflow-hidden min-w-0">
            {imapQuery.isLoading ? (
              <div className="py-12 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
              </div>
            ) : sortedImapLogs.length === 0 ? (
              <div className="py-12 px-4 text-center space-y-1.5">
                <Inbox className="w-7 h-7 text-[#8e8e93] mx-auto" />
                <div className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                  Nicio factură externă preluată încă pentru filtrele selectate.
                </div>
              </div>
            ) : (
              <>
                {/* Mobile Card List (< 768px) */}
                <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07] font-sans tabular-nums">
                  {sortedImapLogs.map((item) => (
                    <div key={item.id} className="p-3.5 space-y-2 min-w-0">
                      <div className="flex items-start justify-between gap-2 min-w-0">
                        <div className="min-w-0">
                          <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                            {item.supplierName}
                          </div>
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] break-words">
                            {item.invoiceNumber
                              ? `Factura ${item.invoiceNumber} · `
                              : ""}
                            {formatDateRo(item.issueDate)}
                          </div>
                        </div>

                        {item.fileUrl && (
                          <button
                            type="button"
                            onClick={() =>
                              setPreviewDoc({
                                title: `${item.supplierName}${item.invoiceNumber ? ` — ${item.invoiceNumber}` : ""}`,
                                pdfUrl: item.fileUrl!,
                                filename: item.attachmentName,
                              })
                            }
                            title="Previzualizează PDF-ul facturii externe"
                            aria-label="Previzualizează PDF-ul facturii externe"
                            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] shrink-0 cursor-pointer touch-manipulation"
                          >
                            <Eye className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>

                      {(item.subject || item.fromAddress) && (
                        <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] break-words">
                          {item.subject || item.fromAddress}
                        </div>
                      )}

                      <div>
                        {item.matchedTx ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300 max-w-full">
                            <CreditCard className="w-3 h-3 shrink-0" />
                            <span className="truncate">
                              Achitat {item.matchedTx.bankName} ·{" "}
                              {formatMoneyRo(
                                item.matchedTx.amount,
                                item.matchedTx.currency
                              )}{" "}
                              ({formatDateRo(item.matchedTx.txDate)})
                            </span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-black/[0.045] text-[#6e6e73] dark:bg-white/[0.07] dark:text-[#aeaeb2]">
                            În așteptare tranzacție card PSD2
                          </span>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2 pt-0.5">
                        <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                          {item.currency !== "RON"
                            ? `Curs BNR ${item.bnrRate.toFixed(4)} · ${formatMoneyRo(item.amountRon, "RON")}`
                            : "Monedă locală RON"}
                        </span>
                        <span className="text-[14px] font-bold text-[#1d1d1f] dark:text-white">
                          {formatMoneyRo(item.amount, item.currency)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Desktop Sortable Table (>= 768px) */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-sm border-collapse font-sans tabular-nums">
                    <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                      <tr>
                        <th
                          onClick={() => handleSortImap("supplierName")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Furnizor & Email {getImapSortIcon("supplierName")}
                        </th>
                        <th
                          onClick={() => handleSortImap("invoiceNumber")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Factură {getImapSortIcon("invoiceNumber")}
                        </th>
                        <th
                          onClick={() => handleSortImap("issueDate")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Dată {getImapSortIcon("issueDate")}
                        </th>
                        <th
                          onClick={() => handleSortImap("amount")}
                          className="px-2.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Valoare {getImapSortIcon("amount")}
                        </th>
                        <th
                          onClick={() => handleSortImap("amountRon")}
                          className="px-2.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Echivalent BNR {getImapSortIcon("amountRon")}
                        </th>
                        <th
                          onClick={() => handleSortImap("matchedSortRank")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Cuplare Card PSD2 {getImapSortIcon("matchedSortRank")}
                        </th>
                        <th className="px-2.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                          Acțiuni
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                      {sortedImapLogs.map((item) => (
                        <tr
                          key={item.id}
                          className="hover:bg-black/[0.015] dark:hover:bg-white/[0.02] transition-colors"
                        >
                          <td className="px-2.5 py-2.5 align-middle max-w-[260px]">
                            <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                              {item.supplierName}
                            </div>
                            <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate">
                              {item.subject ||
                                item.fromAddress ||
                                item.attachmentName}
                            </div>
                          </td>

                          <td className="px-2.5 py-2.5 align-middle whitespace-nowrap">
                            <div className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {item.invoiceNumber || "—"}
                            </div>
                            <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] max-w-[160px] truncate">
                              {item.attachmentName}
                            </div>
                          </td>

                          <td className="px-2.5 py-2.5 align-middle whitespace-nowrap text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {formatDateRo(item.issueDate)}
                          </td>

                          <td className="px-2.5 py-2.5 align-middle text-right whitespace-nowrap">
                            <span className="text-[13px] font-bold text-[#1d1d1f] dark:text-white">
                              {formatMoneyRo(item.amount, item.currency)}
                            </span>
                          </td>

                          <td className="px-2.5 py-2.5 align-middle text-right whitespace-nowrap">
                            <div className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {formatMoneyRo(item.amountRon, "RON")}
                            </div>
                            {item.currency !== "RON" && (
                              <div className="text-[10.5px] text-[#6e6e73] dark:text-[#98989d]">
                                Curs {item.bnrRate.toFixed(4)}
                              </div>
                            )}
                          </td>

                          <td className="px-2.5 py-2.5 align-middle max-w-[290px]">
                            {item.matchedTx ? (
                              <div className="space-y-0.5">
                                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300">
                                  <CheckCircle2 className="w-3 h-3 shrink-0" />
                                  Achitat {item.matchedTx.bankName} ·{" "}
                                  {formatMoneyRo(
                                    item.matchedTx.amount,
                                    item.matchedTx.currency
                                  )}
                                </span>
                                <div className="text-[10.5px] text-[#6e6e73] dark:text-[#98989d] truncate pl-1">
                                  {formatDateRo(item.matchedTx.txDate)} ·{" "}
                                  {item.matchedTx.rawDescription}
                                </div>
                              </div>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-black/[0.045] text-[#6e6e73] dark:bg-white/[0.07] dark:text-[#aeaeb2]">
                                În așteptare decontare card
                              </span>
                            )}
                          </td>

                          <td className="px-2.5 py-2.5 align-middle text-right whitespace-nowrap">
                            {item.fileUrl && (
                              <button
                                type="button"
                                onClick={() =>
                                  setPreviewDoc({
                                    title: `${item.supplierName}${item.invoiceNumber ? ` — ${item.invoiceNumber}` : ""}`,
                                    pdfUrl: item.fileUrl!,
                                    filename: item.attachmentName,
                                  })
                                }
                                title="Previzualizează PDF-ul facturii"
                                aria-label="Previzualizează PDF-ul facturii"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation"
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                            )}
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

      {/* ═══════════════════════════════════════════════════════════════════════ */}
      {/* MODAL 1: Anti-Fraud Supplier Account Confirmation / Edit (max-w-2xl)     */}
      {/* ═══════════════════════════════════════════════════════════════════════ */}
      <Dialog
        open={Boolean(ibanDialogRow)}
        onOpenChange={(open) => {
          if (!open) setIbanDialogRow(null);
        }}
      >
        <DialogContent className="max-w-2xl font-sans">
          <DialogHeader className="pr-14">
            <DialogTitle className="text-[17px] font-bold text-[#1d1d1f] dark:text-white">
              {ibanDialogRow?.ibanSecurityStatus === "iban_mismatch"
                ? "Gardian Anti-Fraudă — Verificare schimbare cont furnizor"
                : "Confirmare cont bancar furnizor"}
            </DialogTitle>
            <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
              {ibanDialogRow
                ? `${ibanDialogRow.supplierName}${ibanDialogRow.supplierCui ? ` (CUI ${ibanDialogRow.supplierCui})` : ""} · Factura ${ibanDialogRow.invoiceNumber}`
                : ""}
            </DialogDescription>
          </DialogHeader>

          {ibanDialogRow && (
            <div className="space-y-3.5 tabular-nums min-w-0">
              {ibanDialogRow.ibanSecurityStatus === "iban_mismatch" && (
                <div className="rounded-xl p-3.5 bg-red-500/10 dark:bg-red-500/15 border border-red-500/25 space-y-2">
                  <div className="flex items-center gap-2 text-red-700 dark:text-red-300 text-[13px] font-semibold">
                    <ShieldAlert className="w-4 h-4 shrink-0" />
                    Contul de pe factura curentă diferă de contul plătit anterior!
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        setIbanDraftValue(ibanDialogRow.trustedIban || "");
                        setApplyInvoiceOverride(true);
                      }}
                      className="rounded-xl p-2.5 text-left bg-white/80 dark:bg-black/25 border border-black/[0.08] dark:border-white/[0.1] hover:border-emerald-500 transition-colors cursor-pointer"
                    >
                      <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                        Cont istoric verificat (
                        {trustedSourceLabel(ibanDialogRow.trustedIbanSource)})
                      </div>
                      <div className="text-[12.5px] font-bold text-[#1d1d1f] dark:text-white mt-0.5 break-all">
                        {formatAccountBlocks(ibanDialogRow.trustedIban)}
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setIbanDraftValue(ibanDialogRow.invoiceIban || "");
                        setApplyInvoiceOverride(false);
                      }}
                      className="rounded-xl p-2.5 text-left bg-white/80 dark:bg-black/25 border border-red-500/35 hover:border-red-500 transition-colors cursor-pointer"
                    >
                      <div className="text-[11px] font-semibold text-red-700 dark:text-red-300">
                        Cont nou solicitat pe factură
                      </div>
                      <div className="text-[12.5px] font-bold text-[#1d1d1f] dark:text-white mt-0.5 break-all">
                        {formatAccountBlocks(ibanDialogRow.invoiceIban)}
                      </div>
                    </button>
                  </div>
                </div>
              )}

              <div className="space-y-1.5">
                <label className="block text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Cont beneficiar aprobat pentru plată (ISO 13616 Mod-97)
                </label>
                <input
                  type="text"
                  autoComplete="one-time-code"
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-form-type="other"
                  value={ibanDraftValue}
                  onChange={(e) =>
                    setIbanDraftValue(e.target.value.toUpperCase())
                  }
                  placeholder="RO00 XXXX 0000 0000 0000 0000"
                  className="apple-input w-full h-10 px-3 text-[16px] md:text-[13.5px] font-sans tabular-nums"
                />
                <div className="flex items-center justify-between gap-2 text-[11.5px]">
                  {draftCleanIban.length === 0 ? (
                    <span className="text-[#8e8e93]">
                      Introdu contul bancar al furnizorului (24 caractere pentru RO).
                    </span>
                  ) : draftMod97Ok ? (
                    <span className="text-emerald-700 dark:text-emerald-400 font-medium inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Cifră de control ISO 13616 Mod-97 validă
                    </span>
                  ) : (
                    <span className="text-red-600 dark:text-red-400 font-medium inline-flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      Cifră de control Mod-97 invalidă ({draftCleanIban.length}{" "}
                      caractere)
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}

          <DialogFooter className="gap-2 pt-2">
            <button
              type="button"
              onClick={() => setIbanDialogRow(null)}
              className="h-9 px-4 rounded-full text-[13px] font-semibold bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              Anulează
            </button>
            <button
              type="button"
              disabled={!draftMod97Ok || confirmIbanMut.isPending}
              onClick={() => {
                if (!ibanDialogRow) return;
                const shouldOverrideInvoice =
                  applyInvoiceOverride ||
                  Boolean(
                    ibanDialogRow.invoiceIban &&
                      ibanDialogRow.invoiceIban !== draftCleanIban
                  );
                confirmIbanMut.mutate({
                  supplierCui: ibanDialogRow.supplierCui,
                  supplierName: ibanDialogRow.supplierName,
                  iban: draftCleanIban,
                  overrideInvoiceId: shouldOverrideInvoice
                    ? ibanDialogRow.id
                    : undefined,
                });
              }}
              style={{
                backgroundColor: "var(--tenant-theme-color, #0071e3)",
              }}
              className="h-9 px-4 rounded-full text-[13px] font-semibold text-white shadow-xs disabled:opacity-50 inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation"
            >
              {confirmIbanMut.isPending && (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              )}
              Confirmă contul verificat
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ═══════════════════════════════════════════════════════════════════════ */}
      {/* MODAL 2: Custom Debtor Bank Account Entry (max-w-2xl)                   */}
      {/* ═══════════════════════════════════════════════════════════════════════ */}
      <Dialog
        open={customDebtorModalOpen}
        onOpenChange={setCustomDebtorModalOpen}
      >
        <DialogContent className="max-w-2xl font-sans">
          <DialogHeader className="pr-14">
            <DialogTitle className="text-[17px] font-bold text-[#1d1d1f] dark:text-white">
              Cont plătitor pentru lotul bancar
            </DialogTitle>
            <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
              Introdu contul bancar al firmei din care se vor iniția plățile în UniCredit BusinessNet sau internet banking.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5 tabular-nums">
            <label className="block text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
              Cont plătitor firmă
            </label>
            <input
              type="text"
              autoComplete="one-time-code"
              data-lpignore="true"
              data-1p-ignore="true"
              data-form-type="other"
              value={customDebtorDraft}
              onChange={(e) =>
                setCustomDebtorDraft(e.target.value.toUpperCase())
              }
              placeholder="RO31 BACX 0000 0000 0000 0000"
              className="apple-input w-full h-10 px-3 text-[16px] md:text-[13.5px] font-sans tabular-nums"
            />
          </div>

          <DialogFooter className="gap-2">
            <button
              type="button"
              onClick={() => setCustomDebtorModalOpen(false)}
              className="h-9 px-4 rounded-full text-[13px] font-semibold bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
            >
              Anulează
            </button>
            <button
              type="button"
              onClick={() => {
                const clean = customDebtorDraft
                  .replace(/[\s-]+/g, "")
                  .toUpperCase();
                if (!isValidIbanMod97Client(clean)) {
                  toast.error(
                    "Contul plătitor introdus nu trece validarea cifrei de control Mod-97."
                  );
                  return;
                }
                setSelectedDebtorIban(clean);
                setCustomDebtorModalOpen(false);
              }}
              style={{
                backgroundColor: "var(--tenant-theme-color, #0071e3)",
              }}
              className="h-9 px-4 rounded-full text-[13px] font-semibold text-white cursor-pointer"
            >
              Selectează contul
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ═══════════════════════════════════════════════════════════════════════ */}
      {/* MODAL 3: IMAP4rev1 over TLS Configuration Dialog (max-w-2xl)            */}
      {/* ═══════════════════════════════════════════════════════════════════════ */}
      <Dialog open={imapConfigOpen} onOpenChange={setImapConfigOpen}>
        <DialogContent className="max-w-2xl font-sans max-h-[90vh] overflow-y-auto">
          <DialogHeader className="pr-14">
            <DialogTitle className="text-[17px] font-bold text-[#1d1d1f] dark:text-white">
              Configurare Inbox Email Facturi Externe (IMAP4rev1 TLS)
            </DialogTitle>
            <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
              Conectează adresa unde primești facturile SaaS (OpenAI, Anthropic, Meta, Google, AWS, Railway, UltraMsg). Parola de aplicație este criptată AES-256-GCM.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              {IMAP_PROVIDER_PRESETS.map((preset) => (
                <button
                  key={preset.host}
                  type="button"
                  onClick={() =>
                    setImapForm((prev) => ({
                      ...prev,
                      host: preset.host,
                      port: String(preset.port),
                      useTls: true,
                    }))
                  }
                  className={`h-7 px-3 rounded-full text-[11.5px] font-semibold transition-colors cursor-pointer ${
                    imapForm.host === preset.host
                      ? "bg-[#0071e3] text-white"
                      : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7]"
                  }`}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div className="sm:col-span-2">
                <label className="block text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] mb-1">
                  Server IMAP public
                </label>
                <input
                  type="text"
                  value={imapForm.host}
                  onChange={(e) =>
                    setImapForm((p) => ({ ...p, host: e.target.value }))
                  }
                  placeholder="imap.gmail.com"
                  className="apple-input w-full h-9 px-3 text-[16px] md:text-[13px]"
                />
              </div>

              <div>
                <label className="block text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] mb-1">
                  Port TLS
                </label>
                <input
                  type="number"
                  value={imapForm.port}
                  onChange={(e) =>
                    setImapForm((p) => ({ ...p, port: e.target.value }))
                  }
                  className="apple-input w-full h-9 px-3 text-[16px] md:text-[13px] tabular-nums"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] mb-1">
                  Adresă email / Utilizator
                </label>
                <input
                  type="email"
                  autoComplete="off"
                  value={imapForm.username}
                  onChange={(e) =>
                    setImapForm((p) => ({ ...p, username: e.target.value }))
                  }
                  placeholder="facturi@companie.ro"
                  className="apple-input w-full h-9 px-3 text-[16px] md:text-[13px]"
                />
              </div>

              <div>
                <label className="block text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] mb-1">
                  Parolă aplicație (App Password)
                </label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={imapForm.password}
                  onChange={(e) =>
                    setImapForm((p) => ({ ...p, password: e.target.value }))
                  }
                  placeholder={
                    imapConfig?.hasSavedPassword
                      ? "•••••••• (salvată criptat)"
                      : "xxxx xxxx xxxx xxxx"
                  }
                  className="apple-input w-full h-9 px-3 text-[16px] md:text-[13px]"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] mb-1">
                  Folder căsuță email
                </label>
                <input
                  type="text"
                  value={imapForm.mailbox}
                  onChange={(e) =>
                    setImapForm((p) => ({ ...p, mailbox: e.target.value }))
                  }
                  placeholder="INBOX"
                  className="apple-input w-full h-9 px-3 text-[16px] md:text-[13px]"
                />
              </div>

              <div>
                <label className="block text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] mb-1">
                  Zile scanate în urmă
                </label>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={imapForm.lookbackDays}
                  onChange={(e) =>
                    setImapForm((p) => ({
                      ...p,
                      lookbackDays: e.target.value,
                    }))
                  }
                  className="apple-input w-full h-9 px-3 text-[16px] md:text-[13px] tabular-nums"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="block text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] mb-1">
                  Filtru expeditori (opțional, separați prin virgulă)
                </label>
                <input
                  type="text"
                  value={imapForm.senderFilter}
                  onChange={(e) =>
                    setImapForm((p) => ({
                      ...p,
                      senderFilter: e.target.value,
                    }))
                  }
                  placeholder="openai.com, ultramsg.com, stripe.com"
                  className="apple-input w-full h-9 px-3 text-[16px] md:text-[13px]"
                />
              </div>

              <div>
                <label className="block text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] mb-1">
                  Filtru subiect (opțional)
                </label>
                <input
                  type="text"
                  value={imapForm.subjectFilter}
                  onChange={(e) =>
                    setImapForm((p) => ({
                      ...p,
                      subjectFilter: e.target.value,
                    }))
                  }
                  placeholder="Invoice, Receipt, Factura"
                  className="apple-input w-full h-9 px-3 text-[16px] md:text-[13px]"
                />
              </div>
            </div>

            {imapTestResultMsg && (
              <div
                className={`rounded-xl p-2.5 text-[12px] font-medium ${
                  imapTestResultMsg.ok
                    ? "bg-emerald-500/12 text-emerald-800 dark:text-emerald-300"
                    : "bg-red-500/12 text-red-700 dark:text-red-300"
                }`}
              >
                {imapTestResultMsg.text}
              </div>
            )}
          </div>

          <DialogFooter className="gap-2 pt-2">
            <button
              type="button"
              disabled={testImapMut.isPending}
              onClick={() =>
                testImapMut.mutate({
                  host: imapForm.host.trim(),
                  port: parseInt(imapForm.port, 10) || 993,
                  useTls: imapForm.useTls,
                  username: imapForm.username.trim(),
                  password: imapForm.password.trim() || undefined,
                  mailbox: imapForm.mailbox.trim() || "INBOX",
                })
              }
              className="h-9 px-4 rounded-full text-[13px] font-semibold bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation"
            >
              {testImapMut.isPending && (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              )}
              Testează conexiunea
            </button>

            <button
              type="button"
              disabled={saveImapMut.isPending}
              onClick={() =>
                saveImapMut.mutate({
                  host: imapForm.host.trim(),
                  port: parseInt(imapForm.port, 10) || 993,
                  useTls: imapForm.useTls,
                  username: imapForm.username.trim(),
                  password: imapForm.password.trim() || undefined,
                  mailbox: imapForm.mailbox.trim() || "INBOX",
                  senderFilter: imapForm.senderFilter.trim() || null,
                  subjectFilter: imapForm.subjectFilter.trim() || null,
                  lookbackDays: parseInt(imapForm.lookbackDays, 10) || 30,
                  isEnabled: imapForm.isEnabled,
                })
              }
              style={{
                backgroundColor: "var(--tenant-theme-color, #0071e3)",
              }}
              className="h-9 px-4 rounded-full text-[13px] font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation"
            >
              {saveImapMut.isPending && (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              )}
              Salvează configurarea
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ═══════════════════════════════════════════════════════════════════════ */}
      {/* ALERT DIALOG: Re-export Warning for Previously Exported Invoices        */}
      {/* ═══════════════════════════════════════════════════════════════════════ */}
      <AlertDialog
        open={duplicateExportAlertOpen}
        onOpenChange={setDuplicateExportAlertOpen}
      >
        <AlertDialogContent className="max-w-2xl font-sans">
          <AlertDialogHeader className="pr-14">
            <AlertDialogTitle>
              Unele facturi selectate au fost deja incluse într-un lot anterior
            </AlertDialogTitle>
            <AlertDialogDescription>
              Cel puțin o factură selectată apare într-un fișier bancar exportat recent. Confirmă doar dacă dorești regenerarea fișierului pentru încărcare în bancă (evită dubla plată în UniCredit BusinessNet).
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full">
              Anulează
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                exportBatchMut.mutate({
                  invoiceIds: selectedPayableRows.map((r) => r.id),
                  debtorIban: selectedDebtorIban,
                  bankProfile,
                  executionDate,
                })
              }
              style={{
                backgroundColor: "var(--tenant-theme-color, #0071e3)",
              }}
              className="rounded-full text-white"
            >
              Generează fișierul bancar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* PDF Quick-Look Preview Modal */}
      <DocumentModalPreview
        isOpen={Boolean(previewDoc)}
        onClose={() => setPreviewDoc(null)}
        title={previewDoc?.title || "Previzualizare factură"}
        pdfUrl={previewDoc?.pdfUrl || null}
        filename={previewDoc?.filename}
        type="invoice"
      />
    </div>
  );
}
