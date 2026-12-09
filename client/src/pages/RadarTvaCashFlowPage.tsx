import { useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import {
  ArrowDownRight,
  ArrowUpRight,
  CalendarClock,
  ChevronLeft,
  ChevronRight,
  FileSpreadsheet,
  Landmark,
  Loader2,
  RefreshCw,
  Repeat,
  Search,
  TrendingUp,
} from "lucide-react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import * as XLSX from "xlsx";
import { toast } from "sonner";
import { useTableSort } from "@/hooks/useTableSort";
import { trpc } from "@/lib/trpc";

type CashFlowEventKind =
  | "inflow_invoice"
  | "inflow_subscription"
  | "outflow_supplier"
  | "outflow_vat";

interface ProjectedCashFlowEvent {
  id: string;
  date: string;
  kind: CashFlowEventKind;
  title: string;
  partnerName: string;
  amountOriginal: number;
  currency: string;
  amountRon: number;
  signedImpactRon: number;
  projectedBalanceAfterRon: number;
  isOverdue: boolean;
  href: string;
}

interface CashFlowTimelinePoint {
  date: string;
  shortDate: string;
  projectedBalanceRon: number;
  inflowsRon: number;
  outflowsRon: number;
  isVatDueDate: boolean;
}

interface VatRadarBreakdown {
  vatMonth: string;
  vatDueDate: string;
  collectedVatRon: number;
  collectedBaseNetRon: number;
  collectedGrossRon: number;
  emittedInvoicesCount: number;
  reInvoicesCount: number;
  deductibleVatSpvRon: number;
  deductibleBaseSpvRon: number;
  spvInvoicesCount: number;
  deductibleVatReceiptsRon: number;
  deductibleReceiptsGrossRon: number;
  deductibleReceiptsCount: number;
  totalDeductibleVatRon: number;
  netVatPayableRon: number;
  direction: "payable" | "recoverable" | "zero";
}

interface VatAndCashFlowRadarData {
  vatMonth: string;
  availableVatMonths: string[];
  horizonDays: 30 | 60;
  todayIso: string;
  bnrRates: Record<string, number>;
  vatRadar: VatRadarBreakdown;
  availableBalances: {
    bankByCurrency: Record<string, number>;
    cashByCurrency: Record<string, number>;
    combinedByCurrency: Record<string, number>;
    accountsCount: number;
    totalBankRon: number;
    totalCashRon: number;
    totalAvailableRon: number;
  };
  cashFlow: {
    horizonDays: 30 | 60;
    startingAvailableRon: number;
    expectedInflowsRon: number;
    expectedInflowsInvoicesRon: number;
    expectedInflowsInvoicesCount: number;
    expectedInflowsSubscriptionsRon: number;
    expectedInflowsSubscriptionsCount: number;
    expectedOutflowsRon: number;
    expectedOutflowsSuppliersRon: number;
    expectedOutflowsSuppliersCount: number;
    expectedOutflowsVatRon: number;
    projectedFreeCashHorizonRon: number;
    projectedFreeCash30dRon: number;
    projectedFreeCash60dRon: number;
    lowestBalanceInHorizonRon: number;
    lowestBalanceDate: string;
    timeline: CashFlowTimelinePoint[];
    upcomingEvents: ProjectedCashFlowEvent[];
  };
}

const EVENT_KIND_META: Record<
  CashFlowEventKind,
  {
    label: string;
    badgeClass: string;
    isInflow: boolean;
  }
> = {
  inflow_invoice: {
    label: "Încasare factură",
    badgeClass:
      "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
    isInflow: true,
  },
  inflow_subscription: {
    label: "Abonament activ",
    badgeClass:
      "bg-[#0071e3]/12 text-[#0071e3] dark:bg-[#0a84ff]/20 dark:text-[#64d2ff]",
    isInflow: true,
  },
  outflow_supplier: {
    label: "Plată furnizor",
    badgeClass:
      "bg-amber-500/15 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300",
    isInflow: false,
  },
  outflow_vat: {
    label: "TVA Buget (25)",
    badgeClass:
      "bg-rose-500/14 text-rose-700 dark:bg-rose-500/22 dark:text-rose-300",
    isInflow: false,
  },
};

function formatMoneyRo(amount: number, currency = "RON"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatSignedRon(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const prefix = safe > 0.004 ? "+" : "";
  return `${prefix}${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} RON`;
}

function formatCompactAxisRon(val: number): string {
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

function formatMonthRo(ym?: string | null): string {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || "—";
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1, 1);
  const s = d.toLocaleDateString("ro-RO", { month: "long", year: "numeric" });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function formatShortDueDateRo(iso?: string | null): string {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "25";
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString("ro-RO", { day: "numeric", month: "short" });
}

export default function RadarTvaCashFlowPage() {
  const [, navigate] = useLocation();
  const radarApi = (trpc as any).vatCashFlowRadar;

  const [horizonDays, setHorizonDays] = useState<30 | 60>(30);
  const [selectedVatMonth, setSelectedVatMonth] = useState<string>("");
  const [kindFilter, setKindFilter] = useState<"all" | CashFlowEventKind>(
    "all"
  );
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState(15);

  const radarQuery = radarApi.getRadar.useQuery(
    {
      vatMonth: selectedVatMonth || undefined,
      horizonDays,
    },
    {
      refetchOnWindowFocus: false,
    }
  );

  const data: VatAndCashFlowRadarData | undefined = radarQuery.data;
  const activeVatMonth =
    selectedVatMonth ||
    data?.vatMonth ||
    new Date().toISOString().slice(0, 7);
  const availableMonths = data?.availableVatMonths || [activeVatMonth];

  const orderedAvailableCurrencies = useMemo(() => {
    const map = data?.availableBalances?.combinedByCurrency || {};
    const rank = ["RON", "EUR", "USD", "GBP", "CHF"];
    return Object.entries(map)
      .filter(([cur, val]) => cur === "RON" || Math.abs(val) > 0.004)
      .sort(([a], [b]) => {
        const ia = rank.indexOf(a);
        const ib = rank.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });
  }, [data?.availableBalances?.combinedByCurrency]);

  const upcomingEvents = data?.cashFlow?.upcomingEvents || [];
  const timeline = data?.cashFlow?.timeline || [];

  const filteredEvents = useMemo(() => {
    const q = search.trim().toLowerCase();
    return upcomingEvents.filter((ev) => {
      if (kindFilter !== "all" && ev.kind !== kindFilter) return false;
      if (!q) return true;
      return (
        ev.partnerName.toLowerCase().includes(q) ||
        ev.title.toLowerCase().includes(q) ||
        ev.date.includes(q) ||
        String(ev.amountOriginal).includes(q) ||
        String(ev.amountRon).includes(q)
      );
    });
  }, [upcomingEvents, kindFilter, search]);

  const hasEventFilter = kindFilter !== "all" || search.trim().length > 0;

  // Dynamic KPI recalculation when event search or flux filter is active
  const dynamicCashKpis = useMemo(() => {
    const startRon = data?.cashFlow?.startingAvailableRon || 0;
    if (!hasEventFilter) {
      return {
        inflowsRon: data?.cashFlow?.expectedInflowsRon || 0,
        invoicesRon: data?.cashFlow?.expectedInflowsInvoicesRon || 0,
        subsRon: data?.cashFlow?.expectedInflowsSubscriptionsRon || 0,
        outflowsRon: data?.cashFlow?.expectedOutflowsRon || 0,
        projectedFreeRon: data?.cashFlow?.projectedFreeCashHorizonRon || 0,
      };
    }

    let inflowsRon = 0;
    let invoicesRon = 0;
    let subsRon = 0;
    let outflowsRon = 0;

    for (const ev of filteredEvents) {
      if (ev.kind === "inflow_invoice") {
        inflowsRon += ev.amountRon;
        invoicesRon += ev.amountRon;
      } else if (ev.kind === "inflow_subscription") {
        inflowsRon += ev.amountRon;
        subsRon += ev.amountRon;
      } else {
        outflowsRon += ev.amountRon;
      }
    }

    return {
      inflowsRon: Math.round(inflowsRon * 100) / 100,
      invoicesRon: Math.round(invoicesRon * 100) / 100,
      subsRon: Math.round(subsRon * 100) / 100,
      outflowsRon: Math.round(outflowsRon * 100) / 100,
      projectedFreeRon:
        Math.round((startRon + inflowsRon - outflowsRon) * 100) / 100,
    };
  }, [data?.cashFlow, filteredEvents, hasEventFilter]);

  useEffect(() => {
    setPage(1);
  }, [horizonDays, selectedVatMonth, kindFilter, search, rowsPerPage]);

  const { sortedData, handleSort, getSortIcon } = useTableSort(
    filteredEvents,
    "radar_tva_cashflow_events"
  );

  const totalPages = Math.max(1, Math.ceil(sortedData.length / rowsPerPage));
  const safePage = Math.min(page, totalPages);
  const paginatedEvents = useMemo(() => {
    const start = (safePage - 1) * rowsPerPage;
    return sortedData.slice(start, start + rowsPerPage);
  }, [sortedData, safePage, rowsPerPage]);

  // Identify 25th VAT marker point on the Recharts timeline
  const vatDueMarkerPoint = useMemo(() => {
    const exactDue = data?.vatRadar?.vatDueDate;
    if (exactDue) {
      const hit = timeline.find((pt) => pt.date === exactDue);
      if (hit) return hit;
    }
    return timeline.find((pt) => pt.date.endsWith("-25")) || null;
  }, [timeline, data?.vatRadar?.vatDueDate]);

  const vatRadar = data?.vatRadar;
  const maxVatBarRef = Math.max(
    1,
    Math.abs(vatRadar?.collectedVatRon || 0),
    Math.abs(vatRadar?.totalDeductibleVatRon || 0)
  );

  const handleExportRadarXlsx = () => {
    if (!data) {
      toast.info("Datele radarului se încarcă.");
      return;
    }

    const wb = XLSX.utils.book_new();

    // Sheet 1: Balanță TVA
    const vatSheetRows: any[][] = [
      ["Indicator Fiscal TVA", "Perioadă / Scadență", "Număr Documente", "Bază Impozabilă (RON)", "TVA (RON)"],
      [
        "TVA Colectat — Facturi Emise & Refacturări",
        data.vatRadar.vatMonth,
        data.vatRadar.emittedInvoicesCount + data.vatRadar.reInvoicesCount,
        data.vatRadar.collectedBaseNetRon,
        data.vatRadar.collectedVatRon,
      ],
      [
        "TVA Deductibil — Facturi Furnizori SPV / Externe",
        data.vatRadar.vatMonth,
        data.vatRadar.spvInvoicesCount,
        data.vatRadar.deductibleBaseSpvRon,
        data.vatRadar.deductibleVatSpvRon,
      ],
      [
        "TVA Deductibil — Bonuri Fiscale cu CUI",
        data.vatRadar.vatMonth,
        data.vatRadar.deductibleReceiptsCount,
        data.vatRadar.deductibleReceiptsGrossRon,
        data.vatRadar.deductibleVatReceiptsRon,
      ],
      [
        "Total TVA Deductibil",
        data.vatRadar.vatMonth,
        data.vatRadar.spvInvoicesCount + data.vatRadar.deductibleReceiptsCount,
        "",
        { f: "SUM(E3:E4)" },
      ],
      [
        "Sold Net TVA (pozitiv = de plată pe 25, negativ = de recuperat)",
        data.vatRadar.vatDueDate,
        "",
        "",
        { f: "E2-E5" },
      ],
    ];
    const wsVat = XLSX.utils.aoa_to_sheet(vatSheetRows);
    wsVat["!cols"] = [
      { wch: 46 },
      { wch: 18 },
      { wch: 18 },
      { wch: 22 },
      { wch: 18 },
    ];
    XLSX.utils.book_append_sheet(wb, wsVat, "Balanta TVA");

    // Sheet 2: Flux Cash-Flow Predictiv
    const cfRows: any[][] = [
      [
        "Nr.",
        "Dată / Scadență",
        "Tip Flux",
        "Partener",
        "Explicație",
        "Sumă Originală",
        "Monedă",
        "Impact Cash-Flow (RON)",
        "Sold Proiectat După Operațiune (RON)",
        "Stare Scadență",
      ],
    ];

    sortedData.forEach((ev, idx) => {
      cfRows.push([
        idx + 1,
        ev.date,
        EVENT_KIND_META[ev.kind].label,
        ev.partnerName,
        ev.title,
        ev.amountOriginal,
        ev.currency,
        ev.signedImpactRon,
        ev.projectedBalanceAfterRon,
        ev.isOverdue ? "Restant (fereastră +3 zile)" : "La termen",
      ]);
    });

    if (sortedData.length > 0) {
      const lastRow = sortedData.length + 1;
      cfRows.push([
        "",
        "IMPACT NET PERIOADĂ",
        "",
        "",
        "",
        "",
        "RON",
        { f: `SUM(H2:H${lastRow})` },
        data.cashFlow.projectedFreeCashHorizonRon,
        "",
      ]);
    }

    const wsCf = XLSX.utils.aoa_to_sheet(cfRows);
    wsCf["!cols"] = [
      { wch: 6 },
      { wch: 15 },
      { wch: 20 },
      { wch: 30 },
      { wch: 38 },
      { wch: 16 },
      { wch: 9 },
      { wch: 22 },
      { wch: 28 },
      { wch: 22 },
    ];
    XLSX.utils.book_append_sheet(wb, wsCf, `CashFlow ${horizonDays} Zile`);

    XLSX.writeFile(
      wb,
      `Radar_TVA_CashFlow_${activeVatMonth}_${horizonDays}z.xlsx`
    );
    toast.success("Raportul Excel TVA & Cash-Flow (.xlsx) a fost descărcat.");
  };

  return (
    <div className="p-3 sm:p-5 max-w-[1440px] mx-auto space-y-3.5 font-sans min-w-0">
      {/* Header — clean title + horizon toggle + TVA month picker + circular icon-only buttons */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2.5">
          <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
            Radar TVA & Cash-Flow
          </h1>

          <div className="flex items-center gap-2 shrink-0">
            {/* Desktop inline horizon + month selector */}
            <div className="hidden md:inline-flex items-center p-0.5 rounded-full bg-black/[0.06] dark:bg-white/[0.09] font-sans tabular-nums">
              {([30, 60] as const).map((days) => {
                const active = horizonDays === days;
                return (
                  <button
                    key={days}
                    type="button"
                    onClick={() => setHorizonDays(days)}
                    style={
                      active
                        ? {
                            backgroundColor:
                              "var(--tenant-theme-color, #0071e3)",
                          }
                        : undefined
                    }
                    className={`h-8 px-3 rounded-full text-[12px] font-semibold transition-all cursor-pointer touch-manipulation ${
                      active
                        ? "text-white shadow-xs"
                        : "text-[#1d1d1f] dark:text-[#e5e5ea]"
                    }`}
                  >
                    {days} zile
                  </button>
                );
              })}
            </div>

            <select
              value={activeVatMonth}
              onChange={(e) => setSelectedVatMonth(e.target.value)}
              aria-label="Selectează luna pentru balanța TVA"
              className="hidden md:block apple-input h-9 px-3 text-[12.5px] min-w-[165px]"
            >
              {availableMonths.map((ym) => (
                <option key={ym} value={ym}>
                  TVA: {formatMonthRo(ym)}
                </option>
              ))}
            </select>

            <button
              type="button"
              disabled={radarQuery.isFetching}
              onClick={() => radarQuery.refetch()}
              title="Recalculează radarul TVA și Cash-Flow"
              aria-label="Recalculează radarul TVA și Cash-Flow"
              className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              <RefreshCw
                className={`w-4 h-4 ${radarQuery.isFetching ? "animate-spin" : ""}`}
              />
            </button>

            <button
              type="button"
              onClick={handleExportRadarXlsx}
              title="Exportă raportul TVA și Cash-Flow (.xlsx)"
              aria-label="Exportă raportul TVA și Cash-Flow (.xlsx)"
              style={{ backgroundColor: "var(--tenant-theme-color, #0071e3)" }}
              className="w-9 h-9 rounded-full text-white shadow-sm hover:opacity-95 inline-flex items-center justify-center cursor-pointer touch-manipulation"
            >
              <FileSpreadsheet className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Mobile compact 1-row controls (< 768px): [30 zile | 60 zile] + [TVA Month] */}
        <div className="flex md:hidden items-center gap-2 min-w-0">
          <div className="inline-flex items-center p-0.5 rounded-full bg-black/[0.06] dark:bg-white/[0.09] font-sans tabular-nums shrink-0">
            {([30, 60] as const).map((days) => {
              const active = horizonDays === days;
              return (
                <button
                  key={`mob-${days}`}
                  type="button"
                  onClick={() => setHorizonDays(days)}
                  style={
                    active
                      ? {
                          backgroundColor:
                            "var(--tenant-theme-color, #0071e3)",
                        }
                      : undefined
                  }
                  className={`h-9 px-3 rounded-full text-[12.5px] font-semibold transition-all cursor-pointer touch-manipulation ${
                    active
                      ? "text-white shadow-xs"
                      : "text-[#1d1d1f] dark:text-[#e5e5ea]"
                  }`}
                >
                  {days} zile
                </button>
              );
            })}
          </div>

          <select
            value={activeVatMonth}
            onChange={(e) => setSelectedVatMonth(e.target.value)}
            aria-label="Selectează luna pentru balanța TVA"
            className="apple-input h-9 px-3 text-[16px] flex-1 min-w-0 touch-manipulation"
          >
            {availableMonths.map((ym) => (
              <option key={`mob-${ym}`} value={ym}>
                TVA: {formatMonthRo(ym)}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* 4 Crisp KPI Cards — multi-currency totals strictly on SEPARATE vertical lines */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
        {/* KPI 1: Disponibil azi în Bănci & Casă */}
        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Disponibil azi în Bănci & Casă
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            {orderedAvailableCurrencies.length === 0 ? (
              <div className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
                0,00 RON
              </div>
            ) : (
              orderedAvailableCurrencies.map(([cur, val], idx) => (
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
              ))
            )}
          </div>
          <span className="text-[11px] text-[#8e8e93] truncate">
            Total ≈{" "}
            {formatMoneyRo(
              data?.availableBalances?.totalAvailableRon || 0,
              "RON"
            )}
          </span>
        </div>

        {/* KPI 2: TVA estimat pe 25 */}
        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            TVA estimat pe {formatShortDueDateRo(vatRadar?.vatDueDate)} (
            {formatMonthRo(activeVatMonth)})
          </span>
          <div
            className={`text-[16px] sm:text-[18px] font-bold tracking-[-0.02em] leading-tight truncate ${
              (vatRadar?.netVatPayableRon || 0) > 0.01
                ? "text-rose-600 dark:text-rose-400"
                : (vatRadar?.netVatPayableRon || 0) < -0.01
                  ? "text-emerald-700 dark:text-emerald-400"
                  : "text-[#1d1d1f] dark:text-white"
            }`}
          >
            {formatMoneyRo(Math.abs(vatRadar?.netVatPayableRon || 0), "RON")}
          </div>
          <div className="flex flex-col text-[11px] text-[#8e8e93] leading-snug">
            <span className="truncate">
              {(vatRadar?.netVatPayableRon || 0) > 0.01
                ? "De plată"
                : (vatRadar?.netVatPayableRon || 0) < -0.01
                  ? "De recuperat"
                  : "Sold TVA zero"}{" "}
              · Colectat: {formatMoneyRo(vatRadar?.collectedVatRon || 0, "RON")}
            </span>
            <span className="truncate">
              Deductibil:{" "}
              {formatMoneyRo(vatRadar?.totalDeductibleVatRon || 0, "RON")}
            </span>
          </div>
        </div>

        {/* KPI 3: Încasări așteptate (horizonDays zile) */}
        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Încasări așteptate ({horizonDays} zile)
          </span>
          <div className="text-[16px] sm:text-[18px] font-bold text-emerald-700 dark:text-emerald-400 tracking-[-0.02em] leading-tight truncate">
            {formatMoneyRo(dynamicCashKpis.inflowsRon, "RON")}
          </div>
          <div className="flex flex-col text-[11px] text-[#8e8e93] leading-snug">
            <span className="truncate">
              Facturi: {formatMoneyRo(dynamicCashKpis.invoicesRon, "RON")}
            </span>
            <span className="truncate">
              Abonamente: {formatMoneyRo(dynamicCashKpis.subsRon, "RON")}
            </span>
          </div>
        </div>

        {/* KPI 4: Cash liber estimat peste horizonDays zile */}
        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-between gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Cash liber estimat peste {horizonDays} zile
          </span>
          <div
            className={`text-[16px] sm:text-[18px] font-bold tracking-[-0.02em] leading-tight truncate ${
              dynamicCashKpis.projectedFreeRon >= 0
                ? "text-[#1d1d1f] dark:text-white"
                : "text-rose-600 dark:text-rose-400"
            }`}
          >
            {formatMoneyRo(dynamicCashKpis.projectedFreeRon, "RON")}
          </div>
          <div className="flex flex-col text-[11px] text-[#8e8e93] leading-snug">
            <span className="truncate">
              Ieșiri & TVA: {formatMoneyRo(dynamicCashKpis.outflowsRon, "RON")}
            </span>
            <span className="truncate">
              Minim fereastră:{" "}
              {formatMoneyRo(
                data?.cashFlow?.lowestBalanceInHorizonRon || 0,
                "RON"
              )}
            </span>
          </div>
        </div>
      </div>

      {/* 2-Column Analytical Section: Recharts Trajectory (8 cols) + VAT Balance Card (4 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3.5 min-w-0">
        {/* Left: Projected Cash Balance AreaChart */}
        <div
          className="lg:col-span-8 apple-surface p-4 flex flex-col justify-between gap-3 min-w-0 font-sans tabular-nums"
          aria-label={`Grafic traiectorie sold proiectat pe ${horizonDays} zile`}
        >
          <div className="flex items-start justify-between gap-2 flex-wrap">
            <div className="min-w-0">
              <h2 className="text-[15px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Traiectorie Cash-Flow proiectat ({horizonDays} zile)
              </h2>
              <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                Pornire azi:{" "}
                {formatMoneyRo(
                  data?.cashFlow?.startingAvailableRon || 0,
                  "RON"
                )}{" "}
                · Sold la {horizonDays} zile:{" "}
                <strong className="text-[#1d1d1f] dark:text-white">
                  {formatMoneyRo(
                    data?.cashFlow?.projectedFreeCashHorizonRon || 0,
                    "RON"
                  )}
                </strong>
              </p>
            </div>

            {vatDueMarkerPoint && (
              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-semibold bg-rose-500/12 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300">
                <CalendarClock className="w-3.5 h-3.5" />
                Scadență TVA: {formatDateRo(vatDueMarkerPoint.date)}
              </span>
            )}
          </div>

          {radarQuery.isLoading ? (
            <div className="h-[260px] flex items-center justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
            </div>
          ) : (
            <div className="h-[260px] w-full min-w-0">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart
                  data={timeline}
                  margin={{ top: 10, right: 12, left: 0, bottom: 0 }}
                >
                  <defs>
                    <linearGradient
                      id="cashFlowAreaGrad"
                      x1="0"
                      y1="0"
                      x2="0"
                      y2="1"
                    >
                      <stop
                        offset="5%"
                        stopColor="#0071e3"
                        stopOpacity={0.28}
                      />
                      <stop
                        offset="95%"
                        stopColor="#0071e3"
                        stopOpacity={0.02}
                      />
                    </linearGradient>
                  </defs>

                  <CartesianGrid
                    strokeDasharray="3 3"
                    vertical={false}
                    stroke="rgba(142, 142, 147, 0.18)"
                  />

                  <XAxis
                    dataKey="shortDate"
                    tick={{ fontSize: 11, fill: "#8e8e93" }}
                    tickLine={false}
                    axisLine={false}
                    minTickGap={22}
                  />

                  <YAxis
                    tickFormatter={formatCompactAxisRon}
                    tick={{ fontSize: 11, fill: "#8e8e93" }}
                    tickLine={false}
                    axisLine={false}
                    width={52}
                  />

                  <ReferenceLine
                    y={0}
                    stroke="#ff3b30"
                    strokeDasharray="4 4"
                    strokeOpacity={0.65}
                  />

                  {vatDueMarkerPoint && (
                    <ReferenceLine
                      x={vatDueMarkerPoint.shortDate}
                      stroke="#ff2d55"
                      strokeDasharray="3 3"
                      label={{
                        value: "TVA 25",
                        position: "insideTopRight",
                        fill: "#ff2d55",
                        fontSize: 11,
                        fontWeight: 600,
                      }}
                    />
                  )}

                  <Tooltip
                    content={({ active, payload }) => {
                      if (!active || !payload || !payload.length) return null;
                      const pt = payload[0]
                        .payload as CashFlowTimelinePoint;
                      return (
                        <div className="apple-surface px-3 py-2 shadow-md text-[12px] space-y-1 font-sans tabular-nums border border-black/[0.08] dark:border-white/[0.12]">
                          <div className="font-bold text-[#1d1d1f] dark:text-white">
                            {formatDateRo(pt.date)}
                            {pt.isVatDueDate ? " · Ziua 25 (TVA)" : ""}
                          </div>
                          <div className="text-[#1d1d1f] dark:text-[#e5e5ea]">
                            Sold proiectat:{" "}
                            <strong>
                              {formatMoneyRo(pt.projectedBalanceRon, "RON")}
                            </strong>
                          </div>
                          {pt.inflowsRon > 0 && (
                            <div className="text-emerald-700 dark:text-emerald-400">
                              Încasări zi: +
                              {formatMoneyRo(pt.inflowsRon, "RON")}
                            </div>
                          )}
                          {pt.outflowsRon > 0 && (
                            <div className="text-rose-600 dark:text-rose-400">
                              Ieșiri zi: -{formatMoneyRo(pt.outflowsRon, "RON")}
                            </div>
                          )}
                        </div>
                      );
                    }}
                  />

                  <Area
                    type="monotone"
                    dataKey="projectedBalanceRon"
                    stroke="#0071e3"
                    strokeWidth={2.25}
                    fill="url(#cashFlowAreaGrad)"
                    activeDot={{ r: 4 }}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Right: Balanță TVA Luna Selectată */}
        <div className="lg:col-span-4 apple-surface p-4 flex flex-col justify-between gap-3.5 min-w-0 font-sans tabular-nums">
          <div>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-[15px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Balanță TVA — {formatMonthRo(activeVatMonth)}
              </h2>
              <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-black/[0.06] dark:bg-white/[0.09] text-[#1d1d1f] dark:text-[#e5e5ea]">
                Scadență 25
              </span>
            </div>
            <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
              Termen declarare D300 & plată:{" "}
              <strong className="text-[#1d1d1f] dark:text-white">
                {formatDateRo(vatRadar?.vatDueDate)}
              </strong>
            </p>
          </div>

          <div className="space-y-3">
            {/* Row 1: Collected VAT */}
            <div className="space-y-1">
              <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
                <span className="font-medium text-[#1d1d1f] dark:text-[#e5e5ea] truncate">
                  TVA Colectat Facturi Emise
                </span>
                <span className="font-bold text-[#1d1d1f] dark:text-white shrink-0">
                  {formatMoneyRo(vatRadar?.collectedVatRon || 0, "RON")}
                </span>
              </div>
              <div className="h-1.5 rounded-full bg-black/[0.06] dark:bg-white/[0.08] overflow-hidden">
                <div
                  className="h-full rounded-full bg-rose-500 transition-all"
                  style={{
                    width: `${Math.min(100, Math.round((Math.abs(vatRadar?.collectedVatRon || 0) / maxVatBarRef) * 100))}%`,
                  }}
                />
              </div>
              <div className="text-[11px] text-[#8e8e93]">
                {(vatRadar?.emittedInvoicesCount || 0) +
                  (vatRadar?.reInvoicesCount || 0)}{" "}
                facturi · Bază netă{" "}
                {formatMoneyRo(vatRadar?.collectedBaseNetRon || 0, "RON")}
              </div>
            </div>

            {/* Row 2: Deductible SPV & External VAT */}
            <div className="space-y-1">
              <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
                <span className="font-medium text-[#1d1d1f] dark:text-[#e5e5ea] truncate">
                  TVA Deductibil SPV ANAF
                </span>
                <span className="font-bold text-emerald-700 dark:text-emerald-400 shrink-0">
                  {formatMoneyRo(vatRadar?.deductibleVatSpvRon || 0, "RON")}
                </span>
              </div>
              <div className="h-1.5 rounded-full bg-black/[0.06] dark:bg-white/[0.08] overflow-hidden">
                <div
                  className="h-full rounded-full bg-emerald-500 transition-all"
                  style={{
                    width: `${Math.min(100, Math.round((Math.abs(vatRadar?.deductibleVatSpvRon || 0) / maxVatBarRef) * 100))}%`,
                  }}
                />
              </div>
              <div className="text-[11px] text-[#8e8e93]">
                {vatRadar?.spvInvoicesCount || 0} facturi furnizori · Bază{" "}
                {formatMoneyRo(vatRadar?.deductibleBaseSpvRon || 0, "RON")}
              </div>
            </div>

            {/* Row 3: Deductible Receipts with CUI */}
            <div className="space-y-1">
              <div className="flex items-baseline justify-between gap-2 text-[12.5px]">
                <span className="font-medium text-[#1d1d1f] dark:text-[#e5e5ea] truncate">
                  TVA Deductibil Bonuri cu CUI
                </span>
                <span className="font-bold text-emerald-700 dark:text-emerald-400 shrink-0">
                  {formatMoneyRo(
                    vatRadar?.deductibleVatReceiptsRon || 0,
                    "RON"
                  )}
                </span>
              </div>
              <div className="h-1.5 rounded-full bg-black/[0.06] dark:bg-white/[0.08] overflow-hidden">
                <div
                  className="h-full rounded-full bg-[#0071e3] transition-all"
                  style={{
                    width: `${Math.min(100, Math.round((Math.abs(vatRadar?.deductibleVatReceiptsRon || 0) / maxVatBarRef) * 100))}%`,
                  }}
                />
              </div>
              <div className="text-[11px] text-[#8e8e93]">
                {vatRadar?.deductibleReceiptsCount || 0} bonuri fiscale cu CUI ·
                Total{" "}
                {formatMoneyRo(
                  vatRadar?.deductibleReceiptsGrossRon || 0,
                  "RON"
                )}
              </div>
            </div>
          </div>

          {/* Net VAT Summary Box */}
          <div
            className={`rounded-xl p-3 border ${
              (vatRadar?.netVatPayableRon || 0) > 0.01
                ? "bg-rose-500/[0.07] dark:bg-rose-500/[0.14] border-rose-500/20"
                : "bg-emerald-500/[0.08] dark:bg-emerald-500/[0.14] border-emerald-500/20"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                {(vatRadar?.netVatPayableRon || 0) > 0.01
                  ? "TVA estimat de plată"
                  : (vatRadar?.netVatPayableRon || 0) < -0.01
                    ? "TVA estimat de recuperat"
                    : "Sold TVA echilibrat"}
              </span>
              <span
                className={`text-[15px] font-bold ${
                  (vatRadar?.netVatPayableRon || 0) > 0.01
                    ? "text-rose-600 dark:text-rose-300"
                    : "text-emerald-700 dark:text-emerald-300"
                }`}
              >
                {formatMoneyRo(Math.abs(vatRadar?.netVatPayableRon || 0), "RON")}
              </span>
            </div>
            <div className="text-[11px] text-[#6e6e73] dark:text-[#d1d1d6] mt-0.5">
              Colectat − Total Deductibil (
              {formatMoneyRo(vatRadar?.totalDeductibleVatRon || 0, "RON")})
            </div>
          </div>
        </div>
      </div>

      {/* Filter Bar for Upcoming Cash-Flow Events */}
      <div className="apple-surface p-2.5 flex flex-col md:flex-row items-stretch md:items-center gap-2 min-w-0">
        <div className="relative flex-1 min-w-0 order-1 md:order-2">
          <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Caută partener, factură, abonament, sumă..."
            className="apple-input w-full min-w-0 h-9 pl-9 pr-3 text-[16px] md:text-[13px] touch-manipulation"
          />
        </div>

        <div className="hidden md:inline-flex items-center p-0.5 rounded-full bg-black/[0.05] dark:bg-white/[0.08] shrink-0 order-1">
          {(
            [
              { id: "all", label: "Toate fluxurile" },
              { id: "inflow_invoice", label: "Facturi de încasat" },
              { id: "inflow_subscription", label: "Abonamente" },
              { id: "outflow_supplier", label: "Furnizori" },
              { id: "outflow_vat", label: "TVA 25" },
            ] as const
          ).map((seg) => {
            const active = kindFilter === seg.id;
            return (
              <button
                key={seg.id}
                type="button"
                onClick={() => setKindFilter(seg.id)}
                style={
                  active
                    ? { backgroundColor: "var(--tenant-theme-color, #0071e3)" }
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
          value={kindFilter}
          onChange={(e) => setKindFilter(e.target.value as any)}
          aria-label="Filtrează după tip flux"
          className="md:hidden apple-input h-9 px-3 text-[16px] min-w-0 order-2 touch-manipulation"
        >
          <option value="all">Toate fluxurile</option>
          <option value="inflow_invoice">Facturi de încasat</option>
          <option value="inflow_subscription">Abonamente active</option>
          <option value="outflow_supplier">Plăți furnizori</option>
          <option value="outflow_vat">Plată TVA (25)</option>
        </select>
      </div>

      {/* Bottom: Standard Sortable Table of Upcoming Cash-Flow Events */}
      <div className="apple-surface overflow-hidden min-w-0">
        {radarQuery.isLoading ? (
          <div className="py-12 flex items-center justify-center">
            <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
          </div>
        ) : sortedData.length === 0 ? (
          <div className="py-12 px-4 text-center text-[13px] text-[#6e6e73] dark:text-[#98989d]">
            Niciun eveniment de Cash-Flow în următoarele {horizonDays} zile
            pentru filtrele selectate.
          </div>
        ) : (
          <>
            {/* Mobile Compact List (< 768px) */}
            <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07] font-sans tabular-nums">
              {paginatedEvents.map((ev) => {
                const meta = EVENT_KIND_META[ev.kind];
                return (
                  <div
                    key={ev.id}
                    onClick={() => navigate(ev.href)}
                    className="p-3.5 space-y-1.5 min-w-0 cursor-pointer active:bg-black/[0.02]"
                  >
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <div className="min-w-0">
                        <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                          {ev.partnerName}
                        </div>
                        <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] break-words">
                          {ev.title}
                        </div>
                      </div>

                      <div className="text-right shrink-0">
                        <div
                          className={`text-[13.5px] font-bold ${
                            meta.isInflow
                              ? "text-emerald-700 dark:text-emerald-400"
                              : "text-rose-600 dark:text-rose-400"
                          }`}
                        >
                          {formatSignedRon(ev.signedImpactRon)}
                        </div>
                        <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                          Sold:{" "}
                          {formatMoneyRo(ev.projectedBalanceAfterRon, "RON")}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[11.5px] font-medium text-[#1d1d1f] dark:text-[#d1d1d6]">
                          {formatDateRo(ev.date)}
                        </span>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10.5px] font-semibold ${meta.badgeClass}`}
                        >
                          {meta.label}
                        </span>
                        {ev.isOverdue && (
                          <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-amber-500/15 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300">
                            Scadent
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          navigate(ev.href);
                        }}
                        title="Deschide documentul sursă"
                        aria-label="Deschide documentul sursă"
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation shrink-0"
                      >
                        <ArrowUpRight className="w-3.5 h-3.5" />
                      </button>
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
                      onClick={() => handleSort("date")}
                      className="px-3.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Dată / Scadență {getSortIcon("date")}
                    </th>
                    <th
                      onClick={() => handleSort("kind")}
                      className="px-3 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Tip flux {getSortIcon("kind")}
                    </th>
                    <th
                      onClick={() => handleSort("partnerName")}
                      className="px-3.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none"
                    >
                      Partener / Explicație {getSortIcon("partnerName")}
                    </th>
                    <th
                      onClick={() => handleSort("amountOriginal")}
                      className="px-3.5 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Sumă originală {getSortIcon("amountOriginal")}
                    </th>
                    <th
                      onClick={() => handleSort("signedImpactRon")}
                      className="px-3.5 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Impact Cash-Flow (RON) {getSortIcon("signedImpactRon")}
                    </th>
                    <th
                      onClick={() => handleSort("projectedBalanceAfterRon")}
                      className="px-3.5 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Sold proiectat după operațiune{" "}
                      {getSortIcon("projectedBalanceAfterRon")}
                    </th>
                    <th className="px-4 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                      Acțiuni
                    </th>
                  </tr>
                </thead>

                <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06] font-sans tabular-nums">
                  {paginatedEvents.map((ev) => {
                    const meta = EVENT_KIND_META[ev.kind];
                    return (
                      <tr
                        key={ev.id}
                        onClick={() => navigate(ev.href)}
                        className="hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors cursor-pointer"
                      >
                        <td className="px-3.5 py-3 whitespace-nowrap">
                          <div className="text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {formatDateRo(ev.date)}
                          </div>
                          {ev.isOverdue && (
                            <span className="inline-block mt-0.5 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                              Scadent
                            </span>
                          )}
                        </td>

                        <td className="px-3 py-3 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${meta.badgeClass}`}
                          >
                            {ev.kind === "inflow_invoice" ? (
                              <TrendingUp className="w-3 h-3" />
                            ) : ev.kind === "inflow_subscription" ? (
                              <Repeat className="w-3 h-3" />
                            ) : ev.kind === "outflow_vat" ? (
                              <Landmark className="w-3 h-3" />
                            ) : (
                              <ArrowDownRight className="w-3 h-3" />
                            )}
                            {meta.label}
                          </span>
                        </td>

                        <td className="px-3.5 py-3 max-w-[340px]">
                          <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                            {ev.partnerName}
                          </div>
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] break-words">
                            {ev.title}
                          </div>
                        </td>

                        <td className="px-3.5 py-3 text-right whitespace-nowrap text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {formatMoneyRo(ev.amountOriginal, ev.currency)}
                        </td>

                        <td
                          className={`px-3.5 py-3 text-right whitespace-nowrap text-[13.5px] font-bold ${
                            meta.isInflow
                              ? "text-emerald-700 dark:text-emerald-400"
                              : "text-rose-600 dark:text-rose-400"
                          }`}
                        >
                          {formatSignedRon(ev.signedImpactRon)}
                        </td>

                        <td
                          className={`px-3.5 py-3 text-right whitespace-nowrap text-[13.5px] font-bold ${
                            ev.projectedBalanceAfterRon >= 0
                              ? "text-[#1d1d1f] dark:text-white"
                              : "text-rose-600 dark:text-rose-400"
                          }`}
                        >
                          {formatMoneyRo(ev.projectedBalanceAfterRon, "RON")}
                        </td>

                        <td
                          className="px-4 py-3 text-right whitespace-nowrap"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => navigate(ev.href)}
                            title="Deschide documentul sursă"
                            aria-label="Deschide documentul sursă"
                            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                          >
                            <ArrowUpRight className="w-3.5 h-3.5" />
                          </button>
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
                {sortedData.length === 1 ? "eveniment" : "evenimente"}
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
