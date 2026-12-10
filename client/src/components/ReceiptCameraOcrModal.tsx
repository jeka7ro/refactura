import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  CheckCircle2,
  CreditCard,
  ExternalLink,
  FileText,
  Link2,
  Loader2,
  RefreshCw,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { trpc } from "@/lib/trpc";

export type OcrDocKind = "fiscal_receipt" | "external_invoice";
export type OcrPaymentMethod = "card" | "cash" | "decont";
export type OcrReceiptCategory =
  | "combustibil"
  | "protocol"
  | "deplasare"
  | "auto"
  | "consumabile"
  | "altele";

export interface ReceiptCameraTargetTx {
  id: number;
  txDate: string;
  amount: number;
  currency: string;
  merchantLabel: string;
  bankName?: string;
  suggestedDocKind?:
    | "external_invoice"
    | "fiscal_receipt"
    | "spv_or_supplier_invoice";
}

interface MatchedBankTxItem {
  id: number;
  statementId: number;
  txDate: string;
  amount: number;
  currency: string;
  bankName: string;
  iban: string | null;
  counterparty: string;
  rawDescription: string;
  operationType: "card" | "plata";
  matchScore: number;
  matchExplanation: string;
}

export interface ReceiptCameraOcrModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetTransaction?: ReceiptCameraTargetTx | null;
  onSuccess?: (result: {
    docKind: OcrDocKind;
    docId: number;
    coupledTransactionId: number | null;
  }) => void;
}

const CATEGORIES: Array<{ id: OcrReceiptCategory; label: string }> = [
  { id: "combustibil", label: "Combustibil" },
  { id: "protocol", label: "Protocol" },
  { id: "deplasare", label: "Deplasare" },
  { id: "auto", label: "Auto & Roviniete" },
  { id: "consumabile", label: "Consumabile" },
  { id: "altele", label: "Altele / SaaS" },
];

const PAYMENT_METHODS: Array<{ id: OcrPaymentMethod; label: string }> = [
  { id: "card", label: "Card firmă" },
  { id: "cash", label: "Numerar" },
  { id: "decont", label: "Decont angajat" },
];

const CURRENCIES = ["RON", "EUR", "USD", "GBP", "CHF"];

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatMoneyRo(amount: number, currency = "RON"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function computeAutoVat(
  totalStr: string,
  rateStr: string,
  docKind: OcrDocKind,
  hasBuyerCui: boolean
): string {
  if (docKind === "fiscal_receipt" && !hasBuyerCui) return "0.00";
  const total = parseFloat(String(totalStr || "").replace(",", "."));
  const rate = parseFloat(String(rateStr || "").replace(",", "."));
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(rate) || rate <= 0) {
    return "0.00";
  }
  const vat = total - total / (1 + rate / 100);
  return (Math.round(vat * 100) / 100).toFixed(2);
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Nu s-a putut citi fișierul selectat."));
    reader.readAsDataURL(file);
  });
}

async function optimizeCaptureFileToBase64(file: File): Promise<{
  dataUrl: string;
  fileName: string;
  mimeType: string;
  isPdf: boolean;
}> {
  const isPdf =
    file.type === "application/pdf" || /\.pdf$/i.test(file.name || "");
  if (isPdf) {
    const dataUrl = await readFileAsDataUrl(file);
    return {
      dataUrl,
      fileName: file.name || "document.pdf",
      mimeType: "application/pdf",
      isPdf: true,
    };
  }

  try {
    const objUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Image decode failed"));
        el.src = objUrl;
      });

      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const longestEdge = Math.max(w, h);
      const needsOptimization =
        file.size > 900 * 1024 || longestEdge > 1800 || !/^image\/(jpeg|png|webp)$/i.test(file.type);

      if (!needsOptimization && w > 0 && h > 0) {
        const rawUrl = await readFileAsDataUrl(file);
        return {
          dataUrl: rawUrl,
          fileName: file.name || "bon.jpg",
          mimeType: file.type || "image/jpeg",
          isPdf: false,
        };
      }

      const scale = longestEdge > 1800 ? 1800 / longestEdge : 1;
      const targetW = Math.max(1, Math.round(w * scale));
      const targetH = Math.max(1, Math.round(h * scale));

      const canvas = document.createElement("canvas");
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas context unavailable");

      ctx.fillStyle = "#FFFFFF";
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(img, 0, 0, targetW, targetH);

      const jpegDataUrl = canvas.toDataURL("image/jpeg", 0.86);
      if (!jpegDataUrl.startsWith("data:image/jpeg;base64,")) {
        throw new Error("Canvas JPEG export unsupported");
      }

      const stem = (file.name || "bon").replace(/\.[^.]+$/, "") || "bon";
      return {
        dataUrl: jpegDataUrl,
        fileName: `${stem}.jpg`,
        mimeType: "image/jpeg",
        isPdf: false,
      };
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  } catch {
    const fallbackDataUrl = await readFileAsDataUrl(file);
    return {
      dataUrl: fallbackDataUrl,
      fileName: file.name || "bon.jpg",
      mimeType: file.type || "image/jpeg",
      isPdf: false,
    };
  }
}

interface ReviewFormState {
  docKind: OcrDocKind;
  supplierName: string;
  supplierCui: string;
  receiptNumber: string;
  receiptDate: string;
  total: string;
  vatRate: string;
  vatAmount: string;
  currency: string;
  hasBuyerCui: boolean;
  paymentMethod: OcrPaymentMethod;
  employeeName: string;
  category: OcrReceiptCategory;
  notes: string;
  vatManuallyEdited: boolean;
}

const INITIAL_REVIEW_FORM: ReviewFormState = {
  docKind: "fiscal_receipt",
  supplierName: "",
  supplierCui: "",
  receiptNumber: "",
  receiptDate: "",
  total: "",
  vatRate: "21",
  vatAmount: "0.00",
  currency: "RON",
  hasBuyerCui: true,
  paymentMethod: "card",
  employeeName: "",
  category: "combustibil",
  notes: "",
  vatManuallyEdited: false,
};

export default function ReceiptCameraOcrModal({
  open,
  onOpenChange,
  targetTransaction = null,
  onSuccess,
}: ReceiptCameraOcrModalProps) {
  const utils = trpc.useUtils();
  const ft = (trpc as any).fiscalAndTransport;

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [stage, setStage] = useState<"idle" | "scanning" | "review">("idle");
  const [dragActive, setDragActive] = useState(false);
  const [localPreviewDataUrl, setLocalPreviewDataUrl] = useState<string>("");
  const [isPdfPreview, setIsPdfPreview] = useState(false);

  const [uploadedMeta, setUploadedMeta] = useState<{
    fileUrl: string;
    fileName: string;
    fileType: string;
    confidence: number;
    ocrEngine: "gemini_vision" | "deterministic_fallback";
    summaryLine: string | null;
  } | null>(null);

  const [form, setForm] = useState<ReviewFormState>(INITIAL_REVIEW_FORM);
  const [matchedTransactions, setMatchedTransactions] = useState<
    MatchedBankTxItem[]
  >([]);
  const [coupleEnabled, setCoupleEnabled] = useState(true);
  const [selectedTxId, setSelectedTxId] = useState<string>("none");

  const resetModalState = useCallback(() => {
    setStage("idle");
    setDragActive(false);
    setLocalPreviewDataUrl("");
    setIsPdfPreview(false);
    setUploadedMeta(null);
    setForm(INITIAL_REVIEW_FORM);
    setMatchedTransactions([]);
    setCoupleEnabled(true);
    setSelectedTxId(targetTransaction ? String(targetTransaction.id) : "none");
  }, [targetTransaction]);

  useEffect(() => {
    if (!open) {
      resetModalState();
    } else if (targetTransaction && stage === "idle") {
      setSelectedTxId(String(targetTransaction.id));
      setCoupleEnabled(true);
    }
  }, [open, targetTransaction, resetModalState, stage]);

  const scanMut = ft.scanReceiptAiOcr.useMutation();
  const saveMut = ft.saveScannedDocAndCoupleBank.useMutation({
    onSuccess: async (res: {
      success: boolean;
      docKind: OcrDocKind;
      docId: number;
      coupledTransactionId: number | null;
    }) => {
      await Promise.all([
        (utils as any).fiscalAndTransport?.listReceipts
          ?.invalidate?.()
          .catch(() => {}),
        (utils as any).missingBankDocs?.list?.invalidate?.().catch(() => {}),
        utils.invoiceArchive?.list?.invalidate?.().catch(() => {}),
        utils.invoiceArchive?.stats?.invalidate?.().catch(() => {}),
        (utils as any).invoices?.listArchive?.invalidate?.().catch(() => {}),
        utils.bankStatements?.listTransactions?.invalidate?.().catch(() => {}),
        (utils as any).vatCashFlowRadar?.getRadar
          ?.invalidate?.()
          .catch(() => {}),
      ]);

      toast.success(
        res.coupledTransactionId
          ? "Documentul a fost salvat și cuplat automat cu plata din bancă."
          : res.docKind === "external_invoice"
            ? "Factura externă a fost salvată în arhivă."
            : "Bonul fiscal a fost salvat."
      );
      onSuccess?.({
        docKind: res.docKind,
        docId: res.docId,
        coupledTransactionId: res.coupledTransactionId,
      });
      onOpenChange(false);
    },
    onError: (err: any) => {
      toast.error(err?.message || "Nu s-a putut salva documentul scanat.");
    },
  });

  const handleProcessFile = useCallback(
    async (file: File | null) => {
      if (!file) return;
      if (file.size > 20 * 1024 * 1024) {
        toast.error("Fișierul depășește 20 MB. Alege o fotografie sau un PDF mai mic.");
        return;
      }

      setStage("scanning");
      try {
        const optimized = await optimizeCaptureFileToBase64(file);
        setIsPdfPreview(optimized.isPdf);
        setLocalPreviewDataUrl(optimized.isPdf ? "" : optimized.dataUrl);

        const res = await scanMut.mutateAsync({
          fileName: optimized.fileName,
          mimeType: optimized.mimeType,
          fileBase64: optimized.dataUrl,
          targetTransactionId: targetTransaction?.id || undefined,
        });

        const ext = res?.extracted || {};
        const resolvedDocKind: OcrDocKind =
          ext.docKind === "external_invoice"
            ? "external_invoice"
            : targetTransaction?.suggestedDocKind === "external_invoice" &&
                ext.ocrEngine === "deterministic_fallback"
              ? "external_invoice"
              : "fiscal_receipt";

        const totalNum = Number(ext.total) || 0;
        const vatNum = Number(ext.vatAmount) || 0;
        const rateNum =
          ext.vatRate !== undefined && ext.vatRate !== null
            ? Number(ext.vatRate)
            : resolvedDocKind === "external_invoice"
              ? 0
              : 21;

        setUploadedMeta({
          fileUrl: res.fileUrl,
          fileName: res.fileName || optimized.fileName,
          fileType: res.fileType || (optimized.isPdf ? "pdf" : "image"),
          confidence: Number(ext.confidence) || 0,
          ocrEngine: ext.ocrEngine || "deterministic_fallback",
          summaryLine: ext.summaryLine || null,
        });

        setForm({
          docKind: resolvedDocKind,
          supplierName: ext.supplierName || "",
          supplierCui: ext.supplierCui || "",
          receiptNumber: ext.receiptNumber || "",
          receiptDate: ext.receiptDate || "",
          total: totalNum > 0 ? totalNum.toFixed(2) : "",
          vatRate: String(rateNum),
          vatAmount: vatNum >= 0 ? vatNum.toFixed(2) : "0.00",
          currency: ext.currency || "RON",
          hasBuyerCui:
            typeof ext.hasBuyerCui === "boolean" ? ext.hasBuyerCui : true,
          paymentMethod: (ext.paymentMethod as OcrPaymentMethod) || "card",
          employeeName: "",
          category: (ext.category as OcrReceiptCategory) || "altele",
          notes: ext.summaryLine || "",
          vatManuallyEdited: vatNum > 0,
        });

        const serverMatches: MatchedBankTxItem[] = Array.isArray(
          res?.matchedTransactions
        )
          ? res.matchedTransactions
          : [];

        // Guarantee targetTransaction is selectable even if DB list had no other rows
        let finalMatches = serverMatches;
        if (
          targetTransaction &&
          !serverMatches.some((m) => m.id === targetTransaction.id)
        ) {
          finalMatches = [
            {
              id: targetTransaction.id,
              statementId: 0,
              txDate: targetTransaction.txDate,
              amount: targetTransaction.amount,
              currency: targetTransaction.currency,
              bankName: targetTransaction.bankName || "Extras Bancar",
              iban: null,
              counterparty: targetTransaction.merchantLabel,
              rawDescription: targetTransaction.merchantLabel,
              operationType: "card",
              matchScore: 200,
              matchExplanation: "Plata selectată pentru atașare",
            },
            ...serverMatches,
          ];
        }

        setMatchedTransactions(finalMatches);
        if (targetTransaction) {
          setCoupleEnabled(true);
          setSelectedTxId(String(targetTransaction.id));
        } else if (res?.bestMatch?.id) {
          setCoupleEnabled(true);
          setSelectedTxId(String(res.bestMatch.id));
        } else if (finalMatches.length > 0) {
          setCoupleEnabled(true);
          setSelectedTxId(String(finalMatches[0].id));
        } else {
          setCoupleEnabled(false);
          setSelectedTxId("none");
        }

        setStage("review");
      } catch (err: any) {
        toast.error(
          err?.message || "Scanarea documentului a eșuat. Încearcă din nou."
        );
        setStage("idle");
      }
    },
    [scanMut, targetTransaction]
  );

  const activeSelectedMatch = useMemo(() => {
    if (!coupleEnabled || selectedTxId === "none") return null;
    const idNum = Number(selectedTxId);
    return matchedTransactions.find((m) => m.id === idNum) || null;
  }, [coupleEnabled, selectedTxId, matchedTransactions]);

  const effectiveCoupleTransactionId =
    coupleEnabled && selectedTxId !== "none" && Number(selectedTxId) > 0
      ? Number(selectedTxId)
      : null;

  const handleSubmitSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!uploadedMeta?.fileUrl) {
      toast.error("Scanează sau încarcă mai întâi fotografia ori PDF-ul.");
      return;
    }
    if (!form.supplierName.trim()) {
      toast.error("Completează numele comerciantului / furnizorului.");
      return;
    }
    if (!form.receiptDate.trim()) {
      toast.error("Selectează data documentului.");
      return;
    }
    const parsedTotal = parseFloat(form.total.replace(",", "."));
    if (!Number.isFinite(parsedTotal) || parsedTotal <= 0) {
      toast.error("Completează suma totală a documentului (> 0).");
      return;
    }
    if (
      form.docKind === "fiscal_receipt" &&
      form.paymentMethod === "decont" &&
      !form.employeeName.trim()
    ) {
      toast.error("Completează numele angajatului pentru decont.");
      return;
    }

    const parsedVat = parseFloat((form.vatAmount || "0").replace(",", "."));
    const parsedRate = parseFloat((form.vatRate || "0").replace(",", "."));

    saveMut.mutate({
      docKind: form.docKind,
      supplierName: form.supplierName.trim(),
      supplierCui: form.supplierCui.trim() || null,
      receiptNumber: form.receiptNumber.trim() || null,
      receiptDate: form.receiptDate.trim(),
      total: parsedTotal,
      vatAmount: Number.isFinite(parsedVat) && parsedVat >= 0 ? parsedVat : 0,
      vatRate: Number.isFinite(parsedRate) && parsedRate >= 0 ? parsedRate : 0,
      currency: form.currency || "RON",
      hasBuyerCui: form.hasBuyerCui,
      paymentMethod: form.paymentMethod,
      employeeName:
        form.paymentMethod === "decont" ? form.employeeName.trim() : null,
      category: form.category,
      fileUrl: uploadedMeta.fileUrl,
      fileName: uploadedMeta.fileName,
      fileType: uploadedMeta.fileType,
      notes: form.notes.trim() || null,
      coupleTransactionId: effectiveCoupleTransactionId,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="sm:max-w-2xl p-0 overflow-hidden gap-0 rounded-2xl max-h-[92dvh] flex flex-col overscroll-contain bg-[#f5f5f7] dark:bg-[#141416] border border-black/[0.08] dark:border-white/[0.12] font-sans"
      >
        {/* Hidden Camera & File Upload Inputs */}
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0] || null;
            e.target.value = "";
            handleProcessFile(f);
          }}
        />
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,application/pdf,.pdf"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0] || null;
            e.target.value = "";
            handleProcessFile(f);
          }}
        />

        {/* Pinned Non-Wrapping Apple HIG Modal Header */}
        <div className="px-4 sm:px-5 py-3.5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08] flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-[17px] sm:text-[18px] font-bold tracking-[-0.02em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-snug truncate">
              Scanare AI Bon & Factură
            </DialogTitle>
            <DialogDescription
              className={
                targetTransaction
                  ? "text-[12.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5 truncate font-sans tabular-nums"
                  : "sr-only"
              }
            >
              {targetTransaction
                ? `Plată ${formatDateRo(targetTransaction.txDate)} · -${formatMoneyRo(targetTransaction.amount, targetTransaction.currency)} · ${targetTransaction.merchantLabel}`
                : "Fotografiază bonul fiscal sau încarcă PDF-ul facturii pentru extragere AI și cuplare automată cu banca."}
            </DialogDescription>
          </div>

          <button
            type="button"
            onClick={() => onOpenChange(false)}
            title="Închide"
            aria-label="Închide"
            className="w-8 h-8 rounded-full bg-black/[0.05] hover:bg-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.14] text-[#6e6e73] dark:text-[#98989d] hover:text-[#1d1d1f] dark:hover:text-white inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto overscroll-contain p-4 sm:p-5 min-w-0">
          {stage === "idle" && (
            <div className="space-y-3.5 min-w-0">
              {/* Two Instant Capture Triggers */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => cameraInputRef.current?.click()}
                  style={{
                    backgroundColor: "var(--tenant-theme-color, #0071e3)",
                  }}
                  className="rounded-2xl p-4 sm:p-5 text-white shadow-sm hover:opacity-95 flex flex-col items-center justify-center text-center gap-2.5 cursor-pointer touch-manipulation transition-opacity min-w-0"
                >
                  <div className="w-11 h-11 rounded-full bg-white/20 flex items-center justify-center shrink-0">
                    <Camera className="w-5 h-5 text-white" />
                  </div>
                  <div className="space-y-0.5 min-w-0">
                    <div className="text-[14.5px] font-bold tracking-[-0.01em]">
                      Fotografiază cu Camera
                    </div>
                    <div className="text-[12px] text-white/85">
                      Deschide direct camera telefonului (bon benzinărie, restaurant, POS)
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="apple-surface rounded-2xl p-4 sm:p-5 hover:bg-black/[0.02] dark:hover:bg-white/[0.04] flex flex-col items-center justify-center text-center gap-2.5 cursor-pointer touch-manipulation transition-colors min-w-0"
                >
                  <div className="w-11 h-11 rounded-full bg-[#0071e3]/10 dark:bg-[#0a84ff]/20 flex items-center justify-center shrink-0">
                    <Upload className="w-5 h-5 text-[#0071e3] dark:text-[#409cff]" />
                  </div>
                  <div className="space-y-0.5 min-w-0">
                    <div className="text-[14.5px] font-bold tracking-[-0.01em] text-[#1d1d1f] dark:text-[#f5f5f7]">
                      Încarcă Poză sau PDF
                    </div>
                    <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                      Alege din galerie ori PDF factură externă (OpenAI, Amazon, MOL)
                    </div>
                  </div>
                </button>
              </div>

              {/* Desktop Drag & Drop Zone */}
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setDragActive(true);
                }}
                onDragLeave={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setDragActive(false);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setDragActive(false);
                  const dropped = e.dataTransfer?.files?.[0] || null;
                  handleProcessFile(dropped);
                }}
                onClick={() => fileInputRef.current?.click()}
                className={`rounded-2xl border border-dashed px-4 py-5 text-center transition-colors cursor-pointer touch-manipulation ${
                  dragActive
                    ? "border-[#0071e3] bg-[#0071e3]/[0.06]"
                    : "border-black/[0.14] dark:border-white/[0.16] bg-white/60 dark:bg-white/[0.02]"
                }`}
              >
                <p className="text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Sau trage aici o fotografie (JPG, PNG, WEBP) ori un PDF
                </p>
                <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                  AI-ul extrage automat comerciantul, CUI-ul, TVA-ul și caută plata corespunzătoare în extrasele bancare
                </p>
              </div>
            </div>
          )}

          {stage === "scanning" && (
            <div className="apple-surface rounded-2xl p-6 flex flex-col items-center justify-center text-center gap-4 min-h-[260px]">
              {localPreviewDataUrl ? (
                <div className="relative w-28 h-36 rounded-xl overflow-hidden border border-black/[0.08] dark:border-white/[0.12] shadow-sm bg-black/[0.03]">
                  <img
                    src={localPreviewDataUrl}
                    alt="Previzualizare scanare"
                    className="w-full h-full object-cover opacity-85"
                  />
                  <div className="absolute inset-0 bg-black/25 flex items-center justify-center">
                    <Loader2 className="w-7 h-7 animate-spin text-white" />
                  </div>
                </div>
              ) : (
                <div className="w-14 h-14 rounded-2xl bg-[#0071e3]/12 dark:bg-[#0a84ff]/20 flex items-center justify-center">
                  <Loader2 className="w-7 h-7 animate-spin text-[#0071e3] dark:text-[#409cff]" />
                </div>
              )}

              <div className="space-y-1 max-w-md">
                <p className="text-[14.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  AI-ul citește bonul și caută plata în extrasele bancare...
                </p>
                <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                  Verificăm CUI-ul firmei, cota de TVA și tranzacțiile POS / card decontate
                </p>
              </div>
            </div>
          )}

          {stage === "review" && (
            <form
              id="receipt-ai-ocr-review-form"
              onSubmit={handleSubmitSave}
              className="space-y-4 min-w-0"
            >
              {/* Compact Rescan Bar */}
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-semibold bg-[#0071e3]/10 text-[#0071e3] dark:bg-[#0a84ff]/20 dark:text-[#64d2ff] font-sans tabular-nums">
                  <Sparkles className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {uploadedMeta?.ocrEngine === "gemini_vision"
                      ? `AI Vision · ${uploadedMeta.confidence}% încredere`
                      : "Extragere asistată · Verifică câmpurile"}
                  </span>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                    title="Fotografiază din nou cu camera"
                    aria-label="Fotografiază din nou cu camera"
                    className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                  >
                    <Camera className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="apple-btn-glass h-8 px-3 rounded-full text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Rescanează altă poză / PDF</span>
                  </button>
                </div>
              </div>

              {/* Responsive 12-Col Side-by-Side Layout */}
              <div className="grid grid-cols-1 md:grid-cols-12 gap-3.5 min-w-0">
                {/* Left Column (Preview + DocKind + Buyer CUI Toggle) */}
                <div className="md:col-span-5 space-y-3 min-w-0">
                  <div className="apple-surface rounded-2xl p-2.5 flex flex-col items-center justify-center min-h-[180px] overflow-hidden">
                    {!isPdfPreview && (localPreviewDataUrl || uploadedMeta?.fileUrl) ? (
                      <a
                        href={uploadedMeta?.fileUrl || localPreviewDataUrl}
                        target="_blank"
                        rel="noreferrer"
                        title="Deschide imaginea la dimensiune completă"
                        className="w-full flex items-center justify-center"
                      >
                        <img
                          src={localPreviewDataUrl || uploadedMeta?.fileUrl}
                          alt={uploadedMeta?.fileName || "Bon scanat"}
                          className="max-h-[210px] w-auto object-contain rounded-xl"
                        />
                      </a>
                    ) : (
                      <div className="py-5 px-3 text-center space-y-2 min-w-0 w-full">
                        <div className="w-11 h-11 mx-auto rounded-2xl bg-[#0071e3]/10 dark:bg-[#0a84ff]/20 flex items-center justify-center">
                          <FileText className="w-5 h-5 text-[#0071e3] dark:text-[#409cff]" />
                        </div>
                        <p className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                          {uploadedMeta?.fileName || "Document.pdf"}
                        </p>
                        {uploadedMeta?.fileUrl && (
                          <a
                            href={uploadedMeta.fileUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-[12px] font-semibold text-[#0071e3] dark:text-[#409cff] hover:underline"
                          >
                            <span>Deschide PDF</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Segmented Pill: Bon Fiscal vs Factură Externă */}
                  <div className="apple-surface p-1 rounded-full grid grid-cols-2 gap-1">
                    {(
                      [
                        { id: "fiscal_receipt", label: "Bon Fiscal" },
                        { id: "external_invoice", label: "Factură Externă" },
                      ] as const
                    ).map((seg) => {
                      const active = form.docKind === seg.id;
                      return (
                        <button
                          key={seg.id}
                          type="button"
                          onClick={() =>
                            setForm((prev) => {
                              const nextRate =
                                seg.id === "external_invoice" && prev.vatRate === "21"
                                  ? "0"
                                  : seg.id === "fiscal_receipt" && prev.vatRate === "0"
                                    ? "21"
                                    : prev.vatRate;
                              return {
                                ...prev,
                                docKind: seg.id,
                                vatRate: nextRate,
                                vatAmount: prev.vatManuallyEdited
                                  ? prev.vatAmount
                                  : computeAutoVat(
                                      prev.total,
                                      nextRate,
                                      seg.id,
                                      prev.hasBuyerCui
                                    ),
                              };
                            })
                          }
                          style={
                            active
                              ? {
                                  backgroundColor:
                                    "var(--tenant-theme-color, #0071e3)",
                                }
                              : undefined
                          }
                          className={`h-8 px-2.5 rounded-full text-[12px] font-semibold transition-all cursor-pointer touch-manipulation truncate ${
                            active
                              ? "text-white shadow-xs"
                              : "text-[#1d1d1f] dark:text-[#e5e5ea]"
                          }`}
                        >
                          {seg.label}
                        </button>
                      );
                    })}
                  </div>

                  {/* CUI firmă pe bon Switch */}
                  {form.docKind === "fiscal_receipt" && (
                    <div className="apple-surface p-3 rounded-2xl flex items-center justify-between gap-2.5 min-w-0">
                      <div className="min-w-0">
                        <div className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
                          CUI firmă pe bon
                        </div>
                        <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate">
                          Deductibil TVA / SAGA XML
                        </div>
                      </div>
                      <Switch
                        checked={form.hasBuyerCui}
                        onCheckedChange={(checked) =>
                          setForm((prev) => ({
                            ...prev,
                            hasBuyerCui: checked,
                            vatAmount: prev.vatManuallyEdited
                              ? prev.vatAmount
                              : computeAutoVat(
                                  prev.total,
                                  prev.vatRate,
                                  prev.docKind,
                                  checked
                                ),
                          }))
                        }
                      />
                    </div>
                  )}
                </div>

                {/* Right Column (Editable Extracted Fields) */}
                <div className="md:col-span-7 apple-surface rounded-2xl p-3.5 space-y-2.5 min-w-0">
                  <div className="space-y-1 min-w-0">
                    <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                      Comerciant / Furnizor *
                    </label>
                    <input
                      type="text"
                      required
                      value={form.supplierName}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, supplierName: e.target.value }))
                      }
                      placeholder="Ex: MOL România / OpenAI"
                      className="apple-input w-full min-w-0 h-9 px-3 rounded-xl text-[16px] sm:text-[13.5px] touch-manipulation"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 min-w-0">
                    <div className="space-y-1 min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        CUI / Cod TVA
                      </label>
                      <input
                        type="text"
                        value={form.supplierCui}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, supplierCui: e.target.value }))
                        }
                        placeholder="Ex: RO7745470"
                        className="apple-input w-full min-w-0 h-9 px-2.5 rounded-xl text-[16px] sm:text-[13.5px] font-sans tabular-nums touch-manipulation"
                      />
                    </div>

                    <div className="space-y-1 min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        Nr. bon / factură
                      </label>
                      <input
                        type="text"
                        value={form.receiptNumber}
                        onChange={(e) =>
                          setForm((p) => ({
                            ...p,
                            receiptNumber: e.target.value,
                          }))
                        }
                        placeholder="Ex: 0042"
                        className="apple-input w-full min-w-0 h-9 px-2.5 rounded-xl text-[16px] sm:text-[13.5px] font-sans tabular-nums touch-manipulation"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 min-w-0">
                    <div className="space-y-1 min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        Data documentului *
                      </label>
                      <input
                        type="date"
                        required
                        value={form.receiptDate}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, receiptDate: e.target.value }))
                        }
                        className="apple-input w-full min-w-0 h-9 px-2.5 rounded-xl text-[16px] sm:text-[13.5px] font-sans tabular-nums touch-manipulation"
                      />
                    </div>

                    <div className="space-y-1 min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        Monedă
                      </label>
                      <select
                        value={form.currency}
                        onChange={(e) =>
                          setForm((p) => ({ ...p, currency: e.target.value }))
                        }
                        className="apple-input w-full min-w-0 h-9 px-2.5 rounded-xl text-[16px] sm:text-[13.5px] font-sans tabular-nums touch-manipulation"
                      >
                        {CURRENCIES.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="grid grid-cols-12 gap-2 min-w-0">
                    <div className="col-span-5 space-y-1 min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        Total *
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0.01"
                        required
                        value={form.total}
                        onChange={(e) => {
                          const val = e.target.value;
                          setForm((p) => ({
                            ...p,
                            total: val,
                            vatAmount: p.vatManuallyEdited
                              ? p.vatAmount
                              : computeAutoVat(
                                  val,
                                  p.vatRate,
                                  p.docKind,
                                  p.hasBuyerCui
                                ),
                          }));
                        }}
                        placeholder="0.00"
                        className="apple-input w-full min-w-0 h-9 px-2.5 rounded-xl text-[16px] sm:text-[13.5px] font-bold font-sans tabular-nums touch-manipulation"
                      />
                    </div>

                    <div className="col-span-3 space-y-1 min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        TVA %
                      </label>
                      <select
                        value={form.vatRate}
                        onChange={(e) => {
                          const rate = e.target.value;
                          setForm((p) => ({
                            ...p,
                            vatRate: rate,
                            vatManuallyEdited: false,
                            vatAmount: computeAutoVat(
                              p.total,
                              rate,
                              p.docKind,
                              p.hasBuyerCui
                            ),
                          }));
                        }}
                        className="apple-input w-full min-w-0 h-9 px-2 rounded-xl text-[16px] sm:text-[13.5px] font-sans tabular-nums touch-manipulation"
                      >
                        <option value="21">21%</option>
                        <option value="19">19%</option>
                        <option value="11">11%</option>
                        <option value="9">9%</option>
                        <option value="5">5%</option>
                        <option value="0">0%</option>
                      </select>
                    </div>

                    <div className="col-span-4 space-y-1 min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        Suma TVA
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={form.vatAmount}
                        onChange={(e) =>
                          setForm((p) => ({
                            ...p,
                            vatAmount: e.target.value,
                            vatManuallyEdited: true,
                          }))
                        }
                        placeholder="0.00"
                        className="apple-input w-full min-w-0 h-9 px-2.5 rounded-xl text-[16px] sm:text-[13.5px] font-sans tabular-nums touch-manipulation"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 min-w-0">
                    <div className="space-y-1 min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        Categorie
                      </label>
                      <select
                        value={form.category}
                        onChange={(e) =>
                          setForm((p) => ({
                            ...p,
                            category: e.target.value as OcrReceiptCategory,
                          }))
                        }
                        className="apple-input w-full min-w-0 h-9 px-2.5 rounded-xl text-[16px] sm:text-[13.5px] touch-manipulation"
                      >
                        {CATEGORIES.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="space-y-1 min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        Metodă plată
                      </label>
                      <select
                        value={form.paymentMethod}
                        onChange={(e) =>
                          setForm((p) => ({
                            ...p,
                            paymentMethod: e.target.value as OcrPaymentMethod,
                          }))
                        }
                        className="apple-input w-full min-w-0 h-9 px-2.5 rounded-xl text-[16px] sm:text-[13.5px] touch-manipulation"
                      >
                        {PAYMENT_METHODS.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {form.docKind === "fiscal_receipt" &&
                    form.paymentMethod === "decont" && (
                      <div className="space-y-1 min-w-0">
                        <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                          Nume angajat (titular decont) *
                        </label>
                        <input
                          type="text"
                          required
                          value={form.employeeName}
                          onChange={(e) =>
                            setForm((p) => ({
                              ...p,
                              employeeName: e.target.value,
                            }))
                          }
                          placeholder="Ex: Popescu Andrei"
                          className="apple-input w-full min-w-0 h-9 px-3 rounded-xl text-[16px] sm:text-[13.5px] touch-manipulation"
                        />
                      </div>
                    )}
                </div>
              </div>

              {/* Smart Bank POS Auto-Match Highlight Card */}
              {matchedTransactions.length > 0 && (
                <div className="rounded-2xl border border-emerald-500/30 bg-emerald-500/[0.08] dark:bg-emerald-500/[0.12] p-3.5 space-y-2.5 min-w-0">
                  <div className="flex items-center justify-between gap-2.5 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="w-7 h-7 rounded-full bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
                        {activeSelectedMatch?.operationType === "card" ? (
                          <CreditCard className="w-3.5 h-3.5" />
                        ) : (
                          <Link2 className="w-3.5 h-3.5" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <div className="text-[13px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                          Cuplează automat cu plata din bancă
                        </div>
                        {activeSelectedMatch?.matchExplanation && (
                          <div className="text-[11.5px] text-emerald-800 dark:text-emerald-300 truncate font-sans tabular-nums">
                            {activeSelectedMatch.matchExplanation}
                          </div>
                        )}
                      </div>
                    </div>

                    <Switch
                      checked={coupleEnabled && selectedTxId !== "none"}
                      onCheckedChange={(checked) => {
                        setCoupleEnabled(checked);
                        if (
                          checked &&
                          selectedTxId === "none" &&
                          matchedTransactions[0]
                        ) {
                          setSelectedTxId(String(matchedTransactions[0].id));
                        }
                      }}
                    />
                  </div>

                  <select
                    value={coupleEnabled ? selectedTxId : "none"}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === "none") {
                        setCoupleEnabled(false);
                        setSelectedTxId("none");
                      } else {
                        setCoupleEnabled(true);
                        setSelectedTxId(val);
                      }
                    }}
                    aria-label="Selectează plata bancară pentru cuplare"
                    className="w-full min-w-0 h-10 px-3 rounded-xl bg-white dark:bg-[#1c1c1e] border border-black/[0.09] dark:border-white/[0.14] text-[#1d1d1f] dark:text-[#f5f5f7] text-[16px] sm:text-[13.5px] font-medium font-sans tabular-nums touch-manipulation"
                  >
                    {matchedTransactions.map((tx) => {
                      const labelDesc =
                        tx.counterparty ||
                        tx.rawDescription.slice(0, 48) ||
                        "Plată POS";
                      return (
                        <option key={tx.id} value={String(tx.id)}>
                          {formatDateRo(tx.txDate)} · -
                          {formatMoneyRo(tx.amount, tx.currency)} · {labelDesc} (
                          {tx.bankName})
                        </option>
                      );
                    })}
                    <option value="none">Fără cuplare bancară</option>
                  </select>
                </div>
              )}
            </form>
          )}
        </div>

        {/* Footer */}
        {stage === "review" && (
          <div className="px-4 sm:px-5 py-3 bg-white dark:bg-[#1c1c1e] border-t border-black/[0.06] dark:border-white/[0.08] flex items-center justify-end gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="apple-btn-glass h-9 px-4 rounded-full text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              Anulează
            </button>

            <button
              type="submit"
              form="receipt-ai-ocr-review-form"
              disabled={saveMut.isPending}
              style={{
                backgroundColor: "var(--tenant-theme-color, #0071e3)",
              }}
              className="h-9 px-5 rounded-full text-[13px] font-semibold text-white shadow-sm hover:opacity-95 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 touch-manipulation"
            >
              {saveMut.isPending ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5" />
              )}
              <span>
                {effectiveCoupleTransactionId
                  ? "Salvează și Cuplează cu Plata"
                  : "Salvează Documentul"}
              </span>
            </button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
