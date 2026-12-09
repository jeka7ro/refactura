import { useEffect, useMemo, useState } from "react";
import { useLocation, useSearch } from "wouter";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Eye,
  FolderArchive,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Unlock,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { buildAuthenticatedPdfFetchInit } from "@/components/MobilePdfCanvasViewer";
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
import { Checkbox } from "@/components/ui/checkbox";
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

type ActiveModuleTab = "closing" | "watchdog";

type ChecklistStatus = "ok" | "warning" | "blocked";

interface ChecklistItemDto {
  key:
    | "bank_continuity"
    | "missing_bank_docs"
    | "spv_emitted_validation"
    | "fx_and_receipts"
    | "saga_and_summary";
  title: string;
  status: ChecklistStatus;
  summary: string;
  targetHref: string;
  metrics: Record<string, any>;
}

interface BankContinuityAccountDto {
  accountKey: string;
  bankName: string;
  iban: string | null;
  currency: string;
  statementsCount: number;
  openingBalance: number | null;
  closingBalance: number | null;
  totalDebit: number;
  totalCredit: number;
  netDiff: number;
  prevMonthClosingBalance: number | null;
  isContinuous: boolean;
  gapNotes: string[];
}

interface MonthEndClosingDto {
  monthKey: string;
  prevMonthKey: string;
  availableMonths: string[];
  readinessScore: number;
  overallStatus: "ready" | "attention" | "blocked";
  closure: {
    status: "open" | "closed";
    closedAt: string | null;
    closedByEmail: string | null;
    notes: string | null;
    updatedAt: string | null;
  };
  checklist: ChecklistItemDto[];
  bankAccounts: BankContinuityAccountDto[];
  summary: {
    emittedNetRon: number;
    emittedVatRon: number;
    emittedGrossRon: number;
    emittedCount: number;
    emittedByCurrency: Record<string, number>;
    receivedNetRon: number;
    receivedVatRon: number;
    receivedGrossRon: number;
    receivedCount: number;
    receivedSpvCount: number;
    receivedExternalCount: number;
    receivedByCurrency: Record<string, number>;
    fiscalReceiptsGrossRon: number;
    fiscalReceiptsVatRon: number;
    fiscalReceiptsCount: number;
    bankStatementsCount: number;
    missingBankDocsCount: number;
    missingBankDocsRonApprox: number;
    bankCoveragePercent: number;
  };
}

type SpvWatchdogState =
  | "validated"
  | "in_processing"
  | "draft_warning"
  | "spv_error"
  | "breached"
  | "due_today"
  | "urgent"
  | "within_window";

interface SpvWatchdogItemDto {
  id: number;
  series: string;
  number: string;
  fullNumber: string;
  clientName: string;
  clientCUI: string | null;
  clientCountry: string;
  issueDate: string;
  legalDeadlineDate: string;
  daysRemaining: number;
  currency: string;
  subtotal: number;
  totalVAT: number;
  total: number;
  totalRon: number;
  status: string;
  spvStatus: string;
  spvIndex: string | null;
  spvError: string | null;
  spvSentAt: string | null;
  watchdogState: SpvWatchdogState;
  canTransmitToSpv: boolean;
}

interface SpvWatchdogResponseDto {
  todayIso: string;
  items: SpvWatchdogItemDto[];
  kpis: {
    breachedCount: number;
    dueTodayCount: number;
    urgentCount: number;
    errorCount: number;
    inProcessingCount: number;
    draftCount: number;
    withinWindowCount: number;
    validatedThisMonthCount: number;
    totalAtRiskRon: number;
    atRiskByCurrency: Record<string, number>;
  };
}

type WatchdogFilterMode =
  | "actionable"
  | "critical"
  | "urgent"
  | "drafts"
  | "validated"
  | "all";

function currentMonthIsoLocal(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function formatMoneyRo(amount: number | null | undefined, currency = "RON"): string {
  const safe = typeof amount === "number" && Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatMonthRo(ym?: string | null): string {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || "—";
  const [y, m] = ym.split("-").map(Number);
  const dt = new Date(y, m - 1, 1);
  const label = dt.toLocaleDateString("ro-RO", {
    month: "long",
    year: "numeric",
  });
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function maskAccountNumber(raw?: string | null): string {
  if (!raw) return "Cont nespecificat";
  const clean = String(raw).replace(/\s+/g, "").toUpperCase();
  if (clean.length <= 12) return clean;
  return `${clean.slice(0, 6)}…${clean.slice(-4)}`;
}

/**
 * Ensures RON is always displayed on line 1, with EUR / USD / other currencies
 * stacked on separate vertical lines below (never joined on one line).
 */
function buildVerticalCurrencyLines(
  byCurrency?: Record<string, number> | null
): Array<[string, number]> {
  const map = byCurrency || {};
  const ronVal = Number(map.RON || 0);
  const lines: Array<[string, number]> = [["RON", ronVal]];

  const priorityOrder = ["EUR", "USD", "GBP", "CHF"];
  const seen = new Set<string>(["RON"]);

  for (const code of priorityOrder) {
    const val = Number(map[code] || 0);
    if (Math.abs(val) > 0.004) {
      lines.push([code, val]);
      seen.add(code);
    }
  }

  for (const [rawCode, rawVal] of Object.entries(map)) {
    const code = rawCode.toUpperCase();
    if (seen.has(code)) continue;
    const val = Number(rawVal || 0);
    if (Math.abs(val) > 0.004) {
      lines.push([code, val]);
      seen.add(code);
    }
  }

  return lines;
}

function watchdogSortSeverity(state: SpvWatchdogState): number {
  switch (state) {
    case "spv_error":
      return 1;
    case "due_today":
      return 2;
    case "breached":
      return 3;
    case "urgent":
      return 4;
    case "within_window":
      return 5;
    case "in_processing":
      return 6;
    case "draft_warning":
      return 7;
    case "validated":
      return 8;
    default:
      return 9;
  }
}

function getWatchdogBadgeMeta(item: SpvWatchdogItemDto): {
  label: string;
  deadlineBadge: string;
  pillClass: string;
  deadlineClass: string;
} {
  const absDays = Math.abs(item.daysRemaining);
  switch (item.watchdogState) {
    case "spv_error":
      return {
        label: "Eroare SPV",
        deadlineBadge:
          item.daysRemaining < 0
            ? `Depășit cu ${absDays} ${absDays === 1 ? "zi" : "zile"}`
            : item.daysRemaining === 0
              ? "Limită AZI"
              : `${item.daysRemaining} ${item.daysRemaining === 1 ? "zi rămasă" : "zile rămase"}`,
        pillClass:
          "bg-red-500/15 text-red-700 dark:bg-red-500/20 dark:text-red-300",
        deadlineClass: "text-red-600 dark:text-red-400 font-semibold",
      };
    case "breached":
      return {
        label: "Termen depășit",
        deadlineBadge: `Depășit cu ${absDays} ${absDays === 1 ? "zi" : "zile"}`,
        pillClass:
          "bg-red-500/15 text-red-700 dark:bg-red-500/20 dark:text-red-300",
        deadlineClass: "text-red-600 dark:text-red-400 font-semibold",
      };
    case "due_today":
      return {
        label: "Scadent AZI",
        deadlineBadge: "Ultima zi legală",
        pillClass:
          "bg-red-500/15 text-red-700 dark:bg-red-500/20 dark:text-red-300",
        deadlineClass: "text-red-600 dark:text-red-400 font-semibold",
      };
    case "urgent":
      return {
        label: "Urgent (≤2 zile)",
        deadlineBadge: `Mai ${item.daysRemaining === 1 ? "este 1 zi" : `sunt ${item.daysRemaining} zile`}`,
        pillClass:
          "bg-amber-500/15 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
        deadlineClass: "text-amber-600 dark:text-amber-400 font-semibold",
      };
    case "within_window":
      return {
        label: "În termen (netransmisă)",
        deadlineBadge: `Mai sunt ${item.daysRemaining} zile`,
        pillClass:
          "bg-sky-500/15 text-sky-700 dark:bg-sky-500/20 dark:text-sky-300",
        deadlineClass: "text-[#6e6e73] dark:text-[#98989d]",
      };
    case "in_processing":
      return {
        label: "În procesare ANAF",
        deadlineBadge: item.spvIndex ? `Index ${item.spvIndex}` : "Transmisă",
        pillClass:
          "bg-blue-500/15 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300",
        deadlineClass: "text-blue-600 dark:text-blue-400",
      };
    case "draft_warning":
      return {
        label: "Ciornă nefinalizată",
        deadlineBadge:
          item.daysRemaining < 0
            ? `Ciornă veche (${absDays} zile)`
            : `Limită ${formatDateRo(item.legalDeadlineDate)}`,
        pillClass:
          "bg-black/[0.06] dark:bg-white/[0.1] text-[#636366] dark:text-[#d1d1d6]",
        deadlineClass: "text-[#6e6e73] dark:text-[#98989d]",
      };
    case "validated":
    default:
      return {
        label: "Validată SPV",
        deadlineBadge: item.spvIndex ? `Index ${item.spvIndex}` : "Validată",
        pillClass:
          "bg-emerald-500/15 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
        deadlineClass: "text-emerald-700 dark:text-emerald-400",
      };
  }
}

export default function InchidereLunaSiWatchdogPage() {
  const [, navigate] = useLocation();
  const searchString = useSearch();
  const utils = trpc.useUtils();

  const closingWatchdogApi = (trpc as any).monthEndAndSpvWatchdog;

  const [activeTab, setActiveTab] = useState<ActiveModuleTab>(() => {
    try {
      const params = new URLSearchParams(searchString || "");
      return params.get("tab") === "watchdog" ? "watchdog" : "closing";
    } catch {
      return "closing";
    }
  });

  useEffect(() => {
    try {
      const params = new URLSearchParams(searchString || "");
      const urlTab: ActiveModuleTab =
        params.get("tab") === "watchdog" ? "watchdog" : "closing";
      setActiveTab((prev) => (prev !== urlTab ? urlTab : prev));
    } catch {
      // ignore malformed URL search
    }
  }, [searchString]);

  const handleSwitchTab = (nextTab: ActiveModuleTab) => {
    setActiveTab(nextTab);
    setSearch("");
    if (nextTab === "watchdog") {
      navigate("/inchidere-luna-spv?tab=watchdog", { replace: true });
    } else {
      navigate("/inchidere-luna-spv", { replace: true });
    }
  };

  const [selectedMonth, setSelectedMonth] = useState<string>(() =>
    currentMonthIsoLocal()
  );
  const [search, setSearch] = useState<string>("");
  const [watchdogFilter, setWatchdogFilter] =
    useState<WatchdogFilterMode>("actionable");

  // Month lock/reopen modal state
  const [closureDialogOpen, setClosureDialogOpen] = useState(false);
  const [closureNotes, setClosureNotes] = useState("");

  // ZIP download loading state
  const [downloadingZip, setDownloadingZip] = useState(false);

  // Batch & single SPV transmission state
  const [selectedInvoiceIds, setSelectedInvoiceIds] = useState<Set<number>>(
    () => new Set()
  );
  const [batchConfirmOpen, setBatchConfirmOpen] = useState(false);
  const [batchCandidateIds, setBatchCandidateIds] = useState<number[]>([]);
  const [batchSending, setBatchSending] = useState(false);
  const [sendingSingleId, setSendingSingleId] = useState<number | null>(null);

  const closingQuery = closingWatchdogApi.getMonthClosing.useQuery(
    { monthKey: selectedMonth },
    { refetchOnWindowFocus: false }
  );

  const watchdogQuery = closingWatchdogApi.getSpvWatchdog.useQuery(
    { syncAlerts: true },
    { refetchOnWindowFocus: false }
  );

  const closingData: MonthEndClosingDto | undefined = closingQuery.data;
  const watchdogData: SpvWatchdogResponseDto | undefined = watchdogQuery.data;

  const setMonthStatusMut = closingWatchdogApi.setMonthStatus.useMutation({
    onSuccess: async (updated: MonthEndClosingDto) => {
      setClosureDialogOpen(false);
      if (updated?.closure?.status === "closed") {
        toast.success(
          `Luna contabilă ${formatMonthRo(updated.monthKey)} a fost marcată ca închisă.`
        );
      } else {
        toast.success(
          `Luna contabilă ${formatMonthRo(updated?.monthKey || selectedMonth)} a fost redeschisă.`
        );
      }
      await closingQuery.refetch();
    },
    onError: (err: any) => {
      toast.error(
        err?.message || "Nu s-a putut actualiza statutul lunii contabile."
      );
    },
  });

  const sendToSpvMut = trpc.emittedInvoice.sendToSpv.useMutation();

  const invalidateAllWatchdogAndAlerts = async () => {
    await Promise.all([
      watchdogQuery.refetch(),
      closingQuery.refetch(),
      (utils as any).smartAlerts?.listSmartAlerts?.invalidate?.().catch(() => {}),
      (utils as any).smartAlerts?.list?.invalidate?.().catch(() => {}),
    ]);
  };

  const handleRefreshActiveView = async () => {
    await Promise.all([
      closingQuery.refetch(),
      watchdogQuery.refetch(),
      (utils as any).smartAlerts?.listSmartAlerts?.invalidate?.().catch(() => {}),
    ]);
    toast.success("Datele au fost actualizate.");
  };

  const handleDownloadMonthlyZip = async () => {
    if (downloadingZip) return;
    const monthToExport = closingData?.monthKey || selectedMonth;
    setDownloadingZip(true);
    try {
      const { url, headers } = buildAuthenticatedPdfFetchInit(
        `/api/accounting/month-dossier-zip/${encodeURIComponent(monthToExport)}`
      );
      const response = await fetch(url, {
        method: "GET",
        headers,
        credentials: "include",
      });

      if (!response.ok) {
        let errMsg = "Eroare la descărcarea dosarului contabil ZIP.";
        try {
          const errJson = await response.json();
          if (errJson?.error) errMsg = String(errJson.error);
        } catch {
          // ignore non-json body
        }
        throw new Error(errMsg);
      }

      const blob = await response.blob();
      const disposition = response.headers.get("Content-Disposition") || "";
      const fileNameMatch = disposition.match(/filename="?([^";]+)"?/i);
      const downloadName =
        fileNameMatch?.[1] || `Dosar_Contabil_${monthToExport}.zip`;
      const filesCountHeader = response.headers.get("X-Dossier-Files-Count");

      const blobUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = blobUrl;
      anchor.download = downloadName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);

      toast.success(
        filesCountHeader
          ? `Dosarul contabil ZIP (${filesCountHeader} fișiere) a fost descărcat.`
          : `Dosarul contabil ZIP pentru ${formatMonthRo(monthToExport)} a fost descărcat.`
      );
    } catch (err: any) {
      toast.error(
        err?.message || "Nu s-a putut descărca arhiva ZIP a dosarului contabil."
      );
    } finally {
      setDownloadingZip(false);
    }
  };

  const handleTransmitSingleToSpv = async (item: SpvWatchdogItemDto) => {
    if (sendingSingleId !== null || batchSending) return;
    setSendingSingleId(item.id);
    try {
      const res: any = await sendToSpvMut.mutateAsync({ id: item.id });
      if (res?.success) {
        toast.success(
          `Factura ${item.fullNumber} a fost transmisă în SPV ANAF${
            res.spvIndex ? ` (Index: ${res.spvIndex})` : ""
          }.`
        );
        setSelectedInvoiceIds((prev) => {
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
        await invalidateAllWatchdogAndAlerts();
      } else {
        toast.error(
          res?.error ||
            `Transmiterea facturii ${item.fullNumber} în SPV a fost respinsă.`
        );
      }
    } catch (err: any) {
      toast.error(
        err?.message ||
          `Eroare la transmiterea facturii ${item.fullNumber} în SPV.`
      );
    } finally {
      setSendingSingleId(null);
    }
  };

  // ── Closing Tab Derived Data ─────────────────────────────────────────────
  const availableMonths = useMemo(() => {
    const base = closingData?.availableMonths || [];
    if (base.includes(selectedMonth)) return base;
    return [selectedMonth, ...base].sort((a, b) => b.localeCompare(a));
  }, [closingData?.availableMonths, selectedMonth]);

  const emittedCurrencyLines = useMemo(
    () => buildVerticalCurrencyLines(closingData?.summary?.emittedByCurrency),
    [closingData?.summary?.emittedByCurrency]
  );

  const receivedCurrencyLines = useMemo(
    () => buildVerticalCurrencyLines(closingData?.summary?.receivedByCurrency),
    [closingData?.summary?.receivedByCurrency]
  );

  const filteredBankAccounts = useMemo(() => {
    const list = closingData?.bankAccounts || [];
    const q = search.trim().toLowerCase();
    const enriched = list.map((acc) => ({
      ...acc,
      openingSort: acc.openingBalance ?? -Infinity,
      closingSort: acc.closingBalance ?? -Infinity,
      prevClosingSort: acc.prevMonthClosingBalance ?? -Infinity,
      continuitySort: acc.isContinuous ? 1 : 0,
    }));
    if (!q) return enriched;
    return enriched.filter((acc) => {
      const hay = `${acc.bankName} ${acc.iban || ""} ${acc.currency} ${acc.gapNotes.join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  }, [closingData?.bankAccounts, search]);

  const {
    sortedData: sortedBankAccounts,
    handleSort: handleBankSort,
    getSortIcon: getBankSortIcon,
  } = useTableSort(filteredBankAccounts, "month_closing_banks");

  // ── Watchdog Tab Derived Data ────────────────────────────────────────────
  const watchdogItems = watchdogData?.items || [];
  const watchdogKpis = watchdogData?.kpis || {
    breachedCount: 0,
    dueTodayCount: 0,
    urgentCount: 0,
    errorCount: 0,
    inProcessingCount: 0,
    draftCount: 0,
    withinWindowCount: 0,
    validatedThisMonthCount: 0,
    totalAtRiskRon: 0,
    atRiskByCurrency: {},
  };

  const watchdogAtRiskBadgeCount =
    watchdogKpis.breachedCount +
    watchdogKpis.errorCount +
    watchdogKpis.dueTodayCount +
    watchdogKpis.urgentCount;

  const atRiskCurrencyLines = useMemo(
    () => buildVerticalCurrencyLines(watchdogKpis.atRiskByCurrency),
    [watchdogKpis.atRiskByCurrency]
  );

  const filteredWatchdogItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return watchdogItems
      .filter((it) => {
        if (watchdogFilter === "actionable") {
          if (it.watchdogState === "validated") return false;
        } else if (watchdogFilter === "critical") {
          if (
            it.watchdogState !== "spv_error" &&
            it.watchdogState !== "breached" &&
            it.watchdogState !== "due_today"
          ) {
            return false;
          }
        } else if (watchdogFilter === "urgent") {
          if (
            it.watchdogState !== "due_today" &&
            it.watchdogState !== "urgent"
          ) {
            return false;
          }
        } else if (watchdogFilter === "drafts") {
          if (it.watchdogState !== "draft_warning") return false;
        } else if (watchdogFilter === "validated") {
          if (it.watchdogState !== "validated") return false;
        }

        if (!q) return true;
        const hay = `${it.fullNumber} ${it.clientName} ${it.clientCUI || ""} ${it.issueDate} ${it.legalDeadlineDate} ${it.currency} ${it.spvIndex || ""} ${it.spvError || ""}`.toLowerCase();
        return hay.includes(q);
      })
      .map((it) => ({
        ...it,
        severityRank: watchdogSortSeverity(it.watchdogState),
      }));
  }, [watchdogItems, watchdogFilter, search]);

  const {
    sortedData: sortedWatchdogItems,
    handleSort: handleWatchdogSort,
    getSortIcon: getWatchdogSortIcon,
  } = useTableSort(filteredWatchdogItems, "spv_five_day_watchdog");

  const transmittableFilteredIds = useMemo(
    () =>
      sortedWatchdogItems
        .filter((it) => it.canTransmitToSpv)
        .map((it) => it.id),
    [sortedWatchdogItems]
  );

  const allTransmittableSelected =
    transmittableFilteredIds.length > 0 &&
    transmittableFilteredIds.every((id) => selectedInvoiceIds.has(id));

  const toggleSelectAllTransmittable = () => {
    if (allTransmittableSelected) {
      setSelectedInvoiceIds((prev) => {
        const next = new Set(prev);
        for (const id of transmittableFilteredIds) next.delete(id);
        return next;
      });
    } else {
      setSelectedInvoiceIds((prev) => {
        const next = new Set(prev);
        for (const id of transmittableFilteredIds) next.add(id);
        return next;
      });
    }
  };

  const toggleSingleRowSelection = (id: number) => {
    setSelectedInvoiceIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleOpenBatchSendDialog = () => {
    const validLookup = new Map<number, SpvWatchdogItemDto>();
    for (const it of watchdogItems) {
      if (it.canTransmitToSpv) validLookup.set(it.id, it);
    }

    const explicitIds = Array.from(selectedInvoiceIds).filter((id) =>
      validLookup.has(id)
    );
    const idsToSend =
      explicitIds.length > 0 ? explicitIds : transmittableFilteredIds;

    if (idsToSend.length === 0) {
      toast.info(
        "Nu există facturi finalizate eligibile pentru transmitere SPV în selecția curentă."
      );
      return;
    }

    setBatchCandidateIds(idsToSend);
    setBatchConfirmOpen(true);
  };

  const handleExecuteBatchSend = async () => {
    if (batchCandidateIds.length === 0 || batchSending) return;
    setBatchSending(true);
    setBatchConfirmOpen(false);

    let okCount = 0;
    let failCount = 0;
    let firstError = "";

    for (const id of batchCandidateIds) {
      try {
        const res: any = await sendToSpvMut.mutateAsync({ id });
        if (res?.success) {
          okCount += 1;
        } else {
          failCount += 1;
          if (!firstError && res?.error) firstError = String(res.error);
        }
      } catch (err: any) {
        failCount += 1;
        if (!firstError && err?.message) firstError = String(err.message);
      }
    }

    setSelectedInvoiceIds(new Set());
    setBatchCandidateIds([]);
    setBatchSending(false);
    await invalidateAllWatchdogAndAlerts();

    if (okCount > 0 && failCount === 0) {
      toast.success(
        `${okCount} ${
          okCount === 1 ? "factură a fost transmisă" : "facturi au fost transmise"
        } cu succes către SPV ANAF.`
      );
    } else if (okCount > 0 && failCount > 0) {
      toast.warning(
        `${okCount} transmise în SPV, ${failCount} respinse.${
          firstError ? ` Motiv: ${firstError}` : ""
        }`
      );
    } else {
      toast.error(
        firstError ||
          "Transmiterea în lot către SPV ANAF nu s-a putut finaliza."
      );
    }
  };

  const isMonthClosed = closingData?.closure?.status === "closed";
  const isAnyQueryFetching =
    closingQuery.isFetching || watchdogQuery.isFetching;

  const handleChecklistNavigate = (href: string) => {
    if (href.startsWith("/inchidere-luna-spv?tab=watchdog")) {
      handleSwitchTab("watchdog");
      return;
    }
    navigate(href);
  };

  return (
    <div className="p-3 sm:p-5 max-w-[1440px] mx-auto space-y-3.5 font-sans min-w-0">
      {/* Top Bar — Title + Segmented Control + Month Select + Circular Icon-Only Actions */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2.5 min-w-0">
        <div className="flex items-center justify-between gap-2.5 min-w-0">
          <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
            Închidere Lună & Watchdog SPV
          </h1>

          {/* Mobile quick circular actions */}
          <div className="flex lg:hidden items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={isAnyQueryFetching}
              onClick={handleRefreshActiveView}
              title="Reîmprospătează verificările contabile și SPV"
              aria-label="Reîmprospătează verificările contabile și SPV"
              className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              <RefreshCw
                className={`w-4 h-4 ${isAnyQueryFetching ? "animate-spin" : ""}`}
              />
            </button>

            {activeTab === "closing" ? (
              <>
                <button
                  type="button"
                  disabled={setMonthStatusMut.isPending}
                  onClick={() => {
                    setClosureNotes(closingData?.closure?.notes || "");
                    setClosureDialogOpen(true);
                  }}
                  title={
                    isMonthClosed
                      ? "Redeschide luna contabilă"
                      : "Închide luna contabilă"
                  }
                  aria-label={
                    isMonthClosed
                      ? "Redeschide luna contabilă"
                      : "Închide luna contabilă"
                  }
                  className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                >
                  {isMonthClosed ? (
                    <Unlock className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                  ) : (
                    <Lock className="w-4 h-4" />
                  )}
                </button>

                <button
                  type="button"
                  disabled={downloadingZip}
                  onClick={handleDownloadMonthlyZip}
                  title="Descarcă Dosarul Contabil Lunar (.zip)"
                  aria-label="Descarcă Dosarul Contabil Lunar (.zip)"
                  style={{
                    backgroundColor: "var(--tenant-theme-color, #0071e3)",
                  }}
                  className="w-9 h-9 rounded-full text-white shadow-sm hover:opacity-95 inline-flex items-center justify-center cursor-pointer touch-manipulation disabled:opacity-60"
                >
                  {downloadingZip ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <FolderArchive className="w-4 h-4" />
                  )}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={batchSending}
                onClick={handleOpenBatchSendDialog}
                title="Transmite facturile selectate către SPV ANAF"
                aria-label="Transmite facturile selectate către SPV ANAF"
                style={{
                  backgroundColor: "var(--tenant-theme-color, #0071e3)",
                }}
                className="w-9 h-9 rounded-full text-white shadow-sm hover:opacity-95 inline-flex items-center justify-center cursor-pointer touch-manipulation disabled:opacity-60"
              >
                {batchSending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Send className="w-4 h-4" />
                )}
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between lg:justify-end gap-2 min-w-0">
          {/* Primary Module Segmented Control */}
          <div
            role="tablist"
            aria-label="Mod vizualizare Închidere Lună și Watchdog SPV"
            className="inline-flex items-center p-0.5 rounded-full bg-black/[0.05] dark:bg-white/[0.08] min-w-0 max-w-full"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "closing"}
              onClick={() => handleSwitchTab("closing")}
              style={
                activeTab === "closing"
                  ? { backgroundColor: "var(--tenant-theme-color, #0071e3)" }
                  : undefined
              }
              className={`h-8 px-3.5 rounded-full text-[12.5px] font-semibold transition-all cursor-pointer touch-manipulation whitespace-nowrap ${
                activeTab === "closing"
                  ? "text-white shadow-xs"
                  : "text-[#1d1d1f] dark:text-[#e5e5ea] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
              }`}
            >
              Închidere de Lună
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "watchdog"}
              onClick={() => handleSwitchTab("watchdog")}
              style={
                activeTab === "watchdog"
                  ? { backgroundColor: "var(--tenant-theme-color, #0071e3)" }
                  : undefined
              }
              className={`h-8 px-3.5 rounded-full text-[12.5px] font-semibold transition-all cursor-pointer touch-manipulation whitespace-nowrap inline-flex items-center gap-1.5 ${
                activeTab === "watchdog"
                  ? "text-white shadow-xs"
                  : "text-[#1d1d1f] dark:text-[#e5e5ea] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
              }`}
            >
              <span>Watchdog 5 Zile SPV</span>
              {watchdogAtRiskBadgeCount > 0 && (
                <span
                  className={`px-1.5 py-0.2 rounded-full text-[10.5px] font-bold tabular-nums ${
                    activeTab === "watchdog"
                      ? "bg-white/25 text-white"
                      : "bg-red-500/15 text-red-700 dark:bg-red-500/25 dark:text-red-300"
                  }`}
                >
                  {watchdogAtRiskBadgeCount}
                </span>
              )}
            </button>
          </div>

          {/* Month Selector (Closing Tab) */}
          {activeTab === "closing" && (
            <Select
              value={selectedMonth}
              onValueChange={(val) => setSelectedMonth(val)}
            >
              <SelectTrigger
                aria-label="Selectează luna contabilă"
                className="w-[175px] sm:w-[190px] h-9 text-[15px] md:text-[13px] font-medium"
              >
                <SelectValue placeholder="Selectează luna" />
              </SelectTrigger>
              <SelectContent>
                {availableMonths.map((ym) => (
                  <SelectItem key={ym} value={ym}>
                    {formatMonthRo(ym)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {/* Desktop Circular Icon-Only Actions */}
          <div className="hidden lg:flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isAnyQueryFetching}
              onClick={handleRefreshActiveView}
              title="Reîmprospătează verificările contabile și SPV"
              aria-label="Reîmprospătează verificările contabile și SPV"
              className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              <RefreshCw
                className={`w-4 h-4 ${isAnyQueryFetching ? "animate-spin" : ""}`}
              />
            </button>

            {activeTab === "closing" ? (
              <>
                <button
                  type="button"
                  disabled={setMonthStatusMut.isPending}
                  onClick={() => {
                    setClosureNotes(closingData?.closure?.notes || "");
                    setClosureDialogOpen(true);
                  }}
                  title={
                    isMonthClosed
                      ? "Redeschide luna contabilă"
                      : "Închide luna contabilă"
                  }
                  aria-label={
                    isMonthClosed
                      ? "Redeschide luna contabilă"
                      : "Închide luna contabilă"
                  }
                  className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                >
                  {isMonthClosed ? (
                    <Unlock className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                  ) : (
                    <Lock className="w-4 h-4" />
                  )}
                </button>

                <button
                  type="button"
                  disabled={downloadingZip}
                  onClick={handleDownloadMonthlyZip}
                  title="Descarcă Dosarul Contabil Lunar (.zip)"
                  aria-label="Descarcă Dosarul Contabil Lunar (.zip)"
                  style={{
                    backgroundColor: "var(--tenant-theme-color, #0071e3)",
                  }}
                  className="w-9 h-9 rounded-full text-white shadow-sm hover:opacity-95 inline-flex items-center justify-center cursor-pointer touch-manipulation disabled:opacity-60"
                >
                  {downloadingZip ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <FolderArchive className="w-4 h-4" />
                  )}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={batchSending}
                onClick={handleOpenBatchSendDialog}
                title="Transmite facturile selectate către SPV ANAF"
                aria-label="Transmite facturile selectate către SPV ANAF"
                style={{
                  backgroundColor: "var(--tenant-theme-color, #0071e3)",
                }}
                className="w-9 h-9 rounded-full text-white shadow-sm hover:opacity-95 inline-flex items-center justify-center cursor-pointer touch-manipulation disabled:opacity-60"
              >
                {batchSending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Send className="w-4 h-4" />
                )}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ===================================================================== */}
      {/* TAB 1: ÎNCHIDERE DE LUNĂ CONTABILĂ                                    */}
      {/* ===================================================================== */}
      {activeTab === "closing" && (
        <div className="space-y-3.5 min-w-0">
          {/* 4 Multi-Currency & Readiness KPI Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
            {/* KPI 1: Readiness Score & Lock Status */}
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-1 min-w-0">
              <div className="flex items-center justify-between gap-1.5 min-w-0">
                <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                  Pregătire închidere
                </span>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${
                    isMonthClosed
                      ? "bg-emerald-500/15 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                      : "bg-black/[0.05] dark:bg-white/[0.08] text-[#1d1d1f] dark:text-[#d1d1d6]"
                  }`}
                >
                  {isMonthClosed ? "Închisă" : "Deschisă"}
                </span>
              </div>

              <span
                className={`text-[19px] sm:text-[22px] font-bold tracking-[-0.02em] leading-tight ${
                  (closingData?.readinessScore ?? 100) >= 90
                    ? "text-emerald-700 dark:text-emerald-400"
                    : (closingData?.readinessScore ?? 100) >= 65
                      ? "text-amber-600 dark:text-amber-400"
                      : "text-red-600 dark:text-red-400"
                }`}
              >
                {closingData ? `${closingData.readinessScore}%` : "—"}
              </span>

              <span className="text-[11px] text-[#8e8e93] truncate">
                {isMonthClosed && closingData?.closure?.closedByEmail
                  ? `Închisă de ${closingData.closure.closedByEmail}`
                  : closingData?.overallStatus === "blocked"
                    ? "Blocaje active de rezolvat"
                    : closingData?.overallStatus === "attention"
                      ? "Verificări cu atenționări"
                      : "Toate verificările sunt conforme"}
              </span>
            </div>

            {/* KPI 2: Emitted Invoices (Multi-currency vertical lines: RON line 1, EUR/USD below) */}
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Facturi emise ({closingData?.summary?.emittedCount ?? 0})
              </span>
              <div className="flex flex-col gap-0.5 min-w-0">
                {emittedCurrencyLines.map(([cur, val], idx) => (
                  <div
                    key={cur}
                    className={
                      idx === 0
                        ? "text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate"
                        : "text-[12.5px] font-semibold text-[#6e6e73] dark:text-[#d1d1d6] leading-tight truncate"
                    }
                  >
                    {formatMoneyRo(val, cur)}
                  </div>
                ))}
              </div>
              <span className="text-[11px] text-[#8e8e93] truncate">
                TVA colectat:{" "}
                {formatMoneyRo(closingData?.summary?.emittedVatRon ?? 0, "RON")}
              </span>
            </div>

            {/* KPI 3: Received Invoices (Multi-currency vertical lines: RON line 1, EUR/USD below) */}
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Facturi primite ({closingData?.summary?.receivedCount ?? 0})
              </span>
              <div className="flex flex-col gap-0.5 min-w-0">
                {receivedCurrencyLines.map(([cur, val], idx) => (
                  <div
                    key={cur}
                    className={
                      idx === 0
                        ? "text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate"
                        : "text-[12.5px] font-semibold text-[#6e6e73] dark:text-[#d1d1d6] leading-tight truncate"
                    }
                  >
                    {formatMoneyRo(val, cur)}
                  </div>
                ))}
              </div>
              <span className="text-[11px] text-[#8e8e93] truncate">
                TVA deductibil:{" "}
                {formatMoneyRo(
                  (closingData?.summary?.receivedVatRon ?? 0) +
                    (closingData?.summary?.fiscalReceiptsVatRon ?? 0),
                  "RON"
                )}
              </span>
            </div>

            {/* KPI 4: Bank Coverage & Supporting Docs */}
            <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Acoperire documente bancă
              </span>
              <span
                className={`text-[18px] sm:text-[21px] font-bold tracking-[-0.02em] leading-tight ${
                  (closingData?.summary?.missingBankDocsCount ?? 0) === 0
                    ? "text-emerald-700 dark:text-emerald-400"
                    : "text-amber-600 dark:text-amber-400"
                }`}
              >
                {(closingData?.summary?.bankCoveragePercent ?? 100).toLocaleString(
                  "ro-RO",
                  {
                    minimumFractionDigits: 1,
                    maximumFractionDigits: 1,
                  }
                )}
                %
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                {closingData?.summary?.bankStatementsCount ?? 0} extrase ·{" "}
                {closingData?.summary?.missingBankDocsCount ?? 0} plăți fără doc.
              </span>
            </div>
          </div>

          {/* 5-Point Automated Accounting Checklist */}
          <div className="apple-surface p-3.5 space-y-2.5 min-w-0">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h2 className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Listă Verificare Închidere Contabilă ({formatMonthRo(selectedMonth)})
              </h2>
              {closingData?.closure?.notes && (
                <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate max-w-full">
                  Notă închidere: {closingData.closure.notes}
                </span>
              )}
            </div>

            {closingQuery.isLoading ? (
              <div className="py-10 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-2.5 font-sans tabular-nums">
                {(closingData?.checklist || []).map((item) => {
                  const isOk = item.status === "ok";
                  const isBlocked = item.status === "blocked";
                  return (
                    <div
                      key={item.key}
                      className={`rounded-2xl border p-3 flex flex-col justify-between gap-2.5 min-w-0 transition-colors ${
                        isBlocked
                          ? "bg-red-500/[0.04] dark:bg-red-500/[0.09] border-red-500/25"
                          : !isOk
                            ? "bg-amber-500/[0.04] dark:bg-amber-500/[0.08] border-amber-500/25"
                            : "bg-black/[0.015] dark:bg-white/[0.03] border-black/[0.06] dark:border-white/[0.08]"
                      }`}
                    >
                      <div className="space-y-1.5 min-w-0">
                        <div className="flex items-start justify-between gap-2 min-w-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            {isBlocked ? (
                              <XCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                            ) : !isOk ? (
                              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                            ) : (
                              <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                            )}
                            <span className="text-[12.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] leading-snug break-words">
                              {item.title}
                            </span>
                          </div>

                          <button
                            type="button"
                            onClick={() =>
                              handleChecklistNavigate(item.targetHref)
                            }
                            title={`Deschide ${item.title}`}
                            aria-label={`Deschide ${item.title}`}
                            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0 cursor-pointer touch-manipulation"
                          >
                            <ArrowUpRight className="w-3.5 h-3.5" />
                          </button>
                        </div>

                        <p className="text-[11.5px] text-[#3a3a3c] dark:text-[#d1d1d6] leading-relaxed break-words">
                          {item.summary}
                        </p>
                      </div>

                      <div className="flex items-center justify-between gap-1.5 pt-1 border-t border-black/[0.05] dark:border-white/[0.07]">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                            isBlocked
                              ? "bg-red-500/15 text-red-700 dark:bg-red-500/20 dark:text-red-300"
                              : !isOk
                                ? "bg-amber-500/15 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300"
                                : "bg-emerald-500/15 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                          }`}
                        >
                          {isBlocked
                            ? "Blocaj activ"
                            : !isOk
                              ? "Necesită verificare"
                              : "Verificat"}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Search & Bank Continuity Table */}
          <div className="apple-surface p-2.5 flex items-center gap-2 min-w-0">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                role="searchbox"
                name="closing_watchdog_q"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută bancă, cont, monedă, observații continuitate..."
                className="apple-input w-full min-w-0 h-9 pl-9 pr-3 text-[16px] md:text-[13px] touch-manipulation"
              />
            </div>
          </div>

          <div className="apple-surface overflow-hidden min-w-0">
            {closingQuery.isLoading ? (
              <div className="py-12 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
              </div>
            ) : sortedBankAccounts.length === 0 ? (
              <div className="py-10 px-4 text-center space-y-1">
                <div className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Niciun cont bancar cu extrase în {formatMonthRo(selectedMonth)}.
                </div>
                <div className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                  Încarcă extrasele PDF/CSV/MT940 sau sincronizează conturile PSD2 pentru verificarea automată a soldurilor.
                </div>
              </div>
            ) : (
              <>
                {/* Mobile Card List (< 768px) */}
                <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07] font-sans tabular-nums">
                  {sortedBankAccounts.map((acc) => (
                    <div key={acc.accountKey} className="p-3.5 space-y-2 min-w-0">
                      <div className="flex items-start justify-between gap-2 min-w-0">
                        <div className="min-w-0">
                          <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                            {acc.bankName}
                          </div>
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                            {maskAccountNumber(acc.iban)} · {acc.currency} ·{" "}
                            {acc.statementsCount}{" "}
                            {acc.statementsCount === 1 ? "extras" : "extrase"}
                          </div>
                        </div>

                        <button
                          type="button"
                          onClick={() => navigate("/extrase-cont")}
                          title="Deschide Extrase de Cont"
                          aria-label="Deschide Extrase de Cont"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0 cursor-pointer touch-manipulation"
                        >
                          <ArrowUpRight className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      <div className="grid grid-cols-2 gap-2 text-[11.5px]">
                        <div>
                          <span className="text-[#8e8e93]">Sold inițial: </span>
                          <span className="font-semibold text-[#1d1d1f] dark:text-white">
                            {acc.openingBalance !== null
                              ? formatMoneyRo(acc.openingBalance, acc.currency)
                              : "—"}
                          </span>
                        </div>
                        <div className="text-right">
                          <span className="text-[#8e8e93]">Sold final: </span>
                          <span className="font-semibold text-[#1d1d1f] dark:text-white">
                            {acc.closingBalance !== null
                              ? formatMoneyRo(acc.closingBalance, acc.currency)
                              : "—"}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                            acc.isContinuous
                              ? "bg-emerald-500/15 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                              : acc.statementsCount === 0
                                ? "bg-amber-500/15 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300"
                                : "bg-red-500/15 text-red-700 dark:bg-red-500/20 dark:text-red-300"
                          }`}
                        >
                          {acc.isContinuous
                            ? "Solduri continue"
                            : acc.statementsCount === 0
                              ? "Extras lipsă"
                              : "Diferență sold"}
                        </span>

                        {acc.prevMonthClosingBalance !== null && (
                          <span className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                            Prec.:{" "}
                            {formatMoneyRo(
                              acc.prevMonthClosingBalance,
                              acc.currency
                            )}
                          </span>
                        )}
                      </div>

                      {acc.gapNotes.length > 0 && (
                        <p className="text-[11px] text-amber-700 dark:text-amber-300 leading-snug break-words">
                          {acc.gapNotes.join(" ")}
                        </p>
                      )}
                    </div>
                  ))}
                </div>

                {/* Desktop Sortable Table (>= 768px) */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-sm border-collapse font-sans tabular-nums">
                    <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                      <tr>
                        <th
                          onClick={() => handleBankSort("bankName")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none"
                        >
                          Bancă & Cont {getBankSortIcon("bankName")}
                        </th>
                        <th
                          onClick={() => handleBankSort("currency")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Monedă {getBankSortIcon("currency")}
                        </th>
                        <th
                          onClick={() => handleBankSort("statementsCount")}
                          className="px-2.5 py-2.5 text-center text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Extrase {getBankSortIcon("statementsCount")}
                        </th>
                        <th
                          onClick={() => handleBankSort("prevClosingSort")}
                          className="px-2.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Închidere {closingData?.prevMonthKey || "Prec."}{" "}
                          {getBankSortIcon("prevClosingSort")}
                        </th>
                        <th
                          onClick={() => handleBankSort("openingSort")}
                          className="px-2.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Sold Inițial {getBankSortIcon("openingSort")}
                        </th>
                        <th
                          onClick={() => handleBankSort("closingSort")}
                          className="px-2.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Sold Final {getBankSortIcon("closingSort")}
                        </th>
                        <th
                          onClick={() => handleBankSort("continuitySort")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Continuitate {getBankSortIcon("continuitySort")}
                        </th>
                        <th className="px-2.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                          Acțiuni
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.04] dark:divide-white/[0.06]">
                      {sortedBankAccounts.map((acc) => (
                        <tr
                          key={acc.accountKey}
                          className="hover:bg-black/[0.015] dark:hover:bg-white/[0.025] transition-colors"
                        >
                          <td className="px-2.5 py-2.5 min-w-0 max-w-[260px]">
                            <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                              {acc.bankName}
                            </div>
                            <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                              {acc.iban || "Cont nespecificat"}
                            </div>
                          </td>
                          <td className="px-2.5 py-2.5 text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#e5e5ea] whitespace-nowrap">
                            {acc.currency}
                          </td>
                          <td className="px-2.5 py-2.5 text-center text-[12.5px] text-[#1d1d1f] dark:text-[#e5e5ea] whitespace-nowrap">
                            {acc.statementsCount}
                          </td>
                          <td className="px-2.5 py-2.5 text-right text-[12.5px] text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                            {acc.prevMonthClosingBalance !== null
                              ? formatMoneyRo(
                                  acc.prevMonthClosingBalance,
                                  acc.currency
                                )
                              : "—"}
                          </td>
                          <td className="px-2.5 py-2.5 text-right text-[12.5px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] whitespace-nowrap">
                            {acc.openingBalance !== null
                              ? formatMoneyRo(acc.openingBalance, acc.currency)
                              : "—"}
                          </td>
                          <td className="px-2.5 py-2.5 text-right text-[12.5px] font-semibold text-[#1d1d1f] dark:text-white whitespace-nowrap">
                            {acc.closingBalance !== null
                              ? formatMoneyRo(acc.closingBalance, acc.currency)
                              : "—"}
                          </td>
                          <td className="px-2.5 py-2.5 min-w-0 max-w-[280px]">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                                acc.isContinuous
                                  ? "bg-emerald-500/15 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                                  : acc.statementsCount === 0
                                    ? "bg-amber-500/15 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300"
                                    : "bg-red-500/15 text-red-700 dark:bg-red-500/20 dark:text-red-300"
                              }`}
                            >
                              {acc.isContinuous
                                ? "Continuu"
                                : acc.statementsCount === 0
                                  ? "Extras lipsă"
                                  : "Discontinuitate"}
                            </span>
                            {acc.gapNotes.length > 0 && (
                              <div
                                title={acc.gapNotes.join(" ")}
                                className="text-[11px] text-amber-700 dark:text-amber-300 truncate mt-0.5"
                              >
                                {acc.gapNotes[0]}
                              </div>
                            )}
                          </td>
                          <td className="px-2.5 py-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => navigate("/extrase-cont")}
                              title="Deschide Extrase de Cont"
                              aria-label="Deschide Extrase de Cont"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                            >
                              <ArrowUpRight className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 2: WATCHDOG 5 ZILE SPV (TERMEN LEGAL TRANSMITERE RO E-FACTURA)    */}
      {/* ===================================================================== */}
      {activeTab === "watchdog" && (
        <div className="space-y-3.5 min-w-0">
          {/* 4 Clickable Watchdog KPI Cards */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
            <button
              type="button"
              onClick={() =>
                setWatchdogFilter((prev) =>
                  prev === "critical" ? "actionable" : "critical"
                )
              }
              className={`apple-card-btn apple-surface px-3.5 py-2.5 flex flex-col justify-between text-left gap-0.5 min-w-0 cursor-pointer touch-manipulation transition-all ${
                watchdogFilter === "critical"
                  ? "ring-1 ring-[var(--tenant-theme-color,#0071e3)]"
                  : ""
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Depășite & Erori SPV
              </span>
              <span
                className={`text-[19px] sm:text-[22px] font-bold tracking-[-0.02em] leading-tight ${
                  watchdogKpis.breachedCount + watchdogKpis.errorCount > 0
                    ? "text-red-600 dark:text-red-400"
                    : "text-emerald-700 dark:text-emerald-400"
                }`}
              >
                {watchdogKpis.breachedCount + watchdogKpis.errorCount}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                {watchdogKpis.breachedCount} termen depășit ·{" "}
                {watchdogKpis.errorCount} erori ANAF
              </span>
            </button>

            <button
              type="button"
              onClick={() =>
                setWatchdogFilter((prev) =>
                  prev === "urgent" ? "actionable" : "urgent"
                )
              }
              className={`apple-card-btn apple-surface px-3.5 py-2.5 flex flex-col justify-between text-left gap-0.5 min-w-0 cursor-pointer touch-manipulation transition-all ${
                watchdogFilter === "urgent"
                  ? "ring-1 ring-[var(--tenant-theme-color,#0071e3)]"
                  : ""
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Scadente Azi & Urgente (≤2 zile)
              </span>
              <span
                className={`text-[19px] sm:text-[22px] font-bold tracking-[-0.02em] leading-tight ${
                  watchdogKpis.dueTodayCount > 0
                    ? "text-red-600 dark:text-red-400"
                    : watchdogKpis.urgentCount > 0
                      ? "text-amber-600 dark:text-amber-400"
                      : "text-emerald-700 dark:text-emerald-400"
                }`}
              >
                {watchdogKpis.dueTodayCount + watchdogKpis.urgentCount}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                {watchdogKpis.dueTodayCount} scadente azi ·{" "}
                {watchdogKpis.urgentCount} în 1–2 zile
              </span>
            </button>

            {/* Multi-currency vertical KPI card: RON line 1, EUR/USD on separate lines below */}
            <button
              type="button"
              onClick={() => setWatchdogFilter("actionable")}
              className={`apple-card-btn apple-surface px-3.5 py-2.5 flex flex-col justify-between text-left gap-0.5 min-w-0 cursor-pointer touch-manipulation transition-all ${
                watchdogFilter === "actionable"
                  ? "ring-1 ring-[var(--tenant-theme-color,#0071e3)]"
                  : ""
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Valoare netransmisă în SPV
              </span>
              <div className="flex flex-col gap-0.5 min-w-0">
                {atRiskCurrencyLines.map(([cur, val], idx) => (
                  <div
                    key={cur}
                    className={
                      idx === 0
                        ? "text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate"
                        : "text-[12.5px] font-semibold text-[#6e6e73] dark:text-[#d1d1d6] leading-tight truncate"
                    }
                  >
                    {formatMoneyRo(val, cur)}
                  </div>
                ))}
              </div>
              <span className="text-[11px] text-[#8e8e93] truncate">
                Echivalent ≈ {formatMoneyRo(watchdogKpis.totalAtRiskRon, "RON")}
              </span>
            </button>

            <button
              type="button"
              onClick={() =>
                setWatchdogFilter((prev) =>
                  prev === "validated" ? "actionable" : "validated"
                )
              }
              className={`apple-card-btn apple-surface px-3.5 py-2.5 flex flex-col justify-between text-left gap-0.5 min-w-0 cursor-pointer touch-manipulation transition-all ${
                watchdogFilter === "validated"
                  ? "ring-1 ring-[var(--tenant-theme-color,#0071e3)]"
                  : ""
              }`}
            >
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                Validate SPV luna curentă
              </span>
              <span className="text-[19px] sm:text-[22px] font-bold text-emerald-700 dark:text-emerald-400 tracking-[-0.02em] leading-tight">
                {watchdogKpis.validatedThisMonthCount}
              </span>
              <span className="text-[11px] text-[#8e8e93] truncate">
                {watchdogKpis.inProcessingCount} în procesare ·{" "}
                {watchdogKpis.draftCount} ciorne
              </span>
            </button>
          </div>

          {/* Filter Bar: Segmented Status + Search Input */}
          <div className="apple-surface p-2.5 flex flex-col md:flex-row items-stretch md:items-center gap-2 min-w-0">
            <div className="hidden md:inline-flex items-center p-0.5 rounded-full bg-black/[0.05] dark:bg-white/[0.08] shrink-0">
              {(
                [
                  { id: "actionable", label: "De acționat" },
                  { id: "critical", label: "Critice" },
                  { id: "urgent", label: "Urgente (≤2 zile)" },
                  { id: "drafts", label: "Ciorne" },
                  { id: "validated", label: "Validate" },
                  { id: "all", label: "Toate" },
                ] as const
              ).map((seg) => {
                const active = watchdogFilter === seg.id;
                return (
                  <button
                    key={seg.id}
                    type="button"
                    onClick={() => setWatchdogFilter(seg.id)}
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
                        : "text-[#1d1d1f] dark:text-[#e5e5ea] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                    }`}
                  >
                    {seg.label}
                  </button>
                );
              })}
            </div>

            <select
              value={watchdogFilter}
              onChange={(e) =>
                setWatchdogFilter(e.target.value as WatchdogFilterMode)
              }
              aria-label="Filtrează facturile după starea termenului SPV"
              className="md:hidden apple-input h-9 px-3 text-[16px] min-w-0 touch-manipulation"
            >
              <option value="actionable">De acționat (nevalidate)</option>
              <option value="critical">Critice (depășite & erori)</option>
              <option value="urgent">Urgente (azi & ≤2 zile)</option>
              <option value="drafts">Ciorne nefinalizate</option>
              <option value="validated">Validate luna curentă</option>
              <option value="all">Toate</option>
            </select>

            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                role="searchbox"
                name="closing_watchdog_q"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută număr factură, client, CUI, index sau mesaj SPV..."
                className="apple-input w-full min-w-0 h-9 pl-9 pr-3 text-[16px] md:text-[13px] touch-manipulation"
              />
            </div>
          </div>

          {/* Watchdog Sortable Table + Mobile Cards */}
          <div className="apple-surface overflow-hidden min-w-0">
            {watchdogQuery.isLoading ? (
              <div className="py-12 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
              </div>
            ) : sortedWatchdogItems.length === 0 ? (
              <div className="py-12 px-4 text-center space-y-1">
                <div className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  {watchdogFilter === "actionable"
                    ? "Toate facturile interne sunt transmise și validate în termenul legal de 5 zile."
                    : "Nicio factură găsită pentru filtrul selectat."}
                </div>
                <div className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                  Facturile către clienți externi sunt excluse automat din obligația RO e-Factura.
                </div>
              </div>
            ) : (
              <>
                {/* Mobile Card List (< 768px) */}
                <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07] font-sans tabular-nums">
                  {sortedWatchdogItems.map((item) => {
                    const meta = getWatchdogBadgeMeta(item);
                    const isChecked = selectedInvoiceIds.has(item.id);
                    const isSendingThis = sendingSingleId === item.id;

                    return (
                      <div key={item.id} className="p-3.5 space-y-2 min-w-0">
                        <div className="flex items-start justify-between gap-2 min-w-0">
                          <div className="flex items-start gap-2.5 min-w-0">
                            {item.canTransmitToSpv && (
                              <Checkbox
                                checked={isChecked}
                                onCheckedChange={() =>
                                  toggleSingleRowSelection(item.id)
                                }
                                aria-label={`Selectează factura ${item.fullNumber}`}
                                className="mt-0.5"
                              />
                            )}
                            <div className="min-w-0">
                              <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                                {item.fullNumber}
                              </div>
                              <div className="text-[12px] text-[#3a3a3c] dark:text-[#d1d1d6] break-words">
                                {item.clientName}
                                {item.clientCUI ? ` · ${item.clientCUI}` : ""}
                              </div>
                              <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                                Emisă {formatDateRo(item.issueDate)} · Limită{" "}
                                {formatDateRo(item.legalDeadlineDate)}
                              </div>
                            </div>
                          </div>

                          <div className="text-right shrink-0">
                            <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-white">
                              {formatMoneyRo(item.total, item.currency)}
                            </div>
                            {item.currency !== "RON" && (
                              <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                                ≈ {formatMoneyRo(item.totalRon, "RON")}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${meta.pillClass}`}
                            >
                              {meta.label}
                            </span>
                            <span
                              className={`text-[11px] ${meta.deadlineClass}`}
                            >
                              {meta.deadlineBadge}
                            </span>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {item.canTransmitToSpv && (
                              <button
                                type="button"
                                disabled={isSendingThis || batchSending}
                                onClick={() => handleTransmitSingleToSpv(item)}
                                title={`Transmite factura ${item.fullNumber} în SPV ANAF`}
                                aria-label={`Transmite factura ${item.fullNumber} în SPV ANAF`}
                                style={{
                                  backgroundColor:
                                    "var(--tenant-theme-color, #0071e3)",
                                }}
                                className="w-8 h-8 rounded-full text-white inline-flex items-center justify-center cursor-pointer touch-manipulation disabled:opacity-60"
                              >
                                {isSendingThis ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <Send className="w-3.5 h-3.5" />
                                )}
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() =>
                                navigate(`/facturi-emise/${item.id}`)
                              }
                              title={`Vezi factura ${item.fullNumber}`}
                              aria-label={`Vezi factura ${item.fullNumber}`}
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>

                        {item.spvError && (
                          <div className="text-[11px] text-red-600 dark:text-red-400 leading-snug break-words">
                            {item.spvError}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Desktop Sortable Table (>= 768px) */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-sm border-collapse font-sans tabular-nums">
                    <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                      <tr>
                        <th className="px-2.5 py-2.5 w-9 text-center">
                          <Checkbox
                            checked={allTransmittableSelected}
                            disabled={transmittableFilteredIds.length === 0}
                            onCheckedChange={toggleSelectAllTransmittable}
                            aria-label="Selectează toate facturile eligibile SPV"
                          />
                        </th>
                        <th
                          onClick={() => handleWatchdogSort("fullNumber")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Factură {getWatchdogSortIcon("fullNumber")}
                        </th>
                        <th
                          onClick={() => handleWatchdogSort("clientName")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none"
                        >
                          Client & CUI {getWatchdogSortIcon("clientName")}
                        </th>
                        <th
                          onClick={() => handleWatchdogSort("issueDate")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Emisă {getWatchdogSortIcon("issueDate")}
                        </th>
                        <th
                          onClick={() => handleWatchdogSort("daysRemaining")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Termen 5 Zile {getWatchdogSortIcon("daysRemaining")}
                        </th>
                        <th
                          onClick={() => handleWatchdogSort("totalRon")}
                          className="px-2.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Total {getWatchdogSortIcon("totalRon")}
                        </th>
                        <th
                          onClick={() => handleWatchdogSort("severityRank")}
                          className="px-2.5 py-2.5 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                        >
                          Stare SPV {getWatchdogSortIcon("severityRank")}
                        </th>
                        <th className="px-2.5 py-2.5 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                          Acțiuni
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.04] dark:divide-white/[0.06]">
                      {sortedWatchdogItems.map((item) => {
                        const meta = getWatchdogBadgeMeta(item);
                        const isChecked = selectedInvoiceIds.has(item.id);
                        const isSendingThis = sendingSingleId === item.id;

                        return (
                          <tr
                            key={item.id}
                            className="hover:bg-black/[0.015] dark:hover:bg-white/[0.025] transition-colors"
                          >
                            <td className="px-2.5 py-2.5 text-center">
                              {item.canTransmitToSpv ? (
                                <Checkbox
                                  checked={isChecked}
                                  onCheckedChange={() =>
                                    toggleSingleRowSelection(item.id)
                                  }
                                  aria-label={`Selectează factura ${item.fullNumber}`}
                                />
                              ) : null}
                            </td>
                            <td className="px-2.5 py-2.5 whitespace-nowrap">
                              <div className="text-[13px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {item.fullNumber}
                              </div>
                            </td>
                            <td className="px-2.5 py-2.5 min-w-0 max-w-[260px]">
                              <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                {item.clientName}
                              </div>
                              {item.clientCUI && (
                                <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                                  {item.clientCUI}
                                </div>
                              )}
                            </td>
                            <td className="px-2.5 py-2.5 text-[12.5px] text-[#1d1d1f] dark:text-[#e5e5ea] whitespace-nowrap">
                              {formatDateRo(item.issueDate)}
                            </td>
                            <td className="px-2.5 py-2.5 whitespace-nowrap">
                              <div className="text-[12.5px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {formatDateRo(item.legalDeadlineDate)}
                              </div>
                              <div
                                className={`text-[11px] flex items-center gap-1 ${meta.deadlineClass}`}
                              >
                                {item.watchdogState === "breached" ||
                                item.watchdogState === "spv_error" ||
                                item.watchdogState === "due_today" ? (
                                  <ShieldAlert className="w-3 h-3 shrink-0" />
                                ) : (
                                  <Clock className="w-3 h-3 shrink-0" />
                                )}
                                <span>{meta.deadlineBadge}</span>
                              </div>
                            </td>
                            <td className="px-2.5 py-2.5 text-right whitespace-nowrap">
                              <div className="text-[13px] font-bold text-[#1d1d1f] dark:text-white">
                                {formatMoneyRo(item.total, item.currency)}
                              </div>
                              {item.currency !== "RON" && (
                                <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                                  ≈ {formatMoneyRo(item.totalRon, "RON")}
                                </div>
                              )}
                            </td>
                            <td className="px-2.5 py-2.5 min-w-0 max-w-[230px]">
                              <span
                                className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${meta.pillClass}`}
                              >
                                {meta.label}
                              </span>
                              {item.spvError && (
                                <div
                                  title={item.spvError}
                                  className="text-[11px] text-red-600 dark:text-red-400 truncate mt-0.5"
                                >
                                  {item.spvError}
                                </div>
                              )}
                            </td>
                            <td className="px-2.5 py-2.5 text-right whitespace-nowrap">
                              <div className="inline-flex items-center justify-end gap-1.5">
                                {item.canTransmitToSpv && (
                                  <button
                                    type="button"
                                    disabled={isSendingThis || batchSending}
                                    onClick={() =>
                                      handleTransmitSingleToSpv(item)
                                    }
                                    title={`Transmite factura ${item.fullNumber} în SPV ANAF`}
                                    aria-label={`Transmite factura ${item.fullNumber} în SPV ANAF`}
                                    style={{
                                      backgroundColor:
                                        "var(--tenant-theme-color, #0071e3)",
                                    }}
                                    className="w-8 h-8 rounded-full text-white inline-flex items-center justify-center cursor-pointer touch-manipulation disabled:opacity-60"
                                  >
                                    {isSendingThis ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : (
                                      <Send className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                )}

                                <button
                                  type="button"
                                  onClick={() =>
                                    navigate(`/facturi-emise/${item.id}`)
                                  }
                                  title={`Vezi factura ${item.fullNumber}`}
                                  aria-label={`Vezi factura ${item.fullNumber}`}
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                                >
                                  <Eye className="w-3.5 h-3.5" />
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
        </div>
      )}

      {/* ===================================================================== */}
      {/* RADIX DIALOG: CLOSE / REOPEN ACCOUNTING MONTH                         */}
      {/* ===================================================================== */}
      <Dialog open={closureDialogOpen} onOpenChange={setClosureDialogOpen}>
        <DialogContent className="sm:max-w-[460px] font-sans overscroll-contain">
          <DialogHeader>
            <DialogTitle>
              {isMonthClosed
                ? `Redeschide luna ${formatMonthRo(selectedMonth)}`
                : `Închide luna contabilă ${formatMonthRo(selectedMonth)}`}
            </DialogTitle>
            <DialogDescription>
              {isMonthClosed
                ? "Redeschiderea perioadei permite actualizarea notei de închidere și reevaluarea listei de verificare."
                : closingData?.overallStatus === "blocked"
                  ? "Atenție: există încă verificări cu blocaj activ (extrase discontinue sau facturi netransmise în SPV). Poți salva totuși închiderea cu o notă explicativă pentru contabil."
                  : "Se va salva instantaneul cifrelor contabile și al listei de verificare pentru această lună."}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5">
            <label
              htmlFor="month_closing_note_field"
              className="text-[12.5px] font-medium text-[#1d1d1f] dark:text-[#e5e5ea]"
            >
              Notă pentru contabilitate (opțional)
            </label>
            <textarea
              id="month_closing_note_field"
              name="month_closing_notes"
              rows={3}
              value={closureNotes}
              onChange={(e) => setClosureNotes(e.target.value)}
              placeholder="Observații privind extrasele, deconturile sau documentele predate..."
              className="apple-input w-full p-2.5 text-[16px] md:text-[13px] resize-none"
            />
          </div>

          <DialogFooter className="gap-2">
            <button
              type="button"
              onClick={() => setClosureDialogOpen(false)}
              className="apple-btn-glass h-9 px-4 rounded-full text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
            >
              Anulează
            </button>
            <button
              type="button"
              disabled={setMonthStatusMut.isPending}
              onClick={() =>
                setMonthStatusMut.mutate({
                  monthKey: closingData?.monthKey || selectedMonth,
                  action: isMonthClosed ? "reopen" : "close",
                  notes: closureNotes.trim() || null,
                })
              }
              style={{
                backgroundColor: "var(--tenant-theme-color, #0071e3)",
              }}
              className="h-9 px-4 rounded-full text-[13px] font-semibold text-white shadow-xs hover:opacity-95 inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-60"
            >
              {setMonthStatusMut.isPending && (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              )}
              <span>
                {isMonthClosed ? "Redeschide Luna" : "Confirmă Închiderea"}
              </span>
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ===================================================================== */}
      {/* RADIX ALERT DIALOG: BATCH SPV ANAF TRANSMISSION                       */}
      {/* ===================================================================== */}
      <AlertDialog open={batchConfirmOpen} onOpenChange={setBatchConfirmOpen}>
        <AlertDialogContent className="font-sans overscroll-contain">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Transmitere în lot către SPV ANAF ({batchCandidateIds.length}{" "}
              {batchCandidateIds.length === 1 ? "factură" : "facturi"})
            </AlertDialogTitle>
            <AlertDialogDescription>
              Facturile interne selectate vor fi convertite în format RO e-Factura
              UBL 2.1 și încărcate oficial în Spațiul Privat Virtual ANAF.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full">
              Anulează
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleExecuteBatchSend();
              }}
              style={{
                backgroundColor: "var(--tenant-theme-color, #0071e3)",
              }}
              className="rounded-full text-white"
            >
              Transmite în SPV
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
