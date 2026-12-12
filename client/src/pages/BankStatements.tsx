import { useState, useRef, useMemo, useCallback, useEffect } from "react";
import {
  Landmark,
  Upload,
  Search,
  Eye,
  Download,
  Trash2,
  Pencil,
  RefreshCw,
  Loader2,
  FileText,
  FileSpreadsheet,
  Calendar,
  Coins,
  ShieldCheck,
  X,
  Plus,
  CheckCircle2,
  Copy,
  Check,
  ExternalLink,
  ChevronDown,
  Package,
  Printer,
  CheckSquare,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  Sparkles,
} from "lucide-react";
import { Link, useSearch } from "wouter";
import { toast } from "sonner";
import JSZip from "jszip";
import { trpc } from "@/lib/trpc";
import DocumentModalPreview from "@/components/DocumentModalPreview";
import BankStatementDetailModal from "@/components/BankStatementDetailModal";
import OpenBankingModal from "@/components/OpenBankingModal";
import SmartReconciliationSuggestionsModal from "@/components/SmartReconciliationSuggestionsModal";
import {
  BankBalancesStrip,
  type FilteredAccountCardStat,
} from "@/components/BankBalancesStrip";
import BankStatementPrintQueueModal, {
  printSingleBankStatement,
  type PrintableStatementItem,
} from "@/components/BankStatementPrintQueueModal";
import {
  groupStatementsByMonth,
  formatStatementPeriodLabel,
  getStatementBalanceDifference,
  cleanStatementNotes,
  type StatementSortColumn,
  type SortDirection,
} from "@/lib/statementMonthGroups";
import {
  evaluateSmartStatementSearch,
  getSmartOperationSummaryLabel,
} from "@shared/bankSmartSearch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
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

interface DraftStatement {
  uid: string;
  fileKey: string;
  fileUrl: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  bankName: string;
  iban: string;
  currency: string;
  statementNumber: string;
  statementMonth: string;
  periodStart: string;
  periodEnd: string;
  openingBalance: string;
  closingBalance: string;
  totalDebit: string;
  totalCredit: string;
  transactionsCount: number | null;
  notes: string;
}

const COMMON_BANKS = [
  "Banca Transilvania",
  "ING Bank",
  "UniCredit Bank",
  "BCR (Banca Comercială Română)",
  "Raiffeisen Bank",
  "BRD - Groupe Société Générale",
  "CEC Bank",
  "Revolut Bank",
  "Salt Bank",
  "Libra Internet Bank",
  "Vista Bank",
  "Garanti BBVA",
  "Trezoreria Statului",
  "Wise",
  "Stripe",
];

function formatMonthRo(ym: string): string {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || "—";
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1, 1);
  return d.toLocaleDateString("ro-RO", { month: "long", year: "numeric" });
}

function getMonthBounds(ym?: string | null): { start: string; end: string } | null {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return null;
  const [y, m] = ym.split("-").map(Number);
  if (!y || m < 1 || m > 12) return null;
  const lastDay = new Date(y, m, 0).getDate();
  const mm = String(m).padStart(2, "0");
  const dd = String(lastDay).padStart(2, "0");
  return {
    start: `${y}-${mm}-01`,
    end: `${y}-${mm}-${dd}`,
  };
}

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("ro-RO", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function formatMoney(val: number | null | undefined, currency = "RON"): string {
  if (val === null || val === undefined || isNaN(Number(val))) return "—";
  return `${Number(val).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatSignedMoney(
  val: number | null | undefined,
  currency = "RON"
): string {
  if (val === null || val === undefined || isNaN(Number(val))) return "—";
  const num = Math.round(Number(val) * 100) / 100;
  const absFormatted = Math.abs(num).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const sign = num > 0.004 ? "+" : num < -0.004 ? "-" : "";
  return `${sign}${absFormatted} ${currency}`;
}

function formatAmountOnly(val: number): string {
  return Math.abs(val).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatFileSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function BankStatements() {
  const [search, setSearch] = useState("");
  const [monthFilter, setMonthFilter] = useState("all");
  const [currencyFilter, setCurrencyFilter] = useState("all");

  const [showUploadModal, setShowUploadModal] = useState(false);
  const [drafts, setDrafts] = useState<DraftStatement[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [editingStmt, setEditingStmt] = useState<any | null>(null);
  const [detailStatementId, setDetailStatementId] = useState<number | null>(null);
  const [detailTransactionId, setDetailTransactionId] = useState<number | null>(null);
  const [detailTransactionIds, setDetailTransactionIds] = useState<number[] | null>(null);
  const [highlightedStatementId, setHighlightedStatementId] = useState<number | null>(null);
  const searchQuery = useSearch();
  const handledDeepLinkRef = useRef<string>("");
  const [deleteTarget, setDeleteTarget] = useState<any | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkEditOpen, setBulkEditOpen] = useState(false);
  const [bulkForm, setBulkForm] = useState<{
    bankName: string;
    iban: string;
    currency: string;
    statementMonth: string;
    notes: string;
  }>({
    bankName: "",
    iban: "",
    currency: "keep",
    statementMonth: "",
    notes: "",
  });
  const [copiedIban, setCopiedIban] = useState<string | null>(null);
  const [collapsedMonths, setCollapsedMonths] = useState<Record<string, boolean>>({});
  const [downloadingMonthZip, setDownloadingMonthZip] = useState<string | null>(null);
  const [showOpenBankingModal, setShowOpenBankingModal] = useState(false);
  const [showSmartReconcileModal, setShowSmartReconcileModal] = useState(false);
  const [printQueueItems, setPrintQueueItems] = useState<PrintableStatementItem[]>([]);
  const [showPrintQueue, setShowPrintQueue] = useState(false);

  const [previewDoc, setPreviewDoc] = useState<{
    isOpen: boolean;
    title: string;
    pdfUrl: string | null;
    filename?: string;
  }>({
    isOpen: false,
    title: "",
    pdfUrl: null,
  });

  const utils = trpc.useUtils();
  const invalidateBankAndInvoices = async () => {
    await Promise.all([
      utils.accountantPortal.getData.invalidate(),
      utils.bankStatements.list.invalidate(),
      utils.bankStatements.listTransactions.invalidate(),
      utils.bankStatements.smartReconciliationProposals.invalidate(),
      utils.bankStatements.accountBalances.invalidate(),
      utils.bankStatements.accountBalances.refetch(),
      utils.openBanking.getStatus.invalidate(),
      utils.openBanking.listNotifications.invalidate(),
      utils.emittedInvoice.list.invalidate(),
      utils.invoiceArchive.list.invalidate(),
      utils.invoiceArchive.stats.invalidate(),
      utils.reinvoice.list.invalidate(),
    ]);
  };
  const smartProposalsQuery =
    trpc.bankStatements.smartReconciliationProposals.useQuery(undefined, {
      refetchOnWindowFocus: true,
    });
  const smartProposalsCount = smartProposalsQuery.data?.summary?.total || 0;
  const { data, isLoading, refetch } = trpc.bankStatements.list.useQuery(
    undefined,
    {
      refetchOnWindowFocus: true,
      refetchInterval: 60 * 1000,
    }
  );
  const obStatusQuery = trpc.openBanking.getStatus.useQuery(undefined, {
    refetchOnWindowFocus: true,
    refetchInterval: 60 * 1000,
  });
  const activeObConnections = useMemo(
    () =>
      (obStatusQuery.data?.connections || []).filter(
        (c: any) => c.status === "active"
      ).length,
    [obStatusQuery.data?.connections]
  );
  const obSyncMutation = trpc.openBanking.syncNow.useMutation({
    onSuccess: (res: any) => {
      const newTx =
        typeof res?.newTransactions === "number"
          ? res.newTransactions
          : res.importedTransactions;
      const recNote =
        res.autoReconciledInvoices > 0
          ? ` · ${res.autoReconciledInvoices} ${
              res.autoReconciledInvoices === 1
                ? "factură bifată automat"
                : "facturi bifate automat"
            }`
          : "";
      toast.success(
        newTx > 0
          ? `Sincronizat cu banca: ${newTx} ${
              newTx === 1 ? "tranzacție nouă preluată" : "tranzacții noi preluate"
            }${recNote}.`
          : `Solduri și tranzacții verificate la zi cu banca (nicio mișcare nouă)${recNote}.`
      );
      refetch();
      obStatusQuery.refetch();
      invalidateBankAndInvoices();
    },
    onError: (err) => toast.error(err.message),
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("ob_connected") === "1") {
      const accs = Number(params.get("accounts") || 0);
      const synced = Number(params.get("synced") || 0);
      const rec = Number(params.get("reconciled") || 0);
      const recNote =
        rec > 0
          ? ` · ${rec} ${rec === 1 ? "factură bifată automat" : "facturi bifate automat"}`
          : "";
      toast.success(
        `Bancă conectată prin PSD2 (${accs} ${
          accs === 1 ? "cont" : "conturi"
        }, ${synced} tranzacții preluate${recNote}).`
      );
      window.history.replaceState({}, "", window.location.pathname);
      refetch();
      obStatusQuery.refetch();
      invalidateBankAndInvoices();
    } else if (params.get("ob_error")) {
      toast.error(params.get("ob_error") || "Eroare la conectarea PSD2.");
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, []);
  const createMutation = trpc.bankStatements.create.useMutation();
  const updateMutation = trpc.bankStatements.update.useMutation({
    onSuccess: () => {
      toast.success("Extrasul de cont a fost actualizat!");
      setEditingStmt(null);
      refetch();
      invalidateBankAndInvoices();
    },
    onError: (err) => toast.error(err.message),
  });
  const deleteMutation = trpc.bankStatements.delete.useMutation({
    onSuccess: (_, vars) => {
      toast.success("Extrasul de cont a fost șters.");
      setDeleteTarget(null);
      setSelectedIds((prev) => {
        if (!prev.has(vars.id)) return prev;
        const next = new Set(prev);
        next.delete(vars.id);
        return next;
      });
      refetch();
      invalidateBankAndInvoices();
    },
    onError: (err) => toast.error(err.message),
  });
  const bulkUpdateMutation = trpc.bankStatements.bulkUpdate.useMutation({
    onSuccess: (res) => {
      toast.success(
        `${res.updatedCount} ${
          res.updatedCount === 1 ? "extras actualizat" : "extrase actualizate"
        }.`
      );
      setBulkEditOpen(false);
      setSelectedIds(new Set());
      refetch();
      invalidateBankAndInvoices();
    },
    onError: (err) => toast.error(err.message),
  });
  const bulkDeleteMutation = trpc.bankStatements.bulkDelete.useMutation({
    onSuccess: (res) => {
      toast.success(
        `${res.deletedCount} ${
          res.deletedCount === 1 ? "extras șters" : "extrase șterse"
        }.`
      );
      setBulkDeleteOpen(false);
      setSelectedIds(new Set());
      refetch();
      invalidateBankAndInvoices();
    },
    onError: (err) => toast.error(err.message),
  });
  const unpackZipMutation = trpc.bankStatements.unpackZip.useMutation({
    onSuccess: (res: any) => {
      const recNote =
        res?.autoReconciledCount > 0
          ? ` · ${res.autoReconciledCount} ${
              res.autoReconciledCount === 1
                ? "factură bifată automat"
                : "facturi bifate automat"
            }`
          : "";
      toast.success(`${res.count} extrase PDF au fost extrase${recNote}.`);
      refetch();
      invalidateBankAndInvoices();
    },
    onError: (err) => toast.error(err.message),
  });

  const allItems = data?.items || [];
  const savedAccounts = data?.savedAccounts || [];

  useEffect(() => {
    if (!searchQuery) {
      handledDeepLinkRef.current = "";
      return;
    }
    const params = new URLSearchParams(searchQuery);
    const rawStmtId = Number(params.get("statementId") || 0);
    const rawTxId = Number(params.get("txId") || 0);
    const rawTxIdsCsv = String(params.get("txIds") || "").trim();
    const parsedTxIds = rawTxIdsCsv
      ? rawTxIdsCsv
          .split(",")
          .map((s) => parseInt(s.trim(), 10))
          .filter((n) => Number.isFinite(n) && n > 0)
      : rawTxId > 0
        ? [rawTxId]
        : [];
    if (!rawStmtId || rawStmtId <= 0) return;

    const linkKey = `${rawStmtId}:${parsedTxIds.join(",")}`;
    if (handledDeepLinkRef.current !== linkKey) {
      setDetailStatementId(rawStmtId);
      setDetailTransactionId(parsedTxIds[0] ?? null);
      setDetailTransactionIds(parsedTxIds.length > 0 ? parsedTxIds : null);
      setHighlightedStatementId(rawStmtId);
      setMonthFilter("all");
      setCurrencyFilter("all");
      setSearch("");
    }

    if (allItems.length > 0 && handledDeepLinkRef.current !== linkKey) {
      handledDeepLinkRef.current = linkKey;
      const targetStmt = allItems.find((s: any) => Number(s.id) === rawStmtId);
      if (targetStmt?.statementMonth) {
        setCollapsedMonths((prev) =>
          prev[targetStmt.statementMonth]
            ? { ...prev, [targetStmt.statementMonth]: false }
            : prev
        );
      }
      requestAnimationFrame(() => {
        const candidates = Array.from(
          document.querySelectorAll(`[data-statement-id="${rawStmtId}"]`)
        ) as HTMLElement[];
        const rowEl =
          candidates.find((el) => el.offsetParent !== null) || candidates[0];
        if (rowEl && "scrollIntoView" in rowEl) {
          rowEl.scrollIntoView({
            behavior: "smooth",
            block: "center",
          });
        }
      });
    }
  }, [searchQuery, allItems]);

  const validSelectedIds = useMemo(() => {
    if (selectedIds.size === 0) return selectedIds;
    const existingSet = new Set(allItems.map((i: any) => Number(i.id)));
    const next = new Set<number>();
    selectedIds.forEach((id) => {
      if (existingSet.has(id)) next.add(id);
    });
    return next;
  }, [selectedIds, allItems]);

  const toggleSelectOne = useCallback((id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleSelectGroup = useCallback((items: any[]) => {
    if (!items.length) return;
    setSelectedIds((prev) => {
      const ids = items.map((i: any) => Number(i.id));
      const allSelected = ids.every((id) => prev.has(id));
      const next = new Set(prev);
      if (allSelected) {
        ids.forEach((id) => next.delete(id));
      } else {
        ids.forEach((id) => next.add(id));
      }
      return next;
    });
  }, []);

  const availableMonths = useMemo(() => {
    const s = new Set<string>();
    allItems.forEach((i: any) => {
      if (i.statementMonth) s.add(i.statementMonth);
    });
    return Array.from(s).sort((a, b) => b.localeCompare(a));
  }, [allItems]);

  const filteredItems = useMemo(() => {
    const q = search.trim();
    const out: any[] = [];

    for (const item of allItems) {
      if (monthFilter !== "all" && item.statementMonth !== monthFilter) continue;
      if (
        currencyFilter !== "all" &&
        String(item.currency || "RON").toUpperCase() !== currencyFilter
      ) {
        continue;
      }
      if (q) {
        const res = evaluateSmartStatementSearch(item, q);
        if (!res.matches) continue;
        out.push({
          ...item,
          _matchedTransactions: res.matchedTransactions,
          _headerMatchesAllTokens: res.headerMatchesAllTokens,
        });
      } else {
        out.push(item);
      }
    }
    return out;
  }, [allItems, monthFilter, currencyFilter, search]);

  const selectedActionItems = useMemo(() => {
    if (validSelectedIds.size === 0) return [];
    const inFiltered = filteredItems.filter((i: any) =>
      validSelectedIds.has(i.id)
    );
    return inFiltered.length > 0
      ? inFiltered
      : allItems.filter((i: any) => validSelectedIds.has(i.id));
  }, [validSelectedIds, filteredItems, allItems]);

  const filteredMonthsCount = useMemo(() => {
    const s = new Set<string>();
    filteredItems.forEach((i: any) => {
      if (i.statementMonth) s.add(i.statementMonth);
    });
    return s.size;
  }, [filteredItems]);

  const uniqueBanksCount = useMemo(() => {
    const s = new Set<string>();
    filteredItems.forEach((i: any) => {
      if (i.iban) s.add(`${String(i.iban).replace(/\s+/g, "").toUpperCase()}|${String(i.currency || "RON").toUpperCase()}`);
      else if (i.bankName) s.add(`${i.bankName}|${String(i.currency || "RON").toUpperCase()}`);
    });
    return s.size;
  }, [filteredItems]);

  const getEffectiveStatementFlows = useCallback(
    (st: any): { credit: number; debit: number } => {
      const matchedTxs = Array.isArray(st._matchedTransactions)
        ? st._matchedTransactions
        : [];
      if (
        search.trim() !== "" &&
        !st._headerMatchesAllTokens &&
        matchedTxs.length > 0
      ) {
        let crSum = 0;
        let dbSum = 0;
        for (const tx of matchedTxs) {
          const cr =
            tx.credit !== null && tx.credit !== undefined
              ? Number(tx.credit)
              : String(tx.direction) === "credit"
                ? Number(tx.amount || 0)
                : 0;
          const db =
            tx.debit !== null && tx.debit !== undefined
              ? Number(tx.debit)
              : String(tx.direction) !== "credit"
                ? Number(tx.amount || 0)
                : 0;
          if (Number.isFinite(cr)) crSum += cr;
          if (Number.isFinite(db)) dbSum += db;
        }
        return {
          credit: Number(crSum.toFixed(2)),
          debit: Number(dbSum.toFixed(2)),
        };
      }
      return {
        credit: Number(st.totalCredit || 0),
        debit: Number(st.totalDebit || 0),
      };
    },
    [search]
  );

  const formatMatchedStatementPreview = useCallback((stmt: any): {
    short: string;
    full: string;
  } | null => {
    const matchedTxs = Array.isArray(stmt._matchedTransactions)
      ? stmt._matchedTransactions
      : [];
    if (matchedTxs.length === 0) return null;
    const cur = String(stmt.currency || "RON").toUpperCase();
    const lines = matchedTxs.map((tx: any) => {
      const lbl = getSmartOperationSummaryLabel(tx);
      const signed =
        tx.credit !== null && tx.credit !== undefined
          ? Number(tx.credit)
          : tx.debit !== null && tx.debit !== undefined
            ? -Number(tx.debit)
            : (String(tx.direction) === "credit" ? 1 : -1) * Number(tx.amount || 0);
      return `${lbl} (${formatSignedMoney(signed, cur)})`;
    });
    if (matchedTxs.length === 1) {
      return { short: lines[0], full: lines[0] };
    }
    let net = 0;
    for (const tx of matchedTxs) {
      const signed =
        tx.credit !== null && tx.credit !== undefined
          ? Number(tx.credit)
          : tx.debit !== null && tx.debit !== undefined
            ? -Number(tx.debit)
            : (String(tx.direction) === "credit" ? 1 : -1) * Number(tx.amount || 0);
      if (Number.isFinite(signed)) net += signed;
    }
    return {
      short: `${matchedTxs.length} tranzacții găsite · ${formatSignedMoney(Number(net.toFixed(2)), cur)}`,
      full: lines.join(" • "),
    };
  }, []);

  const filteredTotalsByCurrency = useMemo(() => {
    const rank = (c: string) => (c === "RON" ? 0 : c === "EUR" ? 1 : c === "USD" ? 2 : 3);
    const map = new Map<string, { currency: string; credit: number; debit: number }>();
    for (const st of filteredItems) {
      const cur = String(st.currency || "RON").toUpperCase();
      const entry = map.get(cur) || { currency: cur, credit: 0, debit: 0 };
      const flows = getEffectiveStatementFlows(st);
      entry.credit += flows.credit;
      entry.debit += flows.debit;
      map.set(cur, entry);
    }
    return Array.from(map.values()).sort(
      (a, b) => rank(a.currency) - rank(b.currency) || a.currency.localeCompare(b.currency)
    );
  }, [filteredItems, getEffectiveStatementFlows]);

  const filteredByAccount = useMemo<FilteredAccountCardStat[]>(() => {
    const map = new Map<string, FilteredAccountCardStat>();
    for (const st of filteredItems) {
      const cur = String(st.currency || "RON").toUpperCase();
      const cleanIban = String(st.iban || "").replace(/\s+/g, "").toUpperCase();
      const bName = String(st.bankName || "Bancă").trim();
      const key = `${cur}|${cleanIban || bName.toLowerCase()}`;
      const entry = map.get(key) || {
        iban: cleanIban || null,
        bankName: bName,
        currency: cur,
        credit: 0,
        debit: 0,
        net: 0,
        count: 0,
      };
      const flows = getEffectiveStatementFlows(st);
      entry.credit += flows.credit;
      entry.debit += flows.debit;
      entry.net = Number((entry.credit - entry.debit).toFixed(2));
      entry.count += 1;
      map.set(key, entry);
    }
    return Array.from(map.values());
  }, [filteredItems, getEffectiveStatementFlows]);

  const currentYm = useMemo(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  }, []);

  const handleUploadFiles = useCallback(
    async (filesList: FileList | File[]) => {
      const rawArr = Array.from(filesList);
      if (rawArr.length === 0) return;

      const seenBatch = new Set<string>();
      const arr = rawArr.filter((f) => {
        const sig = `${f.name}:${f.size}:${f.lastModified}`;
        if (seenBatch.has(sig)) return false;
        seenBatch.add(sig);
        return true;
      });
      if (arr.length === 0) return;

      const hadModalOpen = showUploadModal;
      setShowUploadModal(true);
      setIsUploading(true);
      try {
        const formData = new FormData();
        for (const f of arr) {
          formData.append("files", f);
        }
        const authToken = localStorage.getItem("authToken");
        const res = await fetch("/api/upload-bank-statement", {
          method: "POST",
          headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
          body: formData,
          credentials: "include",
        });

        const payload = await res.json().catch(() => null);
        if (!res.ok) {
          throw new Error(payload?.error || "Eroare la încărcarea extrasului de cont");
        }

        const uploaded = payload?.files || [];
        const serverSkipped = Number(payload?.skippedDuplicates || 0);
        const defaultAccount = savedAccounts[0];

        const nextDrafts: DraftStatement[] = uploaded.map((u: any) => {
          const ext = u.extracted || {};
          const matchedSaved = ext.iban
            ? savedAccounts.find(
                (a: any) =>
                  a.iban.replace(/\s+/g, "").toUpperCase() ===
                  String(ext.iban).replace(/\s+/g, "").toUpperCase()
              )
            : null;

          return {
            uid: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            fileKey: u.fileKey,
            fileUrl: u.fileUrl,
            fileName: u.fileName,
            fileSize: u.fileSize || 0,
            fileType: (u.fileType || "pdf").toLowerCase(),
            bankName:
              ext.bankName ||
              matchedSaved?.bankName ||
              defaultAccount?.bankName ||
              "",
            iban: ext.iban || matchedSaved?.iban || defaultAccount?.iban || "",
            currency:
              ext.currency ||
              matchedSaved?.currency ||
              defaultAccount?.currency ||
              "RON",
            statementNumber: ext.statementNumber || "",
            statementMonth: ext.statementMonth || currentYm,
            periodStart:
              ext.periodStart ||
              getMonthBounds(ext.statementMonth || currentYm)?.start ||
              "",
            periodEnd:
              ext.periodEnd ||
              getMonthBounds(ext.statementMonth || currentYm)?.end ||
              "",
            openingBalance: ext.openingBalance ?? "",
            closingBalance: ext.closingBalance ?? "",
            totalDebit: ext.totalDebit ?? "",
            totalCredit: ext.totalCredit ?? "",
            transactionsCount: ext.transactionsCount ?? null,
            notes: "",
          };
        });

        const isSameDraftOrExisting = (cand: DraftStatement, ex: any) => {
          const cName = String(cand.fileName || "").trim().toLowerCase();
          const eName = String(ex.fileName || "").trim().toLowerCase();
          if (cName && eName && cName === eName) {
            if (!cand.fileSize || !ex.fileSize || Number(cand.fileSize) === Number(ex.fileSize)) {
              return true;
            }
          }
          const cIban = String(cand.iban || "").replace(/\s+/g, "").toUpperCase();
          const eIban = String(ex.iban || "").replace(/\s+/g, "").toUpperCase();
          const cCur = String(cand.currency || "RON").toUpperCase();
          const eCur = String(ex.currency || "RON").toUpperCase();
          if (
            cIban &&
            cIban === eIban &&
            cCur === eCur &&
            cand.statementMonth === ex.statementMonth &&
            cand.periodStart &&
            cand.periodStart === ex.periodStart &&
            cand.periodEnd &&
            cand.periodEnd === ex.periodEnd
          ) {
            const cOpen = cand.openingBalance !== "" ? Number(cand.openingBalance).toFixed(2) : null;
            const eOpen =
              ex.openingBalance !== null && ex.openingBalance !== undefined && ex.openingBalance !== ""
                ? Number(ex.openingBalance).toFixed(2)
                : null;
            const cClose = cand.closingBalance !== "" ? Number(cand.closingBalance).toFixed(2) : null;
            const eClose =
              ex.closingBalance !== null && ex.closingBalance !== undefined && ex.closingBalance !== ""
                ? Number(ex.closingBalance).toFixed(2)
                : null;
            if ((cOpen !== null || cClose !== null) && cOpen === eOpen && cClose === eClose) {
              return true;
            }
          }
          return false;
        };

        let localSkipped = 0;
        const uniqueNextDrafts: DraftStatement[] = [];
        for (const nd of nextDrafts) {
          const dupInExisting = allItems.some(
            (ex: any) =>
              String(ex.fileType || "").toLowerCase() !== "psd2" &&
              isSameDraftOrExisting(nd, ex)
          );
          const dupInDrafts =
            drafts.some((ex) => isSameDraftOrExisting(nd, ex)) ||
            uniqueNextDrafts.some((ex) => isSameDraftOrExisting(nd, ex));
          if (dupInExisting || dupInDrafts) {
            localSkipped += 1;
          } else {
            uniqueNextDrafts.push(nd);
          }
        }

        const totalSkipped = serverSkipped + localSkipped;

        if (uniqueNextDrafts.length === 0) {
          if (totalSkipped > 0) {
            toast.info(
              totalSkipped === 1
                ? "Extrasul există deja în evidență (dublură ignorată)."
                : `Toate cele ${totalSkipped} extrase există deja în evidență (dubluri ignorate).`
            );
          }
          if (!hadModalOpen && drafts.length === 0) {
            setShowUploadModal(false);
          }
          return;
        }

        setDrafts((prev) => [...prev, ...uniqueNextDrafts]);
        toast.success(
          totalSkipped > 0
            ? `${uniqueNextDrafts.length} ${
                uniqueNextDrafts.length === 1 ? "extras nou încărcat" : "extrase noi încărcate"
              } (${totalSkipped} ${totalSkipped === 1 ? "dublură ignorată" : "dubluri ignorate"})`
            : `${uniqueNextDrafts.length} ${
                uniqueNextDrafts.length === 1 ? "extras încărcat" : "extrase încărcate"
              } — verifică detaliile și salvează`
        );
      } catch (err: any) {
        toast.error(err?.message || "Eroare la încărcare");
      } finally {
        setIsUploading(false);
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    },
    [savedAccounts, currentYm, allItems, drafts, showUploadModal]
  );

  const updateDraft = (uid: string, patch: Partial<DraftStatement>) => {
    setDrafts((prev) => prev.map((d) => (d.uid === uid ? { ...d, ...patch } : d)));
  };

  const handleSaveDrafts = async () => {
    if (drafts.length === 0) {
      toast.error("Încarcă cel puțin un fișier de extras de cont.");
      return;
    }
    for (let i = 0; i < drafts.length; i++) {
      const d = drafts[i];
      if (!d.bankName.trim()) {
        toast.error(`Completează numele băncii la extrasul #${i + 1} (${d.fileName}).`);
        return;
      }
      if (!/^\d{4}-\d{2}$/.test(d.statementMonth)) {
        toast.error(`Selectează luna extrasului #${i + 1} (${d.fileName}).`);
        return;
      }
    }

    setIsSaving(true);
    try {
      let savedCount = 0;
      let skippedCount = 0;
      let autoReconciledTotal = 0;
      for (const d of drafts) {
        const res: any = await createMutation.mutateAsync({
          bankName: d.bankName.trim(),
          iban: d.iban.trim() || null,
          currency: d.currency.toUpperCase(),
          statementNumber: d.statementNumber.trim() || null,
          statementMonth: d.statementMonth,
          periodStart: d.periodStart || null,
          periodEnd: d.periodEnd || null,
          openingBalance: d.openingBalance !== "" ? d.openingBalance : null,
          closingBalance: d.closingBalance !== "" ? d.closingBalance : null,
          totalDebit: d.totalDebit !== "" ? d.totalDebit : null,
          totalCredit: d.totalCredit !== "" ? d.totalCredit : null,
          transactionsCount: d.transactionsCount,
          fileKey: d.fileKey,
          fileUrl: d.fileUrl,
          fileName: d.fileName,
          fileType: d.fileType,
          fileSize: d.fileSize,
          notes: d.notes.trim() || null,
        });
        if (res?.skippedDuplicate) skippedCount += 1;
        else {
          savedCount += 1;
          if (typeof res?.autoReconciledCount === "number") {
            autoReconciledTotal += res.autoReconciledCount;
          }
        }
      }

      invalidateBankAndInvoices();
      await refetch();

      const autoNote =
        autoReconciledTotal > 0
          ? ` · ${autoReconciledTotal} ${
              autoReconciledTotal === 1
                ? "factură bifată automat"
                : "facturi bifate automat"
            }`
          : "";

      if (savedCount === 0 && skippedCount > 0) {
        toast.info(
          skippedCount === 1
            ? "Extrasul exista deja în evidență (dublură ignorată)."
            : `Toate cele ${skippedCount} extrase existau deja în evidență (dubluri ignorate).`
        );
      } else if (skippedCount > 0) {
        toast.success(
          `${savedCount} ${
            savedCount === 1 ? "extras salvat" : "extrase salvate"
          } (${skippedCount} ${
            skippedCount === 1 ? "dublură ignorată" : "dubluri ignorate"
          })${autoNote}.`
        );
      } else {
        toast.success(
          `${
            savedCount === 1
              ? "Extrasul de cont a fost salvat"
              : `${savedCount} extrase de cont au fost salvate`
          }${autoNote}.`
        );
      }
      setDrafts([]);
      setShowUploadModal(false);
    } catch (err: any) {
      toast.error(err?.message || "Eroare la salvarea extraselor de cont");
    } finally {
      setIsSaving(false);
    }
  };

  const downloadStatementFile = async (stmt: any) => {
    try {
      const token = localStorage.getItem("authToken");
      const url = `/api/pdf/bank-statement/${stmt.id}?download=1`;
      const res = await fetch(url, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Fișier indisponibil");
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      const rawType = String(stmt.fileType || "pdf").toLowerCase();
      const isPsd2 = rawType === "psd2";
      const rawName = String(
        stmt.fileName ||
          `Extras_${stmt.bankName}_${stmt.statementMonth}.${isPsd2 ? "pdf" : rawType}`
      );
      a.download =
        isPsd2 && !rawName.toLowerCase().endsWith(".pdf")
          ? `${rawName}.pdf`
          : rawName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
      toast.success("Extras descărcat!");
    } catch (err: any) {
      toast.error(err?.message || "Eroare la descărcarea extrasului");
    }
  };

  const handlePrintStatements = useCallback((targetItems: any[]) => {
    const printable = (targetItems || []).filter(
      (s: any) => String(s?.fileType || "").toLowerCase() !== "zip"
    );
    if (printable.length === 0) {
      toast.error("Nu există extrase de printat.");
      return;
    }
    if (printable.length === 1) {
      printSingleBankStatement(printable[0]);
      return;
    }
    setPrintQueueItems(printable);
    setShowPrintQueue(true);
  }, []);

  const copyIban = (iban: string) => {
    navigator.clipboard.writeText(iban);
    setCopiedIban(iban);
    toast.success("IBAN copiat în clipboard");
    setTimeout(() => setCopiedIban(null), 1800);
  };

  const hasActiveFilters =
    monthFilter !== "all" || currencyFilter !== "all" || search.trim() !== "";

  const [sortColumn, setSortColumn] = useState<StatementSortColumn>(() => {
    if (typeof window === "undefined") return "date";
    const saved = window.localStorage.getItem("bank_statements_sort_col");
    if (
      saved === "date" ||
      saved === "bank" ||
      saved === "file" ||
      saved === "openingBalance" ||
      saved === "difference" ||
      saved === "closingBalance"
    ) {
      return saved;
    }
    return "date";
  });

  const [sortDirection, setSortDirection] = useState<SortDirection>(() => {
    if (typeof window === "undefined") return "desc";
    const saved = window.localStorage.getItem("bank_statements_sort_dir");
    return saved === "asc" || saved === "desc" ? saved : "desc";
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.localStorage.setItem("bank_statements_sort_col", sortColumn);
    window.localStorage.setItem("bank_statements_sort_dir", sortDirection);
  }, [sortColumn, sortDirection]);

  const handleSortColumn = useCallback(
    (col: StatementSortColumn) => {
      if (sortColumn === col) {
        setSortDirection((prev) => (prev === "desc" ? "asc" : "desc"));
      } else {
        setSortColumn(col);
        setSortDirection(
          col === "date" ||
            col === "openingBalance" ||
            col === "difference" ||
            col === "closingBalance"
            ? "desc"
            : "asc"
        );
      }
    },
    [sortColumn]
  );

  const renderSortIcon = (col: StatementSortColumn) => {
    if (sortColumn === col) {
      return sortDirection === "desc" ? (
        <ArrowDown
          className="w-3.5 h-3.5 text-[#0071e3] dark:text-[#0a84ff] shrink-0"
          aria-hidden="true"
        />
      ) : (
        <ArrowUp
          className="w-3.5 h-3.5 text-[#0071e3] dark:text-[#0a84ff] shrink-0"
          aria-hidden="true"
        />
      );
    }
    return (
      <ArrowUpDown
        className="w-3 h-3 text-[#8e8e93] opacity-40 group-hover:opacity-85 transition-opacity shrink-0"
        aria-hidden="true"
      />
    );
  };

  const getAriaSort = (
    col: StatementSortColumn
  ): "ascending" | "descending" | "none" => {
    if (sortColumn !== col) return "none";
    return sortDirection === "asc" ? "ascending" : "descending";
  };

  const monthGroups = useMemo(
    () =>
      groupStatementsByMonth(filteredItems, {
        column: sortColumn,
        direction: sortDirection,
      }),
    [filteredItems, sortColumn, sortDirection]
  );

  const toggleMonthCollapse = (monthKey: string) => {
    setCollapsedMonths((prev) => ({ ...prev, [monthKey]: !prev[monthKey] }));
  };

  const downloadMonthZip = async (monthKey: string, itemsInMonth: any[]) => {
    if (!itemsInMonth.length) return;
    setDownloadingMonthZip(monthKey);
    try {
      const token = localStorage.getItem("authToken");
      const zip = new JSZip();
      const usedNames = new Set<string>();
      let added = 0;
      for (const st of itemsInMonth) {
        const res = await fetch(`/api/pdf/bank-statement/${st.id}?download=1`, {
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
          credentials: "include",
        });
        const ct = res.headers.get("content-type") || "";
        if (res.ok && !ct.includes("text/html")) {
          const blob = await res.blob();
          if (blob.size > 0) {
            const rawType = String(st.fileType || "pdf").toLowerCase();
            const isPsd2 = rawType === "psd2";
            const rawCandidate = String(
              st.fileName ||
                `Extras_${st.bankName}_${st.statementMonth || monthKey}.${
                  isPsd2 ? "pdf" : rawType
                }`
            );
            const normalizedName =
              isPsd2 && !rawCandidate.toLowerCase().endsWith(".pdf")
                ? `${rawCandidate}.pdf`
                : rawCandidate;
            const baseSafeName = normalizedName.replace(/[^a-zA-Z0-9._-]/g, "_");
            let finalName = baseSafeName;
            let suffix = 2;
            while (usedNames.has(finalName.toLowerCase())) {
              const dotIdx = baseSafeName.lastIndexOf(".");
              finalName =
                dotIdx > 0
                  ? `${baseSafeName.slice(0, dotIdx)}_${suffix}${baseSafeName.slice(dotIdx)}`
                  : `${baseSafeName}_${suffix}`;
              suffix++;
            }
            usedNames.add(finalName.toLowerCase());
            zip.file(finalName, blob);
            added++;
          }
        }
      }
      if (added === 0) throw new Error("Niciun fișier disponibil");
      const content = await zip.generateAsync({ type: "blob" });
      const blobUrl = URL.createObjectURL(content);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `Extrase_Cont_${monthKey}.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
      toast.success(`Arhiva Extrase_Cont_${monthKey}.zip (${added} extrase) a fost descărcată!`);
    } catch (err: any) {
      toast.error(err?.message || "Eroare la descărcarea arhivei lunii");
    } finally {
      setDownloadingMonthZip(null);
    }
  };

  return (
    <div
      className="p-3 sm:p-5 max-w-full space-y-4 overflow-x-hidden"
      onDragOver={(e) => {
        e.preventDefault();
        if (!showUploadModal) setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragging(false);
        if (showUploadModal) return;
        if (e.dataTransfer.files?.length) handleUploadFiles(e.dataTransfer.files);
      }}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3 flex-wrap px-0.5">
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <div className="min-w-0">
            <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
              Extrase de Cont
            </h1>
          </div>

          <div className="apple-segmented shrink-0">
            <button
              type="button"
              data-active={true}
              className="apple-segmented-item px-3.5 cursor-default"
            >
              Extrase
            </button>
            <Link href="/evidenta-banca">
              <span
                data-active={false}
                className="apple-segmented-item px-3.5 inline-flex items-center cursor-pointer"
              >
                Evidență Bancă
              </span>
            </Link>
          </div>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={() => setShowSmartReconcileModal(true)}
            title={
              smartProposalsCount > 0
                ? `Reconciliere Smart (${smartProposalsCount}): Plăți Grupate (Multi-Factură) & Diferențe Curs BNR (665/765)`
                : "Reconciliere Smart: Plăți Grupate (Multi-Factură) & Diferențe Curs BNR (665/765)"
            }
            aria-label={
              smartProposalsCount > 0
                ? `Reconciliere Smart (${smartProposalsCount} propuneri)`
                : "Reconciliere Smart: Plăți Grupate și Diferențe Curs BNR"
            }
            className="relative apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
          >
            <Sparkles className="w-4 h-4" aria-hidden="true" />
            {smartProposalsCount > 0 && (
              <span className="absolute -top-1 -right-1 min-w-[17px] h-[17px] px-1 rounded-full bg-emerald-600 text-white text-[10px] font-bold leading-none font-sans tabular-nums inline-flex items-center justify-center shadow-sm">
                {smartProposalsCount > 99 ? "99+" : smartProposalsCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setShowOpenBankingModal(true)}
            title={
              activeObConnections > 0
                ? `Bănci PSD2 conectate (${activeObConnections})`
                : "Conectare Bancă (PSD2)"
            }
            aria-label={
              activeObConnections > 0
                ? `Bănci PSD2 conectate (${activeObConnections})`
                : "Conectare Bancă (PSD2)"
            }
            className="relative apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
          >
            <Landmark className="w-4 h-4" aria-hidden="true" />
            {activeObConnections > 0 && (
              <span className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-[#1d1d1f] dark:bg-[#f5f5f7]" />
            )}
          </button>

          <button
            type="button"
            onClick={() => {
              if (activeObConnections > 0) {
                obSyncMutation.mutate({ daysBack: 90 });
              } else {
                refetch();
                utils.bankStatements.accountBalances.invalidate();
              }
            }}
            disabled={obSyncMutation.isPending}
            title={
              activeObConnections > 0
                ? "Sincronizează cu banca (PSD2)"
                : "Actualizează lista"
            }
            aria-label={
              activeObConnections > 0
                ? "Sincronizează cu banca (PSD2)"
                : "Actualizează lista"
            }
            className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50"
          >
            <RefreshCw
              className={`w-4 h-4 ${
                obSyncMutation.isPending || isLoading ? "animate-spin" : ""
              }`}
              aria-hidden="true"
            />
          </button>

          {filteredItems.length > 0 && (
            <>
              <button
                type="button"
                disabled={
                  downloadingMonthZip === "Toate" ||
                  downloadingMonthZip === "Selectate"
                }
                onClick={() => {
                  if (selectedActionItems.length === 1) {
                    downloadStatementFile(selectedActionItems[0]);
                  } else if (selectedActionItems.length > 1) {
                    downloadMonthZip("Selectate", selectedActionItems);
                  } else if (filteredItems.length === 1) {
                    downloadStatementFile(filteredItems[0]);
                  } else {
                    downloadMonthZip("Toate", filteredItems);
                  }
                }}
                title={
                  selectedActionItems.length > 0
                    ? `Descarcă selectate (${selectedActionItems.length})`
                    : "Descarcă toate"
                }
                aria-label={
                  selectedActionItems.length > 0
                    ? `Descarcă selectate (${selectedActionItems.length})`
                    : "Descarcă toate"
                }
                className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50"
              >
                {downloadingMonthZip === "Toate" ||
                downloadingMonthZip === "Selectate" ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Download className="w-4 h-4" aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                onClick={() =>
                  handlePrintStatements(
                    selectedActionItems.length > 0
                      ? selectedActionItems
                      : filteredItems
                  )
                }
                title={
                  selectedActionItems.length > 0
                    ? `Printează selectate (${selectedActionItems.length})`
                    : "Printează toate"
                }
                aria-label={
                  selectedActionItems.length > 0
                    ? `Printează selectate (${selectedActionItems.length})`
                    : "Printează toate"
                }
                className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
              >
                <Printer className="w-4 h-4" aria-hidden="true" />
              </button>
            </>
          )}

          <Link
            href="/setari?tab=accountant"
            title="Portal Contabil"
            aria-label="Portal Contabil"
            className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
          >
            <ExternalLink className="w-4 h-4" aria-hidden="true" />
          </Link>

          <button
            type="button"
            onClick={() => {
              setDrafts([]);
              setShowUploadModal(true);
            }}
            title="Adaugă extras de cont"
            aria-label="Adaugă extras de cont"
            className="apple-btn-prominent w-9 h-9 rounded-full inline-flex items-center justify-center text-white cursor-pointer"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
          </button>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".pdf,.csv,.txt,.sta,.mt940,.940,.xml,.xlsx,.xls,.zip"
            className="hidden"
            onChange={(e) => e.target.files && handleUploadFiles(e.target.files)}
          />
        </div>
      </div>

      {/* Live Account Balances Strip (switches dynamically to filtered sums per account when a search/filter is active) */}
      <BankBalancesStrip
        mode="banking"
        activeFilter={{
          isActive: hasActiveFilters,
          currencyFilter,
          unitLabel: { singular: "extras", plural: "extrase" },
          byAccount: filteredByAccount,
        }}
      />

      {/* Compact KPI Strip (always synchronized with active search/filters — each currency on its own clean row) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 tabular-nums">
        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-start gap-1 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            {hasActiveFilters ? "Extrase filtrate" : "Total extrase"}
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[16px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight">
              {filteredItems.length}
            </span>
            <span className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
              {filteredMonthsCount} {filteredMonthsCount === 1 ? "lună" : "luni"} ·{" "}
              {uniqueBanksCount} {uniqueBanksCount === 1 ? "cont" : "conturi"}
            </span>
          </div>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-start gap-1 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            {hasActiveFilters ? "Încasări (filtrat)" : "Încasări din extrase"}
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            {(() => {
              const fallbackCur =
                currencyFilter !== "all"
                  ? currencyFilter
                  : filteredTotalsByCurrency[0]?.currency || "RON";
              const nonZero = filteredTotalsByCurrency.filter((c) => c.credit > 0);
              const list =
                nonZero.length > 0 ? nonZero : filteredTotalsByCurrency.slice(0, 1);
              if (list.length === 0) {
                return (
                  <div className="text-[15px] sm:text-[16px] font-bold text-emerald-600 dark:text-emerald-400 tracking-[-0.015em] leading-tight truncate">
                    {formatMoney(0, fallbackCur)}
                  </div>
                );
              }
              return list.map((c, idx) => (
                <div
                  key={c.currency}
                  className={`${
                    idx === 0
                      ? "text-[15px] sm:text-[16px] font-bold"
                      : "text-[13px] sm:text-[13.5px] font-semibold opacity-90"
                  } text-emerald-600 dark:text-emerald-400 tracking-[-0.015em] leading-tight truncate`}
                >
                  +{formatMoney(c.credit, c.currency)}
                </div>
              ));
            })()}
          </div>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-start gap-1 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            {hasActiveFilters ? "Plăți (filtrat)" : "Plăți din extrase"}
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            {(() => {
              const fallbackCur =
                currencyFilter !== "all"
                  ? currencyFilter
                  : filteredTotalsByCurrency[0]?.currency || "RON";
              const nonZero = filteredTotalsByCurrency.filter((c) => c.debit > 0);
              const list =
                nonZero.length > 0 ? nonZero : filteredTotalsByCurrency.slice(0, 1);
              if (list.length === 0) {
                return (
                  <div className="text-[15px] sm:text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.015em] leading-tight truncate">
                    {formatMoney(0, fallbackCur)}
                  </div>
                );
              }
              return list.map((c, idx) => (
                <div
                  key={c.currency}
                  className={`${
                    idx === 0
                      ? "text-[15px] sm:text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]"
                      : "text-[13px] sm:text-[13.5px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]"
                  } tracking-[-0.015em] leading-tight truncate`}
                >
                  {c.debit > 0 ? "-" : ""}
                  {formatMoney(c.debit, c.currency)}
                </div>
              ));
            })()}
          </div>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-start gap-1 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            {hasActiveFilters ? "Balanță netă (filtrat)" : "Rulaj net extrase"}
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            {filteredTotalsByCurrency.length === 0 ? (
              <div className="text-[15px] sm:text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.015em] leading-tight truncate">
                {formatMoney(0, currencyFilter !== "all" ? currencyFilter : "RON")}
              </div>
            ) : (
              filteredTotalsByCurrency.map((c, idx) => {
                const net = Number((c.credit - c.debit).toFixed(2));
                return (
                  <div
                    key={c.currency}
                    className={`${
                      idx === 0
                        ? "text-[15px] sm:text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]"
                        : "text-[13px] sm:text-[13.5px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]"
                    } tracking-[-0.015em] leading-tight truncate`}
                  >
                    {net > 0 ? "+" : net < 0 ? "-" : ""}
                    {formatMoney(Math.abs(net), c.currency)}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Single-Row Fluid Filter Bar on Desktop + Comfortable Search & Dropdowns on Mobile */}
      <div className="apple-surface banking-filter-toolbar px-3 py-2">
        {/* ── MOBILE OPTIMIZED FILTER TOOLBAR (strictly < 768px) ── */}
        <div className="md:hidden space-y-2 py-0.5">
          <div className="flex items-center gap-1.5 w-full min-w-0">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                role="searchbox"
                name="stmt_filter_q_m"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută partener, comision, card, sumă, dată..."
                style={{ paddingLeft: 36, paddingRight: search ? 32 : 12 }}
                className="apple-pill-control rounded-full w-full h-[38px] text-[16px] outline-none text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93]"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  aria-label="Șterge căutarea"
                  className="absolute right-2 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full flex items-center justify-center hover:bg-black/[0.06] dark:hover:bg-white/[0.12] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5 text-[#6e6e73] dark:text-[#98989d]" />
                </button>
              )}
            </div>

            {filteredItems.length > 0 && (
              <button
                type="button"
                onClick={() => toggleSelectGroup(filteredItems)}
                data-filtered={
                  filteredItems.length > 0 &&
                  filteredItems.every((i: any) => validSelectedIds.has(i.id))
                }
                className="apple-pill-control w-[38px] h-[38px] rounded-full shrink-0 inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer touch-manipulation"
                title="Selectează sau deselectează toate extrasele afișate"
                aria-label="Selectează sau deselectează toate extrasele afișate"
              >
                <CheckSquare className="w-4 h-4" aria-hidden="true" />
              </button>
            )}

            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setMonthFilter("all");
                  setCurrencyFilter("all");
                  setSearch("");
                }}
                title="Resetează filtrele"
                aria-label="Resetează filtrele"
                className="apple-pill-control w-[38px] h-[38px] rounded-full shrink-0 flex items-center justify-center text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white cursor-pointer touch-manipulation"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          <div className="grid grid-cols-2 gap-1.5 w-full min-w-0">
            <Select value={currencyFilter} onValueChange={setCurrencyFilter}>
              <SelectTrigger
                data-filtered={currencyFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-3 text-[12px] flex items-center justify-between gap-1 [&>span]:truncate"
              >
                <SelectValue placeholder="Toate valutele" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Toate valutele</SelectItem>
                <SelectItem value="RON">RON</SelectItem>
                <SelectItem value="EUR">EUR</SelectItem>
                <SelectItem value="USD">USD</SelectItem>
              </SelectContent>
            </Select>

            <Select value={monthFilter} onValueChange={setMonthFilter}>
              <SelectTrigger
                data-filtered={monthFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-3 text-[12px] flex items-center justify-between gap-1 [&>span]:truncate"
              >
                <SelectValue placeholder="Toate lunile" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Toate lunile</SelectItem>
                {availableMonths.map((m) => (
                  <SelectItem key={m} value={m}>
                    {formatMonthRo(m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* ── DESKTOP FILTER ROW (100% unchanged) ── */}
        <div className="banking-filter-row max-md:!hidden">
          <div className="apple-segmented max-w-full overflow-x-auto no-scrollbar shrink-0">
            {[
              { id: "all", label: "Toate valutele" },
              { id: "RON", label: "RON" },
              { id: "EUR", label: "EUR" },
              { id: "USD", label: "USD" },
            ].map((c) => (
              <button
                key={c.id}
                type="button"
                data-active={currencyFilter === c.id}
                onClick={() => setCurrencyFilter(c.id)}
                className="apple-segmented-item shrink-0"
              >
                {c.label}
              </button>
            ))}
          </div>

          <div className="banking-filter-search">
            <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              role="searchbox"
              name="stmt_filter_q"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              data-lpignore="true"
              data-1p-ignore="true"
              data-form-type="other"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Caută partener, comision, card, factură, sumă, dată, cont..."
              style={{ paddingLeft: 32, paddingRight: search ? 30 : 12 }}
              className="apple-pill-control rounded-full w-full outline-none text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93] truncate"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch("")}
                aria-label="Șterge căutarea"
                className="absolute right-2 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full flex items-center justify-center hover:bg-black/[0.06] dark:hover:bg-white/[0.12] cursor-pointer"
              >
                <X className="w-3 h-3 text-[#6e6e73] dark:text-[#98989d]" />
              </button>
            )}
          </div>

          <div className="banking-filter-actions">
            <Select value={monthFilter} onValueChange={setMonthFilter}>
              <SelectTrigger
                data-filtered={monthFilter !== "all"}
                className="apple-pill-control w-auto shrink-0 whitespace-nowrap"
              >
                <Calendar className="w-3.5 h-3.5 text-[#6e6e73] dark:text-[#98989d] shrink-0 mr-1" />
                <SelectValue placeholder="Toate lunile" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Toate lunile</SelectItem>
                {availableMonths.map((m) => (
                  <SelectItem key={m} value={m}>
                    {formatMonthRo(m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {filteredItems.length > 0 && (
              <button
                type="button"
                onClick={() => toggleSelectGroup(filteredItems)}
                data-filtered={
                  filteredItems.length > 0 &&
                  filteredItems.every((i: any) => validSelectedIds.has(i.id))
                }
                className="apple-pill-control banking-filter-icon-btn shrink-0 inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
                title="Selectează sau deselectează toate extrasele afișate"
                aria-label="Selectează sau deselectează toate extrasele afișate"
              >
                <CheckSquare className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}

            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setMonthFilter("all");
                  setCurrencyFilter("all");
                  setSearch("");
                }}
                title="Resetează filtrele"
                aria-label="Resetează filtrele"
                className="apple-pill-control banking-filter-icon-btn shrink-0 flex items-center justify-center text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Multi-Selection Bulk Action Bar — Icon-Only Action Buttons */}
      {validSelectedIds.size > 0 && (
        <div className="apple-glass rounded-full px-3.5 py-1.5 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[#1d1d1f] dark:text-white tabular-nums">
            <span className="inline-flex items-center justify-center min-w-[24px] h-6 px-2 rounded-full bg-[#1d1d1f] dark:bg-white text-white dark:text-[#1d1d1f] text-[12px] font-bold">
              {validSelectedIds.size}
            </span>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            {filteredItems.length > validSelectedIds.size && (
              <button
                type="button"
                onClick={() => toggleSelectGroup(filteredItems)}
                title={`Selectează toate (${filteredItems.length})`}
                aria-label={`Selectează toate (${filteredItems.length})`}
                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
              >
                <CheckSquare className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setBulkForm({
                  bankName: "",
                  iban: "",
                  currency: "keep",
                  statementMonth: "",
                  notes: "",
                });
                setBulkEditOpen(true);
              }}
              title="Editează extrasele selectate"
              aria-label="Editează extrasele selectate"
              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
            >
              <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => handlePrintStatements(selectedActionItems)}
              title="Printează separat fiecare extras selectat"
              aria-label="Printează separat fiecare extras selectat"
              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              disabled={downloadingMonthZip === "Selectate"}
              onClick={() => {
                if (selectedActionItems.length === 1) {
                  downloadStatementFile(selectedActionItems[0]);
                } else {
                  downloadMonthZip("Selectate", selectedActionItems);
                }
              }}
              title="Descarcă extrasele selectate"
              aria-label="Descarcă extrasele selectate"
              className="apple-btn-prominent w-8 h-8 rounded-full inline-flex items-center justify-center text-white cursor-pointer disabled:opacity-50"
            >
              {downloadingMonthZip === "Selectate" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              onClick={() => setBulkDeleteOpen(true)}
              title="Șterge extrasele selectate"
              aria-label="Șterge extrasele selectate"
              className="apple-btn-destructive-soft w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              title="Anulează selecția"
              aria-label="Anulează selecția"
              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Main Table / Empty Dropzone */}
      {isLoading ? (
        <div className="apple-surface py-16 flex items-center justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
        </div>
      ) : filteredItems.length === 0 ? (
        <div
          onClick={() => {
            setDrafts([]);
            setShowUploadModal(true);
          }}
          className={`apple-surface p-10 sm:p-14 text-center space-y-3 border border-dashed transition-all cursor-pointer ${
            isDragging
              ? "border-[#0071e3] bg-[#0071e3]/[0.05] dark:border-[#0a84ff]"
              : "border-black/[0.10] dark:border-white/[0.12]"
          }`}
        >
          <div className="w-12 h-12 rounded-2xl bg-[#f2f4f7] dark:bg-[#2c2c2e] flex items-center justify-center mx-auto">
            <Landmark className="w-6 h-6 text-[#0071e3] dark:text-[#0a84ff]" />
          </div>
          <div>
            <h3 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
              {hasActiveFilters
                ? "Niciun extras de cont nu corespunde filtrelor"
                : "Niciun extras de cont încărcat încă"}
            </h3>
            <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] max-w-md mx-auto mt-1">
              Încarcă extrasele lunare PDF, CSV, MT940 sau ZIP de la orice bancă (BT, ING, UniCredit, BCR, Raiffeisen, Revolut). Contabilul le va vedea și descărca direct în Portalul Contabil.
            </p>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setDrafts([]);
              setShowUploadModal(true);
            }}
            title="Încarcă extras de cont"
            aria-label="Încarcă extras de cont"
            className="apple-btn-prominent w-9 h-9 rounded-full inline-flex items-center justify-center text-white cursor-pointer"
          >
            <Upload className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div className="space-y-3.5">
          {monthGroups.map((group) => {
            const isCollapsed = Boolean(collapsedMonths[group.monthKey]);
            return (
              <div key={group.monthKey} className="apple-surface overflow-hidden">
                {/* Antet Lună Contabilă */}
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => toggleMonthCollapse(group.monthKey)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      toggleMonthCollapse(group.monthKey);
                    }
                  }}
                  className="px-4 py-3 bg-[#fafafa]/90 dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07] flex items-center justify-between gap-3 flex-wrap cursor-pointer hover:bg-[#f2f4f7]/80 dark:hover:bg-white/[0.04] transition-colors select-none"
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-wrap">
                    <span className="w-8 h-8 rounded-[10px] bg-[#0071e3]/10 dark:bg-[#0a84ff]/18 flex items-center justify-center shrink-0">
                      <Calendar className="w-4 h-4 text-[#0071e3] dark:text-[#0a84ff]" />
                    </span>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[15px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.015em]">
                        {group.monthLabel}
                      </span>
                      <span className="px-2.5 py-0.5 rounded-full text-[11.5px] font-semibold bg-black/[0.05] dark:bg-white/[0.09] text-[#3a3a3c] dark:text-[#ebebf5] tabular-nums">
                        {group.items.length}{" "}
                        {group.items.length === 1 ? "extras" : "extrase"}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap ml-auto">
                    {group.accounts.map((acc) => (
                      <div
                        key={acc.key}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full max-md:flex-wrap max-md:rounded-[14px] max-w-full bg-white dark:bg-[#2c2c2e] border border-black/[0.06] dark:border-white/[0.09] text-[11px] tabular-nums"
                      >
                        <span className="font-semibold text-[#6e6e73] dark:text-[#98989d]">
                          {acc.bankName} ({acc.currency}):
                        </span>
                        {acc.openingBalance !== null && (
                          <span className="text-[#6e6e73] dark:text-[#98989d]">
                            Inițial{" "}
                            <strong className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {formatMoney(acc.openingBalance, acc.currency)}
                            </strong>
                          </span>
                        )}
                        {acc.openingBalance !== null && acc.closingBalance !== null && (
                          <span className="text-[#8e8e93]">→</span>
                        )}
                        {acc.closingBalance !== null && (
                          <span className="text-[#6e6e73] dark:text-[#98989d]">
                            Final{" "}
                            <strong className="font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {formatMoney(acc.closingBalance, acc.currency)}
                            </strong>
                          </span>
                        )}
                        {acc.openingBalance !== null && acc.closingBalance !== null && (
                          <span
                            className={`font-semibold ${
                              acc.closingBalance - acc.openingBalance > 0.004
                                ? "text-emerald-600 dark:text-emerald-400"
                                : acc.closingBalance - acc.openingBalance < -0.004
                                  ? "text-rose-600 dark:text-rose-400"
                                  : "text-[#6e6e73] dark:text-[#98989d]"
                            }`}
                          >
                            ({formatSignedMoney(
                              acc.closingBalance - acc.openingBalance,
                              acc.currency
                            )})
                          </span>
                        )}
                      </div>
                    ))}

                    <div className="inline-flex items-center gap-1.5 shrink-0 ml-auto">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handlePrintStatements(group.items);
                        }}
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
                        title={`Printează separat extrasele din ${group.monthLabel}`}
                        aria-label={`Printează separat extrasele din ${group.monthLabel}`}
                      >
                        <Printer className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          downloadMonthZip(group.monthKey, group.items);
                        }}
                        disabled={downloadingMonthZip === group.monthKey}
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer disabled:opacity-50"
                        title={`Descarcă arhiva ZIP (${group.monthLabel})`}
                        aria-label={`Descarcă arhiva ZIP (${group.monthLabel})`}
                      >
                        {downloadingMonthZip === group.monthKey ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <Package className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                      </button>

                      <ChevronDown
                        className={`w-4 h-4 text-[#6e6e73] dark:text-[#98989d] transition-transform duration-200 ${
                          isCollapsed ? "-rotate-90" : "rotate-0"
                        }`}
                      />
                    </div>
                  </div>
                </div>

                {!isCollapsed && (
                  <>
                  {/* Mobile Native iOS Card List (strictly < 768px) */}
                  <div className="md:hidden">
                    <div className="px-3.5 py-2 bg-[#fafafa]/60 dark:bg-white/[0.02] border-b border-black/[0.05] dark:border-white/[0.07] flex items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-2 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer select-none touch-manipulation">
                        <input
                          type="checkbox"
                          aria-label={`Selectează toate extrasele din ${group.monthLabel}`}
                          checked={
                            group.items.length > 0 &&
                            group.items.every((s: any) => validSelectedIds.has(s.id))
                          }
                          onChange={() => toggleSelectGroup(group.items)}
                          className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 dark:bg-slate-800 text-primary cursor-pointer"
                        />
                        <span>Selectează luna ({group.items.length})</span>
                      </label>
                    </div>
                    <div className="divide-y divide-black/[0.05] dark:divide-white/[0.07]">
                      {group.items.map((stmt: any, idx: number) => {
                        const isPdf = String(stmt.fileType || "").toLowerCase() === "pdf";
                        const isPsd2 = String(stmt.fileType || "").toLowerCase() === "psd2";
                        const isZip = String(stmt.fileType || "").toLowerCase() === "zip";
                        const isSelected = validSelectedIds.has(stmt.id);
                        const isHighlighted =
                          highlightedStatementId !== null &&
                          Number(stmt.id) === Number(highlightedStatementId);
                        const mobileDiff = getStatementBalanceDifference(stmt);
                        const mobileMatchPreview = formatMatchedStatementPreview(stmt);
                        return (
                          <div
                            key={stmt.id}
                            data-statement-id={stmt.id}
                            onClick={(e) => {
                              if (isZip) return;
                              const target = e.target as HTMLElement;
                              if (target.closest("button, input, a, label")) return;
                              setDetailTransactionId(
                                stmt._matchedTransactions?.[0]?.id ?? null
                              );
                              setHighlightedStatementId(stmt.id);
                              setDetailStatementId(stmt.id);
                            }}
                            className={`px-3.5 py-3.5 transition-colors touch-manipulation ${
                              !isZip ? "cursor-pointer active:bg-black/[0.03] dark:active:bg-white/[0.04]" : ""
                            } ${
                              isHighlighted
                                ? "bg-emerald-500/[0.08] dark:bg-emerald-400/[0.12] ring-1 ring-inset ring-emerald-500/35"
                                : isSelected
                                  ? "bg-[#0071e3]/[0.05] dark:bg-[#0a84ff]/[0.10]"
                                  : ""
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2.5">
                              <div className="flex items-start gap-2.5 min-w-0 flex-1">
                                <input
                                  type="checkbox"
                                  aria-label={`Selectează extrasul ${stmt.fileName}`}
                                  checked={isSelected}
                                  onChange={() => toggleSelectOne(stmt.id)}
                                  className="mt-0.5 w-4 h-4 rounded border-slate-300 dark:border-slate-600 dark:bg-slate-800 text-primary cursor-pointer shrink-0"
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="text-[11px] text-[#8e8e93] tabular-nums">
                                      #{idx + 1}
                                    </span>
                                    <span className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                      {stmt.bankName}
                                    </span>
                                    <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#ebebf5] tabular-nums shrink-0">
                                      {stmt.currency}
                                    </span>
                                  </div>
                                  <div className="text-[12.5px] font-medium text-[#3a3a3c] dark:text-[#ebebf5] tabular-nums mt-0.5">
                                    {formatStatementPeriodLabel(
                                      stmt.periodStart,
                                      stmt.periodEnd,
                                      stmt.statementMonth
                                    )}
                                    {stmt.statementNumber ? ` · Extras #${stmt.statementNumber}` : ""}
                                  </div>
                                </div>
                              </div>

                              <div className="text-right tabular-nums shrink-0">
                                <div className="text-[10.5px] font-medium text-[#8e8e93]">
                                  Sold final
                                </div>
                                <div className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                  {formatMoney(stmt.closingBalance, stmt.currency)}
                                </div>
                                {mobileDiff !== null && (
                                  <div
                                    className={`text-[11.5px] font-semibold ${
                                      mobileDiff > 0.004
                                        ? "text-emerald-600 dark:text-emerald-400"
                                        : mobileDiff < -0.004
                                          ? "text-rose-600 dark:text-rose-400"
                                          : "text-[#6e6e73] dark:text-[#98989d]"
                                    }`}
                                  >
                                    {formatSignedMoney(mobileDiff, stmt.currency)}
                                  </div>
                                )}
                                {stmt.openingBalance !== null && stmt.openingBalance !== undefined && (
                                  <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                                    Inițial {formatMoney(stmt.openingBalance, stmt.currency)}
                                  </div>
                                )}
                              </div>
                            </div>

                            {stmt.iban && (
                              <div className="mt-1.5 pl-6 flex items-center gap-1 min-w-0">
                                <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] tabular-nums truncate">
                                  {stmt.iban}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => copyIban(stmt.iban)}
                                  title="Copiază IBAN"
                                  aria-label="Copiază IBAN"
                                  className="w-6 h-6 rounded-full inline-flex items-center justify-center text-[#8e8e93] hover:text-[#1d1d1f] dark:hover:text-white cursor-pointer shrink-0 touch-manipulation"
                                >
                                  {copiedIban === stmt.iban ? (
                                    <Check className="w-3 h-3 text-emerald-500" />
                                  ) : (
                                    <Copy className="w-3 h-3" />
                                  )}
                                </button>
                              </div>
                            )}

                            {mobileMatchPreview && (
                              <div
                                title={mobileMatchPreview.full}
                                className="mt-1 pl-6 text-[11.5px] font-medium text-[#0071e3] dark:text-[#409cff] tabular-nums truncate"
                              >
                                {mobileMatchPreview.short}
                              </div>
                            )}

                            <div className="mt-2 pl-6 flex items-center justify-between gap-2 flex-wrap">
                              <div className="flex items-center gap-1.5 min-w-0 flex-1">
                                {isPsd2 ? (
                                  <Landmark className="w-3.5 h-3.5 text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0" />
                                ) : isPdf ? (
                                  <FileText className="w-3.5 h-3.5 text-[#0071e3] dark:text-[#0a84ff] shrink-0" />
                                ) : (
                                  <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                                )}
                                <span className="text-[11px] text-[#8e8e93] tabular-nums truncate">
                                  {(stmt.fileType || "pdf").toUpperCase()}
                                  {typeof stmt.transactionsCount === "number" &&
                                  stmt.transactionsCount > 0
                                    ? ` · ${stmt.transactionsCount} ${
                                        stmt.transactionsCount === 1 ? "tranzacție" : "tranzacții"
                                      }`
                                    : ""}
                                  {typeof stmt.matchedInvoicesCount === "number" &&
                                  stmt.matchedInvoicesCount > 0
                                    ? ` · ${stmt.matchedInvoicesCount} ${
                                        stmt.matchedInvoicesCount === 1
                                          ? "factură bifată"
                                          : "facturi bifate"
                                      }`
                                    : ""}
                                </span>
                              </div>

                              <div className="inline-flex items-center justify-end gap-1.5 shrink-0">
                                {isZip && (
                                  <button
                                    type="button"
                                    onClick={() => unpackZipMutation.mutate({ id: stmt.id })}
                                    disabled={unpackZipMutation.isPending}
                                    title="Extrage și afișează individual toate PDF-urile din arhiva ZIP"
                                    aria-label="Dezarhivează"
                                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer disabled:opacity-50 touch-manipulation"
                                  >
                                    {unpackZipMutation.isPending ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                                    ) : (
                                      <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                                    )}
                                  </button>
                                )}
                                {(isPdf || isPsd2) && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPreviewDoc({
                                        isOpen: true,
                                        title: `Extras ${stmt.bankName} — ${formatStatementPeriodLabel(
                                          stmt.periodStart,
                                          stmt.periodEnd,
                                          group.monthLabel
                                        )}`,
                                        pdfUrl: `/api/pdf/bank-statement/${stmt.id}`,
                                        filename:
                                          isPsd2 &&
                                          stmt.fileName &&
                                          !stmt.fileName.toLowerCase().endsWith(".pdf")
                                            ? `${stmt.fileName}.pdf`
                                            : stmt.fileName,
                                      })
                                    }
                                    title="Previzualizează PDF"
                                    aria-label="Previzualizează PDF"
                                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer touch-manipulation"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
                                  </button>
                                )}
                                {!isZip && (
                                  <button
                                    type="button"
                                    onClick={() => printSingleBankStatement(stmt)}
                                    title="Printează extrasul"
                                    aria-label="Printează extrasul"
                                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer touch-manipulation"
                                  >
                                    <Printer className="w-3.5 h-3.5" />
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => downloadStatementFile(stmt)}
                                  title="Descarcă extrasul"
                                  aria-label="Descarcă extrasul"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer touch-manipulation"
                                >
                                  <Download className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    const ym = stmt.statementMonth || currentYm;
                                    const bounds = getMonthBounds(ym);
                                    setEditingStmt({
                                      id: stmt.id,
                                      bankName: stmt.bankName || "",
                                      iban: stmt.iban || "",
                                      currency: stmt.currency || "RON",
                                      statementNumber: stmt.statementNumber || "",
                                      statementMonth: ym,
                                      periodStart: stmt.periodStart || bounds?.start || "",
                                      periodEnd: stmt.periodEnd || bounds?.end || "",
                                      openingBalance:
                                        stmt.openingBalance !== null
                                          ? String(stmt.openingBalance)
                                          : "",
                                      closingBalance:
                                        stmt.closingBalance !== null
                                          ? String(stmt.closingBalance)
                                          : "",
                                      notes: cleanStatementNotes(stmt.notes),
                                    });
                                  }}
                                  title="Editează detalii"
                                  aria-label="Editează detalii"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer touch-manipulation"
                                >
                                  <Pencil className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setDeleteTarget(stmt)}
                                  title="Șterge extrasul"
                                  aria-label="Șterge extrasul"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#6e6e73] hover:text-[#ff3b30] dark:text-[#98989d] dark:hover:text-[#ff453a] cursor-pointer touch-manipulation"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Desktop Table (100% unchanged) */}
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead className="bg-[#fafafa]/50 dark:bg-white/[0.015] border-b border-black/[0.05] dark:border-white/[0.07]">
                        <tr>
                          <th className="px-2.5 py-2.5 w-9 text-center">
                            <input
                              type="checkbox"
                              aria-label={`Selectează toate extrasele din ${group.monthLabel}`}
                              title={`Selectează/Deselectează toate din ${group.monthLabel}`}
                              checked={
                                group.items.length > 0 &&
                                group.items.every((s: any) => validSelectedIds.has(s.id))
                              }
                              onChange={() => toggleSelectGroup(group.items)}
                              className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 dark:bg-slate-800 text-primary cursor-pointer"
                            />
                          </th>
                          <th className="px-1.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] w-8 text-center">
                            Nr.
                          </th>
                          <th
                            aria-sort={getAriaSort("date")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("date")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("date");
                              }
                            }}
                            title="Sortează după dată / perioadă"
                            className="px-2 2xl:px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] whitespace-nowrap cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center gap-1">
                              <span>Dată / Perioadă</span>
                              {renderSortIcon("date")}
                            </span>
                          </th>
                          <th
                            aria-sort={getAriaSort("bank")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("bank")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("bank");
                              }
                            }}
                            title="Sortează după bancă și cont IBAN"
                            className="px-2 2xl:px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] whitespace-nowrap cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center gap-1">
                              <span>Bancă & Cont IBAN</span>
                              {renderSortIcon("bank")}
                            </span>
                          </th>
                          <th
                            aria-sort={getAriaSort("file")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("file")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("file");
                              }
                            }}
                            title="Sortează după fișierul original"
                            className="px-2 2xl:px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] whitespace-nowrap cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center gap-1">
                              <span>Fișier original</span>
                              {renderSortIcon("file")}
                            </span>
                          </th>
                          <th
                            aria-sort={getAriaSort("openingBalance")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("openingBalance")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("openingBalance");
                              }
                            }}
                            title="Sortează după soldul inițial"
                            className="px-2 2xl:px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] text-right whitespace-nowrap cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center justify-end gap-1">
                              <span>Sold inițial</span>
                              {renderSortIcon("openingBalance")}
                            </span>
                          </th>
                          <th
                            aria-sort={getAriaSort("difference")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("difference")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("difference");
                              }
                            }}
                            title="Sortează după diferența de sold (intrări / ieșiri)"
                            className="px-2 2xl:px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] text-right whitespace-nowrap cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center justify-end gap-1">
                              <span>Diferență</span>
                              {renderSortIcon("difference")}
                            </span>
                          </th>
                          <th
                            aria-sort={getAriaSort("closingBalance")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("closingBalance")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("closingBalance");
                              }
                            }}
                            title="Sortează după soldul final"
                            className="px-2 2xl:px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] text-right whitespace-nowrap cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center justify-end gap-1">
                              <span>Sold final</span>
                              {renderSortIcon("closingBalance")}
                            </span>
                          </th>
                          <th className="px-2.5 2xl:px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] text-right whitespace-nowrap">
                            Acțiuni
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                        {group.items.map((stmt: any, idx: number) => {
                          const isPdf = String(stmt.fileType || "").toLowerCase() === "pdf";
                          const isZip = String(stmt.fileType || "").toLowerCase() === "zip";
                          const isSelected = validSelectedIds.has(stmt.id);
                          const isHighlighted =
                            highlightedStatementId !== null &&
                            Number(stmt.id) === Number(highlightedStatementId);
                          const stmtDiff = getStatementBalanceDifference(stmt);
                          const stmtCredit = Number(stmt.totalCredit || 0);
                          const stmtDebit = Number(stmt.totalDebit || 0);
                          const hasMixedFlow =
                            stmtCredit > 0.004 && stmtDebit > 0.004;
                          const displayNotes = cleanStatementNotes(stmt.notes);
                          const desktopMatchPreview = formatMatchedStatementPreview(stmt);
                          return (
                            <tr
                              key={stmt.id}
                              data-statement-id={stmt.id}
                              onClick={(e) => {
                                if (isZip) return;
                                const target = e.target as HTMLElement;
                                if (target.closest("button, input, a, label")) return;
                                setDetailTransactionId(
                                  stmt._matchedTransactions?.[0]?.id ?? null
                                );
                                setHighlightedStatementId(stmt.id);
                                setDetailStatementId(stmt.id);
                              }}
                              className={`transition-colors ${
                                !isZip ? "cursor-pointer" : ""
                              } ${
                                isHighlighted
                                  ? "bg-emerald-500/[0.08] dark:bg-emerald-400/[0.12] ring-1 ring-inset ring-emerald-500/35"
                                  : isSelected
                                    ? "bg-[#0071e3]/[0.05] dark:bg-[#0a84ff]/[0.10]"
                                    : "hover:bg-[#f5f5f7]/80 dark:hover:bg-white/[0.035]"
                              }`}
                            >
                              <td className="px-2.5 py-3 w-9 text-center">
                                <input
                                  type="checkbox"
                                  aria-label={`Selectează extrasul ${stmt.fileName}`}
                                  checked={isSelected}
                                  onChange={() => toggleSelectOne(stmt.id)}
                                  className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 dark:bg-slate-800 text-primary cursor-pointer"
                                />
                              </td>
                              <td className="px-1.5 py-3 text-center text-[12px] text-[#8e8e93] tabular-nums">
                                {idx + 1}
                              </td>
                              <td className="px-2 2xl:px-3.5 py-3 whitespace-nowrap tabular-nums">
                                <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                  {formatStatementPeriodLabel(
                                    stmt.periodStart,
                                    stmt.periodEnd,
                                    stmt.statementMonth
                                  )}
                                </div>
                                {stmt.statementNumber && (
                                  <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                                    Extras #{stmt.statementNumber}
                                  </div>
                                )}
                              </td>
                              <td className="px-2 2xl:px-3.5 py-3 max-w-[185px] 2xl:max-w-[225px]">
                                <div className="flex items-center gap-2">
                                  <span className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                    {stmt.bankName}
                                  </span>
                                  <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#ebebf5] tabular-nums shrink-0">
                                    {stmt.currency}
                                  </span>
                                </div>
                                {stmt.iban && (
                                  <div className="flex items-center gap-1 mt-0.5">
                                    <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] tabular-nums truncate">
                                      {stmt.iban}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => copyIban(stmt.iban)}
                                      title="Copiază IBAN"
                                      className="w-5 h-5 rounded-full inline-flex items-center justify-center text-[#8e8e93] hover:text-[#1d1d1f] dark:hover:text-white cursor-pointer shrink-0"
                                    >
                                      {copiedIban === stmt.iban ? (
                                        <Check className="w-3 h-3 text-emerald-500" />
                                      ) : (
                                        <Copy className="w-3 h-3" />
                                      )}
                                    </button>
                                  </div>
                                )}
                              </td>
                              <td className="px-2 2xl:px-3.5 py-3 max-w-[160px] 2xl:max-w-[225px]">
                                <div className="flex items-center gap-2 min-w-0">
                                  {String(stmt.fileType || "").toLowerCase() === "psd2" ? (
                                    <Landmark className="w-4 h-4 text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0" />
                                  ) : isPdf ? (
                                    <FileText className="w-4 h-4 text-[#0071e3] dark:text-[#0a84ff] shrink-0" />
                                  ) : (
                                    <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                                  )}
                                  <div className="min-w-0">
                                    <div
                                      className="text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] truncate"
                                      title={stmt.fileName}
                                    >
                                      {stmt.fileName}
                                    </div>
                                    <div className="text-[11px] text-[#8e8e93] tabular-nums">
                                      {(stmt.fileType || "pdf").toUpperCase()}
                                      {stmt.fileSize ? ` · ${formatFileSize(stmt.fileSize)}` : ""}
                                      {typeof stmt.transactionsCount === "number" &&
                                      stmt.transactionsCount > 0
                                        ? ` · ${stmt.transactionsCount} ${
                                            stmt.transactionsCount === 1
                                              ? "tranzacție"
                                              : "tranzacții"
                                          }`
                                        : ""}
                                      {typeof stmt.matchedInvoicesCount === "number" &&
                                      stmt.matchedInvoicesCount > 0
                                        ? ` · ${stmt.matchedInvoicesCount} ${
                                            stmt.matchedInvoicesCount === 1
                                              ? "factură bifată"
                                              : "facturi bifate"
                                          }`
                                        : ""}
                                      {displayNotes ? ` · ${displayNotes}` : ""}
                                    </div>
                                    {desktopMatchPreview && (
                                      <div
                                        title={desktopMatchPreview.full}
                                        className="text-[11px] font-medium text-[#0071e3] dark:text-[#409cff] tabular-nums truncate mt-0.5"
                                      >
                                        {desktopMatchPreview.short}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </td>
                              <td className="px-2 2xl:px-3.5 py-3 text-right text-[13px] text-[#6e6e73] dark:text-[#98989d] tabular-nums whitespace-nowrap">
                                {formatMoney(stmt.openingBalance, stmt.currency)}
                              </td>
                              <td className="px-2 2xl:px-3.5 py-3 text-right tabular-nums whitespace-nowrap">
                                {stmtDiff !== null ? (
                                  <div>
                                    <div
                                      className={`text-[13px] font-semibold ${
                                        stmtDiff > 0.004
                                          ? "text-emerald-600 dark:text-emerald-400"
                                          : stmtDiff < -0.004
                                            ? "text-rose-600 dark:text-rose-400"
                                            : "text-[#6e6e73] dark:text-[#98989d]"
                                      }`}
                                    >
                                      {formatSignedMoney(stmtDiff, stmt.currency)}
                                    </div>
                                    {hasMixedFlow && (
                                      <div className="text-[10.5px] text-[#8e8e93] mt-0.5">
                                        <span className="text-emerald-600 dark:text-emerald-400">
                                          +{formatAmountOnly(stmtCredit)}
                                        </span>
                                        {" · "}
                                        <span className="text-rose-600 dark:text-rose-400">
                                          -{formatAmountOnly(stmtDebit)}
                                        </span>
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <span className="text-[13px] text-[#8e8e93]">—</span>
                                )}
                              </td>
                              <td className="px-2 2xl:px-3.5 py-3 text-right text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] tabular-nums whitespace-nowrap">
                                {formatMoney(stmt.closingBalance, stmt.currency)}
                              </td>
                              <td className="px-2.5 2xl:px-3.5 py-3 text-right whitespace-nowrap">
                                <div className="inline-flex items-center justify-end gap-1">
                                  {isZip && (
                                    <button
                                      type="button"
                                      onClick={() => unpackZipMutation.mutate({ id: stmt.id })}
                                      disabled={unpackZipMutation.isPending}
                                      title="Extrage și afișează individual toate PDF-urile din arhiva ZIP"
                                      aria-label="Dezarhivează"
                                      className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer disabled:opacity-50"
                                    >
                                      {unpackZipMutation.isPending ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                                      ) : (
                                        <FileText className="w-3.5 h-3.5" aria-hidden="true" />
                                      )}
                                    </button>
                                  )}
                                  {(isPdf ||
                                    String(stmt.fileType || "").toLowerCase() === "psd2") && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setPreviewDoc({
                                          isOpen: true,
                                          title: `Extras ${stmt.bankName} — ${formatStatementPeriodLabel(
                                            stmt.periodStart,
                                            stmt.periodEnd,
                                            group.monthLabel
                                          )}`,
                                          pdfUrl: `/api/pdf/bank-statement/${stmt.id}`,
                                          filename:
                                            String(stmt.fileType || "").toLowerCase() ===
                                              "psd2" &&
                                            stmt.fileName &&
                                            !stmt.fileName.toLowerCase().endsWith(".pdf")
                                              ? `${stmt.fileName}.pdf`
                                              : stmt.fileName,
                                        })
                                      }
                                      title="Previzualizează PDF"
                                      aria-label="Previzualizează PDF"
                                      className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
                                    >
                                      <Eye className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  {!isZip && (
                                    <button
                                      type="button"
                                      onClick={() => printSingleBankStatement(stmt)}
                                      title="Printează extrasul"
                                      aria-label="Printează extrasul"
                                      className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
                                    >
                                      <Printer className="w-3.5 h-3.5" />
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => downloadStatementFile(stmt)}
                                    title="Descarcă extrasul"
                                    aria-label="Descarcă extrasul"
                                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
                                  >
                                    <Download className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const ym = stmt.statementMonth || currentYm;
                                      const bounds = getMonthBounds(ym);
                                      setEditingStmt({
                                        id: stmt.id,
                                        bankName: stmt.bankName || "",
                                        iban: stmt.iban || "",
                                        currency: stmt.currency || "RON",
                                        statementNumber: stmt.statementNumber || "",
                                        statementMonth: ym,
                                        periodStart: stmt.periodStart || bounds?.start || "",
                                        periodEnd: stmt.periodEnd || bounds?.end || "",
                                        openingBalance:
                                          stmt.openingBalance !== null
                                            ? String(stmt.openingBalance)
                                            : "",
                                        closingBalance:
                                          stmt.closingBalance !== null
                                            ? String(stmt.closingBalance)
                                            : "",
                                        notes: cleanStatementNotes(stmt.notes),
                                      });
                                    }}
                                    title="Editează detalii"
                                    aria-label="Editează detalii"
                                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setDeleteTarget(stmt)}
                                    title="Șterge extrasul"
                                    aria-label="Șterge extrasul"
                                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#6e6e73] hover:text-[#ff3b30] dark:text-[#98989d] dark:hover:text-[#ff453a] cursor-pointer"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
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
            );
          })}
        </div>
      )}

      {/* Upload & Review Modal */}
      {showUploadModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/70 backdrop-blur-sm p-3 sm:p-5 overscroll-contain"
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !isSaving && !isUploading) {
              setShowUploadModal(false);
            }
          }}
        >
          <div className="bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] rounded-[22px] shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden overscroll-contain">
            <div className="px-5 py-4 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-3 shrink-0">
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-9 h-9 rounded-[12px] bg-[#f2f4f7] dark:bg-[#2c2c2e] flex items-center justify-center shrink-0">
                  <Landmark className="w-4 h-4 text-[#0071e3] dark:text-[#0a84ff]" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-[16px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                    Adaugă extrase de cont bancare
                  </h2>
                  <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] truncate">
                    Extrasele salvate apar automat în Portalul Contabil (tab-ul Extrase de cont + arhiva ZIP)
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowUploadModal(false)}
                disabled={isSaving}
                aria-label="Închide"
                className="apple-btn-glass w-8 h-8 rounded-full flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-4 overscroll-contain">
              <div
                onClick={() => !isUploading && fileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (e.dataTransfer.files?.length) handleUploadFiles(e.dataTransfer.files);
                }}
                className="rounded-[16px] border border-dashed border-black/[0.14] dark:border-white/[0.16] bg-[#fafafa] dark:bg-[#2c2c2e]/45 hover:bg-[#f2f2f7] dark:hover:bg-[#2c2c2e]/80 p-5 text-center transition-all cursor-pointer"
              >
                <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
                  <div className="w-10 h-10 rounded-full bg-white dark:bg-[#2c2c2e] border border-black/[0.06] dark:border-white/[0.10] flex items-center justify-center shrink-0">
                    {isUploading ? (
                      <Loader2 className="w-4 h-4 animate-spin text-[#0071e3] dark:text-[#0a84ff]" />
                    ) : (
                      <Upload className="w-4 h-4 text-[#0071e3] dark:text-[#0a84ff]" />
                    )}
                  </div>
                  <div className="text-center sm:text-left">
                    <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                      {isUploading
                        ? "Se analizează extrasul bancar..."
                        : "Selectează sau trage aici extrasele de cont (PDF, CSV, MT940, XML, XLSX, ZIP)"}
                    </div>
                    <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                      IBAN-ul, banca, valuta și luna sunt detectate automat din fișier.
                    </div>
                  </div>
                </div>
              </div>

              {drafts.map((d, idx) => (
                <div
                  key={d.uid}
                  className="rounded-[16px] border border-black/[0.08] dark:border-white/[0.10] bg-[#fafafa]/80 dark:bg-[#242426] p-3.5 sm:p-4 space-y-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-6 h-6 rounded-full bg-[#0071e3]/12 dark:bg-[#0a84ff]/20 text-[#0071e3] dark:text-[#64d2ff] text-[11px] font-bold flex items-center justify-center shrink-0 tabular-nums">
                        {idx + 1}
                      </span>
                      <FileText className="w-3.5 h-3.5 text-[#6e6e73] dark:text-[#98989d] shrink-0" />
                      <span className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                        {d.fileName}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setDrafts((prev) => prev.filter((x) => x.uid !== d.uid))}
                      aria-label="Elimină"
                      className="w-7 h-7 rounded-full apple-btn-glass flex items-center justify-center text-[#6e6e73] hover:text-[#ff3b30] cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  {/* Quick 1-click saved bank accounts from Settings */}
                  {savedAccounts.length > 0 && (
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-[11px] text-[#8e8e93]">Conturile firmei:</span>
                      {savedAccounts.map((acc: any) => (
                        <button
                          key={acc.iban}
                          type="button"
                          onClick={() =>
                            updateDraft(d.uid, {
                              bankName: acc.bankName,
                              iban: acc.iban,
                              currency: acc.currency,
                            })
                          }
                          className={`px-2.5 h-6 rounded-full text-[11px] font-medium border cursor-pointer tabular-nums ${
                            d.iban === acc.iban
                              ? "bg-[#0071e3] text-white border-[#0071e3] dark:bg-[#0a84ff] dark:border-[#0a84ff]"
                              : "bg-white dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#ebebf5] border-black/[0.08] dark:border-white/[0.10]"
                          }`}
                        >
                          {acc.bankName} · {acc.currency} ({acc.iban.slice(-6)})
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                    <div className="sm:col-span-4 min-w-0">
                      <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                        Bancă *
                      </label>
                      <input
                        list={`banks-list-${d.uid}`}
                        value={d.bankName}
                        onChange={(e) => updateDraft(d.uid, { bankName: e.target.value })}
                        placeholder="ex: Banca Transilvania"
                        className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                      />
                      <datalist id={`banks-list-${d.uid}`}>
                        {COMMON_BANKS.map((b) => (
                          <option key={b} value={b} />
                        ))}
                      </datalist>
                    </div>

                    <div className="sm:col-span-5 min-w-0">
                      <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                        Cont IBAN
                      </label>
                      <input
                        autoComplete="one-time-code"
                        data-lpignore="true"
                        data-1p-ignore="true"
                        data-form-type="other"
                        value={d.iban}
                        onChange={(e) => updateDraft(d.uid, { iban: e.target.value })}
                        placeholder="RO00BTRL..."
                        className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                      />
                    </div>

                    <div className="sm:col-span-3 min-w-0">
                      <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                        Monedă
                      </label>
                      <Select
                        value={d.currency}
                        onValueChange={(val) => updateDraft(d.uid, { currency: val })}
                      >
                        <SelectTrigger className="apple-input h-9 w-full px-2.5 text-[13px] tabular-nums">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="RON">RON</SelectItem>
                          <SelectItem value="EUR">EUR</SelectItem>
                          <SelectItem value="USD">USD</SelectItem>
                          <SelectItem value="GBP">GBP</SelectItem>
                          <SelectItem value="CHF">CHF</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="sm:col-span-3 min-w-0">
                      <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                        Luna contabilă *
                      </label>
                      <input
                        type="month"
                        value={d.statementMonth}
                        onChange={(e) => {
                          const nextMonth = e.target.value;
                          const bounds = getMonthBounds(nextMonth);
                          updateDraft(d.uid, {
                            statementMonth: nextMonth,
                            ...(bounds
                              ? { periodStart: bounds.start, periodEnd: bounds.end }
                              : {}),
                          });
                        }}
                        className="apple-input w-full h-9 px-2.5 text-[16px] sm:text-[13px] tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                      />
                    </div>

                    <div className="sm:col-span-3 min-w-0">
                      <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                        De la data
                      </label>
                      <input
                        type="date"
                        value={d.periodStart}
                        onChange={(e) => updateDraft(d.uid, { periodStart: e.target.value })}
                        className="apple-input w-full h-9 px-2.5 text-[16px] sm:text-[13px] tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                      />
                    </div>

                    <div className="sm:col-span-3 min-w-0">
                      <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                        Până la data
                      </label>
                      <input
                        type="date"
                        value={d.periodEnd}
                        onChange={(e) => updateDraft(d.uid, { periodEnd: e.target.value })}
                        className="apple-input w-full h-9 px-2.5 text-[16px] sm:text-[13px] tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                      />
                    </div>

                    <div className="sm:col-span-3 min-w-0">
                      <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                        Nr. extras
                      </label>
                      <input
                        value={d.statementNumber}
                        onChange={(e) => updateDraft(d.uid, { statementNumber: e.target.value })}
                        placeholder="Opțional"
                        className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                      />
                    </div>

                    <div className="sm:col-span-3 min-w-0">
                      <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                        Sold inițial
                      </label>
                      <input
                        inputMode="decimal"
                        value={d.openingBalance}
                        onChange={(e) => updateDraft(d.uid, { openingBalance: e.target.value })}
                        placeholder="Opțional"
                        className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                      />
                    </div>

                    <div className="sm:col-span-3 min-w-0">
                      <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                        Sold final
                      </label>
                      <input
                        inputMode="decimal"
                        value={d.closingBalance}
                        onChange={(e) => updateDraft(d.uid, { closingBalance: e.target.value })}
                        placeholder="Opțional"
                        className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] tabular-nums text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                      />
                    </div>

                    <div className="sm:col-span-6 min-w-0">
                      <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                        Observații pentru contabil
                      </label>
                      <input
                        value={d.notes}
                        onChange={(e) => updateDraft(d.uid, { notes: e.target.value })}
                        placeholder="ex: Cont principal RON / Card corporate EUR..."
                        className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7] outline-none"
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>

            <div className="px-5 py-3.5 border-t border-black/[0.06] dark:border-white/[0.08] bg-[#fafafa]/90 dark:bg-[#18181a] flex items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setShowUploadModal(false)}
                disabled={isSaving}
                className="apple-btn-glass h-9 px-4 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
              >
                Anulează
              </button>
              <button
                type="button"
                onClick={handleSaveDrafts}
                disabled={isSaving || isUploading || drafts.length === 0}
                className="apple-btn-prominent h-9 px-5 rounded-full text-white text-[12.5px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                {isSaving ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Se salvează...</span>
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Salvează și trimite în Portal</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Existing Statement Modal */}
      {editingStmt && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/70 backdrop-blur-sm p-4 overscroll-contain">
          <div className="bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] rounded-[20px] shadow-2xl w-full max-w-md overflow-hidden overscroll-contain">
            <div className="px-5 py-4 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between">
              <h2 className="text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Editează extras de cont
              </h2>
              <button
                type="button"
                onClick={() => setEditingStmt(null)}
                className="apple-btn-glass w-7 h-7 rounded-full flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <div>
                <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                  Bancă
                </label>
                <input
                  value={editingStmt.bankName}
                  onChange={(e) => setEditingStmt({ ...editingStmt, bankName: e.target.value })}
                  className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] outline-none"
                />
              </div>
              <div>
                <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                  Cont IBAN
                </label>
                <input
                  autoComplete="one-time-code"
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-form-type="other"
                  value={editingStmt.iban}
                  onChange={(e) => setEditingStmt({ ...editingStmt, iban: e.target.value })}
                  className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] tabular-nums outline-none"
                />
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                    Luna (YYYY-MM)
                  </label>
                  <input
                    type="month"
                    value={editingStmt.statementMonth}
                    onChange={(e) => {
                      const nextMonth = e.target.value;
                      const bounds = getMonthBounds(nextMonth);
                      setEditingStmt({
                        ...editingStmt,
                        statementMonth: nextMonth,
                        ...(bounds
                          ? { periodStart: bounds.start, periodEnd: bounds.end }
                          : {}),
                      });
                    }}
                    className="apple-input w-full h-9 px-2.5 text-[16px] sm:text-[13px] tabular-nums outline-none"
                  />
                </div>
                <div>
                  <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                    Monedă
                  </label>
                  <Select
                    value={editingStmt.currency}
                    onValueChange={(val) => setEditingStmt({ ...editingStmt, currency: val })}
                  >
                    <SelectTrigger className="apple-input h-9 w-full px-2.5 text-[13px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="RON">RON</SelectItem>
                      <SelectItem value="EUR">EUR</SelectItem>
                      <SelectItem value="USD">USD</SelectItem>
                      <SelectItem value="GBP">GBP</SelectItem>
                      <SelectItem value="CHF">CHF</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                    De la data
                  </label>
                  <input
                    type="date"
                    value={editingStmt.periodStart || ""}
                    onChange={(e) =>
                      setEditingStmt({ ...editingStmt, periodStart: e.target.value })
                    }
                    className="apple-input w-full h-9 px-2.5 text-[16px] sm:text-[13px] tabular-nums outline-none"
                  />
                </div>
                <div>
                  <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                    Până la data
                  </label>
                  <input
                    type="date"
                    value={editingStmt.periodEnd || ""}
                    onChange={(e) =>
                      setEditingStmt({ ...editingStmt, periodEnd: e.target.value })
                    }
                    className="apple-input w-full h-9 px-2.5 text-[16px] sm:text-[13px] tabular-nums outline-none"
                  />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                    Sold inițial
                  </label>
                  <input
                    value={editingStmt.openingBalance}
                    onChange={(e) =>
                      setEditingStmt({ ...editingStmt, openingBalance: e.target.value })
                    }
                    className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] tabular-nums outline-none"
                  />
                </div>
                <div>
                  <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                    Sold final
                  </label>
                  <input
                    value={editingStmt.closingBalance}
                    onChange={(e) =>
                      setEditingStmt({ ...editingStmt, closingBalance: e.target.value })
                    }
                    className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] tabular-nums outline-none"
                  />
                </div>
              </div>
              <div>
                <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                  Observații
                </label>
                <input
                  value={editingStmt.notes}
                  onChange={(e) => setEditingStmt({ ...editingStmt, notes: e.target.value })}
                  className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] outline-none"
                />
              </div>
            </div>
            <div className="px-5 pb-5 flex gap-2">
              <button
                type="button"
                onClick={() => setEditingStmt(null)}
                className="flex-1 apple-btn-glass h-9 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
              >
                Anulează
              </button>
              <button
                type="button"
                disabled={updateMutation.isPending}
                onClick={() =>
                  updateMutation.mutate({
                    id: editingStmt.id,
                    bankName: editingStmt.bankName,
                    iban: editingStmt.iban || null,
                    currency: editingStmt.currency,
                    statementMonth: editingStmt.statementMonth,
                    periodStart: editingStmt.periodStart || null,
                    periodEnd: editingStmt.periodEnd || null,
                    openingBalance: editingStmt.openingBalance || null,
                    closingBalance: editingStmt.closingBalance || null,
                    notes: editingStmt.notes || null,
                  })
                }
                className="flex-1 apple-btn-prominent h-9 rounded-full text-white text-[12.5px] font-semibold flex items-center justify-center cursor-pointer"
              >
                {updateMutation.isPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  "Salvează"
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Edit Statements Modal */}
      {bulkEditOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/70 backdrop-blur-sm p-4 overscroll-contain"
          onClick={(e) => {
            if (e.target === e.currentTarget && !bulkUpdateMutation.isPending) {
              setBulkEditOpen(false);
            }
          }}
        >
          <div className="bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] rounded-[20px] shadow-2xl w-full max-w-md overflow-hidden overscroll-contain">
            <div className="px-5 py-4 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between">
              <h2 className="text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tabular-nums">
                Editează {validSelectedIds.size}{" "}
                {validSelectedIds.size === 1 ? "extras" : "extrase"}
              </h2>
              <button
                type="button"
                onClick={() => setBulkEditOpen(false)}
                disabled={bulkUpdateMutation.isPending}
                className="apple-btn-glass w-7 h-7 rounded-full flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              {savedAccounts.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[11px] text-[#8e8e93]">Conturi:</span>
                  {savedAccounts.map((acc: any) => (
                    <button
                      key={acc.iban}
                      type="button"
                      onClick={() =>
                        setBulkForm((prev) => ({
                          ...prev,
                          bankName: acc.bankName,
                          iban: acc.iban,
                          currency: acc.currency,
                        }))
                      }
                      className={`px-2.5 h-6 rounded-full text-[11px] font-medium border cursor-pointer tabular-nums ${
                        bulkForm.iban === acc.iban
                          ? "bg-[#0071e3] text-white border-[#0071e3] dark:bg-[#0a84ff] dark:border-[#0a84ff]"
                          : "bg-white dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#ebebf5] border-black/[0.08] dark:border-white/[0.10]"
                      }`}
                    >
                      {acc.bankName} · {acc.currency} ({acc.iban.slice(-6)})
                    </button>
                  ))}
                </div>
              )}

              <div>
                <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                  Bancă
                </label>
                <input
                  list="bulk-banks-list"
                  value={bulkForm.bankName}
                  onChange={(e) => setBulkForm({ ...bulkForm, bankName: e.target.value })}
                  placeholder="Lasă gol pentru a păstra neschimbat"
                  className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] outline-none"
                />
                <datalist id="bulk-banks-list">
                  {COMMON_BANKS.map((b) => (
                    <option key={b} value={b} />
                  ))}
                </datalist>
              </div>

              <div>
                <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                  Cont IBAN
                </label>
                <input
                  autoComplete="one-time-code"
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-form-type="other"
                  value={bulkForm.iban}
                  onChange={(e) => setBulkForm({ ...bulkForm, iban: e.target.value })}
                  placeholder="Lasă gol pentru a păstra neschimbat"
                  className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] tabular-nums outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                    Luna (YYYY-MM)
                  </label>
                  <input
                    type="month"
                    value={bulkForm.statementMonth}
                    onChange={(e) =>
                      setBulkForm({ ...bulkForm, statementMonth: e.target.value })
                    }
                    className="apple-input w-full h-9 px-2.5 text-[16px] sm:text-[13px] tabular-nums outline-none"
                  />
                </div>
                <div>
                  <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                    Monedă
                  </label>
                  <Select
                    value={bulkForm.currency}
                    onValueChange={(val) => setBulkForm({ ...bulkForm, currency: val })}
                  >
                    <SelectTrigger className="apple-input h-9 w-full px-2.5 text-[13px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="keep">— Neschimbată —</SelectItem>
                      <SelectItem value="RON">RON</SelectItem>
                      <SelectItem value="EUR">EUR</SelectItem>
                      <SelectItem value="USD">USD</SelectItem>
                      <SelectItem value="GBP">GBP</SelectItem>
                      <SelectItem value="CHF">CHF</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div>
                <label className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 block">
                  Observații
                </label>
                <input
                  value={bulkForm.notes}
                  onChange={(e) => setBulkForm({ ...bulkForm, notes: e.target.value })}
                  placeholder="Lasă gol pentru a păstra neschimbat"
                  className="apple-input w-full h-9 px-3 text-[16px] sm:text-[13px] outline-none"
                />
              </div>
            </div>

            <div className="px-5 pb-5 flex gap-2">
              <button
                type="button"
                onClick={() => setBulkEditOpen(false)}
                disabled={bulkUpdateMutation.isPending}
                className="flex-1 apple-btn-glass h-9 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
              >
                Anulează
              </button>
              <button
                type="button"
                disabled={
                  bulkUpdateMutation.isPending ||
                  (!bulkForm.bankName.trim() &&
                    !bulkForm.iban.trim() &&
                    bulkForm.currency === "keep" &&
                    !/^\d{4}-\d{2}$/.test(bulkForm.statementMonth) &&
                    !bulkForm.notes.trim())
                }
                onClick={() => {
                  const payload: any = {
                    ids: Array.from(validSelectedIds),
                  };
                  if (bulkForm.bankName.trim()) payload.bankName = bulkForm.bankName.trim();
                  if (bulkForm.iban.trim()) payload.iban = bulkForm.iban.trim();
                  if (bulkForm.currency !== "keep") payload.currency = bulkForm.currency;
                  if (/^\d{4}-\d{2}$/.test(bulkForm.statementMonth)) {
                    payload.statementMonth = bulkForm.statementMonth;
                  }
                  if (bulkForm.notes.trim()) payload.notes = bulkForm.notes.trim();
                  bulkUpdateMutation.mutate(payload);
                }}
                className="flex-1 apple-btn-prominent h-9 rounded-full text-white text-[12.5px] font-semibold flex items-center justify-center cursor-pointer disabled:opacity-50"
              >
                {bulkUpdateMutation.isPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  "Salvează"
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Bulk Delete Confirmation */}
      <AlertDialog open={bulkDeleteOpen} onOpenChange={setBulkDeleteOpen}>
        <AlertDialogContent className="rounded-[22px] bg-white dark:bg-[#1c1c1e]">
          <AlertDialogHeader>
            <AlertDialogTitle className="tabular-nums">
              Ștergi {validSelectedIds.size}{" "}
              {validSelectedIds.size === 1
                ? "extras selectat"
                : "extrase selectate"}
              ?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Cele{" "}
              <strong className="tabular-nums">{validSelectedIds.size}</strong>{" "}
              extrase de cont selectate vor fi eliminate definitiv din aplicație și din Portalul Contabil.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              className="rounded-full"
              disabled={bulkDeleteMutation.isPending}
            >
              Anulează
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={bulkDeleteMutation.isPending}
              onClick={(e) => {
                e.preventDefault();
                bulkDeleteMutation.mutate({ ids: Array.from(validSelectedIds) });
              }}
              className="bg-[#ff3b30] hover:bg-[#d70015] text-white rounded-full tabular-nums"
            >
              {bulkDeleteMutation.isPending
                ? "Se șterge..."
                : `Șterge (${validSelectedIds.size})`}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete Confirmation */}
      <AlertDialog
        open={!!deleteTarget}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent className="rounded-[22px] bg-white dark:bg-[#1c1c1e]">
          <AlertDialogHeader>
            <AlertDialogTitle>Ștergi extrasul de cont?</AlertDialogTitle>
            <AlertDialogDescription>
              Extrasul <strong>{deleteTarget?.fileName}</strong> ({deleteTarget?.bankName}) va fi eliminat definitiv din aplicație și din Portalul Contabil.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full">Anulează</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deleteTarget && deleteMutation.mutate({ id: deleteTarget.id })}
              className="bg-[#ff3b30] hover:bg-[#d70015] text-white rounded-full"
            >
              Șterge definitiv
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Smart Multi-Invoice & BNR FX Reconciliation Modal */}
      <SmartReconciliationSuggestionsModal
        open={showSmartReconcileModal}
        onClose={() => setShowSmartReconcileModal(false)}
        onReconciled={() => {
          refetch();
          smartProposalsQuery.refetch();
          invalidateBankAndInvoices();
        }}
      />

      {/* Open Banking PSD2 Modal */}
      <OpenBankingModal
        open={showOpenBankingModal}
        onClose={() => setShowOpenBankingModal(false)}
        returnPath="/extrase-cont"
        onSynced={() => {
          refetch();
          obStatusQuery.refetch();
          invalidateBankAndInvoices();
        }}
      />

      {/* Statement Transactions Detail Modal */}
      <BankStatementDetailModal
        statementId={detailStatementId}
        highlightTransactionId={detailTransactionId}
        highlightTransactionIds={detailTransactionIds}
        onClose={() => {
          setDetailStatementId(null);
          setDetailTransactionId(null);
          setDetailTransactionIds(null);
          if (
            typeof window !== "undefined" &&
            window.location.search.includes("statementId=")
          ) {
            window.history.replaceState({}, "", window.location.pathname);
          }
        }}
        onOpenPdf={(doc) =>
          setPreviewDoc({
            isOpen: true,
            title: doc.title,
            pdfUrl: doc.pdfUrl,
            filename: doc.filename,
          })
        }
        onDownloadFile={(stmt) => downloadStatementFile(stmt)}
      />

      {/* Sequential Separate-Per-Statement Print Queue Modal */}
      <BankStatementPrintQueueModal
        items={printQueueItems}
        isOpen={showPrintQueue}
        onClose={() => setShowPrintQueue(false)}
      />

      {/* PDF Modal Preview */}
      <DocumentModalPreview
        isOpen={previewDoc.isOpen}
        onClose={() => setPreviewDoc((p) => ({ ...p, isOpen: false, pdfUrl: null }))}
        title={previewDoc.title}
        pdfUrl={previewDoc.pdfUrl}
        filename={previewDoc.filename}
        type="invoice"
      />
    </div>
  );
}
