import { useState, useMemo, useRef, useCallback } from "react";
import {
  Camera,
  Upload,
  Search,
  FileText,
  FileSpreadsheet,
  FileCode2,
  Eye,
  Pencil,
  Trash2,
  Plus,
  X,
  Loader2,
  Receipt,
  CheckCircle2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { normalizeText } from "@/lib/utils";
import DocumentModalPreview from "@/components/DocumentModalPreview";
import ReceiptCameraOcrModal from "@/components/ReceiptCameraOcrModal";
import {
  MobilePdfQuickLookSheet,
  buildAuthenticatedPdfFetchInit,
} from "@/components/MobilePdfCanvasViewer";
import { formatStatementMonthLabel } from "@/lib/statementMonthGroups";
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

type ReceiptCategory =
  | "combustibil"
  | "protocol"
  | "deplasare"
  | "auto"
  | "consumabile"
  | "altele";

type PaymentMethod = "card" | "cash" | "decont";

const CATEGORIES: Array<{ id: ReceiptCategory; label: string }> = [
  { id: "combustibil", label: "Combustibil" },
  { id: "protocol", label: "Protocol" },
  { id: "deplasare", label: "Deplasare" },
  { id: "auto", label: "Auto" },
  { id: "consumabile", label: "Consumabile" },
  { id: "altele", label: "Altele" },
];

const PAYMENT_METHODS: Array<{ id: PaymentMethod; label: string }> = [
  { id: "card", label: "Card firmă" },
  { id: "cash", label: "Numerar" },
  { id: "decont", label: "Decont angajat" },
];

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatMoney(val: number | null | undefined, currency = "RON"): string {
  const n = Number(val);
  if (!Number.isFinite(n)) return "—";
  return `${n.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

interface ReceiptFormState {
  id: number | null;
  supplierName: string;
  supplierCui: string;
  receiptNumber: string;
  receiptDate: string;
  total: string;
  vatAmount: string;
  vatRate: string;
  currency: string;
  hasBuyerCui: boolean;
  paymentMethod: PaymentMethod;
  employeeName: string;
  category: ReceiptCategory;
  fileUrl: string;
  fileName: string;
  fileType: string;
  notes: string;
  vatManuallyEdited: boolean;
}

const EMPTY_FORM: ReceiptFormState = {
  id: null,
  supplierName: "",
  supplierCui: "",
  receiptNumber: "",
  receiptDate: "",
  total: "",
  vatAmount: "",
  vatRate: "21",
  currency: "RON",
  hasBuyerCui: true,
  paymentMethod: "card",
  employeeName: "",
  category: "combustibil",
  fileUrl: "",
  fileName: "",
  fileType: "",
  notes: "",
  vatManuallyEdited: false,
};

export default function BonuriDeconturiPage() {
  const ft = (trpc as any).fiscalAndTransport;
  const { data: receipts = [], isLoading, refetch } = ft.listReceipts.useQuery({
    month: "all",
    category: "all",
  });

  const [search, setSearch] = useState("");
  const [monthFilter, setMonthFilter] = useState("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [paymentFilter, setPaymentFilter] = useState<string>("all");

  const [modalOpen, setModalOpen] = useState(false);
  const [cameraOcrOpen, setCameraOcrOpen] = useState(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [form, setForm] = useState<ReceiptFormState>(EMPTY_FORM);
  const [deleteTarget, setDeleteTarget] = useState<any | null>(null);
  const [exportingXlsx, setExportingXlsx] = useState(false);

  const [pdfPreview, setPdfPreview] = useState<{
    open: boolean;
    mobile: boolean;
    title: string;
    url: string | null;
    filename: string;
  }>({
    open: false,
    mobile: false,
    title: "",
    url: null,
    filename: "Document.pdf",
  });

  const [photoPreview, setPhotoPreview] = useState<{
    open: boolean;
    title: string;
    url: string;
    zoom: number;
  }>({
    open: false,
    title: "",
    url: "",
    zoom: 1,
  });

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const createMut = ft.createReceipt.useMutation({
    onSuccess: () => {
      toast.success("Bonul fiscal a fost salvat.");
      setModalOpen(false);
      setForm(EMPTY_FORM);
      refetch();
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la salvare."),
  });

  const updateMut = ft.updateReceipt.useMutation({
    onSuccess: () => {
      toast.success("Bonul fiscal a fost actualizat.");
      setModalOpen(false);
      setForm(EMPTY_FORM);
      refetch();
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la actualizare."),
  });

  const deleteMut = ft.deleteReceipt.useMutation({
    onSuccess: () => {
      toast.success("Bonul fiscal a fost șters.");
      setDeleteTarget(null);
      refetch();
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la ștergere."),
  });

  const exportSagaMut = ft.exportSagaReceiptsXml.useMutation({
    onSuccess: (res: { xml: string; filename: string; count: number }) => {
      if (!res.count) {
        toast.info("Nu există bonuri cu CUI în perioada selectată pentru export SAGA.");
        return;
      }
      const blob = new Blob([res.xml], { type: "application/xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename || "SAGA_Bonuri_CUI.xml";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success(`Export SAGA XML generat (${res.count} bonuri cu CUI).`);
    },
    onError: (err: any) => toast.error(err?.message || "Eroare export SAGA XML."),
  });

  const availableMonths = useMemo(() => {
    const s = new Set<string>();
    for (const r of receipts as any[]) {
      if (r.receiptMonth) s.add(String(r.receiptMonth));
    }
    return Array.from(s).sort((a, b) => b.localeCompare(a));
  }, [receipts]);

  const filteredReceipts = useMemo(() => {
    const q = normalizeText(search.trim());
    return (receipts as any[]).filter((r) => {
      if (monthFilter !== "all" && r.receiptMonth !== monthFilter) return false;
      if (categoryFilter !== "all" && r.category !== categoryFilter) return false;
      if (paymentFilter !== "all" && r.paymentMethod !== paymentFilter) return false;
      if (q) {
        const hay = normalizeText(
          `${r.supplierName || ""} ${r.supplierCui || ""} ${r.receiptNumber || ""} ${r.employeeName || ""} ${r.notes || ""}`
        );
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [receipts, monthFilter, categoryFilter, paymentFilter, search]);

  const kpis = useMemo(() => {
    let totalAmount = 0;
    let deductibleVat = 0;
    let employeeDecont = 0;

    for (const r of filteredReceipts) {
      const t = Number(r.total) || 0;
      const v = Number(r.vatAmount) || 0;
      totalAmount += t;
      if (r.hasBuyerCui) deductibleVat += v;
      if (r.paymentMethod === "decont") employeeDecont += t;
    }

    return {
      count: filteredReceipts.length,
      totalAmount: Math.round(totalAmount * 100) / 100,
      deductibleVat: Math.round(deductibleVat * 100) / 100,
      employeeDecont: Math.round(employeeDecont * 100) / 100,
    };
  }, [filteredReceipts]);

  const openPdfUrl = useCallback((url: string, title: string, filename: string) => {
    const isMobileViewport =
      typeof window !== "undefined" && window.innerWidth < 768;
    setPdfPreview({
      open: true,
      mobile: isMobileViewport,
      title,
      url,
      filename,
    });
  }, []);

  const handleDownloadXlsx = async () => {
    setExportingXlsx(true);
    try {
      const rawUrl = `/api/export/decont-bonuri.xlsx?month=${encodeURIComponent(monthFilter)}`;
      const { url, headers } = buildAuthenticatedPdfFetchInit(rawUrl);
      const res = await fetch(url, { credentials: "include", headers });
      if (!res.ok) {
        throw new Error(`Export eșuat (${res.status})`);
      }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `Decont_Bonuri_${monthFilter}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(blobUrl);
      toast.success("Decontul Excel (.xlsx) a fost descărcat.");
    } catch (err: any) {
      toast.error(err?.message || "Nu s-a putut descărca fișierul Excel.");
    } finally {
      setExportingXlsx(false);
    }
  };

  const recomputeAutoVat = (totalStr: string, rateStr: string, hasCui: boolean): string => {
    if (!hasCui) return "0.00";
    const t = parseFloat(totalStr.replace(",", "."));
    const r = parseFloat(rateStr.replace(",", "."));
    if (!Number.isFinite(t) || t <= 0 || !Number.isFinite(r) || r <= 0) return "";
    const vat = t - t / (1 + r / 100);
    return (Math.round(vat * 100) / 100).toFixed(2);
  };

  const handleFileUpload = async (file: File | null) => {
    if (!file) return;
    setUploadingFile(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const authToken =
        typeof window !== "undefined" ? localStorage.getItem("authToken") : null;
      const res = await fetch("/api/upload-fiscal-receipt", {
        method: "POST",
        credentials: "include",
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : undefined,
        body: fd,
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || "Încărcarea fișierului a eșuat.");
      }

      const ext = data?.extracted || {};
      setForm((prev) => {
        const nextTotal =
          ext.total !== null && ext.total !== undefined
            ? Number(ext.total).toFixed(2)
            : prev.total;
        const nextRate =
          ext.vatRate !== null && ext.vatRate !== undefined
            ? String(ext.vatRate)
            : prev.vatRate;
        const nextHasCui =
          typeof ext.hasBuyerCui === "boolean" && data.fileType === "pdf"
            ? ext.hasBuyerCui
            : prev.hasBuyerCui;
        const nextVat =
          ext.vatAmount !== null && ext.vatAmount !== undefined
            ? Number(ext.vatAmount).toFixed(2)
            : nextTotal
              ? recomputeAutoVat(nextTotal, nextRate, nextHasCui)
              : prev.vatAmount;

        return {
          ...prev,
          fileUrl: data.fileUrl || "",
          fileName: data.fileName || file.name,
          fileType: data.fileType || "image",
          supplierName: ext.supplierName || prev.supplierName,
          supplierCui: ext.supplierCui || prev.supplierCui,
          receiptNumber: ext.receiptNumber || prev.receiptNumber,
          // Never default missing date or total silently
          receiptDate: ext.receiptDate || prev.receiptDate,
          total: nextTotal,
          vatRate: nextRate,
          vatAmount: nextVat,
          currency: ext.currency || prev.currency || "RON",
          hasBuyerCui: nextHasCui,
          paymentMethod: ext.paymentMethod || prev.paymentMethod,
          category: ext.category || prev.category,
        };
      });

      toast.success(
        data.fileType === "pdf"
          ? "Bon PDF încărcat. Verifică datele extrase."
          : "Fotografia bonului a fost atașată. Completează suma și data reală."
      );
    } catch (err: any) {
      toast.error(err?.message || "Eroare la încărcarea bonului.");
    } finally {
      setUploadingFile(false);
    }
  };

  const openCreateModal = () => {
    setForm(EMPTY_FORM);
    setModalOpen(true);
  };

  const openEditModal = (r: any) => {
    setForm({
      id: Number(r.id),
      supplierName: r.supplierName || "",
      supplierCui: r.supplierCui || "",
      receiptNumber: r.receiptNumber || "",
      receiptDate: r.receiptDate || "",
      total: Number(r.total || 0).toFixed(2),
      vatAmount: Number(r.vatAmount || 0).toFixed(2),
      vatRate: String(r.vatRate ?? 21),
      currency: r.currency || "RON",
      hasBuyerCui: Boolean(r.hasBuyerCui),
      paymentMethod: (r.paymentMethod as PaymentMethod) || "card",
      employeeName: r.employeeName || "",
      category: (r.category as ReceiptCategory) || "combustibil",
      fileUrl: r.fileUrl || "",
      fileName: r.fileName || "",
      fileType: r.fileType || "",
      notes: r.notes || "",
      vatManuallyEdited: true,
    });
    setModalOpen(true);
  };

  const handleSaveReceipt = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.supplierName.trim()) {
      toast.error("Completează numele comerciantului / furnizorului.");
      return;
    }
    if (!form.receiptDate.trim()) {
      toast.error("Selectează data reală de pe bonul fiscal.");
      return;
    }
    const parsedTotal = parseFloat(form.total.replace(",", "."));
    if (!Number.isFinite(parsedTotal) || parsedTotal <= 0) {
      toast.error("Completează valoarea totală a bonului.");
      return;
    }
    if (form.paymentMethod === "decont" && !form.employeeName.trim()) {
      toast.error("Completează numele angajatului pentru decont.");
      return;
    }
    const parsedVat = parseFloat((form.vatAmount || "0").replace(",", "."));
    const parsedRate = parseFloat((form.vatRate || "21").replace(",", "."));

    const payload = {
      supplierName: form.supplierName.trim(),
      supplierCui: form.supplierCui.trim() || null,
      receiptNumber: form.receiptNumber.trim() || null,
      receiptDate: form.receiptDate.trim(),
      total: parsedTotal,
      vatAmount: Number.isFinite(parsedVat) && parsedVat >= 0 ? parsedVat : 0,
      vatRate: Number.isFinite(parsedRate) && parsedRate >= 0 ? parsedRate : 21,
      currency: form.currency || "RON",
      hasBuyerCui: form.hasBuyerCui,
      paymentMethod: form.paymentMethod,
      employeeName:
        form.paymentMethod === "decont" ? form.employeeName.trim() : null,
      category: form.category,
      fileUrl: form.fileUrl || null,
      fileName: form.fileName || null,
      fileType: form.fileType || null,
      notes: form.notes.trim() || null,
    };

    if (form.id) {
      updateMut.mutate({ id: form.id, ...payload });
    } else {
      createMut.mutate(payload);
    }
  };

  const handlePreviewReceiptAttachment = (r: any) => {
    if (!r.fileUrl) return;
    const isPdf =
      r.fileType === "pdf" || /\.pdf$/i.test(String(r.fileName || r.fileUrl));
    if (isPdf) {
      openPdfUrl(
        r.fileUrl,
        `Bon ${r.supplierName || ""}`,
        r.fileName || `Bon_${r.id}.pdf`
      );
    } else {
      setPhotoPreview({
        open: true,
        title: `${r.supplierName || "Bon fiscal"} · ${formatDateRo(r.receiptDate)}`,
        url: r.fileUrl,
        zoom: 1,
      });
    }
  };

  const hasActiveFilters =
    monthFilter !== "all" ||
    categoryFilter !== "all" ||
    paymentFilter !== "all" ||
    search.trim() !== "";

  return (
    <div className="p-3 sm:p-5 max-w-full space-y-4 min-w-0 overflow-x-hidden font-sans">
      {/* Header — Zero count <p> subtitle under <h1> */}
      <div className="flex items-center justify-between gap-3 flex-wrap px-0.5 min-w-0">
        <div className="min-w-0">
          <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
            Bonuri Fiscale & Deconturi
          </h1>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() =>
              openPdfUrl(
                `/api/pdf/decont-bonuri?month=${encodeURIComponent(monthFilter)}`,
                `Decont Bonuri Fiscale (${monthFilter === "all" ? "Toate lunile" : formatStatementMonthLabel(monthFilter)})`,
                `Decont_Bonuri_${monthFilter}.pdf`
              )
            }
            title="PDF Decont Lunar"
            aria-label="PDF Decont Lunar"
            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation shrink-0"
          >
            <FileText className="w-4 h-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={handleDownloadXlsx}
            disabled={exportingXlsx}
            title="Excel Decont (.xlsx)"
            aria-label="Excel Decont"
            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50 touch-manipulation shrink-0"
          >
            {exportingXlsx ? (
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            ) : (
              <FileSpreadsheet className="w-4 h-4" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={() => exportSagaMut.mutate({ month: monthFilter })}
            disabled={exportSagaMut.isPending}
            title="SAGA XML Bonuri cu CUI"
            aria-label="SAGA XML Bonuri cu CUI"
            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50 touch-manipulation shrink-0"
          >
            {exportSagaMut.isPending ? (
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            ) : (
              <FileCode2 className="w-4 h-4" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={() => setCameraOcrOpen(true)}
            title="Scanează bon sau factură cu AI OCR (Cameră / Poză / PDF)"
            aria-label="Scanează bon sau factură cu AI OCR (Cameră / Poză / PDF)"
            className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation shrink-0"
          >
            <Camera className="w-4 h-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={openCreateModal}
            title="Scanează sau încarcă bon fiscal"
            aria-label="Scanează sau încarcă bon fiscal"
            className="apple-btn-prominent w-9 h-9 rounded-full text-white inline-flex items-center justify-center cursor-pointer touch-manipulation shrink-0"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* 4 Reactive KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Total bonuri
          </span>
          <span className="text-[18px] sm:text-[20px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight">
            {kpis.count}
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Valoare totală
          </span>
          <span className="text-[16px] sm:text-[20px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight truncate">
            {formatMoney(kpis.totalAmount, "RON")}
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            TVA deductibil (cu CUI)
          </span>
          <span className="text-[16px] sm:text-[20px] font-bold text-emerald-600 dark:text-emerald-400 tracking-[-0.02em] leading-tight truncate">
            {formatMoney(kpis.deductibleVat, "RON")}
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Deconturi angajați
          </span>
          <span className="text-[16px] sm:text-[20px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight truncate">
            {formatMoney(kpis.employeeDecont, "RON")}
          </span>
        </div>
      </div>

      {/* Filter Bar — Mobile (md:hidden) + Desktop (hidden md:block) */}
      <div className="apple-surface px-3 py-2.5 min-w-0">
        {/* Mobile 2-row filter bar */}
        <div className="md:hidden space-y-2 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută comerciant, CUI, angajat..."
                style={{ paddingLeft: 36, paddingRight: search ? 34 : 12 }}
                className="apple-pill-control rounded-full w-full h-[38px] text-[16px] outline-none text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93] touch-manipulation"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  title="Șterge căutarea"
                  aria-label="Șterge căutarea"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full inline-flex items-center justify-center hover:bg-black/[0.07] dark:hover:bg-white/[0.12] cursor-pointer touch-manipulation"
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
                  setCategoryFilter("all");
                  setPaymentFilter("all");
                  setSearch("");
                }}
                title="Resetează filtrele"
                aria-label="Resetează filtrele"
                className="apple-pill-control w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 text-[#6e6e73] dark:text-[#98989d] touch-manipulation"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="grid grid-cols-3 gap-1.5 min-w-0">
            <Select value={monthFilter} onValueChange={setMonthFilter}>
              <SelectTrigger
                data-filtered={monthFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] truncate"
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

            <Select value={categoryFilter} onValueChange={setCategoryFilter}>
              <SelectTrigger
                data-filtered={categoryFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] truncate"
              >
                <SelectValue placeholder="Categorie" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Toate categ.</SelectItem>
                {CATEGORIES.map((c) => (
                  <SelectItem key={c.id} value={c.id}>
                    {c.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={paymentFilter} onValueChange={setPaymentFilter}>
              <SelectTrigger
                data-filtered={paymentFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] truncate"
              >
                <SelectValue placeholder="Plată" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Toate plățile</SelectItem>
                {PAYMENT_METHODS.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* Desktop single-row toolbar */}
        <div className="hidden md:flex flex-wrap xl:flex-nowrap items-center gap-2 w-full min-w-0">
          <div className="apple-segmented max-w-full overflow-x-auto no-scrollbar shrink-0">
            <button
              type="button"
              data-active={categoryFilter === "all"}
              onClick={() => setCategoryFilter("all")}
              className="apple-segmented-item px-3 shrink-0"
            >
              Toate
            </button>
            {CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                data-active={categoryFilter === c.id}
                onClick={() => setCategoryFilter(c.id)}
                className="apple-segmented-item px-3 shrink-0"
              >
                {c.label}
              </button>
            ))}
          </div>

          <div className="xl:ml-auto flex items-center gap-2 flex-1 justify-end min-w-0">
            <Select value={monthFilter} onValueChange={setMonthFilter}>
              <SelectTrigger
                data-filtered={monthFilter !== "all"}
                className="apple-pill-control h-[34px] w-auto min-w-[140px] px-3 shrink-0"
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

            <Select value={paymentFilter} onValueChange={setPaymentFilter}>
              <SelectTrigger
                data-filtered={paymentFilter !== "all"}
                className="apple-pill-control h-[34px] w-auto min-w-[135px] px-3 shrink-0"
              >
                <SelectValue placeholder="Metodă plată" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Toate plățile</SelectItem>
                {PAYMENT_METHODS.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <div className="relative flex-1 min-w-[160px] max-w-[260px]">
              <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută furnizor, CUI, bon..."
                style={{ paddingLeft: 34, paddingRight: search ? 30 : 12 }}
                className="apple-pill-control rounded-full w-full h-[34px] outline-none text-[16px] md:text-[13px] text-[#1d1d1f] dark:text-white placeholder:text-[#8e8e93]"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  title="Șterge căutarea"
                  aria-label="Șterge căutarea"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full inline-flex items-center justify-center hover:bg-black/[0.07] dark:hover:bg-white/[0.12] cursor-pointer"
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
                  setCategoryFilter("all");
                  setPaymentFilter("all");
                  setSearch("");
                }}
                title="Elimină toate filtrele"
                aria-label="Elimină toate filtrele"
                className="apple-pill-control w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Content — Desktop Table & Mobile Cards */}
      {isLoading ? (
        <div className="apple-surface py-16 flex flex-col items-center justify-center gap-2 text-[#6e6e73] dark:text-[#98989d]">
          <Loader2 className="w-6 h-6 animate-spin" />
          <span className="text-[13px] font-medium">Se încarcă bonurile fiscale…</span>
        </div>
      ) : filteredReceipts.length === 0 ? (
        <div className="apple-surface py-14 px-4 flex flex-col items-center justify-center text-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-black/[0.04] dark:bg-white/[0.06] flex items-center justify-center">
            <Receipt className="w-5 h-5 text-[#6e6e73] dark:text-[#98989d]" />
          </div>
          <div className="space-y-1 max-w-sm">
            <p className="text-[14.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
              Niciun bon fiscal înregistrat
            </p>
            <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
              Fotografiază bonurile de combustibil, protocol sau deplasare ori încarcă PDF-ul pentru generarea decontului lunar și a exportului SAGA.
            </p>
          </div>
        </div>
      ) : (
        <>
          {/* Mobile Cards */}
          <div className="md:hidden space-y-2.5 min-w-0">
            {filteredReceipts.map((r: any) => {
              const catLabel =
                CATEGORIES.find((c) => c.id === r.category)?.label || r.category;
              const payLabel =
                PAYMENT_METHODS.find((p) => p.id === r.paymentMethod)?.label ||
                r.paymentMethod;
              return (
                <div
                  key={r.id}
                  className="apple-surface p-3.5 space-y-2.5 min-w-0 font-sans tabular-nums"
                >
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <div className="min-w-0 flex-1">
                      <p className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                        {r.supplierName}
                      </p>
                      <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                        {formatDateRo(r.receiptDate)}
                        {r.supplierCui ? ` · ${r.supplierCui}` : ""}
                        {r.receiptNumber ? ` · Bon ${r.receiptNumber}` : ""}
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-[15px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                        {formatMoney(r.total, r.currency)}
                      </p>
                      <p className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                        TVA {formatMoney(r.vatAmount, r.currency)}
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-black/[0.05] dark:border-white/[0.07] min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-black/[0.05] dark:bg-white/[0.09] text-[#1d1d1f] dark:text-[#f5f5f7]">
                        {catLabel}
                      </span>
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-black/[0.04] dark:bg-white/[0.07] text-[#6e6e73] dark:text-[#98989d] truncate max-w-[140px]">
                        {r.paymentMethod === "decont" && r.employeeName
                          ? `Decont · ${r.employeeName}`
                          : payLabel}
                      </span>
                      {r.hasBuyerCui && (
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/12 text-emerald-700 dark:text-emerald-400">
                          Cu CUI
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {r.fileUrl && (
                        <button
                          type="button"
                          onClick={() => handlePreviewReceiptAttachment(r)}
                          title="Vezi documentul atașat"
                          aria-label="Vezi documentul atașat"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                        >
                          <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => openEditModal(r)}
                        title="Editează bonul"
                        aria-label="Editează bonul"
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                      >
                        <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(r)}
                        title="Șterge bonul"
                        aria-label="Șterge bonul"
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-red-600 dark:text-red-400 cursor-pointer touch-manipulation"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Desktop Table */}
          <div className="hidden md:block apple-surface overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left whitespace-nowrap font-sans tabular-nums">
                <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                  <tr className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    <th className="px-4 py-3">Data</th>
                    <th className="px-4 py-3">Comerciant / CUI</th>
                    <th className="px-3 py-3">Nr. Bon</th>
                    <th className="px-3 py-3">Categorie</th>
                    <th className="px-3 py-3">Plată / Titular</th>
                    <th className="px-3 py-3">Deductibilitate</th>
                    <th className="px-4 py-3 text-right">TVA</th>
                    <th className="px-4 py-3 text-right">Total</th>
                    <th className="px-4 py-3 text-right">Acțiuni</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-black/[0.04] dark:divide-white/[0.06] text-[13px]">
                  {filteredReceipts.map((r: any) => {
                    const catLabel =
                      CATEGORIES.find((c) => c.id === r.category)?.label ||
                      r.category;
                    const payLabel =
                      PAYMENT_METHODS.find((p) => p.id === r.paymentMethod)
                        ?.label || r.paymentMethod;
                    return (
                      <tr
                        key={r.id}
                        className="hover:bg-black/[0.015] dark:hover:bg-white/[0.025] transition-colors"
                      >
                        <td className="px-4 py-3 font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {formatDateRo(r.receiptDate)}
                        </td>
                        <td className="px-4 py-3 max-w-[240px]">
                          <div className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                            {r.supplierName}
                          </div>
                          {r.supplierCui && (
                            <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                              CUI {r.supplierCui}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-3 text-[#6e6e73] dark:text-[#98989d]">
                          {r.receiptNumber || "—"}
                        </td>
                        <td className="px-3 py-3">
                          <span className="px-2.5 py-0.5 rounded-full text-[11.5px] font-medium bg-black/[0.05] dark:bg-white/[0.09] text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {catLabel}
                          </span>
                        </td>
                        <td className="px-3 py-3 text-[#1d1d1f] dark:text-[#f5f5f7]">
                          <div>{payLabel}</div>
                          {r.paymentMethod === "decont" && r.employeeName && (
                            <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                              {r.employeeName}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-3">
                          {r.hasBuyerCui ? (
                            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11.5px] font-semibold bg-emerald-500/12 text-emerald-700 dark:text-emerald-400">
                              <CheckCircle2 className="w-3 h-3" />
                              Bon cu CUI
                            </span>
                          ) : (
                            <span className="px-2.5 py-0.5 rounded-full text-[11.5px] font-medium bg-black/[0.04] dark:bg-white/[0.07] text-[#6e6e73] dark:text-[#98989d]">
                              Fără CUI
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right text-[#6e6e73] dark:text-[#98989d]">
                          {formatMoney(r.vatAmount, r.currency)}
                        </td>
                        <td className="px-4 py-3 text-right font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {formatMoney(r.total, r.currency)}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center justify-end gap-1.5">
                            {r.fileUrl && (
                              <button
                                type="button"
                                onClick={() => handlePreviewReceiptAttachment(r)}
                                title="Previzualizează bonul atașat"
                                aria-label="Previzualizează bonul atașat"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                              >
                                <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => openEditModal(r)}
                              title="Editează bonul"
                              aria-label="Editează bonul"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteTarget(r)}
                              title="Șterge bonul"
                              aria-label="Șterge bonul"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-red-600 dark:text-red-400 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* Camera-First Upload / Edit Modal */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent className="sm:max-w-[600px] max-h-[90dvh] overflow-y-auto overscroll-contain font-sans">
          <DialogHeader>
            <DialogTitle className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
              {form.id ? "Editează Bonul Fiscal" : "Scanează / Încarcă Bon Fiscal"}
            </DialogTitle>
          </DialogHeader>

          <form onSubmit={handleSaveReceipt} className="space-y-4 min-w-0">
            {/* Hidden Camera & File Inputs */}
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*,application/pdf"
              capture="environment"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0] || null;
                e.target.value = "";
                handleFileUpload(f);
              }}
            />
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*,application/pdf"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0] || null;
                e.target.value = "";
                handleFileUpload(f);
              }}
            />

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 min-w-0">
              <button
                type="button"
                disabled={uploadingFile}
                onClick={() => cameraInputRef.current?.click()}
                className="apple-btn-prominent rounded-2xl py-2.5 px-3 text-[13px] font-semibold text-white flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 touch-manipulation min-w-0"
              >
                {uploadingFile ? (
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                ) : (
                  <Camera className="w-4 h-4 shrink-0" />
                )}
                <span className="truncate">Fotografiază bonul cu camera</span>
              </button>

              <button
                type="button"
                disabled={uploadingFile}
                onClick={() => fileInputRef.current?.click()}
                className="apple-btn-glass rounded-2xl py-2.5 px-3 text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 touch-manipulation min-w-0"
              >
                <Upload className="w-4 h-4 shrink-0" />
                <span className="truncate">Alege fișier PDF / Poză</span>
              </button>
            </div>

            {form.fileName && (
              <div className="px-3 py-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-between gap-2 min-w-0">
                <span className="text-[12px] font-medium text-emerald-700 dark:text-emerald-300 truncate">
                  Atașat: {form.fileName}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setForm((prev) => ({
                      ...prev,
                      fileUrl: "",
                      fileName: "",
                      fileType: "",
                    }))
                  }
                  title="Elimină fișierul atașat"
                  aria-label="Elimină fișierul atașat"
                  className="w-7 h-7 rounded-full inline-flex items-center justify-center hover:bg-black/10 dark:hover:bg-white/10 shrink-0 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {/* Switch: Bon cu CUI-ul firmei */}
            <div className="p-3 rounded-2xl bg-black/[0.03] dark:bg-white/[0.05] flex items-center justify-between gap-3 min-w-0">
              <div className="min-w-0">
                <p className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Bon cu CUI-ul firmei (deductibil TVA / SAGA)
                </p>
                <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                  Se include automat în exportul XML de Intrări SAGA (`Tip=BF`)
                </p>
              </div>
              <Switch
                checked={form.hasBuyerCui}
                onCheckedChange={(checked) =>
                  setForm((prev) => ({
                    ...prev,
                    hasBuyerCui: checked,
                    vatAmount: prev.vatManuallyEdited
                      ? prev.vatAmount
                      : recomputeAutoVat(prev.total, prev.vatRate, checked),
                  }))
                }
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Comerciant / Furnizor *
                </label>
                <input
                  type="text"
                  required
                  value={form.supplierName}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, supplierName: e.target.value }))
                  }
                  placeholder="Ex: OMV Petrom Marketing SRL"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  CUI Comerciant
                </label>
                <input
                  type="text"
                  value={form.supplierCui}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, supplierCui: e.target.value }))
                  }
                  placeholder="Ex: RO11201891"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Data bonului *
                </label>
                <input
                  type="date"
                  required
                  value={form.receiptDate}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, receiptDate: e.target.value }))
                  }
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Nr. Bon / Raport Z
                </label>
                <input
                  type="text"
                  value={form.receiptNumber}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, receiptNumber: e.target.value }))
                  }
                  placeholder="Ex: 0042"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Total cu TVA *
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  required
                  value={form.total}
                  onChange={(e) => {
                    const val = e.target.value;
                    setForm((prev) => ({
                      ...prev,
                      total: val,
                      vatAmount: prev.vatManuallyEdited
                        ? prev.vatAmount
                        : recomputeAutoVat(val, prev.vatRate, prev.hasBuyerCui),
                    }));
                  }}
                  placeholder="0.00"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>

              <div className="grid grid-cols-2 gap-2 min-w-0">
                <div className="space-y-1 min-w-0">
                  <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Cotă TVA (%)
                  </label>
                  <select
                    value={form.vatRate}
                    onChange={(e) => {
                      const nextR = e.target.value;
                      setForm((prev) => ({
                        ...prev,
                        vatRate: nextR,
                        vatManuallyEdited: false,
                        vatAmount: recomputeAutoVat(
                          prev.total,
                          nextR,
                          prev.hasBuyerCui
                        ),
                      }));
                    }}
                    className="apple-input w-full h-10 px-2.5 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  >
                    <option value="21">21%</option>
                    <option value="19">19%</option>
                    <option value="11">11%</option>
                    <option value="9">9%</option>
                    <option value="5">5%</option>
                    <option value="0">0%</option>
                  </select>
                </div>

                <div className="space-y-1 min-w-0">
                  <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Suma TVA
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={form.vatAmount}
                    onChange={(e) =>
                      setForm((prev) => ({
                        ...prev,
                        vatAmount: e.target.value,
                        vatManuallyEdited: true,
                      }))
                    }
                    placeholder="0.00"
                    className="apple-input w-full h-10 px-2.5 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Categorie cheltuială
                </label>
                <select
                  value={form.category}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      category: e.target.value as ReceiptCategory,
                    }))
                  }
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                >
                  {CATEGORIES.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Metodă plată
                </label>
                <select
                  value={form.paymentMethod}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      paymentMethod: e.target.value as PaymentMethod,
                    }))
                  }
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                >
                  {PAYMENT_METHODS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {form.paymentMethod === "decont" && (
              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Nume angajat (titular decont) *
                </label>
                <input
                  type="text"
                  required
                  value={form.employeeName}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, employeeName: e.target.value }))
                  }
                  placeholder="Ex: Popescu Andrei"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>
            )}

            <div className="space-y-1 min-w-0">
              <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                Mențiuni / Scop deplasare sau protocol
              </label>
              <input
                type="text"
                value={form.notes}
                onChange={(e) =>
                  setForm((prev) => ({ ...prev, notes: e.target.value }))
                }
                placeholder="Ex: Alimentare auto B-101-ABC deplasare client"
                className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="apple-btn-glass rounded-full h-9 px-4 text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="submit"
                disabled={createMut.isPending || updateMut.isPending}
                className="apple-btn-prominent rounded-full h-9 px-5 text-[13px] font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 touch-manipulation"
              >
                {(createMut.isPending || updateMut.isPending) && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>{form.id ? "Salvează modificările" : "Salvează bonul"}</span>
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Photo Zoom Modal */}
      <Dialog
        open={photoPreview.open}
        onOpenChange={(open) =>
          setPhotoPreview((prev) => ({ ...prev, open, zoom: 1 }))
        }
      >
        <DialogContent className="max-w-2xl max-h-[90dvh] overflow-hidden flex flex-col font-sans">
          <DialogHeader className="flex flex-row items-center justify-between gap-2 pr-8">
            <DialogTitle className="text-[15px] font-semibold truncate">
              {photoPreview.title}
            </DialogTitle>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() =>
                  setPhotoPreview((p) => ({
                    ...p,
                    zoom: Math.max(1, Number((p.zoom - 0.25).toFixed(2))),
                  }))
                }
                title="Micșorează"
                aria-label="Micșorează"
                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer touch-manipulation"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() =>
                  setPhotoPreview((p) => ({
                    ...p,
                    zoom: Math.min(2.5, Number((p.zoom + 0.25).toFixed(2))),
                  }))
                }
                title="Mărește"
                aria-label="Mărește"
                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer touch-manipulation"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
            </div>
          </DialogHeader>
          <div className="flex-1 overflow-auto rounded-xl bg-black/[0.04] dark:bg-white/[0.04] p-3 flex items-center justify-center min-h-[300px]">
            {photoPreview.url && (
              <img
                src={photoPreview.url}
                alt={photoPreview.title}
                style={{ transform: `scale(${photoPreview.zoom})`, transformOrigin: "top center" }}
                className="max-w-full max-h-[68dvh] object-contain rounded-lg transition-transform"
              />
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* PDF Quick Look on Mobile (< 768px) & Modal Preview on Desktop */}
      {pdfPreview.mobile ? (
        <MobilePdfQuickLookSheet
          isOpen={pdfPreview.open}
          onClose={() => setPdfPreview((p) => ({ ...p, open: false }))}
          title={pdfPreview.title}
          pdfUrl={pdfPreview.url}
          filename={pdfPreview.filename}
        />
      ) : (
        <DocumentModalPreview
          isOpen={pdfPreview.open}
          onClose={() => setPdfPreview((p) => ({ ...p, open: false }))}
          title={pdfPreview.title}
          pdfUrl={pdfPreview.url}
          filename={pdfPreview.filename}
        />
      )}

      {/* Delete Confirmation Dialog */}
      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent className="font-sans">
          <AlertDialogHeader>
            <AlertDialogTitle>Ștergi acest bon fiscal?</AlertDialogTitle>
            <AlertDialogDescription>
              Bonul de la{" "}
              <strong className="text-[#1d1d1f] dark:text-white">
                {deleteTarget?.supplierName}
              </strong>{" "}
              ({formatMoney(deleteTarget?.total, deleteTarget?.currency)}) va fi
              eliminat definitiv din decontul lunar.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full">Anulează</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                deleteTarget && deleteMut.mutate({ id: Number(deleteTarget.id) })
              }
              className="rounded-full bg-red-600 hover:bg-red-700 text-white"
            >
              Șterge bonul
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <ReceiptCameraOcrModal
        open={cameraOcrOpen}
        onOpenChange={setCameraOcrOpen}
        onSuccess={() => refetch()}
      />
    </div>
  );
}
