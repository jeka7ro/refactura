import { useState, useMemo, useCallback } from "react";
import {
  Search,
  Eye,
  Download,
  Trash2,
  Pencil,
  Loader2,
  X,
  Plus,
  ChevronDown,
} from "lucide-react";
import { useLocation } from "wouter";
import { toast } from "sonner";
import JSZip from "jszip";
import { trpc } from "@/lib/trpc";
import { normalizeText } from "@/lib/utils";
import DocumentModalPreview from "@/components/DocumentModalPreview";
import ExternalInvoiceImportModal from "@/components/ExternalInvoiceImportModal";
import BankAutoPaidBadge, { type BankPaymentMeta } from "@/components/BankAutoPaidBadge";
import { formatStatementMonthLabel } from "@/lib/statementMonthGroups";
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

export function isExternalArchiveInvoice(inv: any): boolean {
  const spvIdx =
    String(inv?.spvIndex || "").trim() ||
    (inv?.fileName ? String(inv.fileName).match(/SPV_(\d+)/i)?.[1] : null) ||
    (inv?.notes
      ? String(inv.notes).match(/index\s*(?:incarcare|spv)?[:\s]+(\d+)/i)?.[1]
      : null) ||
    "";
  if (inv?.source === "spv_anaf" || Boolean(spvIdx)) return false;
  return true;
}

function normalizeIsoDate(raw?: string | Date | null): string {
  if (!raw) return "";
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    return raw.toISOString().slice(0, 10);
  }
  const s = String(raw).trim();
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  const roMatch = s.match(/^(\d{2})[./-](\d{2})[./-](\d{4})/);
  if (roMatch) return `${roMatch[3]}-${roMatch[2]}-${roMatch[1]}`;
  const d = new Date(s);
  if (!isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return "";
}

function formatDateRo(raw?: string | Date | null): string {
  const iso = normalizeIsoDate(raw);
  if (!iso) return raw ? String(raw) : "—";
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

function formatMoney(val: number | null | undefined, currency = "RON"): string {
  if (val === null || val === undefined || isNaN(Number(val))) return "—";
  return `${Number(val).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function resolveBnrRateForDate(
  currency: string,
  isoDate: string,
  bnrData: any
): number {
  const cur = String(currency || "RON").trim().toUpperCase();
  if (!cur || cur === "RON" || cur === "LEI") return 1;

  const history: Array<{ date: string; rates?: Record<string, number> }> =
    Array.isArray(bnrData?.history) ? bnrData.history : [];

  if (isoDate && history.length > 0) {
    const exact = history.find((h) => h.date === isoDate && h.rates?.[cur]);
    if (exact?.rates?.[cur]) return exact.rates[cur];
    const prior = [...history]
      .filter((h) => h.date <= isoDate && h.rates?.[cur])
      .sort((a, b) => b.date.localeCompare(a.date));
    if (prior.length > 0 && prior[0].rates?.[cur]) return prior[0].rates[cur];
  }

  const liveRate = bnrData?.rates?.[cur];
  if (liveRate && liveRate > 0) return liveRate;

  const fallbacks: Record<string, number> = {
    EUR: 4.977,
    USD: 4.58,
    GBP: 5.85,
    CHF: 5.32,
  };
  return fallbacks[cur] || 1;
}

interface EnrichedExternalInvoice {
  id: number;
  invoiceNumber: string;
  supplierName: string;
  supplierCUI: string;
  issueDateIso: string;
  dueDateIso: string;
  monthKey: string;
  direction: "in" | "out";
  currency: string;
  total: number;
  totalVAT: number;
  fxRate: number;
  totalRon: number;
  fileName: string;
  fileType: string;
  notes: string;
  itemsText: string;
  status: string;
  bankPayment: BankPaymentMeta | null;
}

interface ExternalMonthGroup {
  monthKey: string;
  monthLabel: string;
  items: EnrichedExternalInvoice[];
  byCurrency: Array<{ currency: string; total: number }>;
  totalRon: number;
}

export default function ExternalInvoices() {
  const [, navigate] = useLocation();
  const [search, setSearch] = useState("");
  const [monthFilter, setMonthFilter] = useState("all");
  const [currencyFilter, setCurrencyFilter] = useState("all");

  const [showImportModal, setShowImportModal] = useState(false);
  const [droppedFiles, setDroppedFiles] = useState<File[] | undefined>(undefined);

  const [editingInv, setEditingInv] = useState<any | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<EnrichedExternalInvoice | null>(null);
  const [collapsedMonths, setCollapsedMonths] = useState<Record<string, boolean>>({});
  const [downloadingMonthZip, setDownloadingMonthZip] = useState<string | null>(null);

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
  const { data: archiveData, isLoading, refetch } = trpc.invoiceArchive.list.useQuery({
    limit: 5000,
    offset: 0,
  });
  const { data: bnrData } = trpc.system.getBnrRates.useQuery(undefined, {
    staleTime: 60 * 60 * 1000,
  });

  const updateMutation = trpc.invoiceArchive.update.useMutation({
    onSuccess: () => {
      toast.success("Factura a fost actualizată.");
      setEditingInv(null);
      refetch();
      utils.invoiceArchive.stats.invalidate();
      utils.accountantPortal.getData.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const deleteMutation = trpc.invoiceArchive.delete.useMutation({
    onSuccess: () => {
      toast.success("Factura a fost ștearsă.");
      setDeleteTarget(null);
      refetch();
      utils.invoiceArchive.stats.invalidate();
      utils.accountantPortal.getData.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const allExternalItems = useMemo<EnrichedExternalInvoice[]>(() => {
    const rawItems = archiveData?.items || [];
    return rawItems
      .filter(isExternalArchiveInvoice)
      .map((inv: any) => {
        const issueDateIso =
          normalizeIsoDate(inv.issueDate) || normalizeIsoDate(inv.createdAt);
        const dueDateIso = normalizeIsoDate(inv.dueDate) || issueDateIso;
        const monthKey =
          issueDateIso && /^\d{4}-\d{2}/.test(issueDateIso)
            ? issueDateIso.slice(0, 7)
            : "0000-00";
        const currency = String(inv.currency || "EUR").trim().toUpperCase();
        const total = parseFloat(String(inv.total || "0")) || 0;
        const totalVAT = parseFloat(String(inv.totalVAT || "0")) || 0;
        const fxRate = resolveBnrRateForDate(currency, issueDateIso, bnrData);
        const totalRon = Math.round(total * fxRate * 100) / 100;

        return {
          id: inv.id,
          invoiceNumber: inv.invoiceNumber || `#${inv.id}`,
          supplierName: inv.supplierName || "—",
          supplierCUI: inv.supplierCUI || "",
          issueDateIso,
          dueDateIso,
          monthKey,
          direction: inv.direction === "out" ? "out" : "in",
          currency,
          total,
          totalVAT,
          fxRate,
          totalRon,
          fileName: inv.fileName || `Factura_${inv.id}.pdf`,
          fileType: inv.fileType || "pdf",
          notes: inv.notes || "",
          itemsText: inv.itemsText || "",
          status: inv.status || "pending",
          bankPayment: inv.bankPayment || null,
        };
      });
  }, [archiveData?.items, bnrData]);

  const availableMonths = useMemo(() => {
    const s = new Set<string>();
    allExternalItems.forEach((i) => {
      if (i.monthKey && i.monthKey !== "0000-00") s.add(i.monthKey);
    });
    return Array.from(s).sort((a, b) => b.localeCompare(a));
  }, [allExternalItems]);

  const counts = useMemo(() => {
    let totalEur = 0;
    let totalUsd = 0;
    let totalRonAll = 0;
    const suppliers = new Set<string>();

    for (const item of allExternalItems) {
      const supKey = (item.supplierCUI || item.supplierName).trim().toLowerCase();
      if (supKey && supKey !== "—") suppliers.add(supKey);
      if (item.currency === "EUR") totalEur += item.total;
      if (item.currency === "USD") totalUsd += item.total;
      totalRonAll += item.totalRon;
    }

    return {
      total: allExternalItems.length,
      suppliersCount: suppliers.size,
      totalEur: Math.round(totalEur * 100) / 100,
      totalUsd: Math.round(totalUsd * 100) / 100,
      totalRonAll: Math.round(totalRonAll * 100) / 100,
    };
  }, [allExternalItems]);

  const filteredItems = useMemo(() => {
    const q = normalizeText(search.trim());
    return allExternalItems.filter((item) => {
      if (monthFilter !== "all" && item.monthKey !== monthFilter) return false;
      if (currencyFilter !== "all" && item.currency !== currencyFilter) return false;
      if (q) {
        const hay = normalizeText(
          `${item.supplierName} ${item.supplierCUI} ${item.invoiceNumber} ${item.fileName} ${item.notes} ${item.itemsText}`
        );
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allExternalItems, monthFilter, currencyFilter, search]);

  const monthGroups = useMemo<ExternalMonthGroup[]>(() => {
    const byMonth = new Map<string, EnrichedExternalInvoice[]>();
    for (const item of filteredItems) {
      const list = byMonth.get(item.monthKey);
      if (list) list.push(item);
      else byMonth.set(item.monthKey, [item]);
    }

    const sortedKeys = Array.from(byMonth.keys()).sort((a, b) =>
      b.localeCompare(a)
    );

    return sortedKeys.map((monthKey) => {
      const rawList = byMonth.get(monthKey) || [];
      const items = [...rawList].sort((a, b) => {
        if (a.issueDateIso !== b.issueDateIso) {
          return b.issueDateIso.localeCompare(a.issueDateIso);
        }
        return b.id - a.id;
      });

      const curMap = new Map<string, number>();
      let totalRon = 0;
      for (const it of items) {
        curMap.set(it.currency, (curMap.get(it.currency) || 0) + it.total);
        totalRon += it.totalRon;
      }

      return {
        monthKey,
        monthLabel:
          monthKey === "0000-00"
            ? "Fără dată"
            : formatStatementMonthLabel(monthKey),
        items,
        byCurrency: Array.from(curMap.entries()).map(([currency, total]) => ({
          currency,
          total: Math.round(total * 100) / 100,
        })),
        totalRon: Math.round(totalRon * 100) / 100,
      };
    });
  }, [filteredItems]);

  const hasActiveFilters =
    monthFilter !== "all" ||
    currencyFilter !== "all" ||
    search.trim().length > 0;

  const toggleMonthCollapse = useCallback((monthKey: string) => {
    setCollapsedMonths((prev) => ({
      ...prev,
      [monthKey]: !prev[monthKey],
    }));
  }, []);

  const openImportModal = (files?: File[]) => {
    setDroppedFiles(files && files.length > 0 ? files : undefined);
    setShowImportModal(true);
  };

  const handlePageDrop = (e: React.DragEvent) => {
    e.preventDefault();
    if (showImportModal) return;
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length > 0) openImportModal(files);
  };

  const downloadMonthZip = useCallback(
    async (monthKey: string, items: EnrichedExternalInvoice[]) => {
      if (!items.length) return;
      setDownloadingMonthZip(monthKey);
      try {
        const zip = new JSZip();
        const usedNames = new Set<string>();
        const authToken = localStorage.getItem("authToken");

        for (const item of items) {
          const res = await fetch(`/api/pdf/archive/${item.id}?download=1`, {
            credentials: "include",
            headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
          });
          if (!res.ok) continue;
          const blob = await res.blob();
          const safeSupplier = item.supplierName
            .replace(/[^a-zA-Z0-9._-]+/g, "_")
            .slice(0, 32);
          const ext = (item.fileType || "pdf").toLowerCase() === "xml" ? "xml" : "pdf";
          let baseName =
            item.fileName && item.fileName.includes(".")
              ? item.fileName.replace(/[\\/]+/g, "_")
              : `${item.issueDateIso || monthKey}_${safeSupplier}_${item.invoiceNumber}.${ext}`;

          if (usedNames.has(baseName)) {
            const dotIdx = baseName.lastIndexOf(".");
            baseName =
              dotIdx > 0
                ? `${baseName.slice(0, dotIdx)}_${item.id}${baseName.slice(dotIdx)}`
                : `${baseName}_${item.id}`;
          }
          usedNames.add(baseName);
          zip.file(baseName, blob);
        }

        const content = await zip.generateAsync({ type: "blob" });
        const url = URL.createObjectURL(content);
        const a = document.createElement("a");
        a.href = url;
        a.download = `Facturi_Externe_${monthKey}.zip`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (err: any) {
        toast.error(err?.message || "Eroare la descărcarea arhivei ZIP.");
      } finally {
        setDownloadingMonthZip(null);
      }
    },
    []
  );

  const handleSaveEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingInv) return;
    const cleanTotal = parseFloat(
      String(editingInv.total || "0").replace(",", ".")
    );
    const cleanVat = parseFloat(
      String(editingInv.totalVAT || "0").replace(",", ".")
    );
    if (isNaN(cleanTotal) || cleanTotal <= 0) {
      toast.error("Completează o valoare validă.");
      return;
    }

    updateMutation.mutate({
      id: editingInv.id,
      supplierName: String(editingInv.supplierName || "").trim() || "Furnizor",
      supplierCUI: String(editingInv.supplierCUI || "").trim(),
      invoiceNumber: String(editingInv.invoiceNumber || "").trim(),
      issueDate: editingInv.issueDateIso || undefined,
      dueDate: editingInv.dueDateIso || editingInv.issueDateIso || undefined,
      currency: String(editingInv.currency || "EUR").toUpperCase(),
      total: cleanTotal.toFixed(2),
      totalVAT: (isNaN(cleanVat) ? 0 : cleanVat).toFixed(2),
      direction: editingInv.direction === "out" ? "out" : "in",
      notes: String(editingInv.notes || "").trim(),
    });
  };

  return (
    <div
      onDragOver={(e) => e.preventDefault()}
      onDrop={handlePageDrop}
      className="p-3 sm:p-5 max-w-full space-y-4 min-w-0"
    >
      {/* Header — Clean, identical to Facturi Emise */}
      <div className="flex items-center justify-between gap-4 flex-wrap px-0.5">
        <div>
          <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
            Facturi Externe
          </h1>
          <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5 tabular-nums">
            <strong className="text-[#1d1d1f] dark:text-white font-semibold">
              {counts.total}
            </strong>{" "}
            documente
            {filteredItems.length !== counts.total && (
              <span className="ml-1.5 text-[#1d1d1f] dark:text-white font-medium">
                ({filteredItems.length} afișate)
              </span>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => openImportModal()}
            className="apple-btn-prominent flex items-center justify-center gap-1.5 h-9 px-4 rounded-full text-white text-[13px] font-semibold transition-all shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Factură Externă</span>
          </button>
        </div>
      </div>

      {/* Compact KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 tabular-nums">
        <div className="apple-surface px-3.5 py-2 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Total facturi
          </span>
          <span className="text-[17px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
            {counts.total}
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Furnizori
          </span>
          <span className="text-[17px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
            {counts.suppliersCount}
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Total EUR
          </span>
          <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
            {formatMoney(counts.totalEur, "EUR")}
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Total USD
          </span>
          <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
            {formatMoney(counts.totalUsd, "USD")}
          </span>
        </div>
      </div>

      {/* Single-Row Unified Toolbar */}
      <div className="apple-surface px-3 py-2.5">
        <div className="flex flex-wrap xl:flex-nowrap items-center gap-2 w-full min-w-0">
          <div className="apple-segmented max-w-full overflow-x-auto no-scrollbar shrink-0">
            {[
              { id: "all", label: "Toate" },
              { id: "EUR", label: "EUR" },
              { id: "USD", label: "USD" },
              { id: "RON", label: "RON" },
            ].map((c) => (
              <button
                key={c.id}
                type="button"
                data-active={currencyFilter === c.id}
                onClick={() => setCurrencyFilter(c.id)}
                className="apple-segmented-item px-3 shrink-0"
              >
                {c.label}
              </button>
            ))}
          </div>

          <div className="xl:ml-auto flex flex-wrap sm:flex-nowrap items-center gap-2 w-full xl:w-auto xl:flex-1 justify-end min-w-0">
            <Select value={monthFilter} onValueChange={setMonthFilter}>
              <SelectTrigger
                data-filtered={monthFilter !== "all"}
                className="apple-pill-control h-[34px] w-auto min-w-[150px] px-3 shrink-0"
              >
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

            <div className="relative flex-1 min-w-[140px] max-w-full sm:max-w-[260px]">
              <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută furnizor, factură..."
                style={{ paddingLeft: 34, paddingRight: search ? 32 : 14 }}
                className="apple-pill-control rounded-full w-full h-[34px] outline-none text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93]"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  aria-label="Șterge căutarea"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full flex items-center justify-center hover:bg-black/[0.07] dark:hover:bg-white/[0.12] cursor-pointer"
                >
                  <X className="w-3 h-3 text-[#6e6e73] dark:text-[#98989d]" />
                </button>
              )}
            </div>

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
                className="apple-pill-control w-[34px] h-[34px] shrink-0 flex items-center justify-center text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Table / Month Groups */}
      {isLoading ? (
        <div className="apple-surface py-14 flex items-center justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="apple-surface overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                  <th className="text-center w-12 px-3 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Nr.
                  </th>
                  <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Factură
                  </th>
                  <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Furnizor
                  </th>
                  <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Dată
                  </th>
                  <th className="text-right px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Valoare
                  </th>
                  <th className="text-right px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Acțiuni
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td
                    colSpan={6}
                    className="text-center py-12 text-[#6e6e73] dark:text-[#98989d] text-[13px]"
                  >
                    {counts.total === 0
                      ? "Nicio factură externă încă. Apasă pe «Factură Externă»."
                      : "Niciun rezultat pentru filtrele selectate."}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="space-y-3.5 min-w-0">
          {monthGroups.map((group) => {
            const isCollapsed = Boolean(collapsedMonths[group.monthKey]);
            return (
              <div key={group.monthKey} className="apple-surface overflow-hidden min-w-0">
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
                  className="px-4 py-3 bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07] flex items-center justify-between gap-3 flex-wrap cursor-pointer hover:bg-[#f2f4f7]/80 dark:hover:bg-white/[0.04] transition-colors select-none"
                >
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[14.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.015em]">
                      {group.monthLabel}
                    </span>
                    <span className="px-2 py-0.5 rounded-full text-[11.5px] font-medium bg-black/[0.05] dark:bg-white/[0.09] text-[#3a3a3c] dark:text-[#ebebf5] tabular-nums">
                      {group.items.length}
                    </span>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap ml-auto tabular-nums">
                    {group.byCurrency.map((c) => (
                      <span
                        key={c.currency}
                        className="px-2.5 py-0.5 rounded-full bg-white dark:bg-[#2c2c2e] border border-black/[0.06] dark:border-white/[0.09] text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]"
                      >
                        {formatMoney(c.total, c.currency)}
                      </span>
                    ))}

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        downloadMonthZip(group.monthKey, group.items);
                      }}
                      disabled={downloadingMonthZip === group.monthKey}
                      className="apple-btn-glass h-7 px-2.5 rounded-full inline-flex items-center gap-1 text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50"
                    >
                      {downloadingMonthZip === group.monthKey ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Download className="w-3 h-3" />
                      )}
                      <span>ZIP</span>
                    </button>

                    <ChevronDown
                      className={`w-4 h-4 text-[#6e6e73] dark:text-[#98989d] transition-transform duration-200 ${
                        isCollapsed ? "-rotate-90" : "rotate-0"
                      }`}
                    />
                  </div>
                </div>

                {!isCollapsed && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="bg-[#fafafa]/60 dark:bg-white/[0.015] border-b border-black/[0.05] dark:border-white/[0.07]">
                          <th className="text-center w-12 px-3 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Nr.
                          </th>
                          <th className="text-left px-4 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                            Factură
                          </th>
                          <th className="text-left px-4 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Furnizor
                          </th>
                          <th className="text-left px-4 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                            Dată
                          </th>
                          <th className="text-right px-4 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                            Valoare
                          </th>
                          <th className="text-right px-4 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                            Acțiuni
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                        {group.items.map((inv, idx) => {
                          const pdfEndpoint = `/api/pdf/archive/${inv.id}`;
                          return (
                            <tr
                              key={inv.id}
                              onClick={() => navigate(`/facturi-primite/${inv.id}`)}
                              className="hover:bg-[#f5f5f7]/80 dark:hover:bg-white/[0.035] transition-colors cursor-pointer"
                            >
                              <td className="px-3 py-3 text-center text-[12px] text-[#8e8e93] tabular-nums">
                                {idx + 1}
                              </td>
                              <td className="px-4 py-3 whitespace-nowrap tabular-nums">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-white">
                                    {inv.invoiceNumber}
                                  </span>
                                  {inv.status === "processed" &&
                                    (inv.bankPayment ? (
                                      <BankAutoPaidBadge
                                        bankPayment={inv.bankPayment}
                                        prefixLabel={
                                          inv.direction === "out" ? "Încasată" : "Achitată"
                                        }
                                      />
                                    ) : (
                                      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10.5px] font-medium leading-none bg-black/[0.045] text-[#3a3a3c] border border-black/[0.09] dark:bg-white/[0.08] dark:text-[#d1d1d6] dark:border-white/[0.13]">
                                        {inv.direction === "out" ? "Încasată" : "Achitată"}
                                      </span>
                                    ))}
                                </div>
                                <div
                                  className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] max-w-[180px] truncate mt-0.5"
                                  title={inv.fileName}
                                >
                                  {inv.fileName}
                                </div>
                              </td>

                              <td className="px-4 py-3 max-w-[260px]">
                                <div className="text-[13.5px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                  {inv.supplierName}
                                </div>
                                <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] tabular-nums truncate">
                                  {inv.supplierCUI || "—"}
                                </div>
                              </td>

                              <td className="px-4 py-3 whitespace-nowrap tabular-nums text-[13px] text-[#1d1d1f] dark:text-[#ebebf5]">
                                {formatDateRo(inv.issueDateIso)}
                              </td>

                              <td className="px-4 py-3 text-right whitespace-nowrap tabular-nums">
                                <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-white">
                                  {formatMoney(inv.total, inv.currency)}
                                </div>
                              </td>

                              <td
                                className="px-4 py-3 text-right whitespace-nowrap"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div className="inline-flex items-center justify-end gap-1">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPreviewDoc({
                                        isOpen: true,
                                        title: `${inv.supplierName} — ${inv.invoiceNumber}`,
                                        pdfUrl: pdfEndpoint,
                                        filename: inv.fileName,
                                      })
                                    }
                                    title="Vizualizează"
                                    aria-label="Vizualizează"
                                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] hover:bg-black/[0.06] dark:hover:bg-white/[0.10] transition-colors cursor-pointer"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
                                  </button>

                                  <a
                                    href={`${pdfEndpoint}?download=1`}
                                    target="_blank"
                                    rel="noreferrer"
                                    title="Descarcă"
                                    aria-label="Descarcă"
                                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] hover:bg-black/[0.06] dark:hover:bg-white/[0.10] transition-colors"
                                  >
                                    <Download className="w-3.5 h-3.5" />
                                  </a>

                                  <button
                                    type="button"
                                    onClick={() =>
                                      setEditingInv({
                                        id: inv.id,
                                        supplierName: inv.supplierName,
                                        supplierCUI: inv.supplierCUI,
                                        invoiceNumber: inv.invoiceNumber,
                                        issueDateIso: inv.issueDateIso,
                                        dueDateIso: inv.dueDateIso,
                                        currency: inv.currency,
                                        total: inv.total.toFixed(2),
                                        totalVAT: inv.totalVAT.toFixed(2),
                                        direction: inv.direction,
                                        notes: inv.notes,
                                      })
                                    }
                                    title="Editează"
                                    aria-label="Editează"
                                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] hover:bg-black/[0.06] dark:hover:bg-white/[0.10] transition-colors cursor-pointer"
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() => setDeleteTarget(inv)}
                                    title="Șterge"
                                    aria-label="Șterge"
                                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#ff3b30] dark:text-[#ff453a] hover:bg-red-500/10 transition-colors cursor-pointer"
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
                )}
              </div>
            );
          })}
        </div>
      )}

      <ExternalInvoiceImportModal
        open={showImportModal}
        initialFiles={droppedFiles}
        onClose={() => {
          setShowImportModal(false);
          setDroppedFiles(undefined);
        }}
        onSuccess={() => refetch()}
      />

      <DocumentModalPreview
        isOpen={previewDoc.isOpen}
        onClose={() => setPreviewDoc((prev) => ({ ...prev, isOpen: false }))}
        title={previewDoc.title}
        pdfUrl={previewDoc.pdfUrl}
        filename={previewDoc.filename}
      />

      {editingInv && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/70 backdrop-blur-sm p-3 sm:p-5 overscroll-contain"
          onClick={(e) => {
            if (e.target === e.currentTarget && !updateMutation.isPending) {
              setEditingInv(null);
            }
          }}
        >
          <form
            onSubmit={handleSaveEdit}
            className="w-full max-w-lg bg-white dark:bg-[#1c1c1e] rounded-[22px] border border-black/[0.08] dark:border-white/[0.10] shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between">
              <h2 className="text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Editează Factura
              </h2>
              <button
                type="button"
                onClick={() => setEditingInv(null)}
                className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#6e6e73] hover:bg-black/[0.05] dark:hover:bg-white/[0.08] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-3.5 max-h-[75vh] overflow-y-auto">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Furnizor
                  </label>
                  <input
                    value={editingInv.supplierName}
                    onChange={(e) =>
                      setEditingInv({ ...editingInv, supplierName: e.target.value })
                    }
                    required
                    className="w-full h-9 px-3 rounded-xl border border-black/[0.10] dark:border-white/[0.12] bg-[#f5f5f7]/60 dark:bg-[#2c2c2e] text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-white outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    CUI / VAT
                  </label>
                  <input
                    value={editingInv.supplierCUI}
                    onChange={(e) =>
                      setEditingInv({ ...editingInv, supplierCUI: e.target.value })
                    }
                    className="w-full h-9 px-3 rounded-xl border border-black/[0.10] dark:border-white/[0.12] bg-[#f5f5f7]/60 dark:bg-[#2c2c2e] text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-white outline-none tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Nr. Factură
                  </label>
                  <input
                    value={editingInv.invoiceNumber}
                    onChange={(e) =>
                      setEditingInv({ ...editingInv, invoiceNumber: e.target.value })
                    }
                    className="w-full h-9 px-3 rounded-xl border border-black/[0.10] dark:border-white/[0.12] bg-[#f5f5f7]/60 dark:bg-[#2c2c2e] text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-white outline-none tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Data Emiterii
                  </label>
                  <input
                    type="date"
                    value={editingInv.issueDateIso}
                    onChange={(e) =>
                      setEditingInv({ ...editingInv, issueDateIso: e.target.value })
                    }
                    className="w-full h-9 px-3 rounded-xl border border-black/[0.10] dark:border-white/[0.12] bg-[#f5f5f7]/60 dark:bg-[#2c2c2e] text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-white outline-none tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Valută
                  </label>
                  <select
                    value={editingInv.currency}
                    onChange={(e) =>
                      setEditingInv({ ...editingInv, currency: e.target.value })
                    }
                    className="w-full h-9 px-3 rounded-xl border border-black/[0.10] dark:border-white/[0.12] bg-[#f5f5f7]/60 dark:bg-[#2c2c2e] text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-white outline-none"
                  >
                    {["EUR", "USD", "GBP", "CHF", "RON"].map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Total
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={editingInv.total}
                    onChange={(e) =>
                      setEditingInv({ ...editingInv, total: e.target.value })
                    }
                    required
                    className="w-full h-9 px-3 rounded-xl border border-black/[0.10] dark:border-white/[0.12] bg-[#f5f5f7]/60 dark:bg-[#2c2c2e] text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-white outline-none tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    TVA
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    value={editingInv.totalVAT}
                    onChange={(e) =>
                      setEditingInv({ ...editingInv, totalVAT: e.target.value })
                    }
                    className="w-full h-9 px-3 rounded-xl border border-black/[0.10] dark:border-white/[0.12] bg-[#f5f5f7]/60 dark:bg-[#2c2c2e] text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-white outline-none tabular-nums"
                  />
                </div>
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-black/[0.06] dark:border-white/[0.08] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingInv(null)}
                disabled={updateMutation.isPending}
                className="apple-btn-glass h-9 px-4 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
              >
                Anulează
              </button>
              <button
                type="submit"
                disabled={updateMutation.isPending}
                className="apple-btn-prominent h-9 px-5 rounded-full text-[12.5px] font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
              >
                {updateMutation.isPending && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>Salvează</span>
              </button>
            </div>
          </form>
        </div>
      )}

      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleteMutation.isPending) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent className="rounded-[22px]">
          <AlertDialogHeader>
            <AlertDialogTitle>Ștergi factura?</AlertDialogTitle>
            <AlertDialogDescription>
              Factura{" "}
              <strong>
                {deleteTarget?.invoiceNumber} ({deleteTarget?.supplierName})
              </strong>{" "}
              va fi ștearsă definitiv.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={deleteMutation.isPending}
              className="rounded-full"
            >
              Anulează
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteMutation.isPending}
              onClick={(e) => {
                e.preventDefault();
                if (deleteTarget) deleteMutation.mutate({ id: deleteTarget.id });
              }}
              className="bg-red-600 hover:bg-red-700 text-white rounded-full"
            >
              {deleteMutation.isPending ? "Se șterge..." : "Șterge"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
