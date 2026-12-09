import { useEffect, useMemo, useState } from "react";
import { useLocation, useSearch } from "wouter";
import * as XLSX from "xlsx";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  FolderOpen,
  Info,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { useTableSort } from "@/hooks/useTableSort";

type PartnerRiskLevel = "critical" | "warning" | "info" | "ok";
type RegimeFilter = "all" | "critical" | "rtvai" | "vat_payer" | "non_vat";
type PartnerKindFilter = "all" | "suppliers" | "clients";

interface PartnerFiscalRiskItem {
  id: number;
  tenantId: number;
  cuiNumeric: string;
  cuiFormatted: string;
  partnerName: string;
  clientId: number | null;
  isSupplier: boolean;
  nrRegCom: string | null;
  isInactive: boolean;
  inactiveDate: string | null;
  reactivationDate: string | null;
  deregistrationDate: string | null;
  scpTVA: boolean;
  vatCancelDate: string | null;
  tvaLaIncasare: boolean;
  splitTva: boolean;
  riskLevel: PartnerRiskLevel;
  riskReasons: string[];
  spvInvoicesCount: number;
  spvTotalRon: number;
  lastSpvInvoiceDate: string | null;
  lastSpvInvoiceNumber: string | null;
  checkedAt: string | null;
}

function formatMoneyRo(amount: number, currency = "RON"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatCheckedAtRo(isoStr: string | null): string {
  if (!isoStr) return "Neverificat";
  const dt = new Date(isoStr);
  if (Number.isNaN(dt.getTime()) || dt.getFullYear() <= 2001) {
    return "În așteptare ANAF";
  }
  return dt.toLocaleString("ro-RO", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function riskPriorityScore(item: PartnerFiscalRiskItem): number {
  if (item.riskLevel === "critical") return 4;
  if (item.riskLevel === "warning") return 3;
  if (item.riskLevel === "info") return 2;
  return 1;
}

function regimePriorityScore(item: PartnerFiscalRiskItem): number {
  if (item.splitTva) return 3;
  if (item.tvaLaIncasare) return 2;
  if (item.scpTVA) return 1;
  return 0;
}

const REGIME_SEGMENTS: Array<{ value: RegimeFilter; label: string }> = [
  { value: "all", label: "Toți" },
  { value: "critical", label: "Risc Critic" },
  { value: "rtvai", label: "TVA la încasare" },
  { value: "vat_payer", label: "Plătitori TVA" },
  { value: "non_vat", label: "Neplătitori TVA" },
];

const PARTNER_KIND_SEGMENTS: Array<{
  value: PartnerKindFilter;
  label: string;
}> = [
  { value: "all", label: "Toți" },
  { value: "suppliers", label: "Furnizori" },
  { value: "clients", label: "Clienți" },
];

export default function RiscFiscalParteneriPage() {
  const [, navigate] = useLocation();
  const searchString = useSearch();
  const utils = trpc.useUtils();

  const partnerRiskApi = (trpc as any).partnerRisk;

  const [search, setSearch] = useState<string>(() => {
    try {
      const params = new URLSearchParams(searchString || "");
      return params.get("search") || "";
    } catch {
      return "";
    }
  });
  const [regimeFilter, setRegimeFilter] = useState<RegimeFilter>("all");
  const [partnerKindFilter, setPartnerKindFilter] =
    useState<PartnerKindFilter>("all");
  const [page, setPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState(15);
  const [checkingCui, setCheckingCui] = useState<string | null>(null);

  useEffect(() => {
    try {
      const params = new URLSearchParams(searchString || "");
      const urlSearch = params.get("search");
      if (urlSearch !== null && urlSearch !== search) {
        setSearch(urlSearch);
      }
    } catch {
      // ignore malformed URL query
    }
  }, [searchString]);

  const listQuery = partnerRiskApi.list.useQuery(undefined, {
    refetchOnWindowFocus: false,
  });

  const invalidateAlertsAndRisk = async () => {
    await Promise.all([
      listQuery.refetch(),
      (utils as any).smartAlerts?.listSmartAlerts
        ?.invalidate?.()
        .catch(() => {}),
      (utils as any).smartAlerts?.list?.invalidate?.().catch(() => {}),
    ]);
  };

  const scanMut = partnerRiskApi.scan.useMutation({
    onSuccess: async (res: {
      scannedCount: number;
      liveQueriedCount: number;
      anafReachable: boolean;
      stats?: { deductibilityAlertsCount?: number };
    }) => {
      if (!res.anafReachable) {
        toast.warning(
          "Serviciul public ANAF v9 nu a răspuns temporar. Se afișează ultimele date verificate."
        );
      } else {
        const alertsCnt = Number(res?.stats?.deductibilityAlertsCount || 0);
        if (alertsCnt > 0) {
          toast.warning(
            `Verificare ANAF v9 finalizată (${res.scannedCount} parteneri): ${alertsCnt} alerte de risc fiscal detectate.`
          );
        } else {
          toast.success(
            `Verificare live ANAF v9 finalizată pentru ${res.scannedCount} parteneri. Niciun risc critic detectat.`
          );
        }
      }
      await invalidateAlertsAndRisk();
    },
    onError: (err: any) => {
      toast.error(
        err?.message || "Eroare la interogarea serviciului ANAF PlatitorTvaRest."
      );
    },
  });

  const checkSingleMut = partnerRiskApi.checkSingleCui.useMutation({
    onMutate: (vars: { cui: string }) => {
      setCheckingCui(vars.cui);
    },
    onSettled: () => {
      setCheckingCui(null);
    },
    onSuccess: async (res: { anafReachable: boolean }) => {
      if (!res.anafReachable) {
        toast.warning(
          "Serviciul ANAF este temporar indisponibil. Au fost păstrate datele din cache."
        );
      } else {
        toast.success("Statutul fiscal al partenerului a fost re-verificat live la ANAF.");
      }
      await invalidateAlertsAndRisk();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Eroare la re-verificarea CUI-ului la ANAF.");
    },
  });

  const rawRows: PartnerFiscalRiskItem[] = listQuery.data?.rows || [];

  const enrichedRows = useMemo(() => {
    return rawRows.map((r) => {
      const checkedMs = r.checkedAt ? new Date(r.checkedAt).getTime() : 0;
      return {
        ...r,
        cuiSortNum: Number(r.cuiNumeric) || 0,
        riskSortScore: riskPriorityScore(r),
        regimeSortScore: regimePriorityScore(r),
        checkedAtMs: Number.isFinite(checkedMs) ? checkedMs : 0,
      };
    });
  }, [rawRows]);

  // Base rows filtered by search + partner kind (so KPI cards dynamically recalculate on search/type filter!)
  const scopedRowsForKpis = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedRows.filter((r) => {
      if (partnerKindFilter === "suppliers" && !r.isSupplier) return false;
      if (partnerKindFilter === "clients" && r.isSupplier) return false;

      if (!q) return true;
      return (
        r.partnerName.toLowerCase().includes(q) ||
        r.cuiNumeric.toLowerCase().includes(q) ||
        r.cuiFormatted.toLowerCase().includes(q) ||
        String(r.nrRegCom || "")
          .toLowerCase()
          .includes(q) ||
        String(r.lastSpvInvoiceNumber || "")
          .toLowerCase()
          .includes(q) ||
        r.riskReasons.some((reason) => reason.toLowerCase().includes(q))
      );
    });
  }, [enrichedRows, partnerKindFilter, search]);

  const filteredRows = useMemo(() => {
    return scopedRowsForKpis.filter((r) => {
      if (regimeFilter === "critical") {
        return r.riskLevel === "critical" || r.riskLevel === "warning";
      }
      if (regimeFilter === "rtvai") {
        return r.tvaLaIncasare;
      }
      if (regimeFilter === "vat_payer") {
        return r.scpTVA;
      }
      if (regimeFilter === "non_vat") {
        return !r.scpTVA;
      }
      return true;
    });
  }, [scopedRowsForKpis, regimeFilter]);

  const dynamicKpis = useMemo(() => {
    // Recalculate KPI metrics dynamically over currently active filters
    const activeSet =
      regimeFilter === "all" ? scopedRowsForKpis : filteredRows;
    let deductibilityAlerts = 0;
    let rtvaiPartners = 0;
    let riskSpvRon = 0;
    let riskSpvCount = 0;
    let suppliersCount = 0;

    for (const r of scopedRowsForKpis) {
      if (r.isSupplier) suppliersCount += 1;
      if (r.riskLevel === "critical" || r.riskLevel === "warning") {
        deductibilityAlerts += 1;
        riskSpvRon += Number(r.spvTotalRon) || 0;
        riskSpvCount += Number(r.spvInvoicesCount) || 0;
      }
      if (r.tvaLaIncasare) {
        rtvaiPartners += 1;
      }
    }

    return {
      totalVerified: activeSet.length,
      scopedTotal: scopedRowsForKpis.length,
      suppliersCount,
      clientsCount: Math.max(0, scopedRowsForKpis.length - suppliersCount),
      deductibilityAlerts,
      rtvaiPartners,
      riskSpvRon: Math.round(riskSpvRon * 100) / 100,
      riskSpvCount,
    };
  }, [scopedRowsForKpis, filteredRows, regimeFilter]);

  useEffect(() => {
    setPage(1);
  }, [search, regimeFilter, partnerKindFilter, rowsPerPage]);

  const { sortedData, handleSort, getSortIcon } = useTableSort(
    filteredRows,
    "risc_fiscal_parteneri"
  );

  const totalPages = Math.max(1, Math.ceil(sortedData.length / rowsPerPage));
  const safePage = Math.min(page, totalPages);
  const paginatedRows = useMemo(() => {
    const start = (safePage - 1) * rowsPerPage;
    return sortedData.slice(start, start + rowsPerPage);
  }, [sortedData, safePage, rowsPerPage]);

  const handleOpenPartnerDossier = (row: PartnerFiscalRiskItem) => {
    if (row.clientId) {
      navigate(`/clienti/${row.clientId}`);
    } else {
      navigate(`/facturi?search=${encodeURIComponent(row.cuiNumeric)}`);
    }
  };

  const handleExportAuditXlsx = () => {
    if (sortedData.length === 0) {
      toast.info("Nu există parteneri în lista curentă pentru export.");
      return;
    }

    const header = [
      "Nr.",
      "Partener",
      "Tip Partener",
      "CUI / CIF",
      "Nr. Reg. Com.",
      "Statut ANAF",
      "Plătitor TVA",
      "Regim Fiscal",
      "Facturi SPV Primite",
      "Rulaj SPV (RON)",
      "Ultima Factură SPV",
      "Nivel Risc",
      "Alerte & Observații ANAF",
      "Ultima Verificare ANAF",
    ];

    const aoa: any[][] = [header];
    sortedData.forEach((row, idx) => {
      const statutAnaf = row.deregistrationDate
        ? `RADIAT (${row.deregistrationDate})`
        : row.isInactive
          ? `INACTIV${row.inactiveDate ? ` (din ${row.inactiveDate})` : ""}`
          : "ACTIV";

      const regimParts: string[] = [];
      if (row.tvaLaIncasare) regimParts.push("TVA la încasare (RTVAI)");
      else if (row.scpTVA) regimParts.push("TVA la facturare");
      else regimParts.push("Neplătitor TVA");
      if (row.splitTva) regimParts.push("Split TVA");

      const riskLabel =
        row.riskLevel === "critical"
          ? "CRITIC"
          : row.riskLevel === "warning"
            ? "AVERTIZARE"
            : row.riskLevel === "info"
              ? "INFO RTVAI"
              : "CONFORM";

      aoa.push([
        idx + 1,
        row.partnerName,
        row.isSupplier ? "Furnizor" : "Client",
        row.cuiFormatted,
        row.nrRegCom || "—",
        statutAnaf,
        row.scpTVA
          ? "DA"
          : row.vatCancelDate
            ? `ANULAT (${row.vatCancelDate})`
            : "NU",
        regimParts.join(" • "),
        Number(row.spvInvoicesCount) || 0,
        Math.round((Number(row.spvTotalRon) || 0) * 100) / 100,
        row.lastSpvInvoiceNumber
          ? `${row.lastSpvInvoiceNumber}${row.lastSpvInvoiceDate ? ` (${row.lastSpvInvoiceDate})` : ""}`
          : "—",
        riskLabel,
        row.riskReasons.length > 0 ? row.riskReasons.join(" | ") : "Fără riscuri fiscale",
        formatCheckedAtRo(row.checkedAt),
      ]);
    });

    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const lastDataRow = sortedData.length + 1;
    const totalRowIndex = lastDataRow + 1;

    // Add dynamic Excel SUM formulas on the total row (zero hardcoded totals)
    XLSX.utils.sheet_add_aoa(
      ws,
      [
        [
          "",
          "TOTAL AUDIT PARTENERI",
          "",
          "",
          "",
          "",
          "",
          "",
          { t: "n", f: `SUM(I2:I${lastDataRow})`, z: "#,##0" },
          { t: "n", f: `SUM(J2:J${lastDataRow})`, z: "#,##0.00" },
          "",
          "",
          "",
          "",
        ],
      ],
      { origin: `A${totalRowIndex}` }
    );

    // Format numeric RON cells in column J
    for (let r = 2; r <= lastDataRow; r++) {
      const cellRef = `J${r}`;
      if (ws[cellRef]) {
        ws[cellRef].z = "#,##0.00";
      }
    }

    ws["!cols"] = [
      { wch: 6 },
      { wch: 34 },
      { wch: 13 },
      { wch: 15 },
      { wch: 18 },
      { wch: 22 },
      { wch: 20 },
      { wch: 26 },
      { wch: 18 },
      { wch: 18 },
      { wch: 24 },
      { wch: 14 },
      { wch: 54 },
      { wch: 20 },
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Audit Risc ANAF");

    const today = new Date().toISOString().split("T")[0];
    XLSX.writeFile(wb, `Radar_Risc_Fiscal_ANAF_${today}.xlsx`);
    toast.success("Raportul de audit fiscal ANAF (.xlsx) a fost descărcat.");
  };

  const renderAnafStatusBadges = (row: PartnerFiscalRiskItem) => {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {row.deregistrationDate ? (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-red-500/15 text-red-700 dark:bg-red-500/25 dark:text-red-300">
            <ShieldAlert className="w-3 h-3 shrink-0" />
            RADIAT
          </span>
        ) : row.isInactive ? (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-red-500/15 text-red-700 dark:bg-red-500/25 dark:text-red-300">
            <ShieldAlert className="w-3 h-3 shrink-0" />
            INACTIV ANAF
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300">
            <CheckCircle2 className="w-3 h-3 shrink-0" />
            Activ ANAF
          </span>
        )}

        {row.scpTVA ? (
          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-[#0071e3]/10 text-[#0071e3] dark:bg-[#0a84ff]/20 dark:text-[#64b5f6]">
            Plătitor TVA
          </span>
        ) : row.vatCancelDate || row.riskLevel === "critical" ? (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-red-500/15 text-red-700 dark:bg-red-500/25 dark:text-red-300">
            <AlertTriangle className="w-3 h-3 shrink-0" />
            TVA Anulat / Lipsă cod
          </span>
        ) : (
          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-black/[0.06] text-[#636366] dark:bg-white/[0.08] dark:text-[#98989d]">
            Neplătitor TVA
          </span>
        )}
      </div>
    );
  };

  const renderFiscalRegimeBadges = (row: PartnerFiscalRiskItem) => {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {row.tvaLaIncasare ? (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/14 text-amber-800 dark:bg-amber-500/22 dark:text-amber-300">
            <Info className="w-3 h-3 shrink-0" />
            TVA la încasare (RTVAI)
          </span>
        ) : row.scpTVA ? (
          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-black/[0.045] text-[#3a3a3c] dark:bg-white/[0.07] dark:text-[#d1d1d6]">
            TVA la facturare
          </span>
        ) : (
          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-medium bg-black/[0.045] text-[#6e6e73] dark:bg-white/[0.06] dark:text-[#98989d]">
            Regim scutit / neplătitor
          </span>
        )}

        {row.splitTva && (
          <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/18 text-amber-900 dark:bg-amber-500/25 dark:text-amber-200">
            <AlertTriangle className="w-3 h-3 shrink-0" />
            Split TVA
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="p-3 sm:p-5 max-w-[1440px] mx-auto space-y-3.5 font-sans min-w-0">
      {/* Header — clean title (NO subtitle count) + circular icon-only action buttons */}
      <div className="flex items-center justify-between gap-2.5 flex-wrap">
        <h1 className="text-[20px] sm:text-[24px] font-bold tracking-[-0.02em] text-[#1d1d1f] dark:text-[#f5f5f7]">
          Radar Risc Fiscal Parteneri ANAF
        </h1>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleExportAuditXlsx}
            title="Exportă raport audit Excel XLSX"
            aria-label="Exportă raport audit Excel XLSX"
            className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
          >
            <FileSpreadsheet className="w-4 h-4" />
          </button>

          <button
            type="button"
            disabled={scanMut.isPending}
            onClick={() => scanMut.mutate({ forceRefresh: true })}
            title="Verificare live ANAF v9 pentru toți partenerii"
            aria-label="Verificare live ANAF v9 pentru toți partenerii"
            style={{ backgroundColor: "var(--tenant-theme-color, #0071e3)" }}
            className="w-9 h-9 rounded-full text-white shadow-sm hover:opacity-95 disabled:opacity-60 inline-flex items-center justify-center cursor-pointer touch-manipulation"
          >
            <RefreshCw
              className={`w-4 h-4 ${scanMut.isPending ? "animate-spin" : ""}`}
            />
          </button>
        </div>
      </div>

      {/* 4 Clickable KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
        <button
          type="button"
          onClick={() => setRegimeFilter("all")}
          className={`apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 text-left transition-all cursor-pointer touch-manipulation ${
            regimeFilter === "all"
              ? "ring-2 ring-[var(--tenant-theme-color,#0071e3)]/50"
              : "hover:opacity-95"
          }`}
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
            Parteneri verificați ANAF
          </span>
          <span className="text-[17px] sm:text-[19px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
            {dynamicKpis.scopedTotal}
          </span>
          <span className="text-[11px] text-[#8e8e93] truncate w-full">
            {dynamicKpis.suppliersCount} furnizori · {dynamicKpis.clientsCount}{" "}
            clienți
          </span>
        </button>

        <button
          type="button"
          onClick={() =>
            setRegimeFilter((prev) =>
              prev === "critical" ? "all" : "critical"
            )
          }
          className={`apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 text-left transition-all cursor-pointer touch-manipulation ${
            regimeFilter === "critical"
              ? "ring-2 ring-red-500/60"
              : "hover:opacity-95"
          }`}
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
            Alerte Risc Deductibilitate
          </span>
          <span
            className={`text-[17px] sm:text-[19px] font-bold tracking-[-0.02em] leading-tight ${
              dynamicKpis.deductibilityAlerts > 0
                ? "text-red-600 dark:text-red-400"
                : "text-emerald-700 dark:text-emerald-400"
            }`}
          >
            {dynamicKpis.deductibilityAlerts}
          </span>
          <span className="text-[11px] text-[#8e8e93] truncate w-full">
            Inactivi / Radiați / TVA anulat
          </span>
        </button>

        <button
          type="button"
          onClick={() =>
            setRegimeFilter((prev) => (prev === "rtvai" ? "all" : "rtvai"))
          }
          className={`apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 text-left transition-all cursor-pointer touch-manipulation ${
            regimeFilter === "rtvai"
              ? "ring-2 ring-amber-500/60"
              : "hover:opacity-95"
          }`}
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
            Parteneri cu TVA la încasare
          </span>
          <span className="text-[17px] sm:text-[19px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
            {dynamicKpis.rtvaiPartners}
          </span>
          <span className="text-[11px] text-[#8e8e93] truncate w-full">
            RTVAI — deducere la plată
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            setRegimeFilter("critical");
            setPartnerKindFilter("suppliers");
          }}
          className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 text-left hover:opacity-95 transition-all cursor-pointer touch-manipulation"
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate w-full">
            Rulaj SPV la furnizori cu risc
          </span>
          <span
            className={`text-[16px] sm:text-[18px] font-bold tracking-[-0.02em] leading-tight truncate w-full ${
              dynamicKpis.riskSpvRon > 0
                ? "text-red-600 dark:text-red-400"
                : "text-[#1d1d1f] dark:text-white"
            }`}
          >
            {formatMoneyRo(dynamicKpis.riskSpvRon, "RON")}
          </span>
          <span className="text-[11px] text-[#8e8e93] truncate w-full">
            {dynamicKpis.riskSpvCount} facturi SPV expuse
          </span>
        </button>
      </div>

      {/* Filter & Search Toolbar */}
      <div className="apple-surface p-2.5 space-y-2.5 min-w-0">
        <div className="flex flex-col md:flex-row items-stretch md:items-center gap-2 min-w-0">
          <div className="relative flex-1 min-w-0">
            <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Caută partener, CUI, Reg. Com., factură SPV..."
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

          {/* Mobile (< 768px) clean dropdowns */}
          <div className="grid grid-cols-2 gap-2 md:hidden min-w-0">
            <select
              value={regimeFilter}
              onChange={(e) => setRegimeFilter(e.target.value as RegimeFilter)}
              aria-label="Filtrează după statut ANAF"
              className="apple-input h-9 px-2.5 text-[16px] min-w-0 touch-manipulation"
            >
              <option value="all">Toți (Statut ANAF)</option>
              <option value="critical">Risc Critic</option>
              <option value="rtvai">TVA la încasare</option>
              <option value="vat_payer">Plătitori TVA</option>
              <option value="non_vat">Neplătitori TVA</option>
            </select>

            <select
              value={partnerKindFilter}
              onChange={(e) =>
                setPartnerKindFilter(e.target.value as PartnerKindFilter)
              }
              aria-label="Filtrează după tip partener"
              className="apple-input h-9 px-2.5 text-[16px] min-w-0 touch-manipulation"
            >
              <option value="all">Toți partenerii</option>
              <option value="suppliers">Doar Furnizori</option>
              <option value="clients">Doar Clienți</option>
            </select>
          </div>

          {/* Desktop (>= 768px) Partner Type Segmented Control */}
          <div className="hidden md:inline-flex items-center p-0.5 rounded-full bg-[#f2f2f7] dark:bg-[#2c2c2e] shrink-0">
            {PARTNER_KIND_SEGMENTS.map((seg) => {
              const active = partnerKindFilter === seg.value;
              return (
                <button
                  key={seg.value}
                  type="button"
                  onClick={() => setPartnerKindFilter(seg.value)}
                  style={
                    active
                      ? {
                          backgroundColor:
                            "var(--tenant-theme-color, #0071e3)",
                        }
                      : undefined
                  }
                  className={`h-7 px-3 rounded-full text-[12px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? "text-white shadow-xs"
                      : "text-[#636366] dark:text-[#aeaeb2] hover:text-[#1d1d1f] dark:hover:text-white"
                  }`}
                >
                  {seg.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Desktop (>= 768px) Fiscal Regime Segmented Pills */}
        <div className="hidden md:flex items-center gap-1.5 flex-wrap min-w-0">
          {REGIME_SEGMENTS.map((seg) => {
            const active = regimeFilter === seg.value;
            return (
              <button
                key={seg.value}
                type="button"
                onClick={() => setRegimeFilter(seg.value)}
                style={
                  active
                    ? {
                        backgroundColor:
                          seg.value === "critical"
                            ? "#dc2626"
                            : "var(--tenant-theme-color, #0071e3)",
                      }
                    : undefined
                }
                className={`h-7 px-3 rounded-full text-[12px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? "text-white shadow-xs"
                    : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] hover:opacity-85"
                }`}
              >
                {seg.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Standard Sortable Data Table Surface */}
      <div className="apple-surface overflow-hidden min-w-0">
        {listQuery.isLoading ? (
          <div className="py-12 flex items-center justify-center">
            <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
          </div>
        ) : sortedData.length === 0 ? (
          <div className="py-12 px-4 text-center text-[13px] text-[#6e6e73] dark:text-[#98989d]">
            Niciun partener cu CUI românesc găsit pentru filtrele selectate.
          </div>
        ) : (
          <>
            {/* Mobile Compact List (< 768px) */}
            <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07] font-sans tabular-nums">
              {paginatedRows.map((row, idx) => {
                const isRowChecking =
                  checkSingleMut.isPending && checkingCui === row.cuiNumeric;
                return (
                  <div
                    key={row.id}
                    onClick={() => handleOpenPartnerDossier(row)}
                    className={`p-3.5 space-y-2 min-w-0 cursor-pointer active:bg-black/[0.02] ${
                      row.riskLevel === "critical"
                        ? "bg-red-500/[0.03] dark:bg-red-500/[0.06]"
                        : ""
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                            {(safePage - 1) * rowsPerPage + idx + 1}.{" "}
                            {row.partnerName}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                              row.isSupplier
                                ? "bg-indigo-500/12 text-indigo-700 dark:bg-indigo-500/22 dark:text-indigo-300"
                                : "bg-sky-500/12 text-sky-700 dark:bg-sky-500/22 dark:text-sky-300"
                            }`}
                          >
                            {row.isSupplier ? "Furnizor" : "Client"}
                          </span>
                        </div>
                        <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                          CUI {row.cuiFormatted}
                          {row.nrRegCom ? ` · ${row.nrRegCom}` : ""}
                        </div>
                      </div>

                      <div
                        className="flex items-center gap-1.5 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          disabled={isRowChecking}
                          onClick={() =>
                            checkSingleMut.mutate({ cui: row.cuiNumeric })
                          }
                          title="Re-verifică CUI live la ANAF"
                          aria-label="Re-verifică CUI live la ANAF"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                        >
                          <RefreshCw
                            className={`w-3.5 h-3.5 ${isRowChecking ? "animate-spin" : ""}`}
                          />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenPartnerDossier(row)}
                          title={
                            row.clientId
                              ? "Deschide dosar partener"
                              : "Vezi facturile partenerului"
                          }
                          aria-label={
                            row.clientId
                              ? "Deschide dosar partener"
                              : "Vezi facturile partenerului"
                          }
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation"
                        >
                          {row.clientId ? (
                            <FolderOpen className="w-3.5 h-3.5" />
                          ) : (
                            <ArrowUpRight className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    <div className="space-y-1.5">
                      {renderAnafStatusBadges(row)}
                      {renderFiscalRegimeBadges(row)}
                    </div>

                    {row.riskReasons.length > 0 && (
                      <div
                        className={`text-[11.5px] font-medium break-words ${
                          row.riskLevel === "critical"
                            ? "text-red-700 dark:text-red-300"
                            : row.riskLevel === "warning"
                              ? "text-amber-800 dark:text-amber-300"
                              : "text-[#6e6e73] dark:text-[#98989d]"
                        }`}
                      >
                        {row.riskReasons.join(" • ")}
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2 pt-0.5 text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                      <span>
                        {row.spvInvoicesCount > 0 ? (
                          <>
                            <strong className="text-[#1d1d1f] dark:text-white">
                              {formatMoneyRo(row.spvTotalRon, "RON")}
                            </strong>{" "}
                            ({row.spvInvoicesCount} facturi SPV)
                          </>
                        ) : (
                          "Fără facturi SPV primite"
                        )}
                      </span>
                      <span>{formatCheckedAtRo(row.checkedAt)}</span>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Desktop Table (>= 768px) */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-sm border-collapse font-sans tabular-nums">
                <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                  <tr>
                    <th className="px-3 py-3 w-11 text-center text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                      Nr.
                    </th>
                    <th
                      onClick={() => handleSort("partnerName")}
                      className="px-3.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Partener {getSortIcon("partnerName")}
                    </th>
                    <th
                      onClick={() => handleSort("cuiSortNum")}
                      className="px-3 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      CUI & Reg. Com. {getSortIcon("cuiSortNum")}
                    </th>
                    <th
                      onClick={() => handleSort("riskSortScore")}
                      className="px-3.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Statut ANAF & TVA {getSortIcon("riskSortScore")}
                    </th>
                    <th
                      onClick={() => handleSort("regimeSortScore")}
                      className="px-3 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Regim Fiscal {getSortIcon("regimeSortScore")}
                    </th>
                    <th
                      onClick={() => handleSort("spvTotalRon")}
                      className="px-3.5 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Expunere Facturi SPV {getSortIcon("spvTotalRon")}
                    </th>
                    <th
                      onClick={() => handleSort("checkedAtMs")}
                      className="px-3 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Ultima verificare {getSortIcon("checkedAtMs")}
                    </th>
                    <th className="px-4 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                      Acțiuni
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                  {paginatedRows.map((row, idx) => {
                    const isRowChecking =
                      checkSingleMut.isPending &&
                      checkingCui === row.cuiNumeric;
                    const isRiskRow =
                      row.riskLevel === "critical" ||
                      row.riskLevel === "warning";

                    return (
                      <tr
                        key={row.id}
                        onClick={() => handleOpenPartnerDossier(row)}
                        className={`hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors cursor-pointer ${
                          row.riskLevel === "critical"
                            ? "bg-red-500/[0.035] dark:bg-red-500/[0.07]"
                            : ""
                        }`}
                      >
                        <td className="px-3 py-3 text-center text-[12px] text-[#8e8e93]">
                          {(safePage - 1) * rowsPerPage + idx + 1}
                        </td>

                        <td className="px-3.5 py-3 max-w-[280px]">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                              {row.partnerName}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${
                                row.isSupplier
                                  ? "bg-indigo-500/12 text-indigo-700 dark:bg-indigo-500/22 dark:text-indigo-300"
                                  : "bg-sky-500/12 text-sky-700 dark:bg-sky-500/22 dark:text-sky-300"
                              }`}
                            >
                              {row.isSupplier ? "Furnizor" : "Client"}
                            </span>
                          </div>
                        </td>

                        <td className="px-3 py-3 whitespace-nowrap">
                          <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {row.cuiFormatted}
                          </div>
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                            {row.nrRegCom || "Reg. Com. —"}
                          </div>
                        </td>

                        <td className="px-3.5 py-3 max-w-[330px]">
                          {renderAnafStatusBadges(row)}
                          {row.riskReasons.length > 0 && (
                            <div
                              className={`text-[11.5px] mt-1 leading-snug break-words ${
                                row.riskLevel === "critical"
                                  ? "font-semibold text-red-700 dark:text-red-300"
                                  : row.riskLevel === "warning"
                                    ? "font-medium text-amber-800 dark:text-amber-300"
                                    : "text-[#6e6e73] dark:text-[#98989d]"
                              }`}
                            >
                              {row.riskReasons.join(" • ")}
                            </div>
                          )}
                        </td>

                        <td className="px-3 py-3">
                          {renderFiscalRegimeBadges(row)}
                        </td>

                        <td className="px-3.5 py-3 text-right whitespace-nowrap">
                          {row.spvInvoicesCount > 0 ? (
                            <>
                              <div
                                className={`text-[13.5px] font-bold ${
                                  isRiskRow
                                    ? "text-red-600 dark:text-red-400"
                                    : "text-[#1d1d1f] dark:text-white"
                                }`}
                              >
                                {formatMoneyRo(row.spvTotalRon, "RON")}
                              </div>
                              <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                                {row.spvInvoicesCount}{" "}
                                {row.spvInvoicesCount === 1
                                  ? "factură SPV"
                                  : "facturi SPV"}
                                {row.lastSpvInvoiceNumber
                                  ? ` · ${row.lastSpvInvoiceNumber}`
                                  : ""}
                              </div>
                            </>
                          ) : (
                            <span className="text-[12px] text-[#8e8e93]">
                              0,00 RON
                            </span>
                          )}
                        </td>

                        <td className="px-3 py-3 text-right whitespace-nowrap text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                          {formatCheckedAtRo(row.checkedAt)}
                        </td>

                        <td
                          className="px-4 py-3 text-right whitespace-nowrap"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={isRowChecking}
                              onClick={() =>
                                checkSingleMut.mutate({ cui: row.cuiNumeric })
                              }
                              title="Re-verifică CUI live la ANAF"
                              aria-label="Re-verifică CUI live la ANAF"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                            >
                              <RefreshCw
                                className={`w-3.5 h-3.5 ${isRowChecking ? "animate-spin" : ""}`}
                              />
                            </button>

                            <button
                              type="button"
                              onClick={() => handleOpenPartnerDossier(row)}
                              title={
                                row.clientId
                                  ? "Deschide dosar partener"
                                  : "Vezi facturile partenerului"
                              }
                              aria-label={
                                row.clientId
                                  ? "Deschide dosar partener"
                                  : "Vezi facturile partenerului"
                              }
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer"
                            >
                              {row.clientId ? (
                                <FolderOpen className="w-3.5 h-3.5" />
                              ) : (
                                <ArrowUpRight className="w-3.5 h-3.5" />
                              )}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Pagination Footer */}
            <div className="px-4 py-2.5 bg-[#fafafa] dark:bg-white/[0.025] border-t border-black/[0.05] dark:border-white/[0.07] flex items-center justify-between gap-3 flex-wrap text-[12px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
              <span>
                Total:{" "}
                <strong className="text-[#1d1d1f] dark:text-white">
                  {sortedData.length}
                </strong>{" "}
                {sortedData.length === 1
                  ? "partener verificat"
                  : "parteneri verificați"}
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
      </div>
    </div>
  );
}
