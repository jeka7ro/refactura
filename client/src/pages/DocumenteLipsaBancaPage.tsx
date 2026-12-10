import { useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  Eye,
  FileSpreadsheet,
  FileText,
  Landmark,
  Link2,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldOff,
  Upload,
} from "lucide-react";
import * as XLSX from "xlsx";
import { toast } from "sonner";
import DocumentModalPreview from "@/components/DocumentModalPreview";
import ReceiptCameraOcrModal, {
  type ReceiptCameraTargetTx,
} from "@/components/ReceiptCameraOcrModal";
import { buildAuthenticatedPdfFetchInit } from "@/components/MobilePdfCanvasViewer";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { useTableSort } from "@/hooks/useTableSort";
import { trpc } from "@/lib/trpc";

type SuggestedDocKind =
  | "external_invoice"
  | "fiscal_receipt"
  | "spv_or_supplier_invoice";

type TxDocStatus = "missing" | "matched" | "exempt";

interface MatchedDocInfo {
  source: "spv" | "external" | "receipt" | "manual";
  id: number;
  number: string;
  partnerName: string;
  amount: number;
  currency: string;
  docKind?: "archive" | "receipt";
  issueDate?: string | null;
  fileUrl?: string | null;
}

interface MissingBankTxRow {
  transactionId: number;
  statementId: number;
  statementFileUrl: string | null;
  statementFileName: string | null;
  txDate: string;
  month: string;
  bankName: string;
  iban: string | null;
  currency: string;
  amount: number;
  amountRonApprox: number;
  operationType: "card" | "plata";
  merchantName: string;
  merchantToken: string | null;
  counterpartyCui: string | null;
  rawDescription: string;
  reference: string | null;
  suggestedDocKind: SuggestedDocKind;
  status: TxDocStatus;
  isManualResolution: boolean;
  resolutionNote: string | null;
  matchedDoc: MatchedDocInfo | null;
}

interface CandidateDocItem {
  id: number;
  docKind: "archive" | "receipt";
  source: "spv" | "external" | "receipt";
  number: string;
  partnerName: string;
  partnerCui: string | null;
  merchantToken: string | null;
  issueDate: string;
  amount: number;
  amountRonApprox: number;
  currency: string;
  fileUrl: string | null;
}

interface MissingBankDocsResponse {
  transactions: MissingBankTxRow[];
  months: string[];
  archiveDocs: CandidateDocItem[];
  receiptDocs: CandidateDocItem[];
  bnrRates: Record<string, number>;
  summary: {
    totalCommercialCount: number;
    missingCount: number;
    matchedCount: number;
    exemptCount: number;
    missingCardCount: number;
    coveragePercent: number;
    missingByCurrency: Record<string, number>;
    missingTotalRonApprox: number;
  };
}

type ReceiptCategory =
  | "combustibil"
  | "protocol"
  | "deplasare"
  | "auto"
  | "consumabile"
  | "altele";

interface QuickUploadFormState {
  targetKind: "external_invoice" | "fiscal_receipt";
  fileUrl: string;
  fileKey: string;
  fileName: string;
  fileType: "pdf" | "xml" | "other";
  fileSize: number;
  partnerName: string;
  partnerCui: string;
  docNumber: string;
  docDate: string;
  total: string;
  currency: string;
  vatRate: string;
  vatAmount: string;
  hasBuyerCui: boolean;
  category: ReceiptCategory;
  notes: string;
}

const RECEIPT_CATEGORIES: Array<{ value: ReceiptCategory; label: string }> = [
  { value: "combustibil", label: "Combustibil" },
  { value: "protocol", label: "Protocol" },
  { value: "deplasare", label: "Deplasare" },
  { value: "auto", label: "Auto & Roviniete" },
  { value: "consumabile", label: "Consumabile" },
  { value: "altele", label: "Altele / SaaS" },
];

const EXEMPT_REASON_PRESETS = [
  "Taxă / Timbru fiscal fără factură",
  "Transfer intern între conturi",
  "Comision procesator plăți",
  "Operațiune bancară scutită de document",
];

const SUGGESTED_KIND_LABELS: Record<SuggestedDocKind, string> = {
  external_invoice: "Factură Externă",
  fiscal_receipt: "Bon Fiscal (cu CUI)",
  spv_or_supplier_invoice: "Factură SPV / Furnizor",
};

function formatMoneyRo(amount: number, currency = "RON"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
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

function formatMonthRo(ym: string): string {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || "—";
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(y, m - 1, 1);
  const label = d.toLocaleDateString("ro-RO", {
    month: "long",
    year: "numeric",
  });
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function maskCompactIban(iban?: string | null): string {
  if (!iban) return "";
  const clean = iban.replace(/\s+/g, "").toUpperCase();
  if (clean.length <= 10) return clean;
  return `${clean.slice(0, 6)}…${clean.slice(-4)}`;
}

function inferDefaultCategory(merchantName: string): ReceiptCategory {
  const upper = merchantName.toUpperCase();
  if (/\b(OMV|PETROM|ROMPETROL|MOL|SOCAR|LUKOIL|GAZPROM)\b/.test(upper)) {
    return "combustibil";
  }
  if (/\b(CNAIR|ROVINIETE|EROVINIETA)\b/.test(upper)) {
    return "auto";
  }
  if (/\b(UBER|BOLT|BOOKING|AIRBNB|TAROM|WIZZ)\b/.test(upper)) {
    return "deplasare";
  }
  if (/\b(MEGA IMAGE|STARBUCKS|RESTAURANT|CAFE)\b/.test(upper)) {
    return "protocol";
  }
  if (/\b(DEDEMAN|LIDL|KAUFLAND|CARREFOUR|LEROY|HORNBACH)\b/.test(upper)) {
    return "consumabile";
  }
  return "altele";
}

function computeVatFromGross(gross: number, vatRate: number): number {
  if (!Number.isFinite(gross) || gross <= 0 || !Number.isFinite(vatRate) || vatRate <= 0) {
    return 0;
  }
  return Math.round((gross - gross / (1 + vatRate / 100)) * 100) / 100;
}

function diffDaysAbs(isoA?: string | null, isoB?: string | null): number {
  if (!isoA || !isoB) return 999;
  const msA = Date.parse(`${isoA.slice(0, 10)}T00:00:00Z`);
  const msB = Date.parse(`${isoB.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(msA) || !Number.isFinite(msB)) return 999;
  return Math.abs(Math.round((msA - msB) / 86_400_000));
}

export default function DocumenteLipsaBancaPage() {
  const utils = trpc.useUtils();
  const missingDocsApi = (trpc as any).missingBankDocs;

  const [statusFilter, setStatusFilter] = useState<
    "missing" | "all" | "matched" | "exempt"
  >("missing");
  const [monthFilter, setMonthFilter] = useState<string>("all");
  const [paymentTypeFilter, setPaymentTypeFilter] = useState<
    "all" | "card" | "plata"
  >("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState(15);

  // Document preview modal (statement or linked invoice/receipt)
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

  // Quick Upload & Link modal state
  const [uploadTargetTx, setUploadTargetTx] = useState<MissingBankTxRow | null>(
    null
  );
  const [isUploadingFile, setIsUploadingFile] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [uploadForm, setUploadForm] = useState<QuickUploadFormState>({
    targetKind: "external_invoice",
    fileUrl: "",
    fileKey: "",
    fileName: "",
    fileType: "pdf",
    fileSize: 0,
    partnerName: "",
    partnerCui: "",
    docNumber: "",
    docDate: "",
    total: "",
    currency: "RON",
    vatRate: "21",
    vatAmount: "0",
    hasBuyerCui: true,
    category: "altele",
    notes: "",
  });

  // Link Existing Doc modal state
  const [linkTargetTx, setLinkTargetTx] = useState<MissingBankTxRow | null>(
    null
  );
  const [linkSearch, setLinkSearch] = useState("");
  const [linkSourceTab, setLinkSourceTab] = useState<
    "recommended" | "archive" | "receipt"
  >("recommended");

  // Mark Exempt modal state
  const [exemptTargetTx, setExemptTargetTx] = useState<MissingBankTxRow | null>(
    null
  );
  const [exemptNote, setExemptNote] = useState("");

  // Camera AI OCR modal state (global or pre-targeted to a specific missing bank payment)
  const [cameraOcrOpen, setCameraOcrOpen] = useState(false);
  const [cameraOcrTargetTx, setCameraOcrTargetTx] =
    useState<ReceiptCameraTargetTx | null>(null);

  const openCameraOcrForTx = (tx: MissingBankTxRow | null) => {
    setCameraOcrTargetTx(
      tx
        ? {
            id: tx.transactionId,
            txDate: tx.txDate,
            amount: tx.amount,
            currency: tx.currency,
            merchantLabel: tx.merchantName || tx.rawDescription,
            bankName: tx.bankName,
            suggestedDocKind: tx.suggestedDocKind,
          }
        : null
    );
    setCameraOcrOpen(true);
  };

  const analysisQuery = missingDocsApi.list.useQuery(undefined, {
    refetchOnWindowFocus: false,
  });

  const data: MissingBankDocsResponse | undefined = analysisQuery.data;
  const allTransactions: MissingBankTxRow[] = data?.transactions || [];
  const availableMonths: string[] = data?.months || [];
  const candidateArchiveDocs: CandidateDocItem[] = data?.archiveDocs || [];
  const candidateReceiptDocs: CandidateDocItem[] = data?.receiptDocs || [];

  const invalidateRelatedQueries = async () => {
    await Promise.all([
      analysisQuery.refetch(),
      utils.invoiceArchive?.list?.invalidate?.().catch(() => {}),
      utils.bankStatements?.listTransactions?.invalidate?.().catch(() => {}),
      (utils as any).fiscalAndTransport?.listReceipts
        ?.invalidate?.()
        .catch(() => {}),
      (utils as any).vatCashFlowRadar?.getRadar?.invalidate?.().catch(() => {}),
    ]);
  };

  const resolveMut = missingDocsApi.resolveTransaction.useMutation({
    onSuccess: async () => {
      toast.success("Tranzacția bancară a fost actualizată.");
      setLinkTargetTx(null);
      setExemptTargetTx(null);
      setExemptNote("");
      await invalidateRelatedQueries();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Nu s-a putut salva asocierea."),
  });

  const unresolveMut = missingDocsApi.unresolveTransaction.useMutation({
    onSuccess: async () => {
      toast.success("Asocierea manuală a fost anulată.");
      await invalidateRelatedQueries();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la anularea rezoluției."),
  });

  const quickUploadMut = missingDocsApi.quickUploadAndLinkReceipt.useMutation({
    onSuccess: async () => {
      toast.success("Documentul a fost încărcat și asociat plății bancare.");
      setUploadTargetTx(null);
      await invalidateRelatedQueries();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la salvarea documentului."),
  });

  // Scope filtered by month, payment type, and search (used to dynamically recalculate KPI cards!)
  const scopedTransactions = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allTransactions.filter((tx) => {
      if (monthFilter !== "all" && tx.month !== monthFilter) return false;
      if (
        paymentTypeFilter !== "all" &&
        tx.operationType !== paymentTypeFilter
      ) {
        return false;
      }
      if (!q) return true;
      return (
        tx.merchantName.toLowerCase().includes(q) ||
        tx.rawDescription.toLowerCase().includes(q) ||
        tx.bankName.toLowerCase().includes(q) ||
        String(tx.counterpartyCui || "").toLowerCase().includes(q) ||
        String(tx.reference || "").toLowerCase().includes(q) ||
        String(tx.matchedDoc?.number || "").toLowerCase().includes(q) ||
        String(tx.matchedDoc?.partnerName || "").toLowerCase().includes(q) ||
        String(tx.amount).includes(q)
      );
    });
  }, [allTransactions, monthFilter, paymentTypeFilter, search]);

  // Dynamically recalculated KPI stats based on active search / month / payment type filters
  const dynamicKpis = useMemo(() => {
    let missingCount = 0;
    let matchedCount = 0;
    let exemptCount = 0;
    let missingCardCount = 0;
    let missingTotalRonApprox = 0;
    const byCurrency: Record<string, number> = {};

    for (const tx of scopedTransactions) {
      if (tx.status === "missing") {
        missingCount++;
        if (tx.operationType === "card") missingCardCount++;
        byCurrency[tx.currency] =
          Math.round(((byCurrency[tx.currency] || 0) + tx.amount) * 100) / 100;
        missingTotalRonApprox =
          Math.round((missingTotalRonApprox + tx.amountRonApprox) * 100) / 100;
      } else if (tx.status === "matched") {
        matchedCount++;
      } else if (tx.status === "exempt") {
        exemptCount++;
      }
    }

    const denom = matchedCount + missingCount;
    const coveragePercent =
      denom > 0 ? Math.round((matchedCount / denom) * 1000) / 10 : 100;

    const currencyOrder = ["RON", "EUR", "USD", "GBP"];
    const orderedCurrencyTotals = Object.entries(byCurrency)
      .filter(([, val]) => Math.abs(val) > 0.004)
      .sort(([a], [b]) => {
        const ia = currencyOrder.indexOf(a);
        const ib = currencyOrder.indexOf(b);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      });

    return {
      missingCount,
      matchedCount,
      exemptCount,
      missingCardCount,
      missingTotalRonApprox,
      coveragePercent,
      orderedCurrencyTotals,
    };
  }, [scopedTransactions]);

  const filteredRows = useMemo(() => {
    if (statusFilter === "all") return scopedTransactions;
    return scopedTransactions.filter((tx) => tx.status === statusFilter);
  }, [scopedTransactions, statusFilter]);

  useEffect(() => {
    setPage(1);
  }, [statusFilter, monthFilter, paymentTypeFilter, search, rowsPerPage]);

  const { sortedData, handleSort, getSortIcon } = useTableSort(
    filteredRows,
    "missing_bank_docs"
  );

  const totalPages = Math.max(1, Math.ceil(sortedData.length / rowsPerPage));
  const safePage = Math.min(page, totalPages);
  const paginatedRows = useMemo(() => {
    const start = (safePage - 1) * rowsPerPage;
    return sortedData.slice(start, start + rowsPerPage);
  }, [sortedData, safePage, rowsPerPage]);

  const openQuickUploadModal = (tx: MissingBankTxRow) => {
    const defaultKind: "external_invoice" | "fiscal_receipt" =
      tx.suggestedDocKind === "fiscal_receipt"
        ? "fiscal_receipt"
        : "external_invoice";
    const defaultVatRate =
      tx.suggestedDocKind === "external_invoice" ? 0 : 21;
    const defaultVatAmt = computeVatFromGross(tx.amount, defaultVatRate);

    setUploadTargetTx(tx);
    setUploadForm({
      targetKind: defaultKind,
      fileUrl: "",
      fileKey: "",
      fileName: "",
      fileType: "pdf",
      fileSize: 0,
      partnerName: tx.merchantName,
      partnerCui: tx.counterpartyCui || "",
      docNumber: "",
      docDate: tx.txDate || new Date().toISOString().split("T")[0],
      total: tx.amount.toFixed(2),
      currency: tx.currency || "RON",
      vatRate: String(defaultVatRate),
      vatAmount: defaultVatAmt.toFixed(2),
      hasBuyerCui: true,
      category: inferDefaultCategory(tx.merchantName),
      notes: "",
    });
  };

  const handleFileChosenForUpload = async (file: File | null) => {
    if (!file) return;
    setIsUploadingFile(true);
    try {
      const fd = new FormData();
      fd.append("file", file);
      const { url, headers } = buildAuthenticatedPdfFetchInit(
        "/api/upload-invoice"
      );
      const res = await fetch(url, {
        method: "POST",
        credentials: "include",
        headers,
        body: fd,
      });
      const payload = await res.json().catch(() => null);
      if (!res.ok || !payload?.fileUrl) {
        throw new Error(payload?.error || "Eroare la încărcarea fișierului.");
      }

      const ext = payload.extracted || {};
      setUploadForm((prev) => {
        const nextTotal =
          ext.total && Number(ext.total) > 0
            ? Number(ext.total).toFixed(2)
            : prev.total;
        const nextCur =
          ext.currency && String(ext.currency).trim().length === 3
            ? String(ext.currency).trim().toUpperCase()
            : prev.currency;
        const rateNum = parseFloat(prev.vatRate) || 0;
        const nextVat =
          ext.totalVAT !== undefined &&
          ext.totalVAT !== null &&
          Number(ext.totalVAT) >= 0
            ? Number(ext.totalVAT).toFixed(2)
            : computeVatFromGross(parseFloat(nextTotal) || 0, rateNum).toFixed(
                2
              );

        return {
          ...prev,
          fileUrl: payload.fileUrl,
          fileKey: payload.fileKey || "",
          fileName: payload.fileName || file.name,
          fileType:
            payload.fileType === "xml"
              ? "xml"
              : payload.fileType === "pdf"
                ? "pdf"
                : "other",
          fileSize: Number(payload.fileSize) || file.size,
          partnerName: ext.supplierName || prev.partnerName,
          partnerCui: ext.supplierCUI || prev.partnerCui,
          docNumber: ext.invoiceNumber || prev.docNumber,
          docDate:
            ext.issueDate && /^\d{4}-\d{2}-\d{2}$/.test(ext.issueDate)
              ? ext.issueDate
              : prev.docDate,
          total: nextTotal,
          currency: nextCur,
          vatAmount: nextVat,
        };
      });
      toast.success(`Fișierul „${file.name}” a fost încărcat.`);
    } catch (err: any) {
      toast.error(err?.message || "Nu s-a putut încărca fișierul.");
    } finally {
      setIsUploadingFile(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleSubmitQuickUpload = (e: React.FormEvent) => {
    e.preventDefault();
    if (!uploadTargetTx) return;
    if (!uploadForm.fileUrl) {
      toast.error("Încarcă mai întâi PDF-ul sau fotografia documentului.");
      return;
    }
    if (!uploadForm.partnerName.trim()) {
      toast.error("Completează numele comerciantului / furnizorului.");
      return;
    }
    const totalNum = parseFloat(uploadForm.total.replace(",", "."));
    if (!Number.isFinite(totalNum) || totalNum <= 0) {
      toast.error("Suma documentului trebuie să fie mai mare ca 0.");
      return;
    }
    const vatRateNum = parseFloat(uploadForm.vatRate.replace(",", ".")) || 0;
    const vatAmtNum = parseFloat(uploadForm.vatAmount.replace(",", ".")) || 0;

    quickUploadMut.mutate({
      transactionId: uploadTargetTx.transactionId,
      targetKind: uploadForm.targetKind,
      fileUrl: uploadForm.fileUrl,
      fileKey: uploadForm.fileKey || undefined,
      fileName: uploadForm.fileName || "document.pdf",
      fileType: uploadForm.fileType,
      fileSize: uploadForm.fileSize || undefined,
      partnerName: uploadForm.partnerName.trim(),
      partnerCui: uploadForm.partnerCui.trim() || null,
      docNumber: uploadForm.docNumber.trim() || null,
      docDate: uploadForm.docDate,
      total: totalNum,
      vatRate: Math.max(0, Math.min(100, vatRateNum)),
      vatAmount: Math.max(0, vatAmtNum),
      currency: uploadForm.currency,
      hasBuyerCui: uploadForm.hasBuyerCui,
      category: uploadForm.category,
      notes: uploadForm.notes.trim() || null,
    });
  };

  // Ranked candidate documents for 1-click linking modal
  const rankedLinkCandidates = useMemo(() => {
    if (!linkTargetTx) return [];
    const pool: CandidateDocItem[] =
      linkSourceTab === "archive"
        ? candidateArchiveDocs
        : linkSourceTab === "receipt"
          ? candidateReceiptDocs
          : [...candidateArchiveDocs, ...candidateReceiptDocs];

    const q = linkSearch.trim().toLowerCase();
    const txWords = linkTargetTx.merchantName
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3);

    return pool
      .filter((doc) => {
        if (!q) return true;
        return (
          doc.partnerName.toLowerCase().includes(q) ||
          doc.number.toLowerCase().includes(q) ||
          String(doc.partnerCui || "").toLowerCase().includes(q) ||
          String(doc.amount).includes(q)
        );
      })
      .map((doc) => {
        let score = 0;
        if (
          linkTargetTx.merchantToken &&
          doc.merchantToken &&
          linkTargetTx.merchantToken === doc.merchantToken
        ) {
          score += 60;
        }
        const partnerLower = doc.partnerName.toLowerCase();
        if (txWords.some((w) => partnerLower.includes(w))) {
          score += 35;
        }
        const amtCompareA =
          doc.currency === linkTargetTx.currency
            ? doc.amount
            : doc.amountRonApprox;
        const amtCompareB =
          doc.currency === linkTargetTx.currency
            ? linkTargetTx.amount
            : linkTargetTx.amountRonApprox;
        const relDiff =
          Math.abs(amtCompareA - amtCompareB) / Math.max(1, amtCompareB);
        if (relDiff <= 0.02) score += 50;
        else if (relDiff <= 0.06) score += 30;
        else if (relDiff <= 0.15) score += 12;

        const days = diffDaysAbs(linkTargetTx.txDate, doc.issueDate);
        if (days <= 5) score += 25;
        else if (days <= 15) score += 15;
        else if (days <= 35) score += 5;

        return {
          ...doc,
          matchScore: score,
          isHighMatch: score >= 65,
        };
      })
      .sort((a, b) => {
        if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
        return (b.issueDate || "").localeCompare(a.issueDate || "");
      })
      .slice(0, 60);
  }, [
    linkTargetTx,
    linkSourceTab,
    linkSearch,
    candidateArchiveDocs,
    candidateReceiptDocs,
  ]);

  const handleExportMissingXlsx = () => {
    const exportSource =
      statusFilter === "missing"
        ? sortedData
        : scopedTransactions.filter((t) => t.status === "missing");
    const rowsToExport = exportSource.length > 0 ? exportSource : sortedData;

    if (rowsToExport.length === 0) {
      toast.info("Nu există tranzacții de exportat pentru selecția curentă.");
      return;
    }

    const header = [
      "Nr.",
      "Dată Plată",
      "Lună",
      "Comerciant / Partener",
      "CUI Partener",
      "Bancă",
      "IBAN Cont",
      "Tip Operațiune",
      "Sumă Originală",
      "Monedă",
      "Echivalent RON (BNR)",
      "Tip Document Sugerat",
      "Stare Document",
      "Explicație Extras",
    ];

    const sheetData: any[][] = [header];
    rowsToExport.forEach((tx, idx) => {
      sheetData.push([
        idx + 1,
        tx.txDate,
        tx.month,
        tx.merchantName,
        tx.counterpartyCui || "",
        tx.bankName,
        tx.iban || "",
        tx.operationType === "card" ? "Card bancar" : "Ordin de plată",
        tx.amount,
        tx.currency,
        tx.amountRonApprox,
        SUGGESTED_KIND_LABELS[tx.suggestedDocKind],
        tx.status === "missing"
          ? "Lipsă document"
          : tx.status === "matched"
            ? `Atașat (${tx.matchedDoc?.number || ""})`
            : `Scutit (${tx.resolutionNote || ""})`,
        tx.rawDescription,
      ]);
    });

    const lastDataRow = rowsToExport.length + 1;
    sheetData.push([
      "",
      "TOTAL ECHIVALENT RON",
      "",
      "",
      "",
      "",
      "",
      "",
      "",
      "RON",
      { f: `SUM(K2:K${lastDataRow})` },
      "",
      "",
      "",
    ]);

    const ws = XLSX.utils.aoa_to_sheet(sheetData);
    ws["!cols"] = [
      { wch: 6 },
      { wch: 13 },
      { wch: 10 },
      { wch: 30 },
      { wch: 15 },
      { wch: 22 },
      { wch: 26 },
      { wch: 16 },
      { wch: 16 },
      { wch: 9 },
      { wch: 20 },
      { wch: 23 },
      { wch: 24 },
      { wch: 48 },
    ];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Documente Lipsa Banca");
    const suffix = monthFilter !== "all" ? monthFilter : "Toate_Lunile";
    XLSX.writeFile(wb, `Documente_Lipsa_Banca_${suffix}.xlsx`);
    toast.success("Lista Excel (.xlsx) pentru contabilitate a fost descărcată.");
  };

  return (
    <div className="p-3 sm:p-5 max-w-[1440px] mx-auto space-y-3.5 font-sans min-w-0">
      {/* Header — clean title + circular icon-only action buttons */}
      <div className="flex items-center justify-between gap-2.5 flex-wrap">
        <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
          Facturi & Bonuri Lipsă din Bancă
        </h1>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => openCameraOcrForTx(null)}
            title="Scanează bon / factură cu Camera AI și cuplează automat cu banca"
            aria-label="Scanează bon / factură cu Camera AI și cuplează automat cu banca"
            className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation"
          >
            <Camera className="w-4 h-4" />
          </button>

          <button
            type="button"
            disabled={analysisQuery.isFetching}
            onClick={() => analysisQuery.refetch()}
            title="Rescanează extrasele bancare și documentele"
            aria-label="Rescanează extrasele bancare și documentele"
            className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
          >
            <RefreshCw
              className={`w-4 h-4 ${analysisQuery.isFetching ? "animate-spin" : ""}`}
            />
          </button>

          <button
            type="button"
            onClick={handleExportMissingXlsx}
            title="Exportă lista Excel (.xlsx) pentru contabilitate"
            aria-label="Exportă lista Excel (.xlsx) pentru contabilitate"
            style={{ backgroundColor: "var(--tenant-theme-color, #0071e3)" }}
            className="w-9 h-9 rounded-full text-white shadow-sm hover:opacity-95 inline-flex items-center justify-center cursor-pointer touch-manipulation"
          >
            <FileSpreadsheet className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* 4 Clickable KPI Cards — multi-currency totals on SEPARATE vertical lines */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
        <button
          type="button"
          onClick={() => {
            setStatusFilter("missing");
            setPaymentTypeFilter("all");
          }}
          className={`apple-card-btn apple-surface px-3.5 py-2.5 flex flex-col justify-between text-left gap-0.5 min-w-0 cursor-pointer touch-manipulation transition-all ${
            statusFilter === "missing" && paymentTypeFilter === "all"
              ? "ring-1 ring-[var(--tenant-theme-color,#0071e3)]"
              : ""
          }`}
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Plăți fără document atașat
          </span>
          <span
            className={`text-[18px] sm:text-[21px] font-bold tracking-[-0.02em] leading-tight ${
              dynamicKpis.missingCount > 0
                ? "text-amber-600 dark:text-amber-400"
                : "text-emerald-700 dark:text-emerald-400"
            }`}
          >
            {dynamicKpis.missingCount}
          </span>
          <span className="text-[11px] text-[#8e8e93] truncate">
            din {scopedTransactions.length} plăți comerciale
          </span>
        </button>

        <button
          type="button"
          onClick={() => setStatusFilter("missing")}
          className={`apple-card-btn apple-surface px-3.5 py-2.5 flex flex-col justify-between text-left gap-0.5 min-w-0 cursor-pointer touch-manipulation transition-all ${
            statusFilter === "missing"
              ? "ring-1 ring-[var(--tenant-theme-color,#0071e3)]"
              : ""
          }`}
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Valoare plăți fără document
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            {dynamicKpis.orderedCurrencyTotals.length === 0 ? (
              <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
                0,00 RON
              </span>
            ) : (
              dynamicKpis.orderedCurrencyTotals.map(([cur, val], idx) => (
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
            Echivalent ≈ {formatMoneyRo(dynamicKpis.missingTotalRonApprox, "RON")}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            setStatusFilter("missing");
            setPaymentTypeFilter((prev) => (prev === "card" ? "all" : "card"));
          }}
          className={`apple-card-btn apple-surface px-3.5 py-2.5 flex flex-col justify-between text-left gap-0.5 min-w-0 cursor-pointer touch-manipulation transition-all ${
            statusFilter === "missing" && paymentTypeFilter === "card"
              ? "ring-1 ring-[var(--tenant-theme-color,#0071e3)]"
              : ""
          }`}
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Plăți cu cardul fără bon/factură
          </span>
          <span className="text-[18px] sm:text-[21px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
            {dynamicKpis.missingCardCount}
          </span>
          <span className="text-[11px] text-[#8e8e93] truncate">
            SaaS extern · Combustibil · POS
          </span>
        </button>

        <button
          type="button"
          onClick={() =>
            setStatusFilter((prev) => (prev === "matched" ? "all" : "matched"))
          }
          className={`apple-card-btn apple-surface px-3.5 py-2.5 flex flex-col justify-between text-left gap-0.5 min-w-0 cursor-pointer touch-manipulation transition-all ${
            statusFilter === "matched"
              ? "ring-1 ring-[var(--tenant-theme-color,#0071e3)]"
              : ""
          }`}
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Acoperire documente bancă
          </span>
          <span className="text-[18px] sm:text-[21px] font-bold text-emerald-700 dark:text-emerald-400 tracking-[-0.02em] leading-tight">
            {dynamicKpis.coveragePercent.toLocaleString("ro-RO", {
              minimumFractionDigits: 1,
              maximumFractionDigits: 1,
            })}
            %
          </span>
          <span className="text-[11px] text-[#8e8e93] truncate">
            {dynamicKpis.matchedCount} cu document · {dynamicKpis.exemptCount}{" "}
            scutite
          </span>
        </button>
      </div>

      {/* Responsive Filter Bar */}
      <div className="apple-surface p-2.5 flex flex-col md:flex-row items-stretch md:items-center gap-2 min-w-0">
        {/* Mobile Row 1 / Desktop Search */}
        <div className="relative flex-1 min-w-0 order-1 md:order-4">
          <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            role="searchbox"
            name="missing_docs_filter_q"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            data-lpignore="true"
            data-1p-ignore="true"
            data-form-type="other"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Caută comerciant, CUI, sumă, cont, explicație..."
            className="apple-input w-full min-w-0 h-9 pl-9 pr-3 text-[16px] md:text-[13px] touch-manipulation"
          />
        </div>

        {/* Desktop Segmented Status */}
        <div className="hidden md:inline-flex items-center p-0.5 rounded-full bg-black/[0.05] dark:bg-white/[0.08] shrink-0 order-1">
          {(
            [
              { id: "missing", label: "Lipsă document" },
              { id: "all", label: "Toate" },
              { id: "matched", label: "Cu document" },
              { id: "exempt", label: "Scutite" },
            ] as const
          ).map((seg) => {
            const active = statusFilter === seg.id;
            return (
              <button
                key={seg.id}
                type="button"
                onClick={() => setStatusFilter(seg.id)}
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

        {/* Mobile Row 2 Dropdowns + Desktop Month & Payment Type Selectors */}
        <div className="grid grid-cols-3 md:flex items-center gap-2 min-w-0 order-2 md:order-2">
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as any)}
            aria-label="Filtrează după stare document"
            className="md:hidden apple-input h-9 px-2.5 text-[16px] min-w-0 touch-manipulation"
          >
            <option value="missing">Lipsă doc.</option>
            <option value="all">Toate</option>
            <option value="matched">Cu doc.</option>
            <option value="exempt">Scutite</option>
          </select>

          <select
            value={monthFilter}
            onChange={(e) => setMonthFilter(e.target.value)}
            aria-label="Filtrează după lună"
            className="apple-input h-9 px-2.5 md:px-3 text-[16px] md:text-[12.5px] min-w-0 md:max-w-[185px] touch-manipulation"
          >
            <option value="all">Toate lunile</option>
            {availableMonths.map((ym) => (
              <option key={ym} value={ym}>
                {formatMonthRo(ym)}
              </option>
            ))}
          </select>

          <select
            value={paymentTypeFilter}
            onChange={(e) => setPaymentTypeFilter(e.target.value as any)}
            aria-label="Filtrează după tip plată"
            className="apple-input h-9 px-2.5 md:px-3 text-[16px] md:text-[12.5px] min-w-0 md:max-w-[165px] touch-manipulation"
          >
            <option value="all">Toate plățile</option>
            <option value="card">Card</option>
            <option value="plata">Ordin de plată</option>
          </select>
        </div>
      </div>

      {/* Standard Sortable Table Surface */}
      <div className="apple-surface overflow-hidden min-w-0">
        {analysisQuery.isLoading ? (
          <div className="py-12 flex items-center justify-center">
            <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
          </div>
        ) : sortedData.length === 0 ? (
          <div className="py-12 px-4 text-center space-y-1">
            <div className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
              {statusFilter === "missing" && allTransactions.length > 0
                ? "Toate plățile bancare din perioada selectată au document justificativ."
                : "Nicio plată bancară găsită pentru filtrele selectate."}
            </div>
            <div className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
              Comisioanele bancare, schimburile valutare, taxele la buget și
              transferurile interne sunt excluse automat.
            </div>
          </div>
        ) : (
          <>
            {/* Mobile Compact List (< 768px) */}
            <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07] font-sans tabular-nums">
              {paginatedRows.map((tx) => (
                <div key={tx.transactionId} className="p-3.5 space-y-2 min-w-0">
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                        {tx.merchantName}
                      </div>
                      <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                        {formatDateRo(tx.txDate)} · {tx.bankName} ·{" "}
                        {tx.operationType === "card"
                          ? "Card"
                          : "Ordin de plată"}
                      </div>
                    </div>

                    <div className="text-right shrink-0">
                      <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-white">
                        {formatMoneyRo(tx.amount, tx.currency)}
                      </div>
                      {tx.currency !== "RON" && (
                        <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                          ≈ {formatMoneyRo(tx.amountRonApprox, "RON")}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                      <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-black/[0.05] dark:bg-white/[0.08] text-[#1d1d1f] dark:text-[#d1d1d6]">
                        {SUGGESTED_KIND_LABELS[tx.suggestedDocKind]}
                      </span>

                      {tx.status === "missing" ? (
                        <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-amber-500/15 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300">
                          Lipsă document
                        </span>
                      ) : tx.status === "matched" ? (
                        <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-emerald-500/15 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300 truncate max-w-[190px]">
                          {tx.matchedDoc?.number || "Document atașat"}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-black/[0.06] dark:bg-white/[0.09] text-[#636366] dark:text-[#98989d]">
                          Scutit fiscal
                        </span>
                      )}
                    </div>

                    <div className="flex items-center justify-end gap-1.5 shrink-0">
                      {tx.status === "missing" ? (
                        <>
                          <button
                            type="button"
                            onClick={() => openCameraOcrForTx(tx)}
                            title="Fotografiază / Scanează bonul cu AI pentru această plată"
                            aria-label="Fotografiază / Scanează bonul cu AI pentru această plată"
                            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation"
                          >
                            <Camera className="w-3.5 h-3.5" />
                          </button>

                          <button
                            type="button"
                            onClick={() => openQuickUploadModal(tx)}
                            title="Încarcă factura sau bonul lipsă"
                            aria-label="Încarcă factura sau bonul lipsă"
                            style={{
                              backgroundColor:
                                "var(--tenant-theme-color, #0071e3)",
                            }}
                            className="w-8 h-8 rounded-full text-white inline-flex items-center justify-center cursor-pointer touch-manipulation"
                          >
                            <Upload className="w-3.5 h-3.5" />
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              setLinkTargetTx(tx);
                              setLinkSearch("");
                              setLinkSourceTab("recommended");
                            }}
                            title="Asociază cu o factură sau un bon existent"
                            aria-label="Asociază cu o factură sau un bon existent"
                            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation"
                          >
                            <Link2 className="w-3.5 h-3.5" />
                          </button>

                          {tx.statementFileUrl && (
                            <button
                              type="button"
                              onClick={() =>
                                setPreviewDoc({
                                  isOpen: true,
                                  title: `Extras ${tx.bankName} (${tx.month})`,
                                  pdfUrl: tx.statementFileUrl,
                                  filename:
                                    tx.statementFileName || "extras.pdf",
                                })
                              }
                              title="Vezi extrasul bancar"
                              aria-label="Vezi extrasul bancar"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => {
                              setExemptTargetTx(tx);
                              setExemptNote("");
                            }}
                            title="Marchează fără document fiscal necesar (taxă / intern)"
                            aria-label="Marchează fără document fiscal necesar (taxă / intern)"
                            className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#6e6e73] dark:text-[#98989d] cursor-pointer touch-manipulation"
                          >
                            <ShieldOff className="w-3.5 h-3.5" />
                          </button>
                        </>
                      ) : (
                        <>
                          {tx.matchedDoc?.fileUrl && (
                            <button
                              type="button"
                              onClick={() =>
                                setPreviewDoc({
                                  isOpen: true,
                                  title: `${tx.matchedDoc?.partnerName || "Document"} — ${tx.matchedDoc?.number || ""}`,
                                  pdfUrl: tx.matchedDoc?.fileUrl || null,
                                })
                              }
                              title="Vezi documentul atașat"
                              aria-label="Vezi documentul atașat"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-emerald-700 dark:text-emerald-400 cursor-pointer touch-manipulation"
                            >
                              <FileText className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {tx.statementFileUrl && (
                            <button
                              type="button"
                              onClick={() =>
                                setPreviewDoc({
                                  isOpen: true,
                                  title: `Extras ${tx.bankName} (${tx.month})`,
                                  pdfUrl: tx.statementFileUrl,
                                  filename:
                                    tx.statementFileName || "extras.pdf",
                                })
                              }
                              title="Vezi extrasul bancar"
                              aria-label="Vezi extrasul bancar"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                            >
                              <Eye className="w-3.5 h-3.5" />
                            </button>
                          )}

                          {tx.isManualResolution && (
                            <button
                              type="button"
                              disabled={unresolveMut.isPending}
                              onClick={() =>
                                unresolveMut.mutate({
                                  transactionId: tx.transactionId,
                                })
                              }
                              title="Anulează asocierea sau scutirea manuală"
                              aria-label="Anulează asocierea sau scutirea manuală"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Desktop Sortable Table (>= 768px) */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                  <tr>
                    <th
                      onClick={() => handleSort("txDate")}
                      className="px-3 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Dată {getSortIcon("txDate")}
                    </th>
                    <th
                      onClick={() => handleSort("merchantName")}
                      className="px-2.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none"
                    >
                      Comerciant / Explicație {getSortIcon("merchantName")}
                    </th>
                    <th
                      onClick={() => handleSort("bankName")}
                      className="px-2.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Bancă & Tip {getSortIcon("bankName")}
                    </th>
                    <th
                      onClick={() => handleSort("amountRonApprox")}
                      className="px-2.5 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Sumă {getSortIcon("amountRonApprox")}
                    </th>
                    <th
                      onClick={() => handleSort("suggestedDocKind")}
                      className="px-2.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Tip sugerat {getSortIcon("suggestedDocKind")}
                    </th>
                    <th
                      onClick={() => handleSort("status")}
                      className="px-2.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Stare {getSortIcon("status")}
                    </th>
                    <th className="px-3 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                      Acțiuni
                    </th>
                  </tr>
                </thead>

                <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06] font-sans tabular-nums">
                  {paginatedRows.map((tx) => (
                    <tr
                      key={tx.transactionId}
                      className="hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors"
                    >
                      <td className="px-3 py-3 whitespace-nowrap text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                        {formatDateRo(tx.txDate)}
                      </td>

                      <td className="px-2.5 py-3 max-w-[210px] xl:max-w-[270px]">
                        <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                          {tx.merchantName}
                          {tx.counterpartyCui && (
                            <span className="ml-1.5 text-[11.5px] font-normal text-[#6e6e73] dark:text-[#98989d]">
                              · CUI {tx.counterpartyCui}
                            </span>
                          )}
                        </div>
                        {tx.rawDescription && (
                          <div
                            title={tx.rawDescription}
                            className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate max-w-[200px] xl:max-w-[260px]"
                          >
                            {tx.rawDescription}
                          </div>
                        )}
                      </td>

                      <td className="px-2.5 py-3 whitespace-nowrap">
                        <div className="text-[12.5px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {tx.bankName}
                        </div>
                        <div className="inline-flex items-center gap-1.5 text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                          {tx.operationType === "card" ? (
                            <span className="inline-flex items-center gap-1 text-[#0071e3] dark:text-[#409cff] font-medium">
                              <CreditCard className="w-3 h-3" />
                              Card
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 font-medium">
                              <Landmark className="w-3 h-3" />
                              Ordin de plată
                            </span>
                          )}
                          {tx.iban && <span>· {maskCompactIban(tx.iban)}</span>}
                        </div>
                      </td>

                      <td className="px-3.5 py-3 text-right whitespace-nowrap">
                        <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-white">
                          {formatMoneyRo(tx.amount, tx.currency)}
                        </div>
                        {tx.currency !== "RON" && (
                          <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                            ≈ {formatMoneyRo(tx.amountRonApprox, "RON")}
                          </div>
                        )}
                      </td>

                      <td className="px-3 py-3 whitespace-nowrap">
                        <span
                          className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                            tx.suggestedDocKind === "external_invoice"
                              ? "bg-purple-500/12 text-purple-700 dark:bg-purple-500/20 dark:text-purple-300"
                              : tx.suggestedDocKind === "fiscal_receipt"
                                ? "bg-[#0071e3]/12 text-[#0071e3] dark:bg-[#0a84ff]/20 dark:text-[#64d2ff]"
                                : "bg-black/[0.06] text-[#1d1d1f] dark:bg-white/[0.09] dark:text-[#e5e5ea]"
                          }`}
                        >
                          {SUGGESTED_KIND_LABELS[tx.suggestedDocKind]}
                        </span>
                      </td>

                      <td className="px-3 py-3">
                        {tx.status === "missing" ? (
                          <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/15 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                            Lipsă document
                          </span>
                        ) : tx.status === "matched" && tx.matchedDoc ? (
                          <div className="min-w-0 max-w-[230px]">
                            <div className="inline-flex items-center gap-1 text-[12px] font-semibold text-emerald-700 dark:text-emerald-400 truncate max-w-full">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              <span className="truncate">
                                {tx.matchedDoc.number}
                              </span>
                            </div>
                            <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate">
                              {tx.matchedDoc.partnerName} ·{" "}
                              {formatMoneyRo(
                                tx.matchedDoc.amount,
                                tx.matchedDoc.currency
                              )}
                            </div>
                          </div>
                        ) : (
                          <div className="min-w-0 max-w-[210px]">
                            <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-black/[0.06] text-[#636366] dark:bg-white/[0.09] dark:text-[#98989d]">
                              Scutit fiscal
                            </span>
                            {tx.resolutionNote && (
                              <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate mt-0.5">
                                {tx.resolutionNote}
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {tx.status === "missing" ? (
                            <>
                              <button
                                type="button"
                                onClick={() => openCameraOcrForTx(tx)}
                                title="Fotografiază / Scanează bonul cu AI pentru această plată"
                                aria-label="Fotografiază / Scanează bonul cu AI pentru această plată"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation"
                              >
                                <Camera className="w-3.5 h-3.5" />
                              </button>

                              <button
                                type="button"
                                onClick={() => openQuickUploadModal(tx)}
                                title="Încarcă factura sau bonul lipsă"
                                aria-label="Încarcă factura sau bonul lipsă"
                                style={{
                                  backgroundColor:
                                    "var(--tenant-theme-color, #0071e3)",
                                }}
                                className="w-8 h-8 rounded-full text-white shadow-xs hover:opacity-95 inline-flex items-center justify-center cursor-pointer touch-manipulation"
                              >
                                <Upload className="w-3.5 h-3.5" />
                              </button>

                              <button
                                type="button"
                                onClick={() => {
                                  setLinkTargetTx(tx);
                                  setLinkSearch("");
                                  setLinkSourceTab("recommended");
                                }}
                                title="Asociază cu o factură sau un bon existent"
                                aria-label="Asociază cu o factură sau un bon existent"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation"
                              >
                                <Link2 className="w-3.5 h-3.5" />
                              </button>

                              {tx.statementFileUrl && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setPreviewDoc({
                                      isOpen: true,
                                      title: `Extras ${tx.bankName} (${tx.month})`,
                                      pdfUrl: tx.statementFileUrl,
                                      filename:
                                        tx.statementFileName || "extras.pdf",
                                    })
                                  }
                                  title="Vezi extrasul bancar"
                                  aria-label="Vezi extrasul bancar"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                </button>
                              )}

                              <button
                                type="button"
                                onClick={() => {
                                  setExemptTargetTx(tx);
                                  setExemptNote("");
                                }}
                                title="Marchează fără document fiscal necesar (taxă / intern)"
                                aria-label="Marchează fără document fiscal necesar (taxă / intern)"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#6e6e73] dark:text-[#98989d] cursor-pointer touch-manipulation"
                              >
                                <ShieldOff className="w-3.5 h-3.5" />
                              </button>
                            </>
                          ) : (
                            <>
                              {tx.matchedDoc?.fileUrl && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setPreviewDoc({
                                      isOpen: true,
                                      title: `${tx.matchedDoc?.partnerName || "Document"} — ${tx.matchedDoc?.number || ""}`,
                                      pdfUrl: tx.matchedDoc?.fileUrl || null,
                                    })
                                  }
                                  title="Vezi documentul atașat"
                                  aria-label="Vezi documentul atașat"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-emerald-700 dark:text-emerald-400 cursor-pointer touch-manipulation"
                                >
                                  <FileText className="w-3.5 h-3.5" />
                                </button>
                              )}

                              {tx.statementFileUrl && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setPreviewDoc({
                                      isOpen: true,
                                      title: `Extras ${tx.bankName} (${tx.month})`,
                                      pdfUrl: tx.statementFileUrl,
                                      filename:
                                        tx.statementFileName || "extras.pdf",
                                    })
                                  }
                                  title="Vezi extrasul bancar"
                                  aria-label="Vezi extrasul bancar"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                </button>
                              )}

                              {tx.isManualResolution && (
                                <button
                                  type="button"
                                  disabled={unresolveMut.isPending}
                                  onClick={() =>
                                    unresolveMut.mutate({
                                      transactionId: tx.transactionId,
                                    })
                                  }
                                  title="Anulează asocierea sau scutirea manuală"
                                  aria-label="Anulează asocierea sau scutirea manuală"
                                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                                >
                                  <RotateCcw className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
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
                {sortedData.length === 1 ? "plată" : "plăți"}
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

      {/* Modal 1: Quick Upload & Link Missing Invoice or Fiscal Receipt */}
      <Dialog
        open={Boolean(uploadTargetTx)}
        onOpenChange={(open) => {
          if (!open) setUploadTargetTx(null);
        }}
      >
        <DialogContent className="sm:max-w-[680px] max-h-[90vh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] font-sans">
          <div className="p-4 sm:p-5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
            <DialogHeader className="text-left">
              <DialogTitle className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Încarcă factura sau bonul lipsă
              </DialogTitle>
              <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
                {uploadTargetTx
                  ? `Plată ${uploadTargetTx.bankName} din ${formatDateRo(uploadTargetTx.txDate)} · ${formatMoneyRo(uploadTargetTx.amount, uploadTargetTx.currency)}`
                  : ""}
              </DialogDescription>
            </DialogHeader>
          </div>

          <form
            onSubmit={handleSubmitQuickUpload}
            className="p-4 sm:p-5 space-y-3.5"
          >
            {/* Segmented Toggle: External/Supplier Invoice vs Fiscal Receipt */}
            <div className="apple-surface p-2 flex items-center gap-1.5">
              {(
                [
                  {
                    id: "external_invoice",
                    label: "Factură Externă / Furnizor",
                  },
                  { id: "fiscal_receipt", label: "Bon Fiscal (cu CUI)" },
                ] as const
              ).map((opt) => {
                const active = uploadForm.targetKind === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() =>
                      setUploadForm((p) => {
                        const defaultRate =
                          opt.id === "external_invoice" ? "0" : "21";
                        const gross = parseFloat(p.total) || 0;
                        return {
                          ...p,
                          targetKind: opt.id,
                          vatRate: defaultRate,
                          vatAmount: computeVatFromGross(
                            gross,
                            Number(defaultRate)
                          ).toFixed(2),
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
                    className={`flex-1 h-9 px-3 rounded-full text-[12.5px] font-semibold transition-all cursor-pointer touch-manipulation ${
                      active
                        ? "text-white shadow-xs"
                        : "text-[#1d1d1f] dark:text-[#e5e5ea] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            {/* File Picker Surface */}
            <div className="apple-surface p-3.5 space-y-2">
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.xml,.png,.jpg,.jpeg,.webp"
                className="hidden"
                onChange={(e) =>
                  handleFileChosenForUpload(e.target.files?.[0] || null)
                }
              />

              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                    {uploadForm.fileName
                      ? uploadForm.fileName
                      : "Selectează PDF-ul, XML-ul sau fotografia bonului"}
                  </div>
                  <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                    Formate acceptate: PDF, XML, JPG, PNG, WEBP (max. 25 MB)
                  </div>
                </div>

                <button
                  type="button"
                  disabled={isUploadingFile}
                  onClick={() => fileInputRef.current?.click()}
                  title="Alege fișierul documentului"
                  aria-label="Alege fișierul documentului"
                  className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation shrink-0"
                >
                  {isUploadingFile ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Upload className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            {/* Metadata Fields — spacious 2-3 column grid, >= 160px date input */}
            <div className="apple-surface p-3.5 space-y-2.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 min-w-0">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Comerciant / Furnizor
                  </label>
                  <input
                    type="text"
                    required
                    value={uploadForm.partnerName}
                    onChange={(e) =>
                      setUploadForm((p) => ({
                        ...p,
                        partnerName: e.target.value,
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    CUI / Cod TVA Furnizor (opțional)
                  </label>
                  <input
                    type="text"
                    value={uploadForm.partnerCui}
                    onChange={(e) =>
                      setUploadForm((p) => ({
                        ...p,
                        partnerCui: e.target.value.toUpperCase(),
                      }))
                    }
                    placeholder="RO12345678 / IE..."
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 min-w-0">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Număr factură / bon
                  </label>
                  <input
                    type="text"
                    value={uploadForm.docNumber}
                    onChange={(e) =>
                      setUploadForm((p) => ({
                        ...p,
                        docNumber: e.target.value,
                      }))
                    }
                    placeholder="Ex: INV-2026-0412"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Dată document
                  </label>
                  <input
                    type="date"
                    required
                    value={uploadForm.docDate}
                    onChange={(e) =>
                      setUploadForm((p) => ({ ...p, docDate: e.target.value }))
                    }
                    className="apple-input w-full min-w-[160px] h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 min-w-0">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Total cu TVA
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={uploadForm.total}
                    onChange={(e) => {
                      const val = e.target.value;
                      const num = parseFloat(val) || 0;
                      const r = parseFloat(uploadForm.vatRate) || 0;
                      setUploadForm((p) => ({
                        ...p,
                        total: val,
                        vatAmount: computeVatFromGross(num, r).toFixed(2),
                      }));
                    }}
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Monedă
                  </label>
                  <select
                    value={uploadForm.currency}
                    onChange={(e) =>
                      setUploadForm((p) => ({
                        ...p,
                        currency: e.target.value,
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] font-sans touch-manipulation"
                  >
                    <option value="RON">RON</option>
                    <option value="EUR">EUR</option>
                    <option value="USD">USD</option>
                    <option value="GBP">GBP</option>
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Cotă TVA %
                  </label>
                  <select
                    value={uploadForm.vatRate}
                    onChange={(e) => {
                      const r = parseFloat(e.target.value) || 0;
                      const tot = parseFloat(uploadForm.total) || 0;
                      setUploadForm((p) => ({
                        ...p,
                        vatRate: e.target.value,
                        vatAmount: computeVatFromGross(tot, r).toFixed(2),
                      }));
                    }}
                    className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  >
                    <option value="21">21%</option>
                    <option value="19">19%</option>
                    <option value="11">11%</option>
                    <option value="9">9%</option>
                    <option value="5">5%</option>
                    <option value="0">0%</option>
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Valoare TVA
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={uploadForm.vatAmount}
                    onChange={(e) =>
                      setUploadForm((p) => ({
                        ...p,
                        vatAmount: e.target.value,
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>
              </div>

              {uploadForm.targetKind === "fiscal_receipt" && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1 items-center min-w-0">
                  <div className="min-w-0">
                    <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                      Categorie bon fiscal
                    </label>
                    <select
                      value={uploadForm.category}
                      onChange={(e) =>
                        setUploadForm((p) => ({
                          ...p,
                          category: e.target.value as ReceiptCategory,
                        }))
                      }
                      className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                    >
                      {RECEIPT_CATEGORIES.map((c) => (
                        <option key={c.value} value={c.value}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <label className="inline-flex items-center gap-2.5 text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer sm:pt-5">
                    <Switch
                      checked={uploadForm.hasBuyerCui}
                      onCheckedChange={(v) =>
                        setUploadForm((p) => ({ ...p, hasBuyerCui: v }))
                      }
                    />
                    <span>CUI firmă tipărit pe bon (TVA deductibil)</span>
                  </label>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setUploadTargetTx(null)}
                className="apple-btn-glass h-9 px-4 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="submit"
                disabled={quickUploadMut.isPending || isUploadingFile}
                style={{
                  backgroundColor: "var(--tenant-theme-color, #0071e3)",
                }}
                className="h-9 px-5 rounded-full text-[12.5px] font-semibold text-white shadow-sm hover:opacity-95 inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
              >
                {quickUploadMut.isPending && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>Salvează și asociază</span>
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Modal 2: 1-Click Link Existing Invoice or Fiscal Receipt */}
      <Dialog
        open={Boolean(linkTargetTx)}
        onOpenChange={(open) => {
          if (!open) setLinkTargetTx(null);
        }}
      >
        <DialogContent className="sm:max-w-[680px] max-h-[90vh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] font-sans">
          <div className="p-4 sm:p-5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
            <DialogHeader className="text-left">
              <DialogTitle className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Asociază cu o factură sau un bon existent
              </DialogTitle>
              <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
                {linkTargetTx
                  ? `${linkTargetTx.merchantName} · ${formatDateRo(linkTargetTx.txDate)} · ${formatMoneyRo(linkTargetTx.amount, linkTargetTx.currency)}`
                  : ""}
              </DialogDescription>
            </DialogHeader>
          </div>

          <div className="p-4 sm:p-5 space-y-3">
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={linkSearch}
                  onChange={(e) => setLinkSearch(e.target.value)}
                  placeholder="Caută furnizor, număr factură, sumă..."
                  className="apple-input w-full min-w-0 h-9 pl-9 pr-3 text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>

              <div className="inline-flex items-center p-0.5 rounded-full bg-black/[0.06] dark:bg-white/[0.08] shrink-0">
                {(
                  [
                    { id: "recommended", label: "Recomandate" },
                    { id: "archive", label: "Facturi" },
                    { id: "receipt", label: "Bonuri" },
                  ] as const
                ).map((tab) => {
                  const active = linkSourceTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setLinkSourceTab(tab.id)}
                      style={
                        active
                          ? {
                              backgroundColor:
                                "var(--tenant-theme-color, #0071e3)",
                            }
                          : undefined
                      }
                      className={`h-8 px-3 rounded-full text-[12px] font-semibold cursor-pointer touch-manipulation ${
                        active
                          ? "text-white"
                          : "text-[#1d1d1f] dark:text-[#e5e5ea]"
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="apple-surface divide-y divide-black/[0.05] dark:divide-white/[0.07] max-h-[380px] overflow-y-auto overscroll-contain font-sans tabular-nums">
              {rankedLinkCandidates.length === 0 ? (
                <div className="py-10 px-4 text-center text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                  Nu există documente neasociate care să corespundă căutării.
                </div>
              ) : (
                rankedLinkCandidates.map((doc) => (
                  <div
                    key={`${doc.docKind}-${doc.id}`}
                    className="p-3 flex items-center justify-between gap-3 hover:bg-black/[0.02] dark:hover:bg-white/[0.03]"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                          {doc.partnerName}
                        </span>
                        {doc.isHighMatch && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300">
                            Potrivire ridicată
                          </span>
                        )}
                      </div>
                      <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                        {doc.docKind === "receipt"
                          ? "Bon fiscal"
                          : doc.source === "spv"
                            ? "Factură SPV"
                            : "Factură externă"}{" "}
                        · {doc.number} · {formatDateRo(doc.issueDate)}
                      </div>
                    </div>

                    <div className="flex items-center gap-2.5 shrink-0">
                      <div className="text-right">
                        <div className="text-[13px] font-bold text-[#1d1d1f] dark:text-white">
                          {formatMoneyRo(doc.amount, doc.currency)}
                        </div>
                        {doc.currency !== "RON" && (
                          <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                            ≈ {formatMoneyRo(doc.amountRonApprox, "RON")}
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={resolveMut.isPending || !linkTargetTx}
                        onClick={() => {
                          if (!linkTargetTx) return;
                          resolveMut.mutate({
                            transactionId: linkTargetTx.transactionId,
                            resolutionType:
                              doc.docKind === "receipt"
                                ? "linked_receipt"
                                : "linked_archive",
                            linkedDocId: doc.id,
                          });
                        }}
                        title="Asociază acest document cu plata bancară"
                        aria-label="Asociază acest document cu plata bancară"
                        style={{
                          backgroundColor: "var(--tenant-theme-color, #0071e3)",
                        }}
                        className="w-8 h-8 rounded-full text-white shadow-xs hover:opacity-95 inline-flex items-center justify-center cursor-pointer touch-manipulation"
                      >
                        <Check className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="flex items-center justify-end">
              <button
                type="button"
                onClick={() => setLinkTargetTx(null)}
                className="apple-btn-glass h-9 px-4 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Închide
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Modal 3: Mark Exempt (No Fiscal Document Required) */}
      <Dialog
        open={Boolean(exemptTargetTx)}
        onOpenChange={(open) => {
          if (!open) setExemptTargetTx(null);
        }}
      >
        <DialogContent className="sm:max-w-[520px] overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] font-sans">
          <div className="p-4 sm:p-5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
            <DialogHeader className="text-left">
              <DialogTitle className="text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Marchează fără document fiscal necesar
              </DialogTitle>
              <DialogDescription className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
                {exemptTargetTx
                  ? `${exemptTargetTx.merchantName} · ${formatDateRo(exemptTargetTx.txDate)} · ${formatMoneyRo(exemptTargetTx.amount, exemptTargetTx.currency)}`
                  : ""}
              </DialogDescription>
            </DialogHeader>
          </div>

          <div className="p-4 sm:p-5 space-y-3">
            <div className="apple-surface p-3.5 space-y-2.5">
              <div className="flex flex-wrap gap-1.5">
                {EXEMPT_REASON_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setExemptNote(preset)}
                    className={`px-2.5 py-1 rounded-full text-[11.5px] font-medium transition-colors cursor-pointer touch-manipulation ${
                      exemptNote === preset
                        ? "bg-[var(--tenant-theme-color,#0071e3)] text-white"
                        : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7]"
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>

              <div className="min-w-0">
                <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Explicație pentru contabilitate (opțional)
                </label>
                <input
                  type="text"
                  value={exemptNote}
                  onChange={(e) => setExemptNote(e.target.value)}
                  placeholder="Ex: Taxă judiciară / Operațiune scutită"
                  className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setExemptTargetTx(null)}
                className="apple-btn-glass h-9 px-4 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="button"
                disabled={resolveMut.isPending || !exemptTargetTx}
                onClick={() => {
                  if (!exemptTargetTx) return;
                  resolveMut.mutate({
                    transactionId: exemptTargetTx.transactionId,
                    resolutionType: "exempt",
                    note: exemptNote.trim() || null,
                  });
                }}
                style={{
                  backgroundColor: "var(--tenant-theme-color, #0071e3)",
                }}
                className="h-9 px-5 rounded-full text-[12.5px] font-semibold text-white shadow-sm hover:opacity-95 inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
              >
                {resolveMut.isPending && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>Salvează scutirea</span>
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Bank Statement / Linked Document Preview Modal */}
      <DocumentModalPreview
        isOpen={previewDoc.isOpen}
        onClose={() => setPreviewDoc((p) => ({ ...p, isOpen: false }))}
        title={previewDoc.title}
        pdfUrl={previewDoc.pdfUrl}
        filename={previewDoc.filename}
      />

      {/* Camera AI OCR Scan & Auto-Couple Modal */}
      <ReceiptCameraOcrModal
        open={cameraOcrOpen}
        onOpenChange={(open) => {
          setCameraOcrOpen(open);
          if (!open) setCameraOcrTargetTx(null);
        }}
        targetTransaction={cameraOcrTargetTx}
        onSuccess={() => {
          invalidateRelatedQueries();
        }}
      />
    </div>
  );
}
