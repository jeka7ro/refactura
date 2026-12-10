import { useState, useMemo, useEffect, useCallback } from "react";
import {
  Landmark,
  Search,
  Eye,
  RefreshCw,
  Loader2,
  Calendar,
  X,
  ChevronDown,
  FileSpreadsheet,
  FileText,
  ArrowUp,
  ArrowDown,
  ArrowUpDown,
  Sparkles,
} from "lucide-react";
import { Link } from "wouter";
import { toast } from "sonner";
import * as XLSX from "xlsx";
import { trpc } from "@/lib/trpc";
import DocumentModalPreview from "@/components/DocumentModalPreview";
import BankStatementDetailModal from "@/components/BankStatementDetailModal";
import OpenBankingModal from "@/components/OpenBankingModal";
import SmartReconciliationSuggestionsModal from "@/components/SmartReconciliationSuggestionsModal";
import {
  BankBalancesStrip,
  type FilteredAccountCardStat,
} from "@/components/BankBalancesStrip";
import {
  formatStatementMonthLabel,
  type SortDirection,
} from "@/lib/statementMonthGroups";
import { matchSmartLedgerTransaction } from "@shared/bankSmartSearch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const CURRENCY_ORDER: Record<string, number> = {
  RON: 0,
  LEI: 0,
  EUR: 1,
  USD: 2,
  GBP: 3,
  CHF: 4,
};

type LedgerSortColumn =
  | "date"
  | "account"
  | "counterparty"
  | "description"
  | "debit"
  | "credit"
  | "balance";

function currencyRank(cur?: string | null): number {
  const c = String(cur || "RON").trim().toUpperCase();
  return c in CURRENCY_ORDER ? CURRENCY_ORDER[c] : 99;
}

function formatMoney(val: number | null | undefined, currency = "RON"): string {
  if (val === null || val === undefined || isNaN(Number(val))) return "—";
  return `${Number(val).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatIsoDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatSignedFxRon(val: number): string {
  const rounded = Math.round(val * 100) / 100;
  const sign = rounded > 0.004 ? "+" : rounded < -0.004 ? "-" : "";
  const absStr = Math.abs(rounded).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sign}${absStr} RON`;
}

function getInvoiceHref(table: string, id: number): string {
  if (table === "emitted") return `/facturi-emise-nou/view/${id}`;
  if (table === "reinvoice") return `/re-facturi/${id}`;
  return `/facturi-primite/${id}`;
}

const OP_TYPE_LABELS: Record<string, string> = {
  incasare: "Încasare",
  plata: "Plată",
  card: "Card POS",
  comision: "Comision",
  schimb_valutar: "Schimb valutar",
};

export default function BankLedger() {
  const [search, setSearch] = useState("");
  const [monthFilter, setMonthFilter] = useState("all");
  const [currencyFilter, setCurrencyFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState("all");
  const [collapsedMonths, setCollapsedMonths] = useState<Record<string, boolean>>({});
  const [detailStatementId, setDetailStatementId] = useState<number | null>(null);
  const [showOpenBankingModal, setShowOpenBankingModal] = useState(false);
  const [showSmartReconcileModal, setShowSmartReconcileModal] = useState(false);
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
  const { data, isLoading, refetch } = trpc.bankStatements.listTransactions.useQuery(
    undefined,
    {
      refetchOnWindowFocus: true,
      refetchInterval: 60 * 1000,
    }
  );
  const smartProposalsQuery =
    trpc.bankStatements.smartReconciliationProposals.useQuery(undefined, {
      refetchOnWindowFocus: true,
    });
  const smartProposalsCount = smartProposalsQuery.data?.summary?.total || 0;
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
    onSuccess: async (res: any) => {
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
      await Promise.all([
        refetch(),
        obStatusQuery.refetch(),
        utils.bankStatements.list.invalidate(),
        utils.bankStatements.accountBalances.invalidate(),
        utils.bankStatements.accountBalances.refetch(),
        utils.openBanking.listNotifications.invalidate(),
        utils.emittedInvoice.list.invalidate(),
        utils.invoiceArchive.list.invalidate(),
        utils.reinvoice.list.invalidate(),
      ]);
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
    } else if (params.get("ob_error")) {
      toast.error(params.get("ob_error") || "Eroare la conectarea PSD2.");
      window.history.replaceState({}, "", window.location.pathname);
    }
  }, []);
  const allItems = data?.items || [];

  const availableMonths = useMemo(() => {
    const s = new Set<string>();
    allItems.forEach((t: any) => {
      if (t.statementMonth) s.add(t.statementMonth);
    });
    return Array.from(s).sort((a, b) => b.localeCompare(a));
  }, [allItems]);

  const filteredItems = useMemo(() => {
    const q = search.trim();
    return allItems.filter((t: any) => {
      if (monthFilter !== "all" && t.statementMonth !== monthFilter) return false;
      if (
        currencyFilter !== "all" &&
        String(t.currency || "RON").toUpperCase() !== currencyFilter
      ) {
        return false;
      }
      if (typeFilter === "credit" && t.direction !== "credit") return false;
      if (typeFilter === "debit" && t.direction !== "debit") return false;
      if (typeFilter === "card" && t.operationType !== "card") return false;
      if (typeFilter === "comision" && t.operationType !== "comision") return false;

      if (q && !matchSmartLedgerTransaction(t, q)) {
        return false;
      }
      return true;
    });
  }, [allItems, monthFilter, currencyFilter, typeFilter, search]);

  const totalsByCurrency = useMemo(() => {
    const map = new Map<
      string,
      { currency: string; credit: number; debit: number; net: number }
    >();
    for (const t of filteredItems) {
      const cur = String(t.currency || "RON").toUpperCase();
      const entry = map.get(cur) || { currency: cur, credit: 0, debit: 0, net: 0 };
      const cr = Number(t.credit || 0);
      const db = Number(t.debit || 0);
      entry.credit += cr;
      entry.debit += db;
      entry.net = Number((entry.credit - entry.debit).toFixed(2));
      map.set(cur, entry);
    }
    return Array.from(map.values()).sort(
      (a, b) =>
        currencyRank(a.currency) - currencyRank(b.currency) ||
        a.currency.localeCompare(b.currency)
    );
  }, [filteredItems]);

  const filteredByAccount = useMemo<FilteredAccountCardStat[]>(() => {
    const map = new Map<string, FilteredAccountCardStat>();
    for (const t of filteredItems) {
      const cur = String(t.currency || "RON").toUpperCase();
      const cleanIban = String(t.accountIban || "").replace(/\s+/g, "").toUpperCase();
      const bName = String(t.bankName || "Bancă").trim();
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
      entry.credit += Number(t.credit || 0);
      entry.debit += Number(t.debit || 0);
      entry.net = Number((entry.credit - entry.debit).toFixed(2));
      entry.count += 1;
      map.set(key, entry);
    }
    return Array.from(map.values());
  }, [filteredItems]);

  const uniqueStatementsCount = useMemo(() => {
    const s = new Set<number>();
    filteredItems.forEach((t: any) => s.add(Number(t.statementId)));
    return s.size;
  }, [filteredItems]);

  const [sortColumn, setSortColumn] = useState<LedgerSortColumn>(() => {
    if (typeof window === "undefined") return "date";
    const saved = window.localStorage.getItem("bank_ledger_sort_col");
    if (
      saved === "date" ||
      saved === "account" ||
      saved === "counterparty" ||
      saved === "description" ||
      saved === "debit" ||
      saved === "credit" ||
      saved === "balance"
    ) {
      return saved;
    }
    return "date";
  });

  const [sortDirection, setSortDirection] = useState<SortDirection>(() => {
    if (typeof window === "undefined") return "desc";
    const saved = window.localStorage.getItem("bank_ledger_sort_dir");
    return saved === "asc" || saved === "desc" ? saved : "desc";
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    window.localStorage.setItem("bank_ledger_sort_col", sortColumn);
    window.localStorage.setItem("bank_ledger_sort_dir", sortDirection);
  }, [sortColumn, sortDirection]);

  const handleSortColumn = useCallback(
    (col: LedgerSortColumn) => {
      if (sortColumn === col) {
        setSortDirection((prev) => (prev === "desc" ? "asc" : "desc"));
      } else {
        setSortColumn(col);
        setSortDirection(
          col === "date" ||
            col === "debit" ||
            col === "credit" ||
            col === "balance"
            ? "desc"
            : "asc"
        );
      }
    },
    [sortColumn]
  );

  const renderSortIcon = (col: LedgerSortColumn) => {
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
    col: LedgerSortColumn
  ): "ascending" | "descending" | "none" => {
    if (sortColumn !== col) return "none";
    return sortDirection === "asc" ? "ascending" : "descending";
  };

  const monthGroups = useMemo(() => {
    const byMonth = new Map<string, any[]>();
    for (const t of filteredItems) {
      const ym = String(t.statementMonth || "0000-00");
      const list = byMonth.get(ym);
      if (list) list.push(t);
      else byMonth.set(ym, [t]);
    }
    const sortedMonths = Array.from(byMonth.keys()).sort((a, b) => b.localeCompare(a));
    const dirFactor = sortDirection === "asc" ? 1 : -1;

    return sortedMonths.map((monthKey) => {
      const raw = byMonth.get(monthKey) || [];
      const curMap = new Map<string, { currency: string; credit: number; debit: number }>();
      for (const it of raw) {
        const cur = String(it.currency || "RON").toUpperCase();
        const entry = curMap.get(cur) || { currency: cur, credit: 0, debit: 0 };
        entry.credit += Number(it.credit || 0);
        entry.debit += Number(it.debit || 0);
        curMap.set(cur, entry);
      }

      const items = [...raw].sort((a, b) => {
        const tieBreakDateDesc = () => {
          const dCmp = String(b.txDate || "").localeCompare(String(a.txDate || ""));
          if (dCmp !== 0) return dCmp;
          if (a.statementId !== b.statementId) return Number(b.statementId || 0) - Number(a.statementId || 0);
          return Number(b.txIndex || 0) - Number(a.txIndex || 0);
        };

        if (sortColumn === "date") {
          const dCmp = String(a.txDate || "").localeCompare(String(b.txDate || ""));
          if (dCmp !== 0) return dCmp * dirFactor;
          const rankDiff = currencyRank(a.currency) - currencyRank(b.currency);
          if (rankDiff !== 0) return rankDiff;
          if (a.statementId !== b.statementId) {
            return (Number(a.statementId || 0) - Number(b.statementId || 0)) * dirFactor;
          }
          return (Number(a.txIndex || 0) - Number(b.txIndex || 0)) * dirFactor;
        }

        if (sortColumn === "account") {
          const bankCmp = String(a.bankName || "").localeCompare(
            String(b.bankName || ""),
            "ro",
            { sensitivity: "base" }
          );
          if (bankCmp !== 0) return bankCmp * dirFactor;
          const rankDiff = currencyRank(a.currency) - currencyRank(b.currency);
          if (rankDiff !== 0) return rankDiff * dirFactor;
          const aCur = String(a.currency || "RON").toUpperCase();
          const bCur = String(b.currency || "RON").toUpperCase();
          if (aCur !== bCur) return aCur.localeCompare(bCur) * dirFactor;
          const aIban = String(a.accountIban || "").toUpperCase();
          const bIban = String(b.accountIban || "").toUpperCase();
          if (aIban !== bIban) return aIban.localeCompare(bIban) * dirFactor;
          return tieBreakDateDesc();
        }

        if (sortColumn === "counterparty") {
          const aCp = String(
            a.counterparty || OP_TYPE_LABELS[a.operationType] || ""
          );
          const bCp = String(
            b.counterparty || OP_TYPE_LABELS[b.operationType] || ""
          );
          const cpCmp = aCp.localeCompare(bCp, "ro", {
            numeric: true,
            sensitivity: "base",
          });
          if (cpCmp !== 0) return cpCmp * dirFactor;
          return tieBreakDateDesc();
        }

        if (sortColumn === "description") {
          const descCmp = String(a.rawDescription || "").localeCompare(
            String(b.rawDescription || ""),
            "ro",
            { numeric: true, sensitivity: "base" }
          );
          if (descCmp !== 0) return descCmp * dirFactor;
          return tieBreakDateDesc();
        }

        if (sortColumn === "debit" || sortColumn === "credit") {
          const valA = Number(sortColumn === "debit" ? a.debit || 0 : a.credit || 0);
          const valB = Number(sortColumn === "debit" ? b.debit || 0 : b.credit || 0);
          const aHas = valA > 0;
          const bHas = valB > 0;
          if (aHas !== bHas) return aHas ? -1 : 1;
          if (aHas && bHas && valA !== valB) return (valA - valB) * dirFactor;
          return tieBreakDateDesc();
        }

        // "balance"
        const rawA = a.runningBalance;
        const rawB = b.runningBalance;
        const aHas =
          rawA !== null && rawA !== undefined && rawA !== "" && !isNaN(Number(rawA));
        const bHas =
          rawB !== null && rawB !== undefined && rawB !== "" && !isNaN(Number(rawB));
        if (aHas !== bHas) return aHas ? -1 : 1;
        if (aHas && bHas) {
          const diff = Number(rawA) - Number(rawB);
          if (diff !== 0) return diff * dirFactor;
        }
        return tieBreakDateDesc();
      });

      const summaries = Array.from(curMap.values()).sort(
        (a, b) =>
          currencyRank(a.currency) - currencyRank(b.currency) ||
          a.currency.localeCompare(b.currency)
      );

      return {
        monthKey,
        monthLabel: formatStatementMonthLabel(monthKey),
        items,
        summaries,
      };
    });
  }, [filteredItems, sortColumn, sortDirection]);

  const hasActiveFilters =
    monthFilter !== "all" ||
    currencyFilter !== "all" ||
    typeFilter !== "all" ||
    search.trim() !== "";

  const handleExportExcel = () => {
    if (filteredItems.length === 0) {
      toast.error("Nu există tranzacții de exportat.");
      return;
    }
    const rows = filteredItems.map((t: any, idx: number) => ({
      "Nr.": idx + 1,
      Data: formatIsoDateRo(t.txDate),
      Luna: t.statementMonth,
      Bancă: t.bankName,
      "Cont IBAN": t.accountIban || "",
      Monedă: t.currency,
      Tip: OP_TYPE_LABELS[t.operationType] || t.operationType,
      "Partener / Beneficiar": t.counterparty || "",
      "CUI Partener": t.counterpartyCui || "",
      "IBAN Partener": t.counterpartyIban || "",
      "Detalii / Referință": t.reference || "",
      "Factură bifată automat": t.matchedInvoice
        ? `${t.matchedInvoice.direction === "in" ? "Achitat" : "Încasat"}: ${
            Array.isArray(t.matchedInvoice.matchedInvoices) &&
            t.matchedInvoice.matchedInvoices.length > 1
              ? t.matchedInvoice.matchedInvoices
                  .map((i: any) => i.invoiceNumber)
                  .join(" + ")
              : t.matchedInvoice.invoiceNumber
          }${
            t.matchedInvoice.fxSagaAccount &&
            Math.abs(Number(t.matchedInvoice.fxDiffRon || 0)) >= 0.01
              ? ` (${formatSignedFxRon(Number(t.matchedInvoice.fxDiffRon))} Cont ${t.matchedInvoice.fxSagaAccount})`
              : ""
          }`
        : "",
      "Debit (Plată)": t.debit !== null ? Number(t.debit.toFixed(2)) : "",
      "Credit (Încasare)": t.credit !== null ? Number(t.credit.toFixed(2)) : "",
      "Sold după tranzacție":
        t.runningBalance !== null ? Number(t.runningBalance.toFixed(2)) : "",
      "Descriere exactă din extras": t.rawDescription || "",
      "Fișier extras": t.statementFileName || "",
    }));

    const ws = XLSX.utils.json_to_sheet(rows);
    ws["!cols"] = [
      { wch: 6 },
      { wch: 12 },
      { wch: 10 },
      { wch: 18 },
      { wch: 28 },
      { wch: 8 },
      { wch: 14 },
      { wch: 28 },
      { wch: 14 },
      { wch: 28 },
      { wch: 30 },
      { wch: 24 },
      { wch: 15 },
      { wch: 15 },
      { wch: 18 },
      { wch: 65 },
      { wch: 36 },
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Evidenta Banca");
    XLSX.writeFile(wb, `Evidenta_Banca_${monthFilter === "all" ? "Toate" : monthFilter}.xlsx`);
    toast.success("Fișierul Excel a fost exportat.");
  };

  return (
    <div className="p-3 sm:p-5 max-w-full space-y-4 overflow-x-hidden">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 flex-wrap px-0.5">
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <div className="min-w-0">
            <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
              Evidență Bancă
            </h1>
          </div>

          <div className="apple-segmented shrink-0">
            <Link href="/extrase-cont">
              <span
                data-active={false}
                className="apple-segmented-item px-3.5 inline-flex items-center cursor-pointer"
              >
                Extrase
              </span>
            </Link>
            <button
              type="button"
              data-active={true}
              className="apple-segmented-item px-3.5 cursor-default"
            >
              Evidență Bancă
            </button>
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

          <button
            type="button"
            onClick={handleExportExcel}
            disabled={filteredItems.length === 0}
            title="Export Excel (.xlsx)"
            aria-label="Export Excel (.xlsx)"
            className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50"
          >
            <FileSpreadsheet className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Live Account Balances Strip (switches dynamically to filtered sums per account when a search/filter is active) */}
      <BankBalancesStrip
        mode="banking"
        activeFilter={{
          isActive: hasActiveFilters,
          currencyFilter,
          focusMode:
            typeFilter === "credit"
              ? "credit"
              : typeFilter === "debit" ||
                  typeFilter === "card" ||
                  typeFilter === "comision"
                ? "debit"
                : "all",
          unitLabel: { singular: "tranzacție", plural: "tranzacții" },
          byAccount: filteredByAccount,
        }}
      />

      {/* Compact KPI Strip (always synchronized with active search/filters — each currency on its own clean row) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 tabular-nums">
        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-start gap-1 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            {hasActiveFilters ? "Tranzacții filtrate" : "Tranzacții"}
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[16px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight">
              {filteredItems.length}
            </span>
            <span className="text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
              din {uniqueStatementsCount}{" "}
              {uniqueStatementsCount === 1 ? "extras" : "extrase"}
            </span>
          </div>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-start gap-1 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            {hasActiveFilters ? "Încasări (filtrat)" : "Încasări"}
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            {(() => {
              const fallbackCur =
                currencyFilter !== "all"
                  ? currencyFilter
                  : totalsByCurrency[0]?.currency || "RON";
              const nonZero = totalsByCurrency.filter((c) => c.credit > 0);
              const list =
                nonZero.length > 0 ? nonZero : totalsByCurrency.slice(0, 1);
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
            {hasActiveFilters ? "Plăți & Comisioane (filtrat)" : "Plăți & Comisioane"}
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            {(() => {
              const fallbackCur =
                currencyFilter !== "all"
                  ? currencyFilter
                  : totalsByCurrency[0]?.currency || "RON";
              const nonZero = totalsByCurrency.filter((c) => c.debit > 0);
              const list =
                nonZero.length > 0 ? nonZero : totalsByCurrency.slice(0, 1);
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
            {hasActiveFilters ? "Balanță netă (filtrat)" : "Rulaj net"}
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            {totalsByCurrency.length === 0 ? (
              <div className="text-[15px] sm:text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.015em] leading-tight truncate">
                {formatMoney(0, currencyFilter !== "all" ? currencyFilter : "RON")}
              </div>
            ) : (
              totalsByCurrency.map((c, idx) => (
                <div
                  key={c.currency}
                  className={`${
                    idx === 0
                      ? "text-[15px] sm:text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]"
                      : "text-[13px] sm:text-[13.5px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]"
                  } tracking-[-0.015em] leading-tight truncate`}
                >
                  {c.net > 0 ? "+" : c.net < 0 ? "-" : ""}
                  {formatMoney(Math.abs(c.net), c.currency)}
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Single-Row Fluid Filters Toolbar on Desktop + Comfortable Search & Dropdowns on Mobile */}
      <div className="apple-surface banking-filter-toolbar px-3 py-2">
        {/* ── MOBILE OPTIMIZED FILTER TOOLBAR (strictly < 768px) ── */}
        <div className="md:hidden space-y-2 py-0.5">
          <div className="flex items-center gap-1.5 w-full min-w-0">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                role="searchbox"
                name="ledger_filter_q_m"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută partener, CUI, cont, factură, sumă..."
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

            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setMonthFilter("all");
                  setCurrencyFilter("all");
                  setTypeFilter("all");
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

          <div className="grid grid-cols-3 gap-1.5 w-full min-w-0">
            <Select value={currencyFilter} onValueChange={setCurrencyFilter}>
              <SelectTrigger
                data-filtered={currencyFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] flex items-center justify-between gap-1 [&>span]:truncate"
              >
                <SelectValue placeholder="Valută" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Valută: Toate</SelectItem>
                <SelectItem value="RON">RON</SelectItem>
                <SelectItem value="EUR">EUR</SelectItem>
                <SelectItem value="USD">USD</SelectItem>
              </SelectContent>
            </Select>

            <Select value={typeFilter} onValueChange={setTypeFilter}>
              <SelectTrigger
                data-filtered={typeFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] flex items-center justify-between gap-1 [&>span]:truncate"
              >
                <SelectValue placeholder="Tip" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Tip: Toate</SelectItem>
                <SelectItem value="credit">Încasări</SelectItem>
                <SelectItem value="debit">Plăți</SelectItem>
                <SelectItem value="card">Card POS</SelectItem>
                <SelectItem value="comision">Comisioane</SelectItem>
              </SelectContent>
            </Select>

            <Select value={monthFilter} onValueChange={setMonthFilter}>
              <SelectTrigger
                data-filtered={monthFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] flex items-center justify-between gap-1 [&>span]:truncate"
              >
                <SelectValue placeholder="Lună" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Toate lunile</SelectItem>
                {availableMonths.map((m) => (
                  <SelectItem key={m} value={m}>
                    {formatStatementMonthLabel(m)}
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
              { id: "all", label: "Toate" },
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

          <div className="apple-segmented max-w-full overflow-x-auto no-scrollbar shrink-0">
            {[
              { id: "all", label: "Toate" },
              { id: "credit", label: "Încasări" },
              { id: "debit", label: "Plăți" },
              { id: "card", label: "Card POS" },
              { id: "comision", label: "Comisioane" },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                data-active={typeFilter === t.id}
                onClick={() => setTypeFilter(t.id)}
                className="apple-segmented-item shrink-0"
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* Elastic Search Bar — immediately after Comisioane, stays on same row and scales with monitor width */}
          <div className="banking-filter-search">
            <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              role="searchbox"
              name="ledger_filter_q"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              data-lpignore="true"
              data-1p-ignore="true"
              data-form-type="other"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Caută partener, CUI, cont, factură, sumă..."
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
                    {formatStatementMonthLabel(m)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setMonthFilter("all");
                  setCurrencyFilter("all");
                  setTypeFilter("all");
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

      {/* Transactions by Month */}
      {isLoading ? (
        <div className="apple-surface py-16 flex items-center justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="apple-surface p-12 text-center space-y-2">
          <div className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
            {hasActiveFilters
              ? "Nicio tranzacție bancară nu corespunde filtrelor"
              : "Nicio tranzacție extrasă încă"}
          </div>
          {!hasActiveFilters && (
            <div>
              <Link href="/extrase-cont">
                <span className="apple-btn-prominent inline-flex items-center gap-1.5 h-8 px-4 rounded-full text-white text-[12px] font-semibold cursor-pointer mt-1">
                  Mergi la Extrase de Cont
                </span>
              </Link>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3.5">
          {monthGroups.map((group) => {
            const isCollapsed = Boolean(collapsedMonths[group.monthKey]);
            return (
              <div key={group.monthKey} className="apple-surface overflow-hidden">
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() =>
                    setCollapsedMonths((prev) => ({
                      ...prev,
                      [group.monthKey]: !prev[group.monthKey],
                    }))
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setCollapsedMonths((prev) => ({
                        ...prev,
                        [group.monthKey]: !prev[group.monthKey],
                      }));
                    }
                  }}
                  className="px-4 py-3 bg-[#fafafa]/90 dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07] flex items-center justify-between gap-3 flex-wrap cursor-pointer hover:bg-[#f2f4f7]/80 dark:hover:bg-white/[0.04] transition-colors select-none"
                >
                  <div className="flex items-center gap-2 flex-wrap min-w-0">
                    <span className="text-[15px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.015em]">
                      {group.monthLabel}
                    </span>
                    <span className="px-2.5 py-0.5 rounded-full text-[11.5px] font-semibold bg-black/[0.05] dark:bg-white/[0.09] text-[#3a3a3c] dark:text-[#ebebf5] tabular-nums">
                      {group.items.length}{" "}
                      {group.items.length === 1 ? "tranzacție" : "tranzacții"}
                    </span>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap ml-auto">
                    {group.summaries.map((s) => (
                      <div
                        key={s.currency}
                        className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-white dark:bg-[#2c2c2e] border border-black/[0.06] dark:border-white/[0.09] text-[11.5px] tabular-nums"
                      >
                        <span className="font-semibold text-[#6e6e73] dark:text-[#98989d]">
                          {s.currency}:
                        </span>
                        <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                          +{formatMoney(s.credit, s.currency)}
                        </span>
                        <span className="text-[#8e8e93]">/</span>
                        <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          -{formatMoney(s.debit, s.currency)}
                        </span>
                      </div>
                    ))}
                    <ChevronDown
                      className={`w-4 h-4 text-[#6e6e73] dark:text-[#98989d] transition-transform duration-200 ${
                        isCollapsed ? "-rotate-90" : "rotate-0"
                      }`}
                    />
                  </div>
                </div>

                {!isCollapsed && (
                  <>
                  {/* Mobile Native iOS Transaction Cards (strictly < 768px) */}
                  <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07]">
                    {group.items.map((tx: any, idx: number) => {
                      const isPdf =
                        String(tx.statementFileType || "").toLowerCase() === "pdf";
                      return (
                        <div
                          key={tx.id}
                          onClick={(e) => {
                            const target = e.target as HTMLElement;
                            if (target.closest("button, a")) return;
                            setDetailStatementId(tx.statementId);
                          }}
                          className="px-3.5 py-3.5 active:bg-black/[0.03] dark:active:bg-white/[0.04] transition-colors cursor-pointer touch-manipulation"
                        >
                          <div className="flex items-start justify-between gap-2.5">
                            <div className="min-w-0 flex-1">
                              <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] break-words leading-snug">
                                {tx.counterparty ||
                                  OP_TYPE_LABELS[tx.operationType] ||
                                  "—"}
                              </div>
                              <div className="flex items-center gap-1.5 flex-wrap mt-1 text-[11.5px] text-[#6e6e73] dark:text-[#98989d] tabular-nums">
                                <span className="text-[#8e8e93]">#{idx + 1}</span>
                                <span>·</span>
                                <span className="font-medium text-[#3a3a3c] dark:text-[#ebebf5]">
                                  {formatIsoDateRo(tx.txDate)}
                                </span>
                                <span>·</span>
                                <span>{OP_TYPE_LABELS[tx.operationType] || "Operațiune"}</span>
                                <span>·</span>
                                <span className="truncate max-w-[130px]">{tx.bankName}</span>
                                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#ebebf5]">
                                  {tx.currency}
                                </span>
                              </div>
                            </div>

                            <div className="text-right tabular-nums shrink-0">
                              {tx.credit ? (
                                <div className="text-[14px] font-bold text-emerald-600 dark:text-emerald-400">
                                  +{formatMoney(tx.credit, tx.currency)}
                                </div>
                              ) : tx.debit ? (
                                <div className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                  -{formatMoney(tx.debit, tx.currency)}
                                </div>
                              ) : (
                                <div className="text-[13px] text-[#8e8e93]">—</div>
                              )}
                              {tx.runningBalance !== null && tx.runningBalance !== undefined && (
                                <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                                  Sold {formatMoney(tx.runningBalance, tx.currency)}
                                </div>
                              )}
                            </div>
                          </div>

                          {tx.matchedInvoice && (
                            <div className="mt-2 flex items-center gap-1 flex-wrap font-sans tabular-nums">
                              {Array.isArray(tx.matchedInvoice.matchedInvoices) &&
                              tx.matchedInvoice.matchedInvoices.length > 1 ? (
                                tx.matchedInvoice.matchedInvoices.map(
                                  (item: any, iIdx: number) => (
                                    <Link
                                      key={`${item.invoiceTable}:${item.invoiceId}`}
                                      href={getInvoiceHref(
                                        item.invoiceTable,
                                        item.invoiceId
                                      )}
                                      onClick={(e) => e.stopPropagation()}
                                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium leading-none tabular-nums bg-black/[0.045] hover:bg-black/[0.08] text-[#1d1d1f] border border-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.13] dark:text-[#f5f5f7] dark:border-white/[0.13] transition-colors cursor-pointer"
                                      title={`OP Grupat (${tx.matchedInvoice.matchedInvoices.length} facturi) — deschide ${item.invoiceNumber}`}
                                    >
                                      <FileText
                                        className="w-3 h-3 shrink-0 opacity-75"
                                        aria-hidden="true"
                                      />
                                      <span>
                                        {iIdx === 0
                                          ? `${tx.matchedInvoice.direction === "in" ? "Achitat" : "Încasat"} (${tx.matchedInvoice.matchedInvoices.length}): ${item.invoiceNumber}`
                                          : `+ ${item.invoiceNumber}`}
                                      </span>
                                    </Link>
                                  )
                                )
                              ) : (
                                <Link
                                  href={getInvoiceHref(
                                    tx.matchedInvoice.invoiceTable,
                                    tx.matchedInvoice.invoiceId
                                  )}
                                  onClick={(e) => e.stopPropagation()}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium leading-none tabular-nums bg-black/[0.045] hover:bg-black/[0.08] text-[#1d1d1f] border border-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.13] dark:text-[#f5f5f7] dark:border-white/[0.13] transition-colors cursor-pointer"
                                  title="Factură bifată automat pe baza acestei tranzacții"
                                >
                                  <FileText
                                    className="w-3 h-3 shrink-0 opacity-75"
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {tx.matchedInvoice.direction === "in"
                                      ? "Achitat"
                                      : "Încasat"}
                                    : {tx.matchedInvoice.invoiceNumber}
                                  </span>
                                </Link>
                              )}

                              {tx.matchedInvoice.fxSagaAccount &&
                                Math.abs(Number(tx.matchedInvoice.fxDiffRon || 0)) >=
                                  0.01 && (
                                  <span
                                    className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-semibold leading-none tabular-nums border ${
                                      tx.matchedInvoice.fxSagaAccount === "765"
                                        ? "bg-emerald-500/10 text-emerald-700 border-emerald-500/25 dark:bg-emerald-400/15 dark:text-emerald-300"
                                        : "bg-amber-500/10 text-amber-800 border-amber-500/25 dark:bg-amber-400/15 dark:text-amber-300"
                                    }`}
                                    title={
                                      tx.matchedInvoice.fxSagaAccount === "765"
                                        ? "Cont SAGA 765 — Venituri din diferențe de curs valutar BNR"
                                        : "Cont SAGA 665 — Cheltuieli din diferențe de curs valutar BNR"
                                    }
                                  >
                                    {formatSignedFxRon(
                                      Number(tx.matchedInvoice.fxDiffRon)
                                    )}{" "}
                                    · Cont {tx.matchedInvoice.fxSagaAccount}
                                  </span>
                                )}
                            </div>
                          )}

                          <div className="mt-2 flex items-end justify-between gap-2.5">
                            <p className="text-[12px] text-[#3a3a3c] dark:text-[#d1d1d6] leading-snug break-words min-w-0 flex-1 line-clamp-3">
                              {tx.rawDescription}
                            </p>
                            <div className="inline-flex items-center justify-end gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => setDetailStatementId(tx.statementId)}
                                title="Vezi extrasul complet"
                                aria-label="Vezi extrasul complet"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer touch-manipulation"
                              >
                                <FileText className="w-3.5 h-3.5" />
                              </button>
                              {isPdf && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setPreviewDoc({
                                      isOpen: true,
                                      title: `Extras ${tx.bankName} — ${formatIsoDateRo(
                                        tx.txDate
                                      )}`,
                                      pdfUrl: `/api/pdf/bank-statement/${tx.statementId}`,
                                      filename: tx.statementFileName,
                                    })
                                  }
                                  title="Previzualizează PDF original"
                                  aria-label="Previzualizează PDF original"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer touch-manipulation"
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Desktop Table (100% unchanged) */}
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead className="bg-[#fafafa]/50 dark:bg-white/[0.015] border-b border-black/[0.05] dark:border-white/[0.07]">
                        <tr>
                          <th className="px-2.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] w-10 text-center">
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
                            title="Sortează după dată"
                            className="px-3 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] whitespace-nowrap cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center gap-1">
                              <span>Dată</span>
                              {renderSortIcon("date")}
                            </span>
                          </th>
                          <th
                            aria-sort={getAriaSort("account")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("account")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("account");
                              }
                            }}
                            title="Sortează după cont"
                            className="px-3 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] whitespace-nowrap cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center gap-1">
                              <span>Cont</span>
                              {renderSortIcon("account")}
                            </span>
                          </th>
                          <th
                            aria-sort={getAriaSort("counterparty")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("counterparty")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("counterparty");
                              }
                            }}
                            title="Sortează după partener / operațiune"
                            className="px-3 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] min-w-[190px] cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center gap-1">
                              <span>Partener / Operațiune</span>
                              {renderSortIcon("counterparty")}
                            </span>
                          </th>
                          <th
                            aria-sort={getAriaSort("description")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("description")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("description");
                              }
                            }}
                            title="Sortează după descrierea din extras"
                            className="px-3 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] min-w-[260px] cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center gap-1">
                              <span>Descriere din extras</span>
                              {renderSortIcon("description")}
                            </span>
                          </th>
                          <th
                            aria-sort={getAriaSort("debit")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("debit")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("debit");
                              }
                            }}
                            title="Sortează după plată (debit)"
                            className="px-3 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] text-right whitespace-nowrap cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center justify-end gap-1">
                              <span>Plată (Debit)</span>
                              {renderSortIcon("debit")}
                            </span>
                          </th>
                          <th
                            aria-sort={getAriaSort("credit")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("credit")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("credit");
                              }
                            }}
                            title="Sortează după încasare (credit)"
                            className="px-3 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] text-right whitespace-nowrap cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center justify-end gap-1">
                              <span>Încasare (Credit)</span>
                              {renderSortIcon("credit")}
                            </span>
                          </th>
                          <th
                            aria-sort={getAriaSort("balance")}
                            tabIndex={0}
                            onClick={() => handleSortColumn("balance")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                handleSortColumn("balance");
                              }
                            }}
                            title="Sortează după sold"
                            className="px-3 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-[#f5f5f7] text-right whitespace-nowrap cursor-pointer select-none group transition-colors"
                          >
                            <span className="inline-flex items-center justify-end gap-1">
                              <span>Sold</span>
                              {renderSortIcon("balance")}
                            </span>
                          </th>
                          <th className="px-3 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] text-right whitespace-nowrap">
                            Extras
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                        {group.items.map((tx: any, idx: number) => {
                          const isPdf =
                            String(tx.statementFileType || "").toLowerCase() === "pdf";
                          return (
                            <tr
                              key={tx.id}
                              onClick={(e) => {
                                const target = e.target as HTMLElement;
                                if (target.closest("button, a")) return;
                                setDetailStatementId(tx.statementId);
                              }}
                              className="hover:bg-[#f5f5f7]/80 dark:hover:bg-white/[0.035] transition-colors cursor-pointer align-top"
                            >
                              <td className="px-2.5 py-3 text-center text-[12px] text-[#8e8e93] tabular-nums">
                                {idx + 1}
                              </td>
                              <td className="px-3 py-3 whitespace-nowrap tabular-nums">
                                <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                  {formatIsoDateRo(tx.txDate)}
                                </div>
                                <div className="text-[11px] text-[#8e8e93]">
                                  {OP_TYPE_LABELS[tx.operationType] || "Operațiune"}
                                </div>
                              </td>
                              <td className="px-3 py-3 whitespace-nowrap">
                                <div className="flex items-center gap-1.5">
                                  <span className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                    {tx.bankName}
                                  </span>
                                  <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#3a3a3c] dark:text-[#ebebf5] tabular-nums">
                                    {tx.currency}
                                  </span>
                                </div>
                                {tx.accountIban && (
                                  <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] tabular-nums mt-0.5">
                                    {tx.accountIban}
                                  </div>
                                )}
                              </td>
                              <td className="px-3 py-3 min-w-[190px] max-w-[250px]">
                                <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                                  {tx.counterparty ||
                                    OP_TYPE_LABELS[tx.operationType] ||
                                    "—"}
                                </div>
                                {(tx.counterpartyCui || tx.counterpartyIban) && (
                                  <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] tabular-nums mt-0.5 break-all">
                                    {tx.counterpartyCui ? `CUI ${tx.counterpartyCui}` : ""}
                                    {tx.counterpartyCui && tx.counterpartyIban ? " · " : ""}
                                    {tx.counterpartyIban || ""}
                                  </div>
                                )}
                                {tx.reference && tx.reference !== tx.rawDescription && (
                                  <div className="text-[11.5px] text-[#3a3a3c] dark:text-[#ebebf5] mt-0.5 break-words">
                                    {tx.reference}
                                  </div>
                                )}
                                {tx.matchedInvoice && (
                                  <div className="mt-1 flex items-center gap-1 flex-wrap font-sans tabular-nums">
                                    {Array.isArray(
                                      tx.matchedInvoice.matchedInvoices
                                    ) &&
                                    tx.matchedInvoice.matchedInvoices.length > 1 ? (
                                      tx.matchedInvoice.matchedInvoices.map(
                                        (item: any, iIdx: number) => (
                                          <Link
                                            key={`${item.invoiceTable}:${item.invoiceId}`}
                                            href={getInvoiceHref(
                                              item.invoiceTable,
                                              item.invoiceId
                                            )}
                                            onClick={(e) => e.stopPropagation()}
                                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium leading-none tabular-nums bg-black/[0.045] hover:bg-black/[0.08] text-[#1d1d1f] border border-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.13] dark:text-[#f5f5f7] dark:border-white/[0.13] transition-colors cursor-pointer"
                                            title={`OP Grupat (${tx.matchedInvoice.matchedInvoices.length} facturi) — deschide ${item.invoiceNumber}`}
                                          >
                                            <FileText
                                              className="w-2.5 h-2.5 shrink-0 opacity-75"
                                              aria-hidden="true"
                                            />
                                            <span>
                                              {iIdx === 0
                                                ? `${tx.matchedInvoice.direction === "in" ? "Achitat" : "Încasat"} (${tx.matchedInvoice.matchedInvoices.length}): ${item.invoiceNumber}`
                                                : `+ ${item.invoiceNumber}`}
                                            </span>
                                          </Link>
                                        )
                                      )
                                    ) : (
                                      <Link
                                        href={getInvoiceHref(
                                          tx.matchedInvoice.invoiceTable,
                                          tx.matchedInvoice.invoiceId
                                        )}
                                        onClick={(e) => e.stopPropagation()}
                                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium leading-none tabular-nums bg-black/[0.045] hover:bg-black/[0.08] text-[#1d1d1f] border border-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.13] dark:text-[#f5f5f7] dark:border-white/[0.13] transition-colors cursor-pointer"
                                        title="Factură bifată automat pe baza acestei tranzacții"
                                      >
                                        <FileText
                                          className="w-2.5 h-2.5 shrink-0 opacity-75"
                                          aria-hidden="true"
                                        />
                                        <span>
                                          {tx.matchedInvoice.direction === "in"
                                            ? "Achitat"
                                            : "Încasat"}
                                          : {tx.matchedInvoice.invoiceNumber}
                                        </span>
                                      </Link>
                                    )}

                                    {tx.matchedInvoice.fxSagaAccount &&
                                      Math.abs(
                                        Number(tx.matchedInvoice.fxDiffRon || 0)
                                      ) >= 0.01 && (
                                        <span
                                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10.5px] font-semibold leading-none tabular-nums border ${
                                            tx.matchedInvoice.fxSagaAccount ===
                                            "765"
                                              ? "bg-emerald-500/10 text-emerald-700 border-emerald-500/25 dark:bg-emerald-400/15 dark:text-emerald-300"
                                              : "bg-amber-500/10 text-amber-800 border-amber-500/25 dark:bg-amber-400/15 dark:text-amber-300"
                                          }`}
                                          title={
                                            tx.matchedInvoice.fxSagaAccount ===
                                            "765"
                                              ? "Cont SAGA 765 — Venituri din diferențe de curs valutar BNR"
                                              : "Cont SAGA 665 — Cheltuieli din diferențe de curs valutar BNR"
                                          }
                                        >
                                          {formatSignedFxRon(
                                            Number(tx.matchedInvoice.fxDiffRon)
                                          )}{" "}
                                          · Cont {tx.matchedInvoice.fxSagaAccount}
                                        </span>
                                      )}
                                  </div>
                                )}
                              </td>
                              <td className="px-3 py-3 text-[12px] text-[#3a3a3c] dark:text-[#d1d1d6] leading-relaxed break-words max-w-[380px]">
                                {tx.rawDescription}
                              </td>
                              <td className="px-3 py-3 text-right whitespace-nowrap tabular-nums text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {tx.debit ? `-${formatMoney(tx.debit, tx.currency)}` : "—"}
                              </td>
                              <td className="px-3 py-3 text-right whitespace-nowrap tabular-nums text-[13px] font-semibold text-emerald-600 dark:text-emerald-400">
                                {tx.credit ? `+${formatMoney(tx.credit, tx.currency)}` : "—"}
                              </td>
                              <td className="px-3 py-3 text-right whitespace-nowrap tabular-nums text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                                {tx.runningBalance !== null
                                  ? formatMoney(tx.runningBalance, tx.currency)
                                  : "—"}
                              </td>
                              <td className="px-3 py-3 text-right whitespace-nowrap">
                                <div className="inline-flex items-center justify-end gap-1.5">
                                  <button
                                    type="button"
                                    onClick={() => setDetailStatementId(tx.statementId)}
                                    title="Vezi extrasul complet"
                                    aria-label="Vezi extrasul complet"
                                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
                                  >
                                    <FileText className="w-3.5 h-3.5" />
                                  </button>
                                  {isPdf && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setPreviewDoc({
                                          isOpen: true,
                                          title: `Extras ${tx.bankName} — ${formatIsoDateRo(
                                            tx.txDate
                                          )}`,
                                          pdfUrl: `/api/pdf/bank-statement/${tx.statementId}`,
                                          filename: tx.statementFileName,
                                        })
                                      }
                                      title="Previzualizează PDF original"
                                      aria-label="Previzualizează PDF original"
                                      className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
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
            );
          })}
        </div>
      )}

      {/* Smart Multi-Invoice & BNR FX Reconciliation Modal */}
      <SmartReconciliationSuggestionsModal
        open={showSmartReconcileModal}
        onClose={() => setShowSmartReconcileModal(false)}
        onReconciled={() => {
          refetch();
          smartProposalsQuery.refetch();
          utils.bankStatements.list.invalidate();
          utils.emittedInvoice.list.invalidate();
          utils.invoiceArchive.list.invalidate();
          utils.reinvoice.list.invalidate();
        }}
      />

      {/* Open Banking PSD2 Modal */}
      <OpenBankingModal
        open={showOpenBankingModal}
        onClose={() => setShowOpenBankingModal(false)}
        returnPath="/evidenta-banca"
        onSynced={() => {
          refetch();
          obStatusQuery.refetch();
          utils.bankStatements.accountBalances.invalidate();
          utils.bankStatements.accountBalances.refetch();
        }}
      />

      {/* Statement Detail Modal */}
      <BankStatementDetailModal
        statementId={detailStatementId}
        onClose={() => setDetailStatementId(null)}
        onOpenPdf={(doc) =>
          setPreviewDoc({
            isOpen: true,
            title: doc.title,
            pdfUrl: doc.pdfUrl,
            filename: doc.filename,
          })
        }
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
