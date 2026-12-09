import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "wouter";
import {
  ArrowDownLeft,
  ArrowUpRight,
  Ban,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  Files,
  Loader2,
  Plus,
  Receipt,
  Search,
  Trash2,
  Wallet,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { useIsMobile } from "@/hooks/useMobile";
import {
  MobilePdfQuickLookSheet,
  buildAuthenticatedPdfFetchInit,
} from "@/components/MobilePdfCanvasViewer";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type CashActiveTab = "chitante" | "registru";
type CashRegisterDocType =
  | "chitanta"
  | "bon_fiscal"
  | "dispozitie_plata"
  | "dispozitie_incasare"
  | "depunere_banca"
  | "ridicare_banca";

interface CashReceiptItem {
  id: number;
  tenantId: number;
  series: string;
  number: string;
  emittedInvoiceId: number | null;
  invoiceNumber: string | null;
  clientId: number | null;
  clientName: string;
  clientCUI: string | null;
  clientAddress: string | null;
  receiptDate: string;
  amount: number;
  currency: string;
  description: string;
  status: "valid" | "cancelled";
}

interface CashRegisterEntryItem {
  id: number;
  tenantId: number;
  entryDate: string;
  direction: "in" | "out";
  docType: CashRegisterDocType;
  docNumber: string;
  partnerName: string | null;
  partnerCui: string | null;
  description: string;
  amount: number;
  currency: string;
  cashReceiptId: number | null;
  emittedInvoiceId: number | null;
  receivedInvoiceId: number | null;
  runningBalance: number;
}

interface CashRegisterReportData {
  month: string;
  currency: string;
  openingBalance: number;
  totalIn: number;
  totalOut: number;
  closingBalance: number;
  entries: CashRegisterEntryItem[];
}

const CURRENCIES = ["RON", "EUR", "USD"];

const REGISTER_OP_LABELS: Record<CashRegisterDocType, string> = {
  chitanta: "Chitanță fiscală",
  bon_fiscal: "Bon fiscal",
  dispozitie_plata: "Dispoziție de plată",
  dispozitie_incasare: "Dispoziție de încasare",
  depunere_banca: "Depunere numerar la bancă",
  ridicare_banca: "Ridicare numerar de la bancă",
};

const MANUAL_REGISTER_OPTIONS: Array<{
  value: CashRegisterDocType;
  label: string;
  direction: "in" | "out";
}> = [
  {
    value: "dispozitie_plata",
    label: "Dispoziție de plată (Ieșire numerar)",
    direction: "out",
  },
  {
    value: "dispozitie_incasare",
    label: "Dispoziție de încasare (Intrare numerar)",
    direction: "in",
  },
  {
    value: "depunere_banca",
    label: "Depunere numerar la bancă (Ieșire casă)",
    direction: "out",
  },
  {
    value: "ridicare_banca",
    label: "Ridicare numerar de la bancă (Intrare casă)",
    direction: "in",
  },
  {
    value: "bon_fiscal",
    label: "Încasare bon fiscal / Z casă marcat (Intrare)",
    direction: "in",
  },
];

function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function currentMonthYm(): string {
  return todayIso().slice(0, 7);
}

function buildRecentMonths(count = 18): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = [];
  const now = new Date();
  for (let i = 0; i < count; i++) {
    const dt = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, "0");
    const ym = `${y}-${m}`;
    const label = dt.toLocaleDateString("ro-RO", {
      month: "long",
      year: "numeric",
    });
    out.push({
      value: ym,
      label: label.charAt(0).toUpperCase() + label.slice(1),
    });
  }
  return out;
}

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatAmount(amount: number, currency = "RON"): string {
  const val = Number.isFinite(amount) ? amount : 0;
  return `${val.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

export default function CasaChitantePage() {
  const isMobile = useIsMobile();
  const commTrpc = (trpc as any).commercialDocs;
  const utils = trpc.useUtils();

  const [activeTab, setActiveTab] = useState<CashActiveTab>("chitante");
  const [search, setSearch] = useState("");
  const [monthFilter, setMonthFilter] = useState<string>(currentMonthYm);
  const [currencyFilter, setCurrencyFilter] = useState<string>("RON");
  const [opTypeFilter, setOpTypeFilter] = useState<string>("all");

  // Emit Chitanță modal state
  const [receiptModalOpen, setReceiptModalOpen] = useState(false);
  const [receiptSeries, setReceiptSeries] = useState("CHIT");
  const [receiptNumber, setReceiptNumber] = useState("");
  const [receiptInvoiceId, setReceiptInvoiceId] = useState<string>("free");
  const [receiptClientId, setReceiptClientId] = useState<string>("manual");
  const [receiptClientName, setReceiptClientName] = useState("");
  const [receiptClientCui, setReceiptClientCui] = useState("");
  const [receiptClientAddress, setReceiptClientAddress] = useState("");
  const [receiptDate, setReceiptDate] = useState(todayIso);
  const [receiptAmount, setReceiptAmount] = useState("");
  const [receiptCurrency, setReceiptCurrency] = useState("RON");
  const [receiptDescription, setReceiptDescription] = useState("");
  const [lastCreatedReceipt, setLastCreatedReceipt] = useState<{
    id: number;
    number: string;
    hasInvoice: boolean;
  } | null>(null);

  // Manual Cash Register Operation modal state
  const [registerModalOpen, setRegisterModalOpen] = useState(false);
  const [regDocType, setRegDocType] =
    useState<CashRegisterDocType>("dispozitie_plata");
  const [regEntryDate, setRegEntryDate] = useState(todayIso);
  const [regDocNumber, setRegDocNumber] = useState("");
  const [regPartnerName, setRegPartnerName] = useState("");
  const [regPartnerCui, setRegPartnerCui] = useState("");
  const [regAmount, setRegAmount] = useState("");
  const [regCurrency, setRegCurrency] = useState("RON");
  const [regDescription, setRegDescription] = useState("");

  // Inline Radix confirmation modals (zero native browser popups)
  const [cancelReceiptTarget, setCancelReceiptTarget] =
    useState<CashReceiptItem | null>(null);
  const [deleteEntryTarget, setDeleteEntryTarget] =
    useState<CashRegisterEntryItem | null>(null);

  // PDF Preview state (MobilePdfQuickLookSheet on <768px, Dialog on Desktop)
  const [pdfPreview, setPdfPreview] = useState<{
    isOpen: boolean;
    title: string;
    pdfUrl: string | null;
    filename: string;
    blob: Blob | null;
    blobUrl: string | null;
    loading: boolean;
    error: string | null;
  }>({
    isOpen: false,
    title: "",
    pdfUrl: null,
    filename: "Chitanta.pdf",
    blob: null,
    blobUrl: null,
    loading: false,
    error: null,
  });
  const blobUrlRef = useRef<string | null>(null);

  const monthOptions = useMemo(() => buildRecentMonths(24), []);

  // Queries
  const receiptsQuery = commTrpc.listCashReceipts.useQuery(
    {
      month: monthFilter === "all" ? undefined : monthFilter,
      currency: currencyFilter,
    },
    { refetchOnWindowFocus: true }
  );

  const registerQuery = commTrpc.listCashRegister.useQuery(
    {
      month: monthFilter,
      currency: currencyFilter,
    },
    { refetchOnWindowFocus: true }
  );

  // Also fetch all tenant receipts to calculate remaining unpaid balance per emitted invoice
  const allReceiptsQuery = commTrpc.listCashReceipts.useQuery(undefined, {
    enabled: receiptModalOpen,
  });

  const { data: emittedList = [] } = trpc.emittedInvoice.list.useQuery();
  const { data: clientsData = [] } = trpc.clients.list.useQuery();

  const nextReceiptNumQuery = commTrpc.nextReceiptNumber.useQuery(
    { series: receiptSeries },
    { enabled: receiptModalOpen && Boolean(receiptSeries.trim()) }
  );

  useEffect(() => {
    if (receiptModalOpen && nextReceiptNumQuery.data?.number) {
      setReceiptNumber(nextReceiptNumQuery.data.number);
    }
  }, [receiptModalOpen, nextReceiptNumQuery.data?.number]);

  const invalidateAllCash = async () => {
    await Promise.all([
      receiptsQuery.refetch(),
      registerQuery.refetch(),
      allReceiptsQuery.refetch(),
      utils.emittedInvoice.list.invalidate(),
    ]);
  };

  // Unpaid / partially-paid emitted invoices with remaining cash balance
  const payableInvoices = useMemo(() => {
    const paidByInvId = new Map<number, number>();
    const allRecs: CashReceiptItem[] = Array.isArray(allReceiptsQuery.data)
      ? allReceiptsQuery.data
      : Array.isArray(receiptsQuery.data)
        ? receiptsQuery.data
        : [];

    for (const r of allRecs) {
      if (r.status === "valid" && r.emittedInvoiceId) {
        paidByInvId.set(
          r.emittedInvoiceId,
          Math.round(((paidByInvId.get(r.emittedInvoiceId) || 0) + Number(r.amount || 0)) * 100) /
            100
        );
      }
    }

    return (emittedList as any[])
      .filter((inv) => {
        const tot = Number(inv.total || 0);
        if (tot <= 0) return false;
        if (inv.status === "paid" || inv.status === "cancelled") return false;
        const alreadyPaid = paidByInvId.get(Number(inv.id)) || 0;
        return tot - alreadyPaid > 0.05;
      })
      .map((inv) => {
        const tot = Number(inv.total || 0);
        const alreadyPaid = paidByInvId.get(Number(inv.id)) || 0;
        const remaining = Math.max(0, Math.round((tot - alreadyPaid) * 100) / 100);
        return {
          ...inv,
          remaining,
        };
      });
  }, [emittedList, allReceiptsQuery.data, receiptsQuery.data]);

  const createReceiptMutation = commTrpc.createCashReceipt.useMutation({
    onSuccess: async (res: {
      id: number;
      number: string;
      markedInvoicePaid: boolean;
    }) => {
      toast.success(
        res.markedInvoicePaid
          ? `Chitanța ${res.number} a fost emisă, iar factura a fost marcată Încasată.`
          : `Chitanța ${res.number} a fost emisă și înregistrată în Registrul de Casă.`
      );
      setLastCreatedReceipt({
        id: res.id,
        number: res.number,
        hasInvoice: receiptInvoiceId !== "free",
      });
      await invalidateAllCash();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Nu s-a putut emite chitanța.");
    },
  });

  const cancelReceiptMutation = commTrpc.cancelCashReceipt.useMutation({
    onSuccess: async () => {
      toast.success(
        "Chitanța a fost anulată și eliminată din soldul Registrului de Casă."
      );
      setCancelReceiptTarget(null);
      await invalidateAllCash();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Chitanța nu a putut fi anulată.");
    },
  });

  const createRegisterEntryMutation =
    commTrpc.createCashRegisterEntry.useMutation({
      onSuccess: async () => {
        toast.success("Operațiunea a fost înregistrată în Registrul de Casă.");
        setRegisterModalOpen(false);
        await invalidateAllCash();
      },
      onError: (err: any) => {
        toast.error(err?.message || "Nu s-a putut salva operațiunea de casă.");
      },
    });

  const deleteRegisterEntryMutation =
    commTrpc.deleteCashRegisterEntry.useMutation({
      onSuccess: async () => {
        toast.success("Operațiunea a fost ștearsă din Registrul de Casă.");
        setDeleteEntryTarget(null);
        await invalidateAllCash();
      },
      onError: (err: any) => {
        toast.error(err?.message || "Operațiunea nu a putut fi ștearsă.");
      },
    });

  // Filtered datasets
  const allReceipts: CashReceiptItem[] = useMemo(
    () => (Array.isArray(receiptsQuery.data) ? receiptsQuery.data : []),
    [receiptsQuery.data]
  );

  const registerReport: CashRegisterReportData = useMemo(
    () =>
      registerQuery.data || {
        month: monthFilter === "all" ? currentMonthYm() : monthFilter,
        currency: currencyFilter,
        openingBalance: 0,
        totalIn: 0,
        totalOut: 0,
        closingBalance: 0,
        entries: [],
      },
    [registerQuery.data, monthFilter, currencyFilter]
  );

  const filteredReceipts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allReceipts.filter((r) => {
      if (opTypeFilter === "valid" && r.status !== "valid") return false;
      if (opTypeFilter === "cancelled" && r.status !== "cancelled") {
        return false;
      }
      if (
        opTypeFilter !== "all" &&
        opTypeFilter !== "valid" &&
        opTypeFilter !== "cancelled" &&
        opTypeFilter !== "chitanta"
      ) {
        return false;
      }
      if (q) {
        const hay = [
          r.number,
          r.series,
          r.clientName,
          r.clientCUI,
          r.invoiceNumber,
          r.description,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allReceipts, search, opTypeFilter]);

  const filteredRegisterEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (registerReport.entries || []).filter((entry) => {
      if (
        opTypeFilter !== "all" &&
        opTypeFilter !== "valid" &&
        opTypeFilter !== "cancelled"
      ) {
        if (opTypeFilter === "in" && entry.direction !== "in") return false;
        if (opTypeFilter === "out" && entry.direction !== "out") return false;
        if (
          opTypeFilter !== "in" &&
          opTypeFilter !== "out" &&
          entry.docType !== opTypeFilter
        ) {
          return false;
        }
      }
      if (q) {
        const hay = [
          entry.docNumber,
          REGISTER_OP_LABELS[entry.docType],
          entry.partnerName,
          entry.partnerCui,
          entry.description,
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [registerReport.entries, search, opTypeFilter]);

  // Dynamic KPI values reactive to active search & filter (exact like Evidență Casă/Bancă)
  const isSearchOrTypeFiltered =
    search.trim() !== "" || opTypeFilter !== "all";

  const dynamicKpis = useMemo(() => {
    const validReceiptsCount = filteredReceipts.filter(
      (r) => r.status === "valid"
    ).length;

    if (!isSearchOrTypeFiltered) {
      return {
        currentBalance: registerReport.closingBalance,
        totalIn: registerReport.totalIn,
        totalOut: registerReport.totalOut,
        receiptsCount: validReceiptsCount,
      };
    }

    let inSum = 0;
    let outSum = 0;
    for (const e of filteredRegisterEntries) {
      if (e.direction === "in") {
        inSum = Math.round((inSum + Number(e.amount || 0)) * 100) / 100;
      } else {
        outSum = Math.round((outSum + Number(e.amount || 0)) * 100) / 100;
      }
    }

    const lastFilteredBalance =
      filteredRegisterEntries.length > 0
        ? filteredRegisterEntries[filteredRegisterEntries.length - 1]
            .runningBalance
        : Math.round((inSum - outSum) * 100) / 100;

    return {
      currentBalance: lastFilteredBalance,
      totalIn: inSum,
      totalOut: outSum,
      receiptsCount: validReceiptsCount,
    };
  }, [
    filteredReceipts,
    filteredRegisterEntries,
    isSearchOrTypeFiltered,
    registerReport,
  ]);

  const hasActiveFilters =
    search.trim() !== "" ||
    opTypeFilter !== "all" ||
    monthFilter !== currentMonthYm() ||
    currencyFilter !== "RON";

  // PDF & XLSX handlers
  const loadPdfForPreview = async (
    url: string,
    title: string,
    filename: string
  ) => {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    setPdfPreview({
      isOpen: true,
      title,
      pdfUrl: url,
      filename,
      blob: null,
      blobUrl: null,
      loading: true,
      error: null,
    });

    try {
      const { url: authUrl, headers } = buildAuthenticatedPdfFetchInit(url);
      const res = await fetch(authUrl, { credentials: "include", headers });
      if (!res.ok) {
        let msg = `Documentul nu a putut fi deschis (${res.status})`;
        try {
          const j = await res.json();
          if (j?.error) msg = j.error;
        } catch {
          /* ignore */
        }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const bUrl = URL.createObjectURL(blob);
      blobUrlRef.current = bUrl;
      setPdfPreview((prev) => ({
        ...prev,
        blob,
        blobUrl: bUrl,
        loading: false,
        error: null,
      }));
    } catch (e: any) {
      setPdfPreview((prev) => ({
        ...prev,
        loading: false,
        error: e?.message || "Eroare la încărcarea documentului PDF.",
      }));
    }
  };

  const closePdfPreview = () => {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    setPdfPreview((prev) => ({
      ...prev,
      isOpen: false,
      blob: null,
      blobUrl: null,
    }));
  };

  const downloadAuthenticatedFile = async (rawUrl: string, filename: string) => {
    try {
      const { url, headers } = buildAuthenticatedPdfFetchInit(rawUrl);
      const res = await fetch(url, { credentials: "include", headers });
      if (!res.ok) throw new Error("Fișierul nu a putut fi descărcat.");
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(objUrl);
    } catch (err: any) {
      toast.error(err?.message || "Eroare la descărcarea fișierului.");
    }
  };

  const exportMonth =
    monthFilter === "all" ? currentMonthYm() : monthFilter;

  // Open Emit Chitanță modal
  const openEmitReceiptModal = () => {
    setLastCreatedReceipt(null);
    setReceiptSeries("CHIT");
    setReceiptNumber(nextReceiptNumQuery.data?.number || "");
    setReceiptInvoiceId("free");
    setReceiptClientId("manual");
    setReceiptClientName("");
    setReceiptClientCui("");
    setReceiptClientAddress("");
    setReceiptDate(todayIso());
    setReceiptAmount("");
    setReceiptCurrency(currencyFilter || "RON");
    setReceiptDescription("");
    setReceiptModalOpen(true);
  };

  const handleSelectInvoiceForReceipt = (val: string) => {
    setReceiptInvoiceId(val);
    if (val === "free") return;
    const inv = payableInvoices.find((item) => String(item.id) === val);
    if (!inv) return;
    setReceiptClientId(inv.clientId ? String(inv.clientId) : "manual");
    setReceiptClientName(inv.clientName || "");
    setReceiptClientCui(inv.clientCUI || "");
    setReceiptClientAddress(inv.clientAddress || "");
    setReceiptCurrency((inv.currency || "RON").toUpperCase());
    setReceiptAmount(inv.remaining.toFixed(2));
    setReceiptDescription(`Contravaloare factură ${inv.number}`);
  };

  const handleSelectClientForReceipt = (val: string) => {
    setReceiptClientId(val);
    if (val === "manual") return;
    const client = (clientsData as any[]).find((c) => String(c.id) === val);
    if (!client) return;
    setReceiptClientName(client.name || "");
    setReceiptClientCui(client.cui || "");
    setReceiptClientAddress(client.address || "");
  };

  const handleEmitReceiptSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const amt = parseFloat(receiptAmount.replace(",", ".")) || 0;
    if (amt <= 0) {
      toast.error("Introdu o sumă pozitivă pe chitanță.");
      return;
    }
    if (!receiptClientName.trim()) {
      toast.error("Completează numele clientului.");
      return;
    }

    const selectedInv =
      receiptInvoiceId !== "free"
        ? payableInvoices.find((i) => String(i.id) === receiptInvoiceId)
        : null;

    createReceiptMutation.mutate({
      series: receiptSeries.trim().toUpperCase() || "CHIT",
      number: receiptNumber.trim() || undefined,
      emittedInvoiceId: selectedInv ? Number(selectedInv.id) : null,
      invoiceNumber: selectedInv ? String(selectedInv.number) : null,
      clientId:
        receiptClientId !== "manual" ? Number(receiptClientId) : null,
      clientName: receiptClientName.trim(),
      clientCUI: receiptClientCui.trim() || null,
      clientAddress: receiptClientAddress.trim() || null,
      receiptDate,
      amount: amt,
      currency: receiptCurrency,
      description:
        receiptDescription.trim() ||
        (selectedInv
          ? `Contravaloare factură ${selectedInv.number}`
          : `Încasare numerar de la ${receiptClientName.trim()}`),
    });
  };

  // Open Manual Cash Register modal
  const openRegisterEntryModal = () => {
    setRegDocType("dispozitie_plata");
    setRegEntryDate(todayIso());
    setRegDocNumber("");
    setRegPartnerName("");
    setRegPartnerCui("");
    setRegAmount("");
    setRegCurrency(currencyFilter || "RON");
    setRegDescription("");
    setRegisterModalOpen(true);
  };

  const handleRegisterEntrySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const amt = parseFloat(regAmount.replace(",", ".")) || 0;
    if (amt <= 0) {
      toast.error("Suma operațiunii trebuie să fie pozitivă.");
      return;
    }
    if (!regDocNumber.trim()) {
      toast.error("Completează numărul documentului justificativ.");
      return;
    }
    if (!regDescription.trim()) {
      toast.error("Completează explicația operațiunii de casă.");
      return;
    }

    const opt = MANUAL_REGISTER_OPTIONS.find((o) => o.value === regDocType);
    createRegisterEntryMutation.mutate({
      entryDate: regEntryDate,
      direction: opt?.direction || "out",
      docType: regDocType,
      docNumber: regDocNumber.trim(),
      partnerName: regPartnerName.trim() || null,
      partnerCui: regPartnerCui.trim() || null,
      description: regDescription.trim(),
      amount: amt,
      currency: regCurrency,
    });
  };

  const isMobileViewport =
    isMobile || (typeof window !== "undefined" && window.innerWidth < 768);

  return (
    <div className="p-3 sm:p-5 max-w-full space-y-4 font-sans">
      {/* Header — Apple HIG Window Title + Segmented Control + Circular Exports + Primary CTA */}
      <div className="flex items-center justify-between gap-3 flex-wrap px-0.5">
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
            Casă & Chitanțe
          </h1>

          <div
            role="tablist"
            aria-label="Vizualizare casierie"
            className="apple-segmented shrink-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "chitante"}
              data-active={activeTab === "chitante"}
              onClick={() => setActiveTab("chitante")}
              className="apple-segmented-item px-3 cursor-pointer touch-manipulation"
            >
              Chitanțe
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "registru"}
              data-active={activeTab === "registru"}
              onClick={() => setActiveTab("registru")}
              className="apple-segmented-item px-3 cursor-pointer touch-manipulation"
            >
              Registru de Casă
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() =>
              loadPdfForPreview(
                `/api/pdf/registru-casa?month=${encodeURIComponent(exportMonth)}&currency=${encodeURIComponent(currencyFilter)}`,
                `Registru de Casă — ${exportMonth} (${currencyFilter})`,
                `Registru_Casa_${exportMonth}_${currencyFilter}.pdf`
              )
            }
            title="PDF Registru de Casă"
            aria-label="PDF Registru de Casă"
            className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer touch-manipulation"
          >
            <FileText className="w-3.5 h-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() =>
              downloadAuthenticatedFile(
                `/api/export/registru-casa.xlsx?month=${encodeURIComponent(exportMonth)}&currency=${encodeURIComponent(currencyFilter)}`,
                `Registru_Casa_${exportMonth}_${currencyFilter}.xlsx`
              )
            }
            title="Excel Registru de Casă"
            aria-label="Excel Registru de Casă"
            className="w-8 h-8 rounded-full apple-btn-glass text-emerald-700 dark:text-emerald-400 inline-flex items-center justify-center cursor-pointer touch-manipulation"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() =>
              activeTab === "chitante"
                ? openEmitReceiptModal()
                : openRegisterEntryModal()
            }
            title={
              activeTab === "chitante"
                ? "Emite chitanță"
                : "Operațiune casă"
            }
            aria-label={
              activeTab === "chitante"
                ? "Emite chitanță"
                : "Operațiune casă"
            }
            className="apple-btn-prominent w-9 h-9 rounded-full text-white inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* 4 Dynamically Filtered KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Sold Casă Curent
          </span>
          <span
            className={`text-[17px] sm:text-[19px] font-bold tracking-[-0.02em] leading-tight truncate ${
              dynamicKpis.currentBalance < 0
                ? "text-[#ff3b30] dark:text-[#ff453a]"
                : "text-[#1d1d1f] dark:text-[#f5f5f7]"
            }`}
          >
            {formatAmount(dynamicKpis.currentBalance, currencyFilter)}
          </span>
        </div>

        <div
          role="button"
          tabIndex={0}
          onClick={() => {
            setActiveTab("registru");
            setOpTypeFilter(opTypeFilter === "in" ? "all" : "in");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              setActiveTab("registru");
              setOpTypeFilter(opTypeFilter === "in" ? "all" : "in");
            }
          }}
          className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 cursor-pointer hover:shadow-sm transition-all"
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Încasări numerar
          </span>
          <span className="text-[17px] sm:text-[19px] font-bold text-emerald-600 dark:text-emerald-400 tracking-[-0.02em] leading-tight truncate">
            +{formatAmount(dynamicKpis.totalIn, currencyFilter)}
          </span>
        </div>

        <div
          role="button"
          tabIndex={0}
          onClick={() => {
            setActiveTab("registru");
            setOpTypeFilter(opTypeFilter === "out" ? "all" : "out");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              setActiveTab("registru");
              setOpTypeFilter(opTypeFilter === "out" ? "all" : "out");
            }
          }}
          className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 cursor-pointer hover:shadow-sm transition-all"
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Plăți numerar
          </span>
          <span className="text-[17px] sm:text-[19px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight truncate">
            -{formatAmount(dynamicKpis.totalOut, currencyFilter)}
          </span>
        </div>

        <div
          role="button"
          tabIndex={0}
          onClick={() => setActiveTab("chitante")}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") setActiveTab("chitante");
          }}
          className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 cursor-pointer hover:shadow-sm transition-all"
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Chitanțe emise
          </span>
          <span className="text-[17px] sm:text-[19px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight">
            {dynamicKpis.receiptsCount}
          </span>
        </div>
      </div>

      {/* Filter Bar — Mobile (Row 1 16px search + Row 2 dropdowns: Lună, Monedă, Tip operațiune) & Desktop */}
      <div className="apple-surface px-3 py-2.5">
        {/* Mobile Filter Bar (< 768px) */}
        <div className="md:hidden space-y-2">
          <div className="flex items-center gap-1.5 w-full min-w-0">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                style={{ paddingLeft: 36, paddingRight: search ? 34 : 14 }}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută chitanță, client, factură, explicație..."
                className="apple-pill-control rounded-full w-full h-[38px] text-[16px] md:text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] outline-none touch-manipulation"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  title="Șterge căutarea"
                  aria-label="Șterge căutarea"
                  className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 rounded-full inline-flex items-center justify-center text-[#6e6e73] dark:text-[#98989d] touch-manipulation"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setSearch("");
                  setOpTypeFilter("all");
                  setMonthFilter(currentMonthYm());
                  setCurrencyFilter("RON");
                }}
                title="Resetează filtrele"
                aria-label="Resetează filtrele"
                className="apple-pill-control w-[38px] h-[38px] rounded-full shrink-0 inline-flex items-center justify-center text-[#6e6e73] dark:text-[#98989d] cursor-pointer touch-manipulation"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          <div className="grid grid-cols-3 gap-1.5 w-full min-w-0">
            <Select value={monthFilter} onValueChange={setMonthFilter}>
              <SelectTrigger
                data-filtered={monthFilter !== currentMonthYm()}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] flex items-center justify-between gap-1 [&>span]:truncate"
              >
                <SelectValue placeholder="Lună" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Toate lunile</SelectItem>
                {monthOptions.map((m) => (
                  <SelectItem key={m.value} value={m.value}>
                    {m.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={currencyFilter} onValueChange={setCurrencyFilter}>
              <SelectTrigger
                data-filtered={currencyFilter !== "RON"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] flex items-center justify-between gap-1 [&>span]:truncate"
              >
                <SelectValue placeholder="Monedă" />
              </SelectTrigger>
              <SelectContent>
                {CURRENCIES.map((c) => (
                  <SelectItem key={c} value={c}>
                    Casa {c}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={opTypeFilter} onValueChange={setOpTypeFilter}>
              <SelectTrigger
                data-filtered={opTypeFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] flex items-center justify-between gap-1 [&>span]:truncate"
              >
                <SelectValue placeholder="Tip" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Tip: Toate</SelectItem>
                {activeTab === "chitante" ? (
                  <>
                    <SelectItem value="valid">Valide</SelectItem>
                    <SelectItem value="cancelled">Anulate</SelectItem>
                  </>
                ) : (
                  <>
                    <SelectItem value="in">Încasări (+)</SelectItem>
                    <SelectItem value="out">Plăți (-)</SelectItem>
                    <SelectItem value="chitanta">Chitanțe</SelectItem>
                    <SelectItem value="dispozitie_plata">
                      Disp. plată
                    </SelectItem>
                    <SelectItem value="dispozitie_incasare">
                      Disp. încasare
                    </SelectItem>
                    <SelectItem value="depunere_banca">
                      Depunere bancă
                    </SelectItem>
                    <SelectItem value="ridicare_banca">
                      Ridicare bancă
                    </SelectItem>
                    <SelectItem value="bon_fiscal">Bon fiscal</SelectItem>
                  </>
                )}
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* Desktop Filter Bar (>= 768px) */}
        <div className="hidden md:flex flex-wrap xl:flex-nowrap items-center gap-2 w-full min-w-0">
          <Select value={monthFilter} onValueChange={setMonthFilter}>
            <SelectTrigger
              data-filtered={monthFilter !== currentMonthYm()}
              className="apple-pill-control h-[34px] w-auto shrink-0 px-3 text-[12.5px] flex items-center gap-1.5"
            >
              <SelectValue placeholder="Luna curentă" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Toate lunile</SelectItem>
              {monthOptions.map((m) => (
                <SelectItem key={m.value} value={m.value}>
                  {m.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <div className="apple-segmented shrink-0">
            {CURRENCIES.map((c) => (
              <button
                key={c}
                type="button"
                data-active={currencyFilter === c}
                onClick={() => setCurrencyFilter(c)}
                className="apple-segmented-item px-2.5 cursor-pointer"
              >
                Casa {c}
              </button>
            ))}
          </div>

          <Select value={opTypeFilter} onValueChange={setOpTypeFilter}>
            <SelectTrigger
              data-filtered={opTypeFilter !== "all"}
              className="apple-pill-control h-[34px] w-auto shrink-0 px-3 text-[12.5px] flex items-center gap-1.5"
            >
              <SelectValue placeholder="Toate operațiunile" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Toate operațiunile</SelectItem>
              {activeTab === "chitante" ? (
                <>
                  <SelectItem value="valid">Chitanțe valide</SelectItem>
                  <SelectItem value="cancelled">Chitanțe anulate</SelectItem>
                </>
              ) : (
                <>
                  <SelectItem value="in">Doar încasări (+)</SelectItem>
                  <SelectItem value="out">Doar plăți (-)</SelectItem>
                  <SelectItem value="chitanta">Chitanță fiscală</SelectItem>
                  <SelectItem value="dispozitie_plata">
                    Dispoziție de plată
                  </SelectItem>
                  <SelectItem value="dispozitie_incasare">
                    Dispoziție de încasare
                  </SelectItem>
                  <SelectItem value="depunere_banca">
                    Depunere la bancă
                  </SelectItem>
                  <SelectItem value="ridicare_banca">
                    Ridicare de la bancă
                  </SelectItem>
                  <SelectItem value="bon_fiscal">Bon fiscal</SelectItem>
                </>
              )}
            </SelectContent>
          </Select>

          <div className="ml-auto flex items-center gap-2 flex-1 max-w-[310px] min-w-[160px]">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                style={{ paddingLeft: 34, paddingRight: search ? 30 : 12 }}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută chitanță, partener, factură..."
                className="apple-pill-control rounded-full w-full h-[34px] text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] outline-none"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  title="Șterge căutarea"
                  aria-label="Șterge căutarea"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 w-5 h-5 rounded-full inline-flex items-center justify-center text-[#6e6e73] dark:text-[#98989d] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setSearch("");
                  setOpTypeFilter("all");
                  setMonthFilter(currentMonthYm());
                  setCurrencyFilter("RON");
                }}
                title="Elimină toate filtrele"
                aria-label="Elimină toate filtrele"
                className="apple-pill-control w-[34px] h-[34px] rounded-full shrink-0 inline-flex items-center justify-center text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* TAB 1: CHITANȚIER FISCAL */}
      {activeTab === "chitante" ? (
        <div className="apple-surface overflow-hidden">
          {/* Mobile Chitanțe Cards (< 768px) */}
          <div className="md:hidden">
            {receiptsQuery.isLoading ? (
              <div className="py-14 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
              </div>
            ) : filteredReceipts.length === 0 ? (
              <div className="py-12 px-4 text-center text-[#6e6e73] dark:text-[#98989d] text-[13px]">
                {allReceipts.length === 0
                  ? "Nicio chitanță emisă în perioada selectată."
                  : "Nicio chitanță găsită pentru filtrele active."}
              </div>
            ) : (
              <div className="divide-y divide-black/[0.05] dark:divide-white/[0.07]">
                {filteredReceipts.map((r) => (
                  <div
                    key={`m-chit-${r.id}`}
                    className="p-3.5 space-y-2 min-w-0"
                  >
                    <div className="flex items-start justify-between gap-2.5 min-w-0">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums">
                            {r.number}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10.5px] font-medium border leading-none ${
                              r.status === "cancelled"
                                ? "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/45 dark:text-rose-300 dark:border-rose-800"
                                : "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/45 dark:text-emerald-300 dark:border-emerald-800"
                            }`}
                          >
                            {r.status === "cancelled" ? "Anulată" : "Validă"}
                          </span>
                          {r.emittedInvoiceId && r.invoiceNumber && (
                            <Link
                              href={`/facturi-emise-nou/view/${r.emittedInvoiceId}`}
                              className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-blue-500/10 text-blue-700 dark:text-blue-300 leading-none hover:underline"
                            >
                              {r.invoiceNumber}
                            </Link>
                          )}
                        </div>
                        <div className="mt-1 text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                          {r.clientName}
                        </div>
                        <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums truncate">
                          {formatDateRo(r.receiptDate)} · {r.description}
                        </div>
                      </div>

                      <div
                        className={`text-[14px] font-bold font-sans tabular-nums shrink-0 ${
                          r.status === "cancelled"
                            ? "line-through text-[#8e8e93]"
                            : "text-emerald-600 dark:text-emerald-400"
                        }`}
                      >
                        {formatAmount(r.amount, r.currency)}
                      </div>
                    </div>

                    <div className="flex items-center justify-end gap-1.5 pt-0.5">
                      <button
                        type="button"
                        onClick={() =>
                          loadPdfForPreview(
                            `/api/pdf/chitanta/${r.id}`,
                            `Chitanță ${r.number}`,
                            `Chitanta_${r.number}.pdf`
                          )
                        }
                        title="Previzualizează Chitanța PDF"
                        aria-label="Previzualizează Chitanța PDF"
                        className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer touch-manipulation"
                      >
                        <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>

                      {r.emittedInvoiceId && (
                        <button
                          type="button"
                          onClick={() =>
                            loadPdfForPreview(
                              `/api/pdf/chitanta/${r.id}?combined=1`,
                              `Factură + Chitanță ${r.number}`,
                              `Factura_Chitanta_${r.number}.pdf`
                            )
                          }
                          title="Factură + Chitanță pe aceeași pagină A4"
                          aria-label="Factură + Chitanță pe aceeași pagină A4"
                          className="w-8 h-8 rounded-full apple-btn-glass text-blue-700 dark:text-blue-300 inline-flex items-center justify-center cursor-pointer touch-manipulation"
                        >
                          <Files className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() =>
                          downloadAuthenticatedFile(
                            `/api/pdf/chitanta/${r.id}?download=1`,
                            `Chitanta_${r.number}.pdf`
                          )
                        }
                        title="Descarcă Chitanța PDF"
                        aria-label="Descarcă Chitanța PDF"
                        className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer touch-manipulation"
                      >
                        <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>

                      {r.status === "valid" && (
                        <button
                          type="button"
                          onClick={() => setCancelReceiptTarget(r)}
                          title="Anulează chitanța"
                          aria-label="Anulează chitanța"
                          className="w-8 h-8 rounded-full apple-btn-glass text-[#ff3b30] dark:text-[#ff453a] inline-flex items-center justify-center cursor-pointer touch-manipulation"
                        >
                          <Ban className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Desktop Chitanțe Table (>= 768px) */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-sm font-sans">
              <thead>
                <tr className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                  <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                    Chitanță & Stare
                  </th>
                  <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                    Data
                  </th>
                  <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Client
                  </th>
                  <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Factură / Reprezentând
                  </th>
                  <th className="text-right px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                    Sumă încasată
                  </th>
                  <th className="text-right px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                    Acțiuni
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                {receiptsQuery.isLoading ? (
                  <tr>
                    <td colSpan={6} className="py-14 text-center">
                      <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73] mx-auto" />
                    </td>
                  </tr>
                ) : filteredReceipts.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="py-12 text-center text-[#6e6e73] dark:text-[#98989d] text-[13px]"
                    >
                      {allReceipts.length === 0
                        ? "Nicio chitanță emisă în perioada selectată."
                        : "Nicio chitanță găsită pentru filtrele active."}
                    </td>
                  </tr>
                ) : (
                  filteredReceipts.map((r) => (
                    <tr
                      key={r.id}
                      className="hover:bg-[#f5f5f7]/80 dark:hover:bg-white/[0.035] transition-colors"
                    >
                      <td className="px-4 py-3 whitespace-nowrap font-sans tabular-nums">
                        <div className="flex items-center gap-2">
                          <span className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {r.number}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[11px] font-medium border leading-none ${
                              r.status === "cancelled"
                                ? "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/45 dark:text-rose-300 dark:border-rose-800"
                                : "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/45 dark:text-emerald-300 dark:border-emerald-800"
                            }`}
                          >
                            {r.status === "cancelled" ? "Anulată" : "Validă"}
                          </span>
                        </div>
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap font-sans tabular-nums text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7]">
                        {formatDateRo(r.receiptDate)}
                      </td>

                      <td className="px-4 py-3 min-w-0">
                        <div className="text-[13.5px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] max-w-[230px] truncate">
                          {r.clientName}
                        </div>
                        {r.clientCUI && (
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
                            CIF {r.clientCUI}
                          </div>
                        )}
                      </td>

                      <td className="px-4 py-3 min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {r.emittedInvoiceId && r.invoiceNumber && (
                            <Link
                              href={`/facturi-emise-nou/view/${r.emittedInvoiceId}`}
                              className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-blue-500/10 text-blue-700 dark:text-blue-300 hover:underline font-sans tabular-nums"
                            >
                              {r.invoiceNumber}
                            </Link>
                          )}
                          <span className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] max-w-[260px] truncate">
                            {r.description}
                          </span>
                        </div>
                      </td>

                      <td
                        className={`px-4 py-3 text-right whitespace-nowrap font-sans tabular-nums text-[13.5px] font-bold ${
                          r.status === "cancelled"
                            ? "line-through text-[#8e8e93]"
                            : "text-emerald-600 dark:text-emerald-400"
                        }`}
                      >
                        {formatAmount(r.amount, r.currency)}
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              loadPdfForPreview(
                                `/api/pdf/chitanta/${r.id}`,
                                `Chitanță ${r.number}`,
                                `Chitanta_${r.number}.pdf`
                              )
                            }
                            title="Previzualizează Chitanța PDF (2 exemplare A4)"
                            aria-label="Previzualizează Chitanța PDF"
                            className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer"
                          >
                            <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>

                          {r.emittedInvoiceId && (
                            <button
                              type="button"
                              onClick={() =>
                                loadPdfForPreview(
                                  `/api/pdf/chitanta/${r.id}?combined=1`,
                                  `Factură + Chitanță ${r.number}`,
                                  `Factura_Chitanta_${r.number}.pdf`
                                )
                              }
                              title="Factură + Chitanță pe aceeași pagină A4"
                              aria-label="Factură + Chitanță pe aceeași pagină A4"
                              className="w-8 h-8 rounded-full apple-btn-glass text-blue-700 dark:text-blue-300 inline-flex items-center justify-center cursor-pointer"
                            >
                              <Files className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() =>
                              downloadAuthenticatedFile(
                                `/api/pdf/chitanta/${r.id}?download=1`,
                                `Chitanta_${r.number}.pdf`
                              )
                            }
                            title="Descarcă PDF"
                            aria-label="Descarcă PDF"
                            className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>

                          {r.status === "valid" && (
                            <button
                              type="button"
                              onClick={() => setCancelReceiptTarget(r)}
                              title="Anulează chitanța"
                              aria-label="Anulează chitanța"
                              className="w-8 h-8 rounded-full apple-btn-glass text-[#ff3b30] dark:text-[#ff453a] inline-flex items-center justify-center cursor-pointer"
                            >
                              <Ban className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        /* TAB 2: REGISTRU DE CASĂ (Chronological Ledger with Running Balance) */
        <div className="apple-surface overflow-hidden">
          {/* Opening Balance Header Strip */}
          <div className="px-4 py-2.5 bg-[#f5f5f7]/80 dark:bg-white/[0.03] border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-2 font-sans tabular-nums">
            <span className="text-[12.5px] font-semibold text-[#6e6e73] dark:text-[#98989d]">
              Sold inițial reportat (
              {monthFilter === "all" ? "început" : `${monthFilter}-01`})
            </span>
            <span className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
              {formatAmount(registerReport.openingBalance, currencyFilter)}
            </span>
          </div>

          {/* Mobile Registru de Casă Cards (< 768px) */}
          <div className="md:hidden">
            {registerQuery.isLoading ? (
              <div className="py-14 flex items-center justify-center">
                <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
              </div>
            ) : filteredRegisterEntries.length === 0 ? (
              <div className="py-12 px-4 text-center text-[#6e6e73] dark:text-[#98989d] text-[13px]">
                Nicio operațiune în Registrul de Casă pentru perioada selectată.
              </div>
            ) : (
              <div className="divide-y divide-black/[0.05] dark:divide-white/[0.07]">
                {filteredRegisterEntries.map((entry) => (
                  <div
                    key={`m-reg-${entry.id}`}
                    className="p-3.5 space-y-1.5 min-w-0 font-sans tabular-nums"
                  >
                    <div className="flex items-start justify-between gap-2.5 min-w-0">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span
                            className={`w-5 h-5 rounded-full inline-flex items-center justify-center shrink-0 ${
                              entry.direction === "in"
                                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                                : "bg-rose-500/15 text-rose-700 dark:text-rose-300"
                            }`}
                          >
                            {entry.direction === "in" ? (
                              <ArrowDownLeft className="w-3.5 h-3.5" />
                            ) : (
                              <ArrowUpRight className="w-3.5 h-3.5" />
                            )}
                          </span>
                          <span className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {entry.docNumber}
                          </span>
                          <span className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                            {REGISTER_OP_LABELS[entry.docType] || entry.docType}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[12.5px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                          {entry.partnerName || entry.description}
                        </div>
                        <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                          {formatDateRo(entry.entryDate)}
                          {entry.partnerName ? ` · ${entry.description}` : ""}
                        </div>
                      </div>

                      <div className="text-right shrink-0">
                        <div
                          className={`text-[14px] font-bold ${
                            entry.direction === "in"
                              ? "text-emerald-600 dark:text-emerald-400"
                              : "text-[#ff3b30] dark:text-[#ff453a]"
                          }`}
                        >
                          {entry.direction === "in" ? "+" : "-"}
                          {formatAmount(entry.amount, entry.currency)}
                        </div>
                        <div className="text-[11px] font-semibold text-[#6e6e73] dark:text-[#98989d]">
                          Sold:{" "}
                          {formatAmount(entry.runningBalance, entry.currency)}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-end gap-1.5">
                      {entry.cashReceiptId ? (
                        <button
                          type="button"
                          onClick={() =>
                            loadPdfForPreview(
                              `/api/pdf/chitanta/${entry.cashReceiptId}`,
                              `Chitanță ${entry.docNumber}`,
                              `Chitanta_${entry.docNumber}.pdf`
                            )
                          }
                          title="Previzualizează Chitanța PDF"
                          aria-label="Previzualizează Chitanța PDF"
                          className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer touch-manipulation"
                        >
                          <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setDeleteEntryTarget(entry)}
                          title="Șterge operațiunea"
                          aria-label="Șterge operațiunea"
                          className="w-8 h-8 rounded-full apple-btn-glass text-[#ff3b30] dark:text-[#ff453a] inline-flex items-center justify-center cursor-pointer touch-manipulation"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Desktop Registru de Casă Table (>= 768px) */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-sm font-sans tabular-nums">
              <thead>
                <tr className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                  <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                    Data
                  </th>
                  <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                    Tip & Nr. document
                  </th>
                  <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Partener & Explicații
                  </th>
                  <th className="text-right px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                    Încasări (+)
                  </th>
                  <th className="text-right px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                    Plăți (-)
                  </th>
                  <th className="text-right px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                    Sold după operațiune
                  </th>
                  <th className="text-right px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                    Acțiuni
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                {registerQuery.isLoading ? (
                  <tr>
                    <td colSpan={7} className="py-14 text-center">
                      <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73] mx-auto" />
                    </td>
                  </tr>
                ) : filteredRegisterEntries.length === 0 ? (
                  <tr>
                    <td
                      colSpan={7}
                      className="py-12 text-center text-[#6e6e73] dark:text-[#98989d] text-[13px]"
                    >
                      Nicio operațiune în Registrul de Casă pentru perioada selectată.
                    </td>
                  </tr>
                ) : (
                  filteredRegisterEntries.map((entry) => (
                    <tr
                      key={entry.id}
                      className="hover:bg-[#f5f5f7]/80 dark:hover:bg-white/[0.035] transition-colors"
                    >
                      <td className="px-4 py-3 whitespace-nowrap text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7]">
                        {formatDateRo(entry.entryDate)}
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {entry.docNumber}
                        </div>
                        <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                          {REGISTER_OP_LABELS[entry.docType] || entry.docType}
                        </div>
                      </td>

                      <td className="px-4 py-3 min-w-0">
                        {entry.partnerName && (
                          <div className="text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] max-w-[280px] truncate">
                            {entry.partnerName}
                            {entry.partnerCui ? ` (${entry.partnerCui})` : ""}
                          </div>
                        )}
                        <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] max-w-[320px] truncate">
                          {entry.description}
                        </div>
                      </td>

                      <td className="px-4 py-3 text-right whitespace-nowrap text-[13.5px] font-bold text-emerald-600 dark:text-emerald-400">
                        {entry.direction === "in"
                          ? `+${formatAmount(entry.amount, entry.currency)}`
                          : "—"}
                      </td>

                      <td className="px-4 py-3 text-right whitespace-nowrap text-[13.5px] font-bold text-[#ff3b30] dark:text-[#ff453a]">
                        {entry.direction === "out"
                          ? `-${formatAmount(entry.amount, entry.currency)}`
                          : "—"}
                      </td>

                      <td className="px-4 py-3 text-right whitespace-nowrap text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                        {formatAmount(entry.runningBalance, entry.currency)}
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1.5">
                          {entry.cashReceiptId ? (
                            <button
                              type="button"
                              onClick={() =>
                                loadPdfForPreview(
                                  `/api/pdf/chitanta/${entry.cashReceiptId}`,
                                  `Chitanță ${entry.docNumber}`,
                                  `Chitanta_${entry.docNumber}.pdf`
                                )
                              }
                              title="Previzualizează Chitanța PDF"
                              aria-label="Previzualizează Chitanța PDF"
                              className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer"
                            >
                              <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => setDeleteEntryTarget(entry)}
                              title="Șterge operațiunea"
                              aria-label="Șterge operațiunea"
                              className="w-8 h-8 rounded-full apple-btn-glass text-[#ff3b30] dark:text-[#ff453a] inline-flex items-center justify-center cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Closing Balance Summary Strip */}
          <div className="px-4 py-3 bg-[#f5f5f7]/80 dark:bg-white/[0.03] border-t border-black/[0.06] dark:border-white/[0.08] flex flex-wrap items-center justify-between gap-3 font-sans tabular-nums">
            <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d]">
              Rulaj perioadă:{" "}
              <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                +{formatAmount(dynamicKpis.totalIn, currencyFilter)}
              </span>{" "}
              /{" "}
              <span className="font-semibold text-[#ff3b30] dark:text-[#ff453a]">
                -{formatAmount(dynamicKpis.totalOut, currencyFilter)}
              </span>
            </div>
            <div className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
              Sold final casă:{" "}
              {formatAmount(dynamicKpis.currentBalance, currencyFilter)}
            </div>
          </div>
        </div>
      )}

      {/* Emit Chitanță Modal */}
      <Dialog open={receiptModalOpen} onOpenChange={setReceiptModalOpen}>
        <DialogContent className="w-[calc(100vw-1.5rem)] sm:max-w-[640px] max-h-[92dvh] overflow-y-auto overscroll-contain bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl p-4 sm:p-6 font-sans">
          <DialogHeader>
            <DialogTitle className="text-[18px] font-bold flex items-center gap-2">
              <Receipt className="w-5 h-5 text-[#6e6e73]" />
              <span>Emite Chitanță Fiscală</span>
            </DialogTitle>
            <DialogDescription className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
              Selectează o factură emisă neîncasată pentru precompletare automată sau emite o chitanță liberă.
            </DialogDescription>
          </DialogHeader>

          {lastCreatedReceipt ? (
            <div className="py-4 space-y-4">
              <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/25 p-4 text-center space-y-1">
                <p className="text-[15px] font-bold text-emerald-700 dark:text-emerald-300 font-sans tabular-nums">
                  Chitanța {lastCreatedReceipt.number} a fost emisă!
                </p>
                <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                  Alege formatul PDF pentru previzualizare și tipărire:
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    const created = lastCreatedReceipt;
                    setReceiptModalOpen(false);
                    loadPdfForPreview(
                      `/api/pdf/chitanta/${created.id}`,
                      `Chitanță ${created.number}`,
                      `Chitanta_${created.number}.pdf`
                    );
                  }}
                  className="apple-btn-prominent h-10 px-4 rounded-full text-[13px] font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation"
                >
                  <Eye className="w-4 h-4" />
                  <span>Chitanță PDF (2 ex. A4)</span>
                </button>

                {lastCreatedReceipt.hasInvoice && (
                  <button
                    type="button"
                    onClick={() => {
                      const created = lastCreatedReceipt;
                      setReceiptModalOpen(false);
                      loadPdfForPreview(
                        `/api/pdf/chitanta/${created.id}?combined=1`,
                        `Factură + Chitanță ${created.number}`,
                        `Factura_Chitanta_${created.number}.pdf`
                      );
                    }}
                    className="apple-btn-glass h-10 px-4 rounded-full text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation"
                  >
                    <Files className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                    <span>Factură + Chitanță pe A4</span>
                  </button>
                )}
              </div>

              <DialogFooter>
                <button
                  type="button"
                  onClick={() => setReceiptModalOpen(false)}
                  className="apple-btn-glass h-9 px-4 rounded-full text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                >
                  Închide
                </button>
              </DialogFooter>
            </div>
          ) : (
            <form onSubmit={handleEmitReceiptSubmit} className="space-y-3.5 pt-1">
              <div className="min-w-0">
                <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Încasare aferentă facturii emise (opțional)
                </label>
                <Select
                  value={receiptInvoiceId}
                  onValueChange={handleSelectInvoiceForReceipt}
                >
                  <SelectTrigger className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] font-sans tabular-nums">
                    <SelectValue placeholder="Fără factură (încasare liberă)" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="free">
                      Încasare liberă (fără factură asociată)
                    </SelectItem>
                    {payableInvoices.map((inv) => (
                      <SelectItem key={inv.id} value={String(inv.id)}>
                        {inv.number} — {inv.clientName} (Rămas:{" "}
                        {formatAmount(inv.remaining, inv.currency || "RON")})
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {receiptInvoiceId === "free" && (
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Selectează client din nomenclator
                  </label>
                  <Select
                    value={receiptClientId}
                    onValueChange={handleSelectClientForReceipt}
                  >
                    <SelectTrigger className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px]">
                      <SelectValue placeholder="Introducere manuală" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="manual">Introducere manuală</SelectItem>
                      {(clientsData as any[]).map((c) => (
                        <SelectItem key={c.id} value={String(c.id)}>
                          {c.name}
                          {c.cui ? ` (${c.cui})` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 font-sans tabular-nums">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Serie
                  </label>
                  <input
                    type="text"
                    value={receiptSeries}
                    onChange={(e) =>
                      setReceiptSeries(e.target.value.toUpperCase())
                    }
                    className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] uppercase touch-manipulation"
                  />
                </div>
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Număr
                  </label>
                  <input
                    type="text"
                    value={receiptNumber}
                    onChange={(e) => setReceiptNumber(e.target.value)}
                    placeholder="Auto"
                    className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
                <div className="col-span-2 sm:col-span-1 min-w-0">
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Data
                  </label>
                  <input
                    type="date"
                    required
                    value={receiptDate}
                    onChange={(e) => setReceiptDate(e.target.value)}
                    className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="sm:col-span-2 min-w-0">
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Am primit de la (Client) *
                  </label>
                  <input
                    type="text"
                    required
                    value={receiptClientName}
                    onChange={(e) => setReceiptClientName(e.target.value)}
                    placeholder="Denumire client"
                    className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    CIF / CNP
                  </label>
                  <input
                    type="text"
                    value={receiptClientCui}
                    onChange={(e) => setReceiptClientCui(e.target.value)}
                    placeholder="RO123456"
                    className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>
              </div>

              <div className="min-w-0">
                <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Adresa clientului
                </label>
                <input
                  type="text"
                  value={receiptClientAddress}
                  onChange={(e) => setReceiptClientAddress(e.target.value)}
                  placeholder="Adresă sediu / domiciliu"
                  className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>

              <div className="grid grid-cols-3 gap-2.5 font-sans tabular-nums">
                <div className="col-span-2 min-w-0">
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Suma încasată *
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={receiptAmount}
                    onChange={(e) => setReceiptAmount(e.target.value)}
                    placeholder="0.00"
                    className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] font-bold touch-manipulation"
                  />
                </div>
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Monedă
                  </label>
                  <Select
                    value={receiptCurrency}
                    onValueChange={setReceiptCurrency}
                  >
                    <SelectTrigger className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {CURRENCIES.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="min-w-0">
                <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Reprezentând *
                </label>
                <input
                  type="text"
                  required
                  value={receiptDescription}
                  onChange={(e) => setReceiptDescription(e.target.value)}
                  placeholder="Ex: Contravaloare factură FACT-0001"
                  className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>

              <DialogFooter className="gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setReceiptModalOpen(false)}
                  className="apple-btn-glass h-9 px-4 rounded-full text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                >
                  Anulează
                </button>
                <button
                  type="submit"
                  disabled={createReceiptMutation.isPending}
                  className="apple-btn-prominent h-9 px-5 rounded-full text-[13px] font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation disabled:opacity-60"
                >
                  {createReceiptMutation.isPending && (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  )}
                  <span>Emite Chitanța</span>
                </button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Manual Cash Register Operation Modal */}
      <Dialog open={registerModalOpen} onOpenChange={setRegisterModalOpen}>
        <DialogContent className="w-[95vw] sm:max-w-[580px] max-h-[92dvh] overflow-y-auto overscroll-contain bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl p-4 sm:p-6 font-sans">
          <DialogHeader>
            <DialogTitle className="text-[18px] font-bold flex items-center gap-2">
              <Wallet className="w-5 h-5 text-[#6e6e73]" />
              <span>Operațiune Registru de Casă</span>
            </DialogTitle>
            <DialogDescription className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
              Înregistrează o dispoziție de plată, dispoziție de încasare, depunere numerar la bancă sau ridicare numerar.
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleRegisterEntrySubmit} className="space-y-3.5 pt-1">
            <div className="min-w-0">
              <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                Tip operațiune *
              </label>
              <Select
                value={regDocType}
                onValueChange={(v) => setRegDocType(v as CashRegisterDocType)}
              >
                <SelectTrigger className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MANUAL_REGISTER_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 font-sans tabular-nums">
              <div className="min-w-0">
                <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Data operațiunii *
                </label>
                <input
                  type="date"
                  required
                  value={regEntryDate}
                  onChange={(e) => setRegEntryDate(e.target.value)}
                  className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>
              <div className="min-w-0">
                <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Nr. document justificativ *
                </label>
                <input
                  type="text"
                  required
                  value={regDocNumber}
                  onChange={(e) => setRegDocNumber(e.target.value)}
                  placeholder="Ex: DP-0012 / Foaie vărsământ"
                  className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div className="sm:col-span-2 min-w-0">
                <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Partener / Beneficiar / Bancă
                </label>
                <input
                  type="text"
                  value={regPartnerName}
                  onChange={(e) => setRegPartnerName(e.target.value)}
                  placeholder="Ex: Banca Transilvania / Angajat"
                  className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>
              <div className="min-w-0">
                <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                  CIF / CNP
                </label>
                <input
                  type="text"
                  value={regPartnerCui}
                  onChange={(e) => setRegPartnerCui(e.target.value)}
                  placeholder="Opțional"
                  className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2.5 font-sans tabular-nums">
              <div className="col-span-2 min-w-0">
                <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Sumă *
                </label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  required
                  value={regAmount}
                  onChange={(e) => setRegAmount(e.target.value)}
                  placeholder="0.00"
                  className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] font-bold touch-manipulation"
                />
              </div>
              <div className="min-w-0">
                <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Monedă
                </label>
                <Select value={regCurrency} onValueChange={setRegCurrency}>
                  <SelectTrigger className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CURRENCIES.map((c) => (
                      <SelectItem key={c} value={c}>
                        {c}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="min-w-0">
              <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                Explicație operațiune *
              </label>
              <input
                type="text"
                required
                value={regDescription}
                onChange={(e) => setRegDescription(e.target.value)}
                placeholder="Ex: Depunere numerar în contul bancar curent"
                className="apple-input h-10 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
              />
            </div>

            <DialogFooter className="gap-2 pt-2">
              <button
                type="button"
                onClick={() => setRegisterModalOpen(false)}
                className="apple-btn-glass h-9 px-4 rounded-full text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="submit"
                disabled={createRegisterEntryMutation.isPending}
                className="apple-btn-prominent h-9 px-5 rounded-full text-[13px] font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation disabled:opacity-60"
              >
                {createRegisterEntryMutation.isPending && (
                  <Loader2 className="w-4 h-4 animate-spin" />
                )}
                <span>Salvează în Registru</span>
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Cancel Chitanță Inline Radix Confirmation */}
      <AlertDialog
        open={Boolean(cancelReceiptTarget)}
        onOpenChange={(open) => {
          if (!open) setCancelReceiptTarget(null);
        }}
      >
        <AlertDialogContent className="bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl font-sans">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Anulezi chitanța {cancelReceiptTarget?.number}?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-[#6e6e73] dark:text-[#98989d]">
              Chitanța va fi marcată drept anulată în chitanțier, iar suma de{" "}
              {cancelReceiptTarget
                ? formatAmount(
                    cancelReceiptTarget.amount,
                    cancelReceiptTarget.currency
                  )
                : ""}{" "}
              va fi dedusă automat din soldul Registrului de Casă.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full cursor-pointer">
              Renunță
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (cancelReceiptTarget) {
                  cancelReceiptMutation.mutate({ id: cancelReceiptTarget.id });
                }
              }}
              className="rounded-full bg-[#ff3b30] hover:bg-[#d70015] text-white cursor-pointer"
            >
              Anulează chitanța
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete Manual Cash Register Entry Confirmation */}
      <AlertDialog
        open={Boolean(deleteEntryTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteEntryTarget(null);
        }}
      >
        <AlertDialogContent className="bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl font-sans">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Ștergi operațiunea {deleteEntryTarget?.docNumber}?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-[#6e6e73] dark:text-[#98989d]">
              Înregistrarea va fi eliminată definitiv din Registrul de Casă, iar soldul curent se va recalcula automat.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full cursor-pointer">
              Anulează
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleteEntryTarget) {
                  deleteRegisterEntryMutation.mutate({
                    id: deleteEntryTarget.id,
                  });
                }
              }}
              className="rounded-full bg-[#ff3b30] hover:bg-[#d70015] text-white cursor-pointer"
            >
              Șterge definitiv
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* PDF Preview: MobilePdfQuickLookSheet (<768px) or Clean Desktop Modal (>=768px) */}
      {isMobileViewport ? (
        <MobilePdfQuickLookSheet
          isOpen={pdfPreview.isOpen}
          onClose={closePdfPreview}
          title={pdfPreview.title}
          blob={pdfPreview.blob}
          pdfUrl={pdfPreview.pdfUrl}
          filename={pdfPreview.filename}
          loading={pdfPreview.loading}
          error={pdfPreview.error}
          onRetry={() => {
            if (pdfPreview.pdfUrl) {
              loadPdfForPreview(
                pdfPreview.pdfUrl,
                pdfPreview.title,
                pdfPreview.filename
              );
            }
          }}
        />
      ) : (
        <Dialog
          open={pdfPreview.isOpen}
          onOpenChange={(open) => {
            if (!open) closePdfPreview();
          }}
        >
          <DialogContent
            showCloseButton={false}
            className="w-[94vw] max-w-5xl h-[90vh] p-0 gap-0 flex flex-col overflow-hidden bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl font-sans"
          >
            <div className="px-4 py-2.5 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <Receipt className="w-4 h-4 text-[#6e6e73] shrink-0" />
                <DialogTitle className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                  {pdfPreview.title}
                </DialogTitle>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {pdfPreview.blobUrl && (
                  <a
                    href={pdfPreview.blobUrl}
                    download={pdfPreview.filename}
                    title="Descarcă PDF"
                    aria-label="Descarcă PDF"
                    className="w-8 h-8 rounded-full apple-btn-glass inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7]"
                  >
                    <Download className="w-3.5 h-3.5" />
                  </a>
                )}
                <button
                  type="button"
                  onClick={closePdfPreview}
                  title="Închide"
                  aria-label="Închide previzualizarea"
                  className="w-8 h-8 rounded-full apple-btn-glass inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 bg-[#ebebf0] dark:bg-[#101014] relative">
              {pdfPreview.loading && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-[#6e6e73] dark:text-[#98989d]">
                  <Loader2 className="w-6 h-6 animate-spin" />
                  <span className="text-[12.5px]">Se generează PDF-ul...</span>
                </div>
              )}
              {pdfPreview.error && !pdfPreview.loading && (
                <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 p-6 text-center">
                  <p className="text-[13.5px] font-semibold text-[#ff3b30]">
                    {pdfPreview.error}
                  </p>
                </div>
              )}
              {pdfPreview.blobUrl && !pdfPreview.loading && (
                <iframe
                  title={pdfPreview.title}
                  src={pdfPreview.blobUrl}
                  className="w-full h-full border-0"
                />
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
