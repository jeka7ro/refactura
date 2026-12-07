import { useState, useMemo, useCallback } from "react";
import {
  Globe,
  Upload,
  Search,
  Eye,
  Download,
  Trash2,
  Pencil,
  Loader2,
  FileText,
  FileCode2,
  Calendar,
  Coins,
  ShieldCheck,
  X,
  Plus,
  ExternalLink,
  ChevronDown,
  Package,
  Building2,
  ArrowDownLeft,
  ArrowUpRight,
} from "lucide-react";
import { Link, useLocation } from "wouter";
import { toast } from "sonner";
import JSZip from "jszip";
import { trpc } from "@/lib/trpc";
import { normalizeText } from "@/lib/utils";
import DocumentModalPreview from "@/components/DocumentModalPreview";
import ExternalInvoiceImportModal from "@/components/ExternalInvoiceImportModal";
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

function formatFileSize(bytes?: number | null): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function resolveBnrRateForDate(
  currency: string,
  isoDate: string,
  bnrData: any
): { rate: number; rateDate: string } {
  const cur = String(currency || "RON").trim().toUpperCase();
  if (!cur || cur === "RON" || cur === "LEI") {
    return { rate: 1, rateDate: isoDate || "" };
  }

  const history: Array<{ date: string; rates?: Record<string, number> }> =
    Array.isArray(bnrData?.history) ? bnrData.history : [];

  if (isoDate && history.length > 0) {
    const exact = history.find((h) => h.date === isoDate && h.rates?.[cur]);
    if (exact && exact.rates?.[cur]) {
      return { rate: exact.rates[cur], rateDate: exact.date };
    }
    const prior = [...history]
      .filter((h) => h.date <= isoDate && h.rates?.[cur])
      .sort((a, b) => b.date.localeCompare(a.date));
    if (prior.length > 0 && prior[0].rates?.[cur]) {
      return { rate: prior[0].rates[cur], rateDate: prior[0].date };
    }
  }

  const liveRate = bnrData?.rates?.[cur];
  if (liveRate && liveRate > 0) {
    return { rate: liveRate, rateDate: bnrData?.date || isoDate || "" };
  }

  const fallbacks: Record<string, number> = {
    EUR: 4.977,
    USD: 4.58,
    GBP: 5.85,
    CHF: 5.32,
    PLN: 1.15,
    HUF: 0.0125,
    MDL: 0.26,
  };
  return { rate: fallbacks[cur] || 1, rateDate: isoDate || "" };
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
  fxRateDate: string;
  totalRon: number;
  totalVatRon: number;
  fileName: string;
  fileType: string;
  fileSize: number;
  fileUrl: string;
  source: string;
  status: string;
  notes: string;
  itemsText: string;
  raw: any;
}

interface ExternalMonthGroup {
  monthKey: string;
  monthLabel: string;
  items: EnrichedExternalInvoice[];
  byCurrency: Array<{ currency: string; total: number; count: number }>;
  totalRonIn: number;
  totalRonOut: number;
}

export default function ExternalInvoices() {
  const [, navigate] = useLocation();
  const [search, setSearch] = useState("");
  const [directionFilter, setDirectionFilter] = useState<"all" | "in" | "out">("all");
  const [monthFilter, setMonthFilter] = useState("all");
  const [currencyFilter, setCurrencyFilter] = useState("all");

  const [showImportModal, setShowImportModal] = useState(false);
  const [droppedFiles, setDroppedFiles] = useState<File[] | undefined>(undefined);
  const [isDragging, setIsDragging] = useState(false);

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
      toast.success("Factura externă a fost actualizată!");
      setEditingInv(null);
      refetch();
      utils.invoiceArchive.stats.invalidate();
      utils.accountantPortal.getData.invalidate();
    },
    onError: (err) => toast.error(err.message),
  });

  const deleteMutation = trpc.invoiceArchive.delete.useMutation({
    onSuccess: () => {
      toast.success("Factura externă a fost ștearsă.");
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
        const { rate, rateDate } = resolveBnrRateForDate(
          currency,
          issueDateIso,
          bnrData
        );
        const totalRon = Math.round(total * rate * 100) / 100;
        const totalVatRon = Math.round(totalVAT * rate * 100) / 100;

        return {
          id: inv.id,
          invoiceNumber: inv.invoiceNumber || `EXT-${inv.id}`,
          supplierName: inv.supplierName || "Furnizor extern",
          supplierCUI: inv.supplierCUI || "",
          issueDateIso,
          dueDateIso,
          monthKey,
          direction: inv.direction === "out" ? "out" : "in",
          currency,
          total,
          totalVAT,
          fxRate: rate,
          fxRateDate: rateDate,
          totalRon,
          totalVatRon,
          fileName: inv.fileName || `Factura_Externa_${inv.id}.pdf`,
          fileType: inv.fileType || "pdf",
          fileSize: Number(inv.fileSize || 0),
          fileUrl: inv.fileUrl || "",
          source: inv.source || "pdf_manual",
          status: inv.status || "pending",
          notes: inv.notes || "",
          itemsText: inv.itemsText || "",
          raw: inv,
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

  const availableCurrencies = useMemo(() => {
    const s = new Set<string>();
    allExternalItems.forEach((i) => {
      if (i.currency) s.add(i.currency);
    });
    return Array.from(s).sort();
  }, [allExternalItems]);

  const counts = useMemo(() => {
    let inCount = 0;
    let outCount = 0;
    let totalInRon = 0;
    let totalOutRon = 0;
    const suppliers = new Set<string>();
    const currencyTotalsIn = new Map<string, number>();

    for (const item of allExternalItems) {
      const supKey = (item.supplierCUI || item.supplierName).trim().toLowerCase();
      if (supKey) suppliers.add(supKey);
      if (item.direction === "out") {
        outCount++;
        totalOutRon += item.totalRon;
      } else {
        inCount++;
        totalInRon += item.totalRon;
        currencyTotalsIn.set(
          item.currency,
          (currencyTotalsIn.get(item.currency) || 0) + item.total
        );
      }
    }

    const latestMonth = availableMonths[0] || "";
    const latestMonthItems = latestMonth
      ? allExternalItems.filter((i) => i.monthKey === latestMonth)
      : [];
    const latestMonthRon = latestMonthItems.reduce((acc, i) => acc + i.totalRon, 0);

    return {
      total: allExternalItems.length,
      inCount,
      outCount,
      totalInRon: Math.round(totalInRon * 100) / 100,
      totalOutRon: Math.round(totalOutRon * 100) / 100,
      suppliersCount: suppliers.size,
      currencyBreakdownIn: Array.from(currencyTotalsIn.entries()).map(
        ([currency, sum]) => ({
          currency,
          sum: Math.round(sum * 100) / 100,
        })
      ),
      latestMonth,
      latestMonthCount: latestMonthItems.length,
      latestMonthRon: Math.round(latestMonthRon * 100) / 100,
    };
  }, [allExternalItems, availableMonths]);

  const filteredItems = useMemo(() => {
    const q = normalizeText(search.trim());
    return allExternalItems.filter((item) => {
      if (directionFilter !== "all" && item.direction !== directionFilter) {
        return false;
      }
      if (monthFilter !== "all" && item.monthKey !== monthFilter) {
        return false;
      }
      if (currencyFilter !== "all" && item.currency !== currencyFilter) {
        return false;
      }
      if (q) {
        const hay = normalizeText(
          `${item.supplierName} ${item.supplierCUI} ${item.invoiceNumber} ${item.fileName} ${item.notes} ${item.itemsText}`
        );
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allExternalItems, directionFilter, monthFilter, currencyFilter, search]);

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

      const curMap = new Map<string, { currency: string; total: number; count: number }>();
      let totalRonIn = 0;
      let totalRonOut = 0;

      for (const it of items) {
        const curEntry = curMap.get(it.currency);
        if (!curEntry) {
          curMap.set(it.currency, {
            currency: it.currency,
            total: it.total,
            count: 1,
          });
        } else {
          curEntry.total += it.total;
          curEntry.count += 1;
        }
        if (it.direction === "out") totalRonOut += it.totalRon;
        else totalRonIn += it.totalRon;
      }

      return {
        monthKey,
        monthLabel:
          monthKey === "0000-00"
            ? "Fără dată emisă"
            : formatStatementMonthLabel(monthKey),
        items,
        byCurrency: Array.from(curMap.values()).map((c) => ({
          ...c,
          total: Math.round(c.total * 100) / 100,
        })),
        totalRonIn: Math.round(totalRonIn * 100) / 100,
        totalRonOut: Math.round(totalRonOut * 100) / 100,
      };
    });
  }, [filteredItems]);

  const hasActiveFilters =
    directionFilter !== "all" ||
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
    setIsDragging(false);
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length > 0) {
      openImportModal(files);
    }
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
        toast.success(`Arhiva ZIP pentru ${formatStatementMonthLabel(monthKey)} a fost descărcată!`);
      } catch (err: any) {
        toast.error(err?.message || "Nu s-a putut genera arhiva ZIP lunară.");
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
      toast.error("Completează o valoare totală validă.");
      return;
    }

    updateMutation.mutate({
      id: editingInv.id,
      supplierName: String(editingInv.supplierName || "").trim() || "Furnizor extern",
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
      onDragOver={(e) => {
        e.preventDefault();
        if (!showImportModal) setIsDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragging(false);
      }}
      onDrop={handlePageDrop}
      className="max-w-[1440px] mx-auto px-3 sm:px-5 py-4 sm:py-5 space-y-4 min-w-0"
    >
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 min-w-0">
        <div className="flex items-start sm:items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-2xl bg-violet-600/12 dark:bg-violet-500/20 border border-violet-500/20 flex items-center justify-center shrink-0">
            <Globe className="w-5 h-5 text-violet-600 dark:text-violet-400" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h1 className="text-[22px] sm:text-[25px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.024em] leading-tight">
                Facturi Externe
              </h1>
              <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-violet-500/10 text-violet-700 dark:text-violet-300 border border-violet-500/20">
                <span>Non-SPV · UE / Non-UE</span>
              </span>
            </div>
            <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5 tabular-nums">
              Facturi externe, abonamente software și documente în valută ·{" "}
              <strong className="text-[#1d1d1f] dark:text-[#f5f5f7] font-semibold">
                {counts.total}
              </strong>{" "}
              {counts.total === 1 ? "document" : "documente"} · vizibile automat în Portalul Contabil
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap shrink-0">
          <Link href="/setari?tab=accountant">
            <span className="apple-btn-glass h-9 px-3.5 rounded-full inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer whitespace-nowrap">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <span>Portal Contabil</span>
              <ExternalLink className="w-3 h-3 text-[#8e8e93] shrink-0" />
            </span>
          </Link>

          <button
            type="button"
            onClick={() => openImportModal()}
            className="apple-btn-prominent flex items-center justify-center gap-1.5 h-9 px-4 rounded-full text-white text-[12.5px] font-semibold cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-3.5 h-3.5 shrink-0" />
            <span>Importă factură externă</span>
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 min-w-0">
        {/* Card 1: Total Facturi Externe */}
        <div className="apple-surface px-4 py-3.5 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] truncate">
              Documente Externe
            </span>
            <span className="w-7 h-7 rounded-xl bg-violet-500/10 dark:bg-violet-500/20 flex items-center justify-center shrink-0">
              <FileText className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400" />
            </span>
          </div>
          <div className="text-[22px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] mt-1 tabular-nums">
            {counts.total}
          </div>
          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5 tabular-nums truncate">
            {availableMonths.length}{" "}
            {availableMonths.length === 1 ? "lună contabilă" : "luni contabile"} ·{" "}
            {counts.inCount} primite
            {counts.outCount > 0 ? ` · ${counts.outCount} emise` : ""}
          </div>
        </div>

        {/* Card 2: Total Cheltuieli Externe (echiv. RON BNR) */}
        <div className="apple-surface px-4 py-3.5 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] truncate">
              Cheltuieli Externe (Echiv. BNR)
            </span>
            <span className="w-7 h-7 rounded-xl bg-[#0071e3]/10 dark:bg-[#0a84ff]/20 flex items-center justify-center shrink-0">
              <Coins className="w-3.5 h-3.5 text-[#0071e3] dark:text-[#0a84ff]" />
            </span>
          </div>
          <div className="text-[20px] sm:text-[22px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] mt-1 tabular-nums truncate">
            {formatMoney(counts.totalInRon, "RON")}
          </div>
          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5 tabular-nums truncate">
            {counts.currencyBreakdownIn.length > 0
              ? counts.currencyBreakdownIn
                  .map((c) => formatMoney(c.sum, c.currency))
                  .join(" · ")
              : "Conversie automată la cursul BNR"}
          </div>
        </div>

        {/* Card 3: Ultima lună activă */}
        <div className="apple-surface px-4 py-3.5 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] truncate">
              {counts.latestMonth
                ? `Luna ${formatStatementMonthLabel(counts.latestMonth)}`
                : "Evidență Lunară"}
            </span>
            <span className="w-7 h-7 rounded-xl bg-amber-500/12 dark:bg-amber-500/20 flex items-center justify-center shrink-0">
              <Calendar className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
            </span>
          </div>
          <div className="text-[20px] sm:text-[22px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] mt-1 tabular-nums truncate">
            {counts.latestMonth ? formatMoney(counts.latestMonthRon, "RON") : "0,00 RON"}
          </div>
          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5 tabular-nums truncate">
            {counts.latestMonth
              ? `${counts.latestMonthCount} ${
                  counts.latestMonthCount === 1 ? "factură încărcată" : "facturi încărcate"
                }`
              : "Grupate automat pe luni contabile"}
          </div>
        </div>

        {/* Card 4: Furnizori Externi & Portal Contabil */}
        <div className="apple-surface px-4 py-3.5 min-w-0">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] truncate">
              Furnizori Externi
            </span>
            <span className="w-7 h-7 rounded-xl bg-emerald-500/12 dark:bg-emerald-500/20 flex items-center justify-center shrink-0">
              <Building2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
            </span>
          </div>
          <div className="text-[22px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] mt-1 tabular-nums">
            {counts.suppliersCount}
          </div>
          <div className="text-[11.5px] text-emerald-700 dark:text-emerald-400 font-medium mt-0.5 truncate">
            Sincronizat cu tabul Facturi Externe (Contabil)
          </div>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="apple-surface p-3 min-w-0">
        <div className="flex flex-col xl:flex-row xl:items-center gap-2.5 min-w-0">
          {/* Direction pills + Currency pills */}
          <div className="flex items-center gap-1.5 flex-wrap min-w-0">
            {(
              [
                { id: "all", label: `Toate (${counts.total})` },
                { id: "in", label: `Cheltuieli (${counts.inCount})` },
                ...(counts.outCount > 0
                  ? [{ id: "out", label: `Emise (${counts.outCount})` }]
                  : []),
              ] as Array<{ id: "all" | "in" | "out"; label: string }>
            ).map((tab) => {
              const active = directionFilter === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setDirectionFilter(tab.id)}
                  style={
                    active
                      ? { backgroundColor: "var(--tenant-theme-color, #0071e3)" }
                      : undefined
                  }
                  className={`h-[34px] px-3 rounded-full text-[12px] font-semibold transition-all cursor-pointer tabular-nums whitespace-nowrap ${
                    active
                      ? "text-white shadow-sm"
                      : "apple-pill-control text-[#3a3a3c] dark:text-[#ebebf5]"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}

            {availableCurrencies.length > 1 && (
              <div className="h-4 w-px bg-black/[0.08] dark:bg-white/[0.12] mx-1 hidden sm:block" />
            )}

            {availableCurrencies.length > 1 &&
              ["all", ...availableCurrencies].map((cur) => {
                const active = currencyFilter === cur;
                return (
                  <button
                    key={cur}
                    type="button"
                    onClick={() => setCurrencyFilter(cur)}
                    className={`h-[34px] px-2.5 rounded-full text-[11.5px] font-semibold transition-all cursor-pointer tabular-nums whitespace-nowrap ${
                      active
                        ? "bg-[#1d1d1f] text-white dark:bg-white dark:text-[#1d1d1f]"
                        : "apple-pill-control text-[#6e6e73] dark:text-[#98989d]"
                    }`}
                  >
                    {cur === "all" ? "Toate valutele" : cur}
                  </button>
                );
              })}
          </div>

          {/* Month Select + Search */}
          <div className="xl:ml-auto flex flex-wrap sm:flex-nowrap items-center gap-2 w-full xl:w-auto xl:flex-1 justify-end min-w-0">
            <Select value={monthFilter} onValueChange={setMonthFilter}>
              <SelectTrigger
                data-filtered={monthFilter !== "all"}
                className="apple-pill-control h-[34px] w-auto min-w-[150px] max-w-full px-3 shrink-0"
              >
                <Calendar className="w-3.5 h-3.5 text-[#6e6e73] dark:text-[#98989d] shrink-0 mr-1.5" />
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

            <div className="relative flex-1 min-w-0 sm:min-w-[180px] max-w-full sm:max-w-[300px]">
              <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută furnizor, VAT, nr. factură..."
                style={{ paddingLeft: 34, paddingRight: search ? 32 : 14 }}
                className="apple-pill-control rounded-full w-full h-[34px] outline-none text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93]"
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

            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setDirectionFilter("all");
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

      {/* Main Content: Month-Grouped List or Dropzone */}
      {isLoading ? (
        <div className="apple-surface py-16 flex items-center justify-center">
          <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
        </div>
      ) : filteredItems.length === 0 ? (
        <div
          onClick={() => openImportModal()}
          className={`apple-surface p-10 sm:p-14 text-center space-y-3 border border-dashed transition-all cursor-pointer ${
            isDragging
              ? "border-[#0071e3] bg-[#0071e3]/[0.05] dark:border-[#0a84ff]"
              : "border-black/[0.10] dark:border-white/[0.12]"
          }`}
        >
          <div className="w-12 h-12 rounded-2xl bg-violet-500/10 dark:bg-violet-500/20 flex items-center justify-center mx-auto">
            <Globe className="w-6 h-6 text-violet-600 dark:text-violet-400" />
          </div>
          <div>
            <h3 className="text-[15px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
              {hasActiveFilters
                ? "Nicio factură externă nu corespunde filtrelor selectate"
                : "Nicio factură externă încărcată încă"}
            </h3>
            <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] max-w-lg mx-auto mt-1">
              Trage aici PDF-urile sau imaginile facturilor externe (Google, Meta, OpenAI, Cloudflare, Hetzner, AWS sau furnizori din UE / Non-UE). Sumele în valută sunt convertite automat la cursul BNR și trimise în Portalul Contabil.
            </p>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              openImportModal();
            }}
            className="apple-btn-prominent inline-flex items-center gap-1.5 h-9 px-5 rounded-full text-white text-[12.5px] font-semibold cursor-pointer"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Importă factură externă</span>
          </button>
        </div>
      ) : (
        <div className="space-y-3.5 min-w-0">
          {monthGroups.map((group) => {
            const isCollapsed = Boolean(collapsedMonths[group.monthKey]);
            const monthTotalRon = group.totalRonIn + group.totalRonOut;
            return (
              <div key={group.monthKey} className="apple-surface overflow-hidden min-w-0">
                {/* Month Header */}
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
                    <span className="w-8 h-8 rounded-[10px] bg-violet-500/12 dark:bg-violet-500/20 flex items-center justify-center shrink-0">
                      <Calendar className="w-4 h-4 text-violet-600 dark:text-violet-400" />
                    </span>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[15px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.015em]">
                        {group.monthLabel}
                      </span>
                      <span className="px-2.5 py-0.5 rounded-full text-[11.5px] font-semibold bg-black/[0.05] dark:bg-white/[0.09] text-[#3a3a3c] dark:text-[#ebebf5] tabular-nums">
                        {group.items.length}{" "}
                        {group.items.length === 1 ? "factură" : "facturi"}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap ml-auto">
                    {group.byCurrency.map((c) => (
                      <div
                        key={c.currency}
                        className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white dark:bg-[#2c2c2e] border border-black/[0.06] dark:border-white/[0.09] text-[11.5px] tabular-nums"
                      >
                        <span className="font-semibold text-[#6e6e73] dark:text-[#98989d]">
                          {c.currency}:
                        </span>
                        <strong className="font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {formatMoney(c.total, c.currency)}
                        </strong>
                      </div>
                    ))}

                    <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-emerald-500/10 dark:bg-emerald-500/18 border border-emerald-500/20 text-[11.5px] tabular-nums">
                      <span className="font-medium text-emerald-800 dark:text-emerald-300">
                        Echiv. BNR:
                      </span>
                      <strong className="font-bold text-emerald-700 dark:text-emerald-300">
                        {formatMoney(monthTotalRon, "RON")}
                      </strong>
                    </div>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        downloadMonthZip(group.monthKey, group.items);
                      }}
                      disabled={downloadingMonthZip === group.monthKey}
                      className="apple-btn-glass h-8 px-3 rounded-full inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50"
                      title={`Descarcă toate facturile externe din ${group.monthLabel} într-un ZIP`}
                    >
                      {downloadingMonthZip === group.monthKey ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Package className="w-3.5 h-3.5 text-violet-600 dark:text-violet-400" />
                      )}
                      <span>ZIP lună</span>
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
                    <table className="w-full text-left border-collapse">
                      <thead className="bg-[#fafafa]/50 dark:bg-white/[0.015] border-b border-black/[0.05] dark:border-white/[0.07]">
                        <tr>
                          <th className="px-3 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] w-10 text-center">
                            Nr.
                          </th>
                          <th className="px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                            Dată & Factură
                          </th>
                          <th className="px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Furnizor / Partener
                          </th>
                          <th className="px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Fișier original
                          </th>
                          <th className="px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] text-right whitespace-nowrap">
                            Valoare valută
                          </th>
                          <th className="px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] text-right whitespace-nowrap">
                            Echiv. RON (BNR)
                          </th>
                          <th className="px-3.5 py-2.5 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] text-right whitespace-nowrap">
                            Acțiuni
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                        {group.items.map((inv, idx) => {
                          const isXml =
                            String(inv.fileType || "").toLowerCase() === "xml";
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
                              <td className="px-3.5 py-3 whitespace-nowrap tabular-nums">
                                <div className="flex items-center gap-1.5">
                                  <span className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                    {formatDateRo(inv.issueDateIso)}
                                  </span>
                                  {inv.direction === "out" ? (
                                    <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/12 text-emerald-700 dark:text-emerald-300">
                                      <ArrowUpRight className="w-2.5 h-2.5" />
                                      Emisă
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-violet-500/12 text-violet-700 dark:text-violet-300">
                                      <ArrowDownLeft className="w-2.5 h-2.5" />
                                      Cheltuială
                                    </span>
                                  )}
                                </div>
                                <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                                  #{inv.invoiceNumber}
                                </div>
                              </td>

                              <td className="px-3.5 py-3 max-w-[260px]">
                                <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                  {inv.supplierName}
                                </div>
                                {inv.supplierCUI && (
                                  <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] tabular-nums truncate mt-0.5">
                                    VAT / CUI: {inv.supplierCUI}
                                  </div>
                                )}
                              </td>

                              <td className="px-3.5 py-3 max-w-[220px]">
                                <div className="flex items-center gap-2 min-w-0">
                                  {isXml ? (
                                    <FileCode2 className="w-4 h-4 text-violet-600 dark:text-violet-400 shrink-0" />
                                  ) : (
                                    <FileText className="w-4 h-4 text-[#0071e3] dark:text-[#0a84ff] shrink-0" />
                                  )}
                                  <div className="min-w-0">
                                    <div
                                      className="text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] truncate"
                                      title={inv.fileName}
                                    >
                                      {inv.fileName}
                                    </div>
                                    <div className="text-[11px] text-[#8e8e93] tabular-nums truncate">
                                      {(inv.fileType || "pdf").toUpperCase()}
                                      {inv.fileSize
                                        ? ` · ${formatFileSize(inv.fileSize)}`
                                        : ""}
                                      {inv.notes ? ` · ${inv.notes}` : ""}
                                    </div>
                                  </div>
                                </div>
                              </td>

                              <td className="px-3.5 py-3 text-right whitespace-nowrap tabular-nums">
                                <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                  {formatMoney(inv.total, inv.currency)}
                                </div>
                                {inv.totalVAT > 0 && (
                                  <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                                    TVA: {formatMoney(inv.totalVAT, inv.currency)}
                                  </div>
                                )}
                              </td>

                              <td className="px-3.5 py-3 text-right whitespace-nowrap tabular-nums">
                                <div className="text-[13.5px] font-semibold text-emerald-700 dark:text-emerald-400">
                                  {formatMoney(inv.totalRon, "RON")}
                                </div>
                                {inv.currency !== "RON" && (
                                  <div className="text-[11px] text-[#8e8e93]">
                                    1 {inv.currency} = {inv.fxRate.toFixed(4)} RON
                                  </div>
                                )}
                              </td>

                              <td
                                className="px-3.5 py-3 text-right whitespace-nowrap"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <div className="inline-flex items-center justify-end gap-1">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setPreviewDoc({
                                        isOpen: true,
                                        title: `${inv.supplierName} — #${inv.invoiceNumber}`,
                                        pdfUrl: pdfEndpoint,
                                        filename: inv.fileName,
                                      })
                                    }
                                    title="Previzualizează documentul"
                                    aria-label="Previzualizează documentul"
                                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] hover:bg-black/[0.06] dark:hover:bg-white/[0.10] transition-colors cursor-pointer"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
                                  </button>

                                  <a
                                    href={`${pdfEndpoint}?download=1`}
                                    target="_blank"
                                    rel="noreferrer"
                                    title="Descarcă fișierul original"
                                    aria-label="Descarcă fișierul original"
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
                                    title="Editează factura externă"
                                    aria-label="Editează factura externă"
                                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] hover:bg-black/[0.06] dark:hover:bg-white/[0.10] transition-colors cursor-pointer"
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                  </button>

                                  <button
                                    type="button"
                                    onClick={() => setDeleteTarget(inv)}
                                    title="Șterge factura externă"
                                    aria-label="Șterge factura externă"
                                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-red-600 dark:text-red-400 hover:bg-red-500/10 transition-colors cursor-pointer"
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

      {/* Import Modal */}
      <ExternalInvoiceImportModal
        open={showImportModal}
        initialFiles={droppedFiles}
        onClose={() => {
          setShowImportModal(false);
          setDroppedFiles(undefined);
        }}
        onSuccess={() => {
          refetch();
        }}
      />

      {/* PDF / Document Preview Modal */}
      <DocumentModalPreview
        isOpen={previewDoc.isOpen}
        onClose={() => setPreviewDoc((prev) => ({ ...prev, isOpen: false }))}
        title={previewDoc.title}
        pdfUrl={previewDoc.pdfUrl}
        filename={previewDoc.filename}
      />

      {/* Edit Metadata Modal */}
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
            className="w-full max-w-lg bg-white dark:bg-[#1c1c1e] rounded-[24px] border border-black/[0.08] dark:border-white/[0.10] shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between">
              <h2 className="text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Editează Factura Externă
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
                    Furnizor / Partener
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
                    VAT ID / CUI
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

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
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
                <div>
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Tip Document
                  </label>
                  <select
                    value={editingInv.direction}
                    onChange={(e) =>
                      setEditingInv({
                        ...editingInv,
                        direction: e.target.value === "out" ? "out" : "in",
                      })
                    }
                    className="w-full h-9 px-3 rounded-xl border border-black/[0.10] dark:border-white/[0.12] bg-[#f5f5f7]/60 dark:bg-[#2c2c2e] text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-white outline-none"
                  >
                    <option value="in">Cheltuială / Primită</option>
                    <option value="out">Venit / Emisă</option>
                  </select>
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
                    {["EUR", "USD", "GBP", "CHF", "RON", "PLN", "HUF", "MDL"].map(
                      (c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      )
                    )}
                  </select>
                </div>
                <div>
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Total (cu TVA)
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
                    Din care TVA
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

              <div>
                <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Observații / Abonament
                </label>
                <input
                  value={editingInv.notes}
                  onChange={(e) =>
                    setEditingInv({ ...editingInv, notes: e.target.value })
                  }
                  placeholder="Ex: Abonament lunar cloud / licențe..."
                  className="w-full h-9 px-3 rounded-xl border border-black/[0.10] dark:border-white/[0.12] bg-[#f5f5f7]/60 dark:bg-[#2c2c2e] text-[16px] sm:text-[13px] text-[#1d1d1f] dark:text-white outline-none"
                />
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

      {/* Delete Confirmation AlertDialog (zero native browser confirm) */}
      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open && !deleteMutation.isPending) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent className="rounded-[22px]">
          <AlertDialogHeader>
            <AlertDialogTitle>Ștergi factura externă?</AlertDialogTitle>
            <AlertDialogDescription>
              Factura{" "}
              <strong>
                #{deleteTarget?.invoiceNumber} ({deleteTarget?.supplierName})
              </strong>{" "}
              va fi eliminată din evidența lunară și din Portalul Contabil.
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
              {deleteMutation.isPending ? "Se șterge..." : "Șterge factura"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
