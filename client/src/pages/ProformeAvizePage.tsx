import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  Download,
  ExternalLink,
  Eye,
  FileCheck2,
  FileText,
  Loader2,
  MessageCircle,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Truck,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import {
  adaptRecurringDescriptionMonth,
  canonicalizeRecurringProductKey,
  computeDynamicClientProductPrice,
} from "@shared/clientRecurringProducts";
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
import { WhatsappSendModal } from "@/components/WhatsappSendModal";
import {
  ClientPortalShareModal,
  type ClientPortalShareTarget,
} from "@/components/ClientPortalShareModal";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

type CommercialDocType = "proforma" | "aviz";
type CommercialDocStatus =
  | "draft"
  | "sent"
  | "converted"
  | "cancelled"
  | "expired";

interface CommercialDocLine {
  id?: number;
  description: string;
  quantity: number;
  unit: string;
  unitPrice: number;
  vatRate: number;
  total?: number;
  lineOrder?: number;
}

interface CommercialDocumentItem {
  id: number;
  tenantId: number;
  docType: CommercialDocType;
  series: string;
  number: string;
  clientId: number | null;
  clientName: string;
  clientCUI: string | null;
  clientRegCom: string | null;
  clientAddress: string | null;
  clientCity: string | null;
  clientCountry: string;
  clientEmail: string | null;
  issueDate: string;
  dueDate: string | null;
  validUntil: string | null;
  currency: string;
  exchangeRate: number;
  subtotal: number;
  totalVAT: number;
  total: number;
  companyIBAN: string | null;
  companyBank: string | null;
  showPrices: boolean;
  autoConvertOnPsd2: boolean;
  delegateName: string | null;
  delegateIdCard: string | null;
  vehicleNumber: string | null;
  status: CommercialDocStatus;
  convertedEmittedInvoiceId: number | null;
  convertedInvoiceNumber?: string | null;
  notes: string | null;
  lines?: CommercialDocLine[];
}

interface FormLineDraft {
  uid: string;
  description: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  vatRate: string;
  baseForeignCurrency?: "EUR" | "USD" | "GBP" | null;
  baseForeignPrice?: number | null;
}

const VAT_RATES = [21, 11, 19, 9, 5, 0];
const CURRENCIES = ["RON", "EUR", "USD", "GBP"];
const UNITS = [
  "buc",
  "pers",
  "serv",
  "ore",
  "kg",
  "l",
  "mp",
  "ml",
  "set",
  "lună",
  "zi",
];

const STATUS_LABELS: Record<CommercialDocStatus, string> = {
  draft: "Ciornă",
  sent: "Activă",
  converted: "Facturată",
  cancelled: "Anulată",
  expired: "Expirată",
};

const STATUS_BADGES: Record<CommercialDocStatus, string> = {
  draft:
    "bg-slate-100 text-slate-700 border-slate-200 dark:bg-[#2c2c2e] dark:text-[#d1d1d6] dark:border-white/10",
  sent:
    "bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/45 dark:text-blue-300 dark:border-blue-800/70",
  converted:
    "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/45 dark:text-emerald-300 dark:border-emerald-800/70",
  cancelled:
    "bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/45 dark:text-rose-300 dark:border-rose-800/70",
  expired:
    "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/45 dark:text-amber-300 dark:border-amber-800/70",
};

function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function addDaysIso(baseIso: string, days: number): string {
  const [y, m, d] = baseIso.split("-").map(Number);
  const dt = new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().split("T")[0];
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

function makeEmptyLine(defaultVat = "21"): FormLineDraft {
  return {
    uid: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    description: "",
    quantity: "1",
    unit: "buc",
    unitPrice: "",
    vatRate: defaultVat,
    baseForeignCurrency: null,
    baseForeignPrice: null,
  };
}

function normalizePartnerKey(item: CommercialDocumentItem): string {
  if (item.clientId && item.clientId > 0) return `ID:${item.clientId}`;
  const cui = String(item.clientCUI || "")
    .replace(/^RO/i, "")
    .replace(/[^A-Z0-9]/gi, "")
    .toUpperCase();
  if (cui) return `CUI:${cui}`;
  return `NAME:${item.clientName.trim().toUpperCase()}`;
}

export default function ProformeAvizePage() {
  const [, navigate] = useLocation();
  const isMobile = useIsMobile();
  const commTrpc = (trpc as any).commercialDocs;
  const utils = trpc.useUtils();

  const [activeTab, setActiveTab] = useState<CommercialDocType>("proforma");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [currencyFilter, setCurrencyFilter] = useState<string>("all");
  const [periodFilter, setPeriodFilter] = useState<string>("all");

  // Multi-select Avize for batch invoicing
  const [selectedAvizIds, setSelectedAvizIds] = useState<number[]>([]);

  // Delete & Convert confirmation modals (zero native browser popups)
  const [deleteTarget, setDeleteTarget] =
    useState<CommercialDocumentItem | null>(null);
  const [convertTargetIds, setConvertTargetIds] = useState<number[] | null>(
    null
  );
  const [convertDueDays, setConvertDueDays] = useState<string>("15");
  const [convertMarkPaid, setConvertMarkPaid] = useState<boolean>(false);
  const [whatsappDocTarget, setWhatsappDocTarget] =
    useState<CommercialDocumentItem | null>(null);
  const [portalClientTarget, setPortalClientTarget] = useState<
    (ClientPortalShareTarget & { focusProformaId?: number }) | null
  >(null);

  // PDF Preview state (MobilePdfQuickLookSheet on <768px, clean Dialog on Desktop)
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
    filename: "Document.pdf",
    blob: null,
    blobUrl: null,
    loading: false,
    error: null,
  });
  const blobUrlRef = useRef<string | null>(null);

  // Create / Edit Dialog state
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingDocId, setEditingDocId] = useState<number | null>(null);
  const [formDocType, setFormDocType] = useState<CommercialDocType>("proforma");
  const [formSeries, setFormSeries] = useState("PROF");
  const [formNumber, setFormNumber] = useState("");
  const [formClientId, setFormClientId] = useState<string>("manual");
  const [formClientName, setFormClientName] = useState("");
  const [formClientCui, setFormClientCui] = useState("");
  const [formClientRegCom, setFormClientRegCom] = useState("");
  const [formClientAddress, setFormClientAddress] = useState("");
  const [formClientCity, setFormClientCity] = useState("");
  const [formClientCountry, setFormClientCountry] = useState("RO");
  const [formClientEmail, setFormClientEmail] = useState("");
  const [formIssueDate, setFormIssueDate] = useState(todayIso);
  const [formValidUntil, setFormValidUntil] = useState(() =>
    addDaysIso(todayIso(), 15)
  );
  const [formDueDate, setFormDueDate] = useState(() =>
    addDaysIso(todayIso(), 15)
  );
  const [formCurrency, setFormCurrency] = useState("RON");
  const [formExchangeRate, setFormExchangeRate] = useState("1.0000");
  const [formCompanyIban, setFormCompanyIban] = useState("");
  const [formCompanyBank, setFormCompanyBank] = useState("");
  const [formAutoConvertPsd2, setFormAutoConvertPsd2] = useState(true);
  const [formShowPrices, setFormShowPrices] = useState(true);
  const [formDelegateName, setFormDelegateName] = useState("");
  const [formDelegateIdCard, setFormDelegateIdCard] = useState("");
  const [formVehicleNumber, setFormVehicleNumber] = useState("");
  const [formStatus, setFormStatus] = useState<CommercialDocStatus>("sent");
  const [formNotes, setFormNotes] = useState("");
  const [formLines, setFormLines] = useState<FormLineDraft[]>(() => [
    makeEmptyLine("21"),
  ]);
  const [lookingUpCui, setLookingUpCui] = useState(false);

  // Queries
  const docsQuery = commTrpc.listDocs.useQuery(
    { docType: activeTab },
    { refetchOnWindowFocus: true }
  );
  const { data: clientsData = [] } = trpc.clients.list.useQuery();
  const { data: productsData = [] } = trpc.products.list.useQuery();
  const { data: currentTenant } = trpc.tenants.current.useQuery();
  const { data: bnrData } = trpc.system.getBnrRates.useQuery(undefined, {
    staleTime: 5 * 60 * 1000,
  });

  // Per-client products & catalog dropdown state inside Proformă / Aviz editor
  const [focusedDocLineUid, setFocusedDocLineUid] = useState<string | null>(
    null
  );
  const [docCatalogQuery, setDocCatalogQuery] = useState("");
  const [showAllDocCatalog, setShowAllDocCatalog] = useState(false);
  const [docCatalogPage, setDocCatalogPage] = useState(1);

  const hasDocClientFilter = Boolean(
    (formClientId && formClientId !== "manual") ||
      formClientCui.trim().replace(/^RO/i, "").length >= 3 ||
      formClientName.trim().length >= 3
  );

  const clientProductsQuery = trpc.emittedInvoice.clientProducts.useQuery(
    {
      clientId:
        formClientId && formClientId !== "manual"
          ? parseInt(formClientId, 10)
          : undefined,
      clientCUI: formClientCui.trim() || undefined,
      clientName: formClientName.trim() || undefined,
    },
    {
      enabled: editorOpen && hasDocClientFilter,
      staleTime: 30 * 1000,
    }
  );

  const bnrRatesForIssueDate = useMemo(() => {
    const bnr: any = bnrData;
    const resolveCur = (cur: "EUR" | "USD" | "GBP", fallback: number) => {
      if (!bnr) return fallback;
      let r = Number(bnr.rates?.[cur]) || fallback;
      if (
        formIssueDate &&
        Array.isArray(bnr.history) &&
        bnr.history.length > 0
      ) {
        let matched = bnr.history.find((h: any) => h.date === formIssueDate);
        if (!matched) {
          const sortedPrior = [...bnr.history]
            .filter((h: any) => h.date <= formIssueDate)
            .sort((a: any, b: any) => b.date.localeCompare(a.date));
          if (sortedPrior.length > 0) matched = sortedPrior[0];
        }
        if (matched && Number(matched[cur]) > 0) {
          r = Number(matched[cur]);
        }
      }
      return r;
    };
    return {
      EUR: resolveCur("EUR", 5.337),
      USD: resolveCur("USD", 4.7571),
      GBP: resolveCur("GBP", 6.3104),
    } as Record<string, number | undefined>;
  }, [bnrData, formIssueDate]);

  useEffect(() => {
    setShowAllDocCatalog(false);
    setDocCatalogPage(1);
  }, [formClientId, formClientCui, formClientName]);

  useEffect(() => {
    setDocCatalogPage(1);
  }, [docCatalogQuery, focusedDocLineUid]);

  // Keep month names & EUR/USD/GBP base prices dynamically synced when formIssueDate, formCurrency, or BNR rate changes
  useEffect(() => {
    if (!editorOpen) return;
    setFormLines((prev) => {
      let changed = false;
      const next = prev.map((l) => {
        let nextDesc = l.description;
        let nextPrice = l.unitPrice;
        if (l.description && l.description.trim()) {
          const adapted = adaptRecurringDescriptionMonth(
            l.description,
            formIssueDate
          );
          if (
            adapted.hadMonthPattern &&
            adapted.updatedDescription !== l.description
          ) {
            nextDesc = adapted.updatedDescription;
            changed = true;
          }
        }
        if (
          l.baseForeignCurrency &&
          l.baseForeignPrice &&
          l.baseForeignPrice > 0
        ) {
          const dyn = computeDynamicClientProductPrice({
            candidate: {
              lastUnitPrice:
                parseFloat(String(l.unitPrice).replace(",", ".")) || 0,
              lastInvoiceCurrency: formCurrency,
              baseForeignCurrency: l.baseForeignCurrency,
              baseForeignPrice: l.baseForeignPrice,
            },
            targetCurrency: formCurrency,
            ratesToRon: bnrRatesForIssueDate,
          });
          const curNum = parseFloat(String(l.unitPrice).replace(",", ".")) || 0;
          if (Math.abs(curNum - dyn.unitPrice) >= 0.005) {
            nextPrice = String(dyn.unitPrice);
            changed = true;
          }
        }
        return nextDesc !== l.description || nextPrice !== l.unitPrice
          ? { ...l, description: nextDesc, unitPrice: nextPrice }
          : l;
      });
      return changed ? next : prev;
    });
  }, [editorOpen, formIssueDate, formCurrency, bnrRatesForIssueDate]);

  const ensureBnrNoteInDocNotes = (fCur: string, appliedRate: number) => {
    if (formCurrency !== "RON" || !appliedRate || appliedRate <= 0) return;
    const parts = (formIssueDate || "").split("-");
    const dateStr =
      parts.length === 3 ? `${parts[2]}.${parts[1]}.${parts[0]}` : formIssueDate;
    const label = formDocType === "aviz" ? "Aviz emis" : "Proformă emisă";
    const bnrLine = `${label} la cursul BNR${dateStr ? ` la data de ${dateStr}` : ""}: 1 ${fCur} = ${appliedRate.toFixed(4)} RON.`;
    const bnrLineRegex =
      /^(?:Curs BNR|(?:Factură|Proformă|Aviz) (?:emisă|emis|calculată) la cursul BNR)[^\n]*\n?/m;
    setFormNotes((prev) => {
      const cur = prev || "";
      if (bnrLineRegex.test(cur)) {
        return cur.replace(bnrLineRegex, `${bnrLine}\n`).trimEnd();
      }
      return cur.trim() ? `${bnrLine}\n${cur.trim()}` : bnrLine;
    });
  };

  const enrichedDocClientProducts = useMemo(() => {
    const raw = clientProductsQuery.data?.products || [];
    return raw.map((item: any) => {
      const adapted = adaptRecurringDescriptionMonth(
        item.rawDescription,
        formIssueDate
      );
      const dynamicPrice = computeDynamicClientProductPrice({
        candidate: item,
        targetCurrency: formCurrency,
        ratesToRon: bnrRatesForIssueDate,
      });
      return {
        ...item,
        adaptedDescription: adapted.updatedDescription,
        hadMonthPattern: adapted.hadMonthPattern,
        dynamicPrice,
      };
    });
  }, [
    clientProductsQuery.data?.products,
    formIssueDate,
    formCurrency,
    bnrRatesForIssueDate,
  ]);

  const filteredDocClientProducts = useMemo(() => {
    const q = (docCatalogQuery || "").trim().toLowerCase();
    if (!q) return enrichedDocClientProducts;
    return enrichedDocClientProducts.filter(
      (item: any) =>
        item.adaptedDescription.toLowerCase().includes(q) ||
        item.rawDescription.toLowerCase().includes(q) ||
        (item.unit && item.unit.toLowerCase().includes(q))
    );
  }, [enrichedDocClientProducts, docCatalogQuery]);

  const filteredDocCatalogProducts = useMemo(() => {
    const list = (productsData as any[]) || [];
    const q = (docCatalogQuery || "").trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (p: any) =>
        (p.name && p.name.toLowerCase().includes(q)) ||
        (p.unit && p.unit.toLowerCase().includes(q)) ||
        (p.category && p.category.toLowerCase().includes(q))
    );
  }, [productsData, docCatalogQuery]);

  const DOC_CATALOG_PER_PAGE = 8;
  const totalDocCatalogPages =
    Math.ceil(filteredDocCatalogProducts.length / DOC_CATALOG_PER_PAGE) || 1;
  const paginatedDocCatalog = useMemo(() => {
    const start = (docCatalogPage - 1) * DOC_CATALOG_PER_PAGE;
    return filteredDocCatalogProducts.slice(start, start + DOC_CATALOG_PER_PAGE);
  }, [filteredDocCatalogProducts, docCatalogPage]);

  const handleSelectClientProductForDocLine = (lineUid: string, item: any) => {
    const chosenVat =
      item.vatRate !== undefined &&
      item.vatRate !== null &&
      !isNaN(Number(item.vatRate))
        ? String(Math.round(Number(item.vatRate)))
        : tenantDefaults.defaultVat;

    setFormLines((prev) =>
      prev.map((l) =>
        l.uid === lineUid
          ? {
              ...l,
              description: item.adaptedDescription,
              quantity: String(item.defaultQuantity || 1),
              unit: item.unit || "buc",
              unitPrice: String(item.dynamicPrice.unitPrice),
              vatRate: chosenVat,
              baseForeignCurrency: item.baseForeignCurrency || null,
              baseForeignPrice: item.baseForeignPrice || null,
            }
          : l
      )
    );
    if (
      item.dynamicPrice?.recalculatedFromForeign &&
      item.dynamicPrice?.foreignCurrency &&
      item.dynamicPrice?.appliedRate
    ) {
      ensureBnrNoteInDocNotes(
        item.dynamicPrice.foreignCurrency,
        item.dynamicPrice.appliedRate
      );
    }
    setFocusedDocLineUid(null);
    setDocCatalogQuery("");
  };

  const handleSelectCatalogProductForDocLine = (lineUid: string, p: any) => {
    const matchedClientItem = enrichedDocClientProducts.find(
      (ci: any) =>
        canonicalizeRecurringProductKey(ci.rawDescription) ===
        canonicalizeRecurringProductKey(p.name || "")
    );
    if (matchedClientItem) {
      handleSelectClientProductForDocLine(lineUid, matchedClientItem);
      return;
    }

    const adaptedName = adaptRecurringDescriptionMonth(
      p.name || "",
      formIssueDate
    ).updatedDescription;
    const baseCur = (p.baseForeignCurrency || null) as
      | "EUR"
      | "USD"
      | "GBP"
      | null;
    const basePrice = Number(p.baseForeignPrice || 0);
    const catDyn =
      baseCur && basePrice > 0
        ? computeDynamicClientProductPrice({
            candidate: {
              lastUnitPrice: parseFloat(p.defaultPrice) || 0,
              lastInvoiceCurrency: String(p.currency || "RON"),
              baseForeignCurrency: baseCur,
              baseForeignPrice: basePrice,
            },
            targetCurrency: formCurrency,
            ratesToRon: bnrRatesForIssueDate,
          })
        : null;

    const chosenVat =
      p.defaultVatRate !== undefined &&
      p.defaultVatRate !== null &&
      !isNaN(Number(p.defaultVatRate))
        ? String(Math.round(Number(p.defaultVatRate)))
        : tenantDefaults.defaultVat;

    setFormLines((prev) =>
      prev.map((l) =>
        l.uid === lineUid
          ? {
              ...l,
              description: adaptedName,
              unit: p.unit || "buc",
              unitPrice: String(
                catDyn ? catDyn.unitPrice : parseFloat(p.defaultPrice) || 0
              ),
              vatRate: chosenVat,
              baseForeignCurrency: baseCur && basePrice > 0 ? baseCur : null,
              baseForeignPrice: baseCur && basePrice > 0 ? basePrice : null,
            }
          : l
      )
    );
    if (
      catDyn?.recalculatedFromForeign &&
      catDyn.foreignCurrency &&
      catDyn.appliedRate
    ) {
      ensureBnrNoteInDocNotes(catDyn.foreignCurrency, catDyn.appliedRate);
    }
    setFocusedDocLineUid(null);
    setDocCatalogQuery("");
  };

  const nextNumQuery = commTrpc.nextDocNumber.useQuery(
    { docType: formDocType, series: formSeries },
    { enabled: editorOpen && editingDocId === null && Boolean(formSeries.trim()) }
  );

  useEffect(() => {
    if (
      editorOpen &&
      editingDocId === null &&
      nextNumQuery.data?.number
    ) {
      setFormNumber(nextNumQuery.data.number);
    }
  }, [editorOpen, editingDocId, nextNumQuery.data?.number]);

  const tenantDefaults = useMemo(() => {
    let settings: Record<string, any> = {};
    try {
      if (currentTenant?.settings) {
        settings =
          typeof currentTenant.settings === "string"
            ? JSON.parse(currentTenant.settings)
            : currentTenant.settings;
      }
    } catch {
      settings = {};
    }
    const rawCui = String(currentTenant?.cui || "").trim().toUpperCase();
    const isVat =
      settings.isVatPayer === true ||
      settings.tva === true ||
      rawCui.startsWith("RO");
    return {
      iban: String(settings.iban || ""),
      bank: String(settings.bank || ""),
      ibanEur: String(settings.ibanEur || ""),
      bankEur: String(settings.bankEur || ""),
      bankAccounts: Array.isArray(settings.bankAccounts)
        ? settings.bankAccounts
        : [],
      defaultVat: isVat ? "21" : "0",
    };
  }, [currentTenant]);

  const invalidateAll = async () => {
    await Promise.all([
      docsQuery.refetch(),
      utils.emittedInvoice.list.invalidate(),
    ]);
  };

  const createMutation = commTrpc.createDoc.useMutation({
    onSuccess: async (created: CommercialDocumentItem) => {
      toast.success(
        `${created.docType === "aviz" ? "Avizul" : "Proforma"} ${created.number} a fost salvat(ă).`
      );
      setEditorOpen(false);
      await invalidateAll();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Nu s-a putut salva documentul.");
    },
  });

  const updateMutation = commTrpc.updateDoc.useMutation({
    onSuccess: async (updated: CommercialDocumentItem) => {
      toast.success(`Documentul ${updated.number} a fost actualizat.`);
      setEditorOpen(false);
      await invalidateAll();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Nu s-a putut actualiza documentul.");
    },
  });

  const deleteMutation = commTrpc.deleteDoc.useMutation({
    onSuccess: async () => {
      toast.success("Documentul a fost șters.");
      setDeleteTarget(null);
      await invalidateAll();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Ștergerea nu a putut fi efectuată.");
    },
  });

  const convertMutation = commTrpc.convertToInvoice.useMutation({
    onSuccess: async (res: {
      invoiceId: number;
      invoiceNumber: string;
      convertedDocumentIds: number[];
    }) => {
      toast.success(
        `Factura fiscală ${res.invoiceNumber} a fost emisă cu succes.`
      );
      setConvertTargetIds(null);
      setSelectedAvizIds([]);
      await invalidateAll();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Conversia în factură fiscală a eșuat.");
    },
  });

  const allDocs: CommercialDocumentItem[] = useMemo(
    () => (Array.isArray(docsQuery.data) ? docsQuery.data : []),
    [docsQuery.data]
  );

  const getPeriodRange = (p: string): [string, string] | null => {
    const now = new Date();
    const fmt = (d: Date) => {
      const yr = d.getFullYear();
      const mo = String(d.getMonth() + 1).padStart(2, "0");
      const da = String(d.getDate()).padStart(2, "0");
      return `${yr}-${mo}-${da}`;
    };
    if (p === "today") {
      const t = fmt(now);
      return [t, t];
    }
    if (p === "month") {
      return [
        fmt(new Date(now.getFullYear(), now.getMonth(), 1)),
        fmt(new Date(now.getFullYear(), now.getMonth() + 1, 0)),
      ];
    }
    if (p === "lastMonth") {
      return [
        fmt(new Date(now.getFullYear(), now.getMonth() - 1, 1)),
        fmt(new Date(now.getFullYear(), now.getMonth(), 0)),
      ];
    }
    if (p === "year") {
      return [`${now.getFullYear()}-01-01`, `${now.getFullYear()}-12-31`];
    }
    return null;
  };

  const filteredDocs = useMemo(() => {
    const q = search.trim().toLowerCase();
    const range = getPeriodRange(periodFilter);

    return allDocs.filter((doc) => {
      if (statusFilter !== "all" && doc.status !== statusFilter) return false;
      if (currencyFilter !== "all" && doc.currency !== currencyFilter) {
        return false;
      }
      if (range) {
        const d = String(doc.issueDate || "").slice(0, 10);
        if (d < range[0] || d > range[1]) return false;
      }
      if (q) {
        const hay = [
          doc.number,
          doc.series,
          doc.clientName,
          doc.clientCUI,
          doc.convertedInvoiceNumber,
          doc.delegateName,
          doc.vehicleNumber,
          doc.notes,
          ...(doc.lines || []).map((l) => l.description),
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [allDocs, search, statusFilter, currencyFilter, periodFilter]);

  // Reactive KPI stats computed strictly from filteredDocs
  const kpiStats = useMemo(() => {
    const activeTotalsByCur: Record<string, number> = {};
    const pendingTotalsByCur: Record<string, number> = {};
    let convertedCount = 0;
    let pendingCount = 0;

    for (const d of filteredDocs) {
      const cur = (d.currency || "RON").toUpperCase();
      const amt = Number(d.total || 0);

      if (d.status !== "cancelled") {
        activeTotalsByCur[cur] = (activeTotalsByCur[cur] || 0) + amt;
      }
      if (d.status === "converted") {
        convertedCount += 1;
      } else if (d.status === "sent" || d.status === "draft") {
        pendingCount += 1;
        pendingTotalsByCur[cur] = (pendingTotalsByCur[cur] || 0) + amt;
      }
    }

    const activeCurrencies = Object.entries(activeTotalsByCur);
    const pendingCurrencies = Object.entries(pendingTotalsByCur);

    return {
      totalCount: filteredDocs.length,
      convertedCount,
      pendingCount,
      activeCurrencies:
        activeCurrencies.length > 0 ? activeCurrencies : [["RON", 0] as const],
      pendingCurrencies:
        pendingCurrencies.length > 0
          ? pendingCurrencies
          : [["RON", 0] as const],
    };
  }, [filteredDocs]);

  const hasActiveFilters =
    search.trim() !== "" ||
    statusFilter !== "all" ||
    currencyFilter !== "all" ||
    periodFilter !== "all";

  // Avize multi-select validation (same client & currency)
  const selectedAvizeDocs = useMemo(
    () =>
      allDocs.filter(
        (d) =>
          d.docType === "aviz" &&
          selectedAvizIds.includes(d.id) &&
          d.status !== "converted" &&
          d.status !== "cancelled"
      ),
    [allDocs, selectedAvizIds]
  );

  const toggleSelectAviz = (doc: CommercialDocumentItem) => {
    if (doc.status === "converted" || doc.status === "cancelled") return;
    setSelectedAvizIds((prev) => {
      if (prev.includes(doc.id)) {
        return prev.filter((id) => id !== doc.id);
      }
      if (prev.length > 0) {
        const firstSelected = allDocs.find((d) => d.id === prev[0]);
        if (firstSelected) {
          if (
            normalizePartnerKey(firstSelected) !== normalizePartnerKey(doc)
          ) {
            toast.error(
              "Poți selecta pentru facturare cumulată doar avize ale aceluiași client."
            );
            return prev;
          }
          if (firstSelected.currency !== doc.currency) {
            toast.error(
              "Avizele selectate trebuie să fie emise în aceeași monedă."
            );
            return prev;
          }
        }
      }
      return [...prev, doc.id];
    });
  };

  // PDF Preview & Download handlers
  const loadPdfForPreview = async (url: string, title: string, filename: string) => {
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
        let errMsg = `Documentul nu a putut fi încărcat (${res.status})`;
        try {
          const j = await res.json();
          if (j?.error) errMsg = j.error;
        } catch {
          /* ignore */
        }
        throw new Error(errMsg);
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
        error: e?.message || "Nu s-a putut genera PDF-ul.",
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

  const handleDownloadDocPdf = async (doc: CommercialDocumentItem) => {
    const prefix = doc.docType === "aviz" ? "Aviz" : "Proforma";
    const filename = `${prefix}_${doc.number}.pdf`;
    try {
      const { url, headers } = buildAuthenticatedPdfFetchInit(
        `/api/pdf/commercial-doc/${doc.id}?download=1`
      );
      const res = await fetch(url, { credentials: "include", headers });
      if (!res.ok) throw new Error("Eroare la descărcarea PDF-ului.");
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
      toast.error(err?.message || "Nu s-a putut descărca PDF-ul.");
    }
  };

  // Editor Open Helpers
  const applyCurrencyBankAndRate = (cur: string) => {
    const upper = cur.toUpperCase();
    setFormCurrency(upper);
    if (upper === "RON") {
      setFormExchangeRate("1.0000");
    } else {
      const liveRate = (bnrData as any)?.rates?.[upper];
      if (liveRate && Number(liveRate) > 0) {
        setFormExchangeRate(Number(liveRate).toFixed(4));
      } else if (upper === "EUR") {
        setFormExchangeRate("4.9765");
      }
    }

    const matchAcc = tenantDefaults.bankAccounts.find(
      (a: any) => String(a?.currency || "RON").toUpperCase() === upper && a?.iban
    );
    if (matchAcc) {
      setFormCompanyIban(String(matchAcc.iban));
      setFormCompanyBank(String(matchAcc.bank || ""));
    } else if (upper === "EUR" && tenantDefaults.ibanEur) {
      setFormCompanyIban(tenantDefaults.ibanEur);
      setFormCompanyBank(tenantDefaults.bankEur);
    } else if (tenantDefaults.iban) {
      setFormCompanyIban(tenantDefaults.iban);
      setFormCompanyBank(tenantDefaults.bank);
    }
  };

  const openCreateModal = (type: CommercialDocType) => {
    const today = todayIso();
    setEditingDocId(null);
    setFormDocType(type);
    setFormSeries(type === "aviz" ? "AVZ" : "PROF");
    setFormNumber("");
    setFormClientId("manual");
    setFormClientName("");
    setFormClientCui("");
    setFormClientRegCom("");
    setFormClientAddress("");
    setFormClientCity("");
    setFormClientCountry("RO");
    setFormClientEmail("");
    setFormIssueDate(today);
    setFormValidUntil(addDaysIso(today, 15));
    setFormDueDate(addDaysIso(today, 15));
    applyCurrencyBankAndRate("RON");
    setFormAutoConvertPsd2(true);
    setFormShowPrices(true);
    setFormDelegateName("");
    setFormDelegateIdCard("");
    setFormVehicleNumber("");
    setFormStatus("sent");
    setFormNotes("");
    setFormLines([makeEmptyLine(tenantDefaults.defaultVat)]);
    setEditorOpen(true);
  };

  const openEditModal = (doc: CommercialDocumentItem) => {
    setEditingDocId(doc.id);
    setFormDocType(doc.docType);
    setFormSeries(doc.series);
    setFormNumber(doc.number);
    setFormClientId(doc.clientId ? String(doc.clientId) : "manual");
    setFormClientName(doc.clientName);
    setFormClientCui(doc.clientCUI || "");
    setFormClientRegCom(doc.clientRegCom || "");
    setFormClientAddress(doc.clientAddress || "");
    setFormClientCity(doc.clientCity || "");
    setFormClientCountry(doc.clientCountry || "RO");
    setFormClientEmail(doc.clientEmail || "");
    setFormIssueDate(doc.issueDate);
    setFormValidUntil(doc.validUntil || addDaysIso(doc.issueDate, 15));
    setFormDueDate(doc.dueDate || addDaysIso(doc.issueDate, 15));
    setFormCurrency(doc.currency || "RON");
    setFormExchangeRate(Number(doc.exchangeRate || 1).toFixed(4));
    setFormCompanyIban(doc.companyIBAN || tenantDefaults.iban || "");
    setFormCompanyBank(doc.companyBank || tenantDefaults.bank || "");
    setFormAutoConvertPsd2(doc.autoConvertOnPsd2);
    setFormShowPrices(doc.showPrices);
    setFormDelegateName(doc.delegateName || "");
    setFormDelegateIdCard(doc.delegateIdCard || "");
    setFormVehicleNumber(doc.vehicleNumber || "");
    setFormStatus(doc.status);
    setFormNotes(doc.notes || "");
    setFormLines(
      doc.lines && doc.lines.length > 0
        ? doc.lines.map((l, idx) => ({
            uid: `${doc.id}-${idx}`,
            description: l.description,
            quantity: String(l.quantity),
            unit: l.unit || "buc",
            unitPrice: String(l.unitPrice),
            vatRate: String(Math.round(Number(l.vatRate ?? 21))),
          }))
        : [makeEmptyLine(tenantDefaults.defaultVat)]
    );
    setEditorOpen(true);
  };

  const handleSelectClient = (val: string) => {
    setFormClientId(val);
    if (val === "manual") return;
    const found = (clientsData as any[]).find((c) => String(c.id) === val);
    if (!found) return;
    setFormClientName(found.name || "");
    setFormClientCui(found.cui || "");
    setFormClientRegCom(found.regCom || "");
    setFormClientAddress(found.address || "");
    setFormClientCity(found.city || "");
    setFormClientCountry(found.country || "RO");
    setFormClientEmail(found.email || "");
    if (found.currency && CURRENCIES.includes(String(found.currency).toUpperCase())) {
      applyCurrencyBankAndRate(String(found.currency).toUpperCase());
    }
  };

  const handleLookupCui = async () => {
    const cleanDigits = formClientCui.replace(/^RO/i, "").replace(/[^0-9]/g, "");
    if (!cleanDigits || cleanDigits.length < 4) {
      toast.error("Introdu un CUI valid pentru interogarea ANAF.");
      return;
    }
    setLookingUpCui(true);
    try {
      const { url, headers } = buildAuthenticatedPdfFetchInit(
        `/api/anaf/company?cui=${encodeURIComponent(cleanDigits)}`
      );
      const res = await fetch(url, { credentials: "include", headers });
      const data = await res.json();
      if (!res.ok || !data?.name) {
        throw new Error(data?.error || "Firma nu a fost găsită la ANAF.");
      }
      setFormClientName(data.name);
      setFormClientCui(data.isVatPayer ? `RO${cleanDigits}` : cleanDigits);
      if (data.regCom) setFormClientRegCom(data.regCom);
      if (data.address) setFormClientAddress(data.address);
      if (data.city) setFormClientCity(data.city);
      toast.success("Datele firmei au fost preluate din ANAF.");
    } catch (err: any) {
      toast.error(err?.message || "Interogarea ANAF nu a reușit.");
    } finally {
      setLookingUpCui(false);
    }
  };

  const formTotals = useMemo(() => {
    let subtotal = 0;
    const taxByRate = new Map<number, number>();
    for (const l of formLines) {
      const qty = parseFloat(l.quantity.replace(",", ".")) || 0;
      const price = parseFloat(l.unitPrice.replace(",", ".")) || 0;
      const rate = parseFloat(l.vatRate) || 0;
      const net = Math.round(qty * price * 100) / 100;
      subtotal = Math.round((subtotal + net) * 100) / 100;
      taxByRate.set(rate, Math.round(((taxByRate.get(rate) || 0) + net) * 100) / 100);
    }
    let vat = 0;
    taxByRate.forEach((base, rate) => {
      if (rate > 0) {
        vat = Math.round((vat + Math.round(base * (rate / 100) * 100) / 100) * 100) / 100;
      }
    });
    return {
      subtotal,
      vat,
      total: Math.round((subtotal + vat) * 100) / 100,
    };
  }, [formLines]);

  const handleSubmitForm = (e: React.FormEvent) => {
    e.preventDefault();
    if (!formClientName.trim()) {
      toast.error("Completează numele clientului.");
      return;
    }
    const parsedLines = formLines
      .map((l, idx) => ({
        description: l.description.trim(),
        quantity: parseFloat(l.quantity.replace(",", ".")) || 0,
        unit: l.unit.trim() || "buc",
        unitPrice: parseFloat(l.unitPrice.replace(",", ".")) || 0,
        vatRate: parseFloat(l.vatRate) || 0,
        lineOrder: idx,
      }))
      .filter((l) => l.description.length > 0 && l.quantity > 0);

    if (parsedLines.length === 0) {
      toast.error("Adaugă cel puțin un articol cu denumire și cantitate pozitivă.");
      return;
    }

    const payload = {
      docType: formDocType,
      series: formSeries.trim().toUpperCase() || (formDocType === "aviz" ? "AVZ" : "PROF"),
      number: formNumber.trim() || undefined,
      clientId: formClientId !== "manual" ? Number(formClientId) : null,
      clientName: formClientName.trim(),
      clientCUI: formClientCui.trim() || null,
      clientRegCom: formClientRegCom.trim() || null,
      clientAddress: formClientAddress.trim() || null,
      clientCity: formClientCity.trim() || null,
      clientCountry: formClientCountry.trim().toUpperCase() || "RO",
      clientEmail: formClientEmail.trim() || null,
      issueDate: formIssueDate,
      dueDate: formDueDate || null,
      validUntil: formDocType === "proforma" ? formValidUntil || null : null,
      currency: formCurrency,
      exchangeRate:
        formCurrency === "RON"
          ? 1
          : Math.max(0.0001, parseFloat(formExchangeRate.replace(",", ".")) || 1),
      companyIBAN: formCompanyIban.trim() || null,
      companyBank: formCompanyBank.trim() || null,
      showPrices: formDocType === "aviz" ? formShowPrices : true,
      autoConvertOnPsd2: formDocType === "proforma" ? formAutoConvertPsd2 : false,
      delegateName: formDocType === "aviz" ? formDelegateName.trim() || null : null,
      delegateIdCard: formDocType === "aviz" ? formDelegateIdCard.trim() || null : null,
      vehicleNumber: formDocType === "aviz" ? formVehicleNumber.trim() || null : null,
      status: formStatus,
      notes: formNotes.trim() || null,
      lines: parsedLines,
    };

    if (editingDocId !== null) {
      updateMutation.mutate({ id: editingDocId, ...payload });
    } else {
      createMutation.mutate(payload);
    }
  };

  const isMobileViewport =
    isMobile || (typeof window !== "undefined" && window.innerWidth < 768);

  return (
    <div className="p-3 sm:p-5 max-w-full space-y-4 font-sans">
      {/* Header — Apple HIG Window Title + Segmented Control + Single Primary CTA */}
      <div className="flex items-center justify-between gap-3 flex-wrap px-0.5">
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
            Proforme & Avize
          </h1>

          <div
            role="tablist"
            aria-label="Tip document comercial"
            className="apple-segmented shrink-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "proforma"}
              data-active={activeTab === "proforma"}
              onClick={() => {
                setActiveTab("proforma");
                setSelectedAvizIds([]);
              }}
              className="apple-segmented-item px-3 cursor-pointer touch-manipulation"
            >
              Proforme
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "aviz"}
              data-active={activeTab === "aviz"}
              onClick={() => {
                setActiveTab("aviz");
                setSelectedAvizIds([]);
              }}
              className="apple-segmented-item px-3 cursor-pointer touch-manipulation"
            >
              Avize de însoțire
            </button>
          </div>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap shrink-0">
          {activeTab === "aviz" && selectedAvizeDocs.length >= 2 && (
            <button
              type="button"
              onClick={() => {
                setConvertDueDays("15");
                setConvertMarkPaid(false);
                setConvertTargetIds(selectedAvizeDocs.map((d) => d.id));
              }}
              title={`Facturează avizele selectate (${selectedAvizeDocs.length})`}
              aria-label={`Facturează avizele selectate (${selectedAvizeDocs.length})`}
              className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-emerald-600 dark:text-emerald-400 cursor-pointer touch-manipulation"
            >
              <FileCheck2 className="w-4 h-4" aria-hidden="true" />
            </button>
          )}

          <button
            type="button"
            onClick={() => openCreateModal(activeTab)}
            title={activeTab === "proforma" ? "Proformă nouă" : "Aviz nou"}
            aria-label={activeTab === "proforma" ? "Proformă nouă" : "Aviz nou"}
            className="apple-btn-prominent w-9 h-9 rounded-full text-white inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* 4 Reactive KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
        {/* KPI 1: Total count */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => setStatusFilter("all")}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") setStatusFilter("all");
          }}
          className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 cursor-pointer hover:shadow-sm transition-all"
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            {activeTab === "proforma" ? "Total proforme" : "Total avize"}
          </span>
          <span className="text-[18px] sm:text-[20px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight">
            {kpiStats.totalCount}
          </span>
        </div>

        {/* KPI 2: Valoare activă (fiecare monedă pe propriul rând vertical) */}
        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-start gap-1 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Valoare activă
          </span>
          <div className="flex flex-col gap-0.5 min-w-0">
            {kpiStats.activeCurrencies.map(([cur, sum], idx) => (
              <div
                key={cur}
                className={`${
                  idx === 0
                    ? "text-[13.5px] min-[380px]:text-[15.5px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]"
                    : "text-[12.5px] min-[380px]:text-[13px] sm:text-[13.5px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]"
                } tracking-[-0.015em] leading-tight truncate`}
              >
                {formatAmount(sum, cur)}
              </div>
            ))}
          </div>
        </div>

        {/* KPI 3: Facturate / Convertite */}
        <div
          role="button"
          tabIndex={0}
          onClick={() =>
            setStatusFilter(statusFilter === "converted" ? "all" : "converted")
          }
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              setStatusFilter(
                statusFilter === "converted" ? "all" : "converted"
              );
            }
          }}
          className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 cursor-pointer hover:shadow-sm transition-all"
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Facturate / Convertite
          </span>
          <span className="text-[18px] sm:text-[20px] font-bold text-emerald-600 dark:text-emerald-400 tracking-[-0.02em] leading-tight">
            {kpiStats.convertedCount}
          </span>
        </div>

        {/* KPI 4: În așteptare încasare */}
        <div
          role="button"
          tabIndex={0}
          onClick={() =>
            setStatusFilter(statusFilter === "sent" ? "all" : "sent")
          }
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              setStatusFilter(statusFilter === "sent" ? "all" : "sent");
            }
          }}
          className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0 cursor-pointer hover:shadow-sm transition-all"
        >
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            În așteptare încasare
          </span>
          <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-baseline sm:gap-x-2 gap-y-0.5 min-w-0">
            <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight truncate">
              {kpiStats.pendingCount}{" "}
              <span className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                ({formatAmount(kpiStats.pendingCurrencies[0][1], kpiStats.pendingCurrencies[0][0])})
              </span>
            </span>
          </div>
        </div>
      </div>

      {/* Filter Bar — Mobile (Row 1 16px search + Row 2 dropdowns) & Desktop */}
      <div className="apple-surface px-3 py-2.5">
        {/* Mobile Filter Toolbar (< 768px) */}
        <div className="md:hidden space-y-2">
          <div className="flex items-center gap-1.5 w-full min-w-0">
            <div className="relative flex-1 min-w-0">
              <Search className="w-4 h-4 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                style={{ paddingLeft: 36, paddingRight: search ? 34 : 14 }}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={
                  activeTab === "proforma"
                    ? "Caută proformă, client, CUI..."
                    : "Caută aviz, client, delegat, auto..."
                }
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
                  setStatusFilter("all");
                  setCurrencyFilter("all");
                  setPeriodFilter("all");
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
            <Select value={periodFilter} onValueChange={setPeriodFilter}>
              <SelectTrigger
                data-filtered={periodFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] flex items-center justify-between gap-1 [&>span]:truncate"
              >
                <SelectValue placeholder="Perioadă" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Perioadă: Toate</SelectItem>
                <SelectItem value="today">Azi</SelectItem>
                <SelectItem value="month">Luna curentă</SelectItem>
                <SelectItem value="lastMonth">Luna trecută</SelectItem>
                <SelectItem value="year">Anul curent</SelectItem>
              </SelectContent>
            </Select>

            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger
                data-filtered={statusFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] flex items-center justify-between gap-1 [&>span]:truncate"
              >
                <SelectValue placeholder="Stare" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Stare: Toate</SelectItem>
                <SelectItem value="sent">Active</SelectItem>
                <SelectItem value="converted">Facturate</SelectItem>
                <SelectItem value="draft">Ciornă</SelectItem>
                <SelectItem value="expired">Expirate</SelectItem>
                <SelectItem value="cancelled">Anulate</SelectItem>
              </SelectContent>
            </Select>

            <Select value={currencyFilter} onValueChange={setCurrencyFilter}>
              <SelectTrigger
                data-filtered={currencyFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] flex items-center justify-between gap-1 [&>span]:truncate"
              >
                <SelectValue placeholder="Monedă" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Monedă: Toate</SelectItem>
                {CURRENCIES.map((c) => (
                  <SelectItem key={c} value={c}>
                    {c}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* Desktop Filter Toolbar (>= 768px) */}
        <div className="hidden md:flex flex-wrap xl:flex-nowrap items-center gap-2 w-full min-w-0">
          <div className="apple-segmented shrink-0">
            {[
              { id: "all", label: "Toate" },
              { id: "today", label: "Azi" },
              { id: "month", label: "Lună" },
              { id: "lastMonth", label: "Luna trec." },
              { id: "year", label: "An" },
            ].map((p) => (
              <button
                key={p.id}
                type="button"
                data-active={periodFilter === p.id}
                onClick={() => setPeriodFilter(p.id)}
                className="apple-segmented-item px-2.5 cursor-pointer"
              >
                {p.label}
              </button>
            ))}
          </div>

          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger
              data-filtered={statusFilter !== "all"}
              className="apple-pill-control h-[34px] w-auto shrink-0 px-3 text-[12.5px] flex items-center gap-1.5"
            >
              <SelectValue placeholder="Toate stările" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Stare: Toate</SelectItem>
              <SelectItem value="sent">Active</SelectItem>
              <SelectItem value="converted">Facturate</SelectItem>
              <SelectItem value="draft">Ciornă</SelectItem>
              <SelectItem value="expired">Expirate</SelectItem>
              <SelectItem value="cancelled">Anulate</SelectItem>
            </SelectContent>
          </Select>

          <Select value={currencyFilter} onValueChange={setCurrencyFilter}>
            <SelectTrigger
              data-filtered={currencyFilter !== "all"}
              className="apple-pill-control h-[34px] w-auto shrink-0 px-3 text-[12.5px] flex items-center gap-1.5"
            >
              <SelectValue placeholder="Monedă" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Toate monedele</SelectItem>
              {CURRENCIES.map((c) => (
                <SelectItem key={c} value={c}>
                  {c}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <div className="ml-auto flex items-center gap-2 flex-1 max-w-[300px] min-w-[160px]">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                style={{ paddingLeft: 34, paddingRight: search ? 30 : 12 }}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={
                  activeTab === "proforma"
                    ? "Caută proformă, client, CUI..."
                    : "Caută aviz, client, delegat..."
                }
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
                  setStatusFilter("all");
                  setCurrencyFilter("all");
                  setPeriodFilter("all");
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

      {/* Main Content Surface: Mobile Cards (< 768px) + Desktop Table (>= 768px) */}
      <div className="apple-surface overflow-hidden">
        {/* Mobile Native Cards (< 768px) */}
        <div className="md:hidden">
          {docsQuery.isLoading ? (
            <div className="py-14 flex items-center justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
            </div>
          ) : filteredDocs.length === 0 ? (
            <div className="py-12 px-4 text-center text-[#6e6e73] dark:text-[#98989d] text-[13px]">
              {allDocs.length === 0
                ? activeTab === "proforma"
                  ? "Nicio factură proformă emisă încă."
                  : "Niciun aviz de însoțire emis încă."
                : "Niciun document găsit pentru filtrele selectate."}
            </div>
          ) : (
            <div className="divide-y divide-black/[0.05] dark:divide-white/[0.07]">
              {filteredDocs.map((doc) => {
                const isSelected = selectedAvizIds.includes(doc.id);
                const canConvert =
                  doc.status !== "converted" && doc.status !== "cancelled";
                return (
                  <div
                    key={`m-doc-${doc.id}`}
                    className="p-3.5 space-y-2.5 min-w-0"
                  >
                    <div className="flex items-start justify-between gap-2.5 min-w-0">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {activeTab === "aviz" && canConvert && (
                            <button
                              type="button"
                              onClick={() => toggleSelectAviz(doc)}
                              aria-label={`Selectează avizul ${doc.number}`}
                              title="Selectează pentru facturare cumulată"
                              className={`w-5 h-5 rounded-md border inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation ${
                                isSelected
                                  ? "bg-[var(--tenant-theme-color)] border-transparent text-white"
                                  : "border-black/20 dark:border-white/25 bg-white dark:bg-[#2c2c2e]"
                              }`}
                            >
                              {isSelected && <Check className="w-3.5 h-3.5" />}
                            </button>
                          )}
                          <span className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums">
                            {doc.number}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10.5px] font-medium border leading-none ${STATUS_BADGES[doc.status] || STATUS_BADGES.sent}`}
                          >
                            {STATUS_LABELS[doc.status] || doc.status}
                          </span>
                          {doc.docType === "proforma" &&
                            doc.autoConvertOnPsd2 &&
                            doc.status === "sent" && (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 leading-none">
                                Auto PSD2
                              </span>
                            )}
                        </div>

                        <div className="mt-1 text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                          {doc.clientName}
                        </div>
                        <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums mt-0.5 truncate">
                          {doc.clientCUI ? `CIF ${doc.clientCUI} · ` : ""}
                          {formatDateRo(doc.issueDate)}
                          {doc.validUntil
                            ? ` · Valabil ${formatDateRo(doc.validUntil)}`
                            : ""}
                        </div>
                      </div>

                      <div className="text-right shrink-0 font-sans tabular-nums">
                        <div className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {doc.docType === "aviz" && !doc.showPrices
                            ? "Fără preț"
                            : formatAmount(doc.total, doc.currency)}
                        </div>
                        {doc.convertedEmittedInvoiceId && (
                          <Link
                            href={`/facturi-emise-nou/view/${doc.convertedEmittedInvoiceId}`}
                            className="mt-0.5 inline-flex items-center gap-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 hover:underline"
                          >
                            <span>
                              {doc.convertedInvoiceNumber || "Factură"}
                            </span>
                            <ArrowUpRight className="w-3 h-3" />
                          </Link>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] truncate min-w-0">
                        {doc.docType === "aviz" && doc.vehicleNumber
                          ? `Auto: ${doc.vehicleNumber}${doc.delegateName ? ` · ${doc.delegateName}` : ""}`
                          : `${(doc.lines || []).length} ${(doc.lines || []).length === 1 ? "poziție" : "poziții"}`}
                      </div>

                      <div className="flex items-center justify-end gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            loadPdfForPreview(
                              `/api/pdf/commercial-doc/${doc.id}`,
                              `${doc.docType === "aviz" ? "Aviz" : "Proformă"} ${doc.number}`,
                              `${doc.docType === "aviz" ? "Aviz" : "Proforma"}_${doc.number}.pdf`
                            )
                          }
                          title="Previzualizează PDF"
                          aria-label="Previzualizează PDF"
                          className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer touch-manipulation"
                        >
                          <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>

                        <button
                          type="button"
                          onClick={() => handleDownloadDocPdf(doc)}
                          title="Descarcă PDF"
                          aria-label="Descarcă PDF"
                          className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer touch-manipulation"
                        >
                          <Download className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>

                        {doc.docType === "proforma" && (
                          <>
                            <button
                              type="button"
                              onClick={() => setWhatsappDocTarget(doc)}
                              title="Trimite proforma pe WhatsApp"
                              aria-label="Trimite proforma pe WhatsApp"
                              className="w-8 h-8 rounded-full apple-btn-glass text-emerald-600 dark:text-emerald-400 inline-flex items-center justify-center cursor-pointer touch-manipulation"
                            >
                              <MessageCircle className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>

                            <button
                              type="button"
                              onClick={() =>
                                setPortalClientTarget({
                                  id: doc.clientId,
                                  name: doc.clientName,
                                  cui: doc.clientCUI,
                                  email: doc.clientEmail,
                                  focusProformaId: doc.id,
                                })
                              }
                              title="Portal Client Self-Service"
                              aria-label="Portal Client Self-Service"
                              className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer touch-manipulation"
                            >
                              <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          </>
                        )}

                        {canConvert && (
                          <button
                            type="button"
                            onClick={() => {
                              setConvertDueDays("15");
                              setConvertMarkPaid(false);
                              setConvertTargetIds([doc.id]);
                            }}
                            title="Transformă în Factură Fiscală"
                            aria-label="Transformă în Factură Fiscală"
                            className="w-8 h-8 rounded-full apple-btn-glass text-emerald-700 dark:text-emerald-400 inline-flex items-center justify-center cursor-pointer touch-manipulation"
                          >
                            <FileCheck2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        )}

                        {doc.status !== "converted" && (
                          <button
                            type="button"
                            onClick={() => openEditModal(doc)}
                            title="Editează"
                            aria-label="Editează"
                            className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer touch-manipulation"
                          >
                            <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => setDeleteTarget(doc)}
                          title="Șterge"
                          aria-label="Șterge"
                          className="w-8 h-8 rounded-full apple-btn-glass text-[#ff3b30] dark:text-[#ff453a] inline-flex items-center justify-center cursor-pointer touch-manipulation"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Desktop Table (>= 768px) */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-sm font-sans">
            <thead>
              <tr className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                {activeTab === "aviz" && (
                  <th className="w-10 px-3 py-3 text-center text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Sel.
                  </th>
                )}
                <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                  Document & Stare
                </th>
                <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Client
                </th>
                <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                  {activeTab === "proforma"
                    ? "Emitere & Valabilitate"
                    : "Emitere & Expediție"}
                </th>
                <th className="text-right px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                  Valoare
                </th>
                <th className="text-left px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                  Factură fiscală
                </th>
                <th className="text-right px-4 py-3 text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                  Acțiuni
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
              {docsQuery.isLoading ? (
                <tr>
                  <td
                    colSpan={activeTab === "aviz" ? 7 : 6}
                    className="py-14 text-center"
                  >
                    <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73] mx-auto" />
                  </td>
                </tr>
              ) : filteredDocs.length === 0 ? (
                <tr>
                  <td
                    colSpan={activeTab === "aviz" ? 7 : 6}
                    className="py-12 text-center text-[#6e6e73] dark:text-[#98989d] text-[13px]"
                  >
                    {allDocs.length === 0
                      ? activeTab === "proforma"
                        ? "Nicio factură proformă emisă încă."
                        : "Niciun aviz de însoțire emis încă."
                      : "Niciun document găsit pentru filtrele selectate."}
                  </td>
                </tr>
              ) : (
                filteredDocs.map((doc) => {
                  const isSelected = selectedAvizIds.includes(doc.id);
                  const canConvert =
                    doc.status !== "converted" && doc.status !== "cancelled";
                  return (
                    <tr
                      key={doc.id}
                      className="hover:bg-[#f5f5f7]/80 dark:hover:bg-white/[0.035] transition-colors"
                    >
                      {activeTab === "aviz" && (
                        <td className="px-3 py-3 text-center">
                          {canConvert ? (
                            <button
                              type="button"
                              onClick={() => toggleSelectAviz(doc)}
                              aria-label={`Selectează avizul ${doc.number}`}
                              title="Selectează pentru facturare cumulată"
                              className={`w-5 h-5 rounded-md border inline-flex items-center justify-center cursor-pointer ${
                                isSelected
                                  ? "bg-[var(--tenant-theme-color)] border-transparent text-white"
                                  : "border-black/20 dark:border-white/25 bg-white dark:bg-[#2c2c2e]"
                              }`}
                            >
                              {isSelected && <Check className="w-3.5 h-3.5" />}
                            </button>
                          ) : (
                            <span className="text-[#8e8e93] text-xs">—</span>
                          )}
                        </td>
                      )}

                      <td className="px-4 py-3 whitespace-nowrap font-sans tabular-nums">
                        <div className="flex flex-col gap-1">
                          <span className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {doc.number}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`px-2 py-0.5 rounded-full text-[11px] font-medium border leading-none ${STATUS_BADGES[doc.status] || STATUS_BADGES.sent}`}
                            >
                              {STATUS_LABELS[doc.status] || doc.status}
                            </span>
                            {doc.docType === "proforma" &&
                              doc.autoConvertOnPsd2 &&
                              doc.status === "sent" && (
                                <span className="px-2 py-0.5 rounded-full text-[10.5px] font-medium bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 leading-none">
                                  Auto PSD2
                                </span>
                              )}
                          </div>
                        </div>
                      </td>

                      <td className="px-4 py-3 min-w-0">
                        <div className="text-[13.5px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] max-w-[240px] truncate">
                          {doc.clientName}
                        </div>
                        <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums truncate">
                          {doc.clientCUI ? `CIF ${doc.clientCUI}` : "Fără CIF"}
                          {doc.clientCity ? ` · ${doc.clientCity}` : ""}
                        </div>
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap font-sans tabular-nums">
                        <div className="text-[13px] text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {formatDateRo(doc.issueDate)}
                        </div>
                        <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                          {doc.docType === "proforma"
                            ? doc.validUntil
                              ? `Valabilă până la ${formatDateRo(doc.validUntil)}`
                              : doc.dueDate
                                ? `Scadență ${formatDateRo(doc.dueDate)}`
                                : "—"
                            : doc.vehicleNumber || doc.delegateName
                              ? [doc.delegateName, doc.vehicleNumber]
                                  .filter(Boolean)
                                  .join(" · ")
                              : `${(doc.lines || []).length} poziții`}
                        </div>
                      </td>

                      <td className="px-4 py-3 text-right whitespace-nowrap font-sans tabular-nums">
                        {doc.docType === "aviz" && !doc.showPrices ? (
                          <span className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Fără prețuri afișate
                          </span>
                        ) : (
                          <>
                            <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {formatAmount(doc.total, doc.currency)}
                            </div>
                            <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                              TVA {formatAmount(doc.totalVAT, doc.currency)}
                            </div>
                          </>
                        )}
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap font-sans tabular-nums">
                        {doc.convertedEmittedInvoiceId ? (
                          <button
                            type="button"
                            onClick={() =>
                              navigate(
                                `/facturi-emise-nou/view/${doc.convertedEmittedInvoiceId}`
                              )
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11.5px] font-semibold bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20 cursor-pointer"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>
                              {doc.convertedInvoiceNumber ||
                                `#${doc.convertedEmittedInvoiceId}`}
                            </span>
                          </button>
                        ) : (
                          <span className="text-[12px] text-[#8e8e93]">
                            Nefacturată
                          </span>
                        )}
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              loadPdfForPreview(
                                `/api/pdf/commercial-doc/${doc.id}`,
                                `${doc.docType === "aviz" ? "Aviz" : "Proformă"} ${doc.number}`,
                                `${doc.docType === "aviz" ? "Aviz" : "Proforma"}_${doc.number}.pdf`
                              )
                            }
                            title="Previzualizează PDF"
                            aria-label="Previzualizează PDF"
                            className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer"
                          >
                            <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>

                          <button
                            type="button"
                            onClick={() => handleDownloadDocPdf(doc)}
                            title="Descarcă PDF"
                            aria-label="Descarcă PDF"
                            className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>

                          {doc.docType === "proforma" && (
                            <>
                              <button
                                type="button"
                                onClick={() => setWhatsappDocTarget(doc)}
                                title="Trimite proforma pe WhatsApp"
                                aria-label="Trimite proforma pe WhatsApp"
                                className="w-8 h-8 rounded-full apple-btn-glass text-emerald-600 dark:text-emerald-400 inline-flex items-center justify-center cursor-pointer"
                              >
                                <MessageCircle className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>

                              <button
                                type="button"
                                onClick={() =>
                                  setPortalClientTarget({
                                    id: doc.clientId,
                                    name: doc.clientName,
                                    cui: doc.clientCUI,
                                    email: doc.clientEmail,
                                    focusProformaId: doc.id,
                                  })
                                }
                                title="Portal Client Self-Service"
                                aria-label="Portal Client Self-Service"
                                className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer"
                              >
                                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                              </button>
                            </>
                          )}

                          {canConvert && (
                            <button
                              type="button"
                              onClick={() => {
                                setConvertDueDays("15");
                                setConvertMarkPaid(false);
                                setConvertTargetIds([doc.id]);
                              }}
                              title="Transformă în Factură Fiscală"
                              aria-label="Transformă în Factură Fiscală"
                              className="w-8 h-8 rounded-full apple-btn-glass text-emerald-700 dark:text-emerald-400 inline-flex items-center justify-center cursor-pointer"
                            >
                              <FileCheck2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          )}

                          {doc.status !== "converted" && (
                            <button
                              type="button"
                              onClick={() => openEditModal(doc)}
                              title="Editează"
                              aria-label="Editează"
                              className="w-8 h-8 rounded-full apple-btn-glass text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => setDeleteTarget(doc)}
                            title="Șterge"
                            aria-label="Șterge"
                            className="w-8 h-8 rounded-full apple-btn-glass text-[#ff3b30] dark:text-[#ff453a] inline-flex items-center justify-center cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create / Edit Commercial Document Dialog */}
      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent className="w-[calc(100vw-1.5rem)] sm:max-w-[840px] max-h-[92dvh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] text-[#1d1d1f] dark:text-[#f5f5f7] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl font-sans">
          <div className="p-4 sm:p-5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
            <DialogHeader className="text-left">
              <DialogTitle className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                {editingDocId !== null
                  ? `Editează ${formDocType === "aviz" ? "avizul" : "proforma"} ${formNumber}`
                  : formDocType === "aviz"
                    ? "Aviz de însoțire nou"
                    : "Factură proformă nouă"}
              </DialogTitle>
              <DialogDescription className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                {formDocType === "proforma"
                  ? "Include automat cod QR EPC de plată bancară instant pe PDF-ul generat."
                  : "Configurează bunurile livrate, delegatul, mijlocul de transport și opțiunea de afișare a prețurilor."}
              </DialogDescription>
            </DialogHeader>
          </div>

          <form onSubmit={handleSubmitForm} className="p-3.5 sm:p-4 space-y-3">
            {/* Section 1: Client Picker & Identification */}
            <div className="apple-surface p-3.5 space-y-2.5">
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                <div className="sm:col-span-7 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Selectează client din nomenclator
                  </label>
                  <select
                    value={formClientId}
                    onChange={(e) => handleSelectClient(e.target.value)}
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  >
                    <option value="manual">
                      — Introducere manuală / CUI ANAF —
                    </option>
                    {(clientsData as any[])
                      .filter((c) => !c.isSupplier)
                      .map((c) => (
                        <option key={c.id} value={String(c.id)}>
                          {c.name}
                          {c.cui ? ` (${c.cui})` : ""}
                        </option>
                      ))}
                  </select>
                </div>

                <div className="sm:col-span-5 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    CIF / CUI Client
                  </label>
                  <div className="flex items-center gap-1.5 min-w-0">
                    <input
                      type="text"
                      value={formClientCui}
                      onChange={(e) => setFormClientCui(e.target.value)}
                      placeholder="Ex: RO12345678"
                      className="apple-input h-9 flex-1 min-w-0 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                    />
                    <button
                      type="button"
                      onClick={handleLookupCui}
                      disabled={lookingUpCui}
                      title="Preia datele firmei din ANAF după CUI"
                      aria-label="Preia datele firmei din ANAF"
                      className="w-9 h-9 rounded-full apple-btn-glass shrink-0 inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                    >
                      {lookingUpCui ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <RefreshCw className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                <div className="sm:col-span-5 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Denumire client *
                  </label>
                  <input
                    type="text"
                    required
                    value={formClientName}
                    onChange={(e) => setFormClientName(e.target.value)}
                    placeholder="Denumire firmă sau persoană fizică"
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
                <div className="sm:col-span-3 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Nr. Reg. Com.
                  </label>
                  <input
                    type="text"
                    value={formClientRegCom}
                    onChange={(e) => setFormClientRegCom(e.target.value)}
                    placeholder="J40/1234/2024"
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>
                <div className="sm:col-span-4 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Email client
                  </label>
                  <input
                    type="email"
                    value={formClientEmail}
                    onChange={(e) => setFormClientEmail(e.target.value)}
                    placeholder="office@client.ro"
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                <div className="sm:col-span-8 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Adresă
                  </label>
                  <input
                    type="text"
                    value={formClientAddress}
                    onChange={(e) => setFormClientAddress(e.target.value)}
                    placeholder="Stradă, număr, sector"
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
                <div className="sm:col-span-4 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Localitate / Județ
                  </label>
                  <input
                    type="text"
                    value={formClientCity}
                    onChange={(e) => setFormClientCity(e.target.value)}
                    placeholder="București"
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
              </div>
            </div>

            {/* Section 2: Series, Dates, Currency & Banking / Transport */}
            <div className="apple-surface p-3.5 space-y-2.5 font-sans tabular-nums">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Serie
                  </label>
                  <input
                    type="text"
                    value={formSeries}
                    onChange={(e) => setFormSeries(e.target.value.toUpperCase())}
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] uppercase touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Număr document
                  </label>
                  <input
                    type="text"
                    value={formNumber}
                    onChange={(e) => setFormNumber(e.target.value)}
                    placeholder="Auto"
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>

                <div className="col-span-2 min-[400px]:col-span-1 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Data emiterii
                  </label>
                  <input
                    type="date"
                    required
                    value={formIssueDate}
                    onChange={(e) => setFormIssueDate(e.target.value)}
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>

                <div className="col-span-2 min-[400px]:col-span-1 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    {formDocType === "proforma" ? "Valabilă până la" : "Scadență"}
                  </label>
                  <input
                    type="date"
                    value={
                      formDocType === "proforma" ? formValidUntil : formDueDate
                    }
                    onChange={(e) =>
                      formDocType === "proforma"
                        ? setFormValidUntil(e.target.value)
                        : setFormDueDate(e.target.value)
                    }
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-12 gap-3">
                <div className="sm:col-span-3 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Monedă
                  </label>
                  <select
                    value={formCurrency}
                    onChange={(e) => applyCurrencyBankAndRate(e.target.value)}
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  >
                    {CURRENCIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="sm:col-span-3 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Curs BNR
                  </label>
                  <input
                    type="number"
                    step="0.0001"
                    min="0.0001"
                    disabled={formCurrency === "RON"}
                    value={formCurrency === "RON" ? "1.0000" : formExchangeRate}
                    onChange={(e) => setFormExchangeRate(e.target.value)}
                    className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] disabled:opacity-50 touch-manipulation"
                  />
                </div>

                {formDocType === "proforma" && (
                  <div className="col-span-2 sm:col-span-6 min-w-0">
                    <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                      Bancă încasare
                    </label>
                    <input
                      type="text"
                      value={formCompanyBank}
                      onChange={(e) => setFormCompanyBank(e.target.value)}
                      placeholder="Ex: UniCredit Bank"
                      className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                    />
                  </div>
                )}
              </div>

              {formDocType === "proforma" ? (
                <>
                  <div className="min-w-0">
                    <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                      IBAN încasare (pentru codul QR EPC de pe PDF)
                    </label>
                    <input
                      type="text"
                      value={formCompanyIban}
                      onChange={(e) => setFormCompanyIban(e.target.value)}
                      placeholder="RO00BACX0000000000000000"
                      className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                    />
                  </div>

                  <div className="rounded-xl bg-[#f5f5f7] dark:bg-[#2c2c2e] p-3 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                        Transformă automat în Factură la încasare PSD2
                      </div>
                      <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                        Emite automat factura fiscală și o marchează încasată când sosește plata în extrasul bancar.
                      </div>
                    </div>
                    <Switch
                      checked={formAutoConvertPsd2}
                      onCheckedChange={setFormAutoConvertPsd2}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="rounded-xl bg-[#f5f5f7] dark:bg-[#2c2c2e] p-3 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                        Afișează prețurile pe aviz
                      </div>
                      <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                        Dezactivează pentru a tipări pe PDF doar cantitățile și unitățile de măsură livrate.
                      </div>
                    </div>
                    <Switch
                      checked={formShowPrices}
                      onCheckedChange={setFormShowPrices}
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Nume delegat
                      </label>
                      <input
                        type="text"
                        value={formDelegateName}
                        onChange={(e) => setFormDelegateName(e.target.value)}
                        placeholder="Ex: Popescu Andrei"
                        className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                      />
                    </div>
                    <div className="min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        CI / BI delegat
                      </label>
                      <input
                        type="text"
                        value={formDelegateIdCard}
                        onChange={(e) => setFormDelegateIdCard(e.target.value)}
                        placeholder="Ex: RX 123456"
                        className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                      />
                    </div>
                    <div className="min-w-0">
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Mijloc transport / Nr. auto
                      </label>
                      <input
                        type="text"
                        value={formVehicleNumber}
                        onChange={(e) =>
                          setFormVehicleNumber(e.target.value.toUpperCase())
                        }
                        placeholder="Ex: B 101 ABC"
                        className="apple-input h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] font-sans tabular-nums uppercase touch-manipulation"
                      />
                    </div>
                  </div>
                </>
              )}
            </div>

            {/* Section 3: Dynamic Document Lines */}
            <div className="apple-surface p-3.5 sm:p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Articole / Servicii
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setFormLines((prev) => [
                      ...prev,
                      makeEmptyLine(tenantDefaults.defaultVat),
                    ])
                  }
                  title="Adaugă linie"
                  aria-label="Adaugă linie"
                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>

              {hasDocClientFilter && enrichedDocClientProducts.length > 0 && (
                <div className="rounded-xl bg-[#0071e3]/[0.06] dark:bg-[#0a84ff]/[0.12] border border-[#0071e3]/15 dark:border-[#0a84ff]/25 p-2.5 space-y-1.5">
                  <div className="text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Produse pentru {formClientName || "client"} (
                    {enrichedDocClientProducts.length})
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {enrichedDocClientProducts.map((cp: any) => {
                      const targetUid =
                        focusedDocLineUid ||
                        formLines.find((l) => !l.description.trim())?.uid ||
                        formLines[formLines.length - 1]?.uid;
                      return (
                        <button
                          key={`doc-quick-cp-${cp.key}`}
                          type="button"
                          onClick={() => {
                            if (targetUid) {
                              handleSelectClientProductForDocLine(
                                targetUid,
                                cp
                              );
                            }
                          }}
                          className="text-left px-2.5 py-1.5 rounded-xl bg-white dark:bg-[#1c1c1e] border border-black/[0.07] dark:border-white/[0.10] hover:border-[#0071e3] transition-colors cursor-pointer max-w-full min-w-0"
                        >
                          <div className="text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] break-words leading-snug">
                            {cp.adaptedDescription}
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5 text-[11px] font-sans tabular-nums flex-wrap">
                            <span className="text-[#0071e3] dark:text-[#409cff] font-medium">
                              {cp.defaultQuantity} {cp.unit || "buc"}
                            </span>
                            <span className="text-[#8e8e93]">·</span>
                            {cp.dynamicPrice.recalculatedFromForeign &&
                            cp.dynamicPrice.foreignUnitPrice &&
                            cp.dynamicPrice.foreignCurrency ? (
                              <span className="font-semibold text-emerald-700 dark:text-emerald-300">
                                {cp.dynamicPrice.foreignUnitPrice.toLocaleString(
                                  "ro-RO",
                                  {
                                    minimumFractionDigits: 2,
                                    maximumFractionDigits: 2,
                                  }
                                )}{" "}
                                {cp.dynamicPrice.foreignCurrency}
                                {cp.dynamicPrice.appliedRate &&
                                cp.dynamicPrice.appliedRate !== 1
                                  ? ` × ${cp.dynamicPrice.appliedRate.toFixed(4)} = `
                                  : " → "}
                                {cp.dynamicPrice.unitPrice.toLocaleString(
                                  "ro-RO",
                                  {
                                    minimumFractionDigits: 2,
                                    maximumFractionDigits: 2,
                                  }
                                )}{" "}
                                {formCurrency}
                              </span>
                            ) : (
                              <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                {cp.dynamicPrice.unitPrice.toLocaleString(
                                  "ro-RO",
                                  {
                                    minimumFractionDigits: 2,
                                    maximumFractionDigits: 2,
                                  }
                                )}{" "}
                                {formCurrency}
                              </span>
                            )}
                            <span className="text-[#8e8e93]">
                              · TVA {cp.vatRate}%
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="space-y-2.5">
                {formLines.map((line, index) => {
                  const qtyNum = parseFloat(line.quantity.replace(",", ".")) || 0;
                  const priceNum =
                    parseFloat(line.unitPrice.replace(",", ".")) || 0;
                  const lineNet = Math.round(qtyNum * priceNum * 100) / 100;

                  return (
                    <div
                      key={line.uid}
                      className="rounded-xl bg-[#f5f5f7] dark:bg-[#2c2c2e]/70 p-3 border border-black/[0.05] dark:border-white/[0.07] space-y-2.5 min-w-0 font-sans tabular-nums"
                    >
                      <div className="relative flex items-center gap-2 min-w-0">
                        <input
                          type="text"
                          required
                          value={line.description}
                          onFocus={() => {
                            setFocusedDocLineUid(line.uid);
                            setDocCatalogQuery("");
                          }}
                          onBlur={() =>
                            setTimeout(() => {
                              setFocusedDocLineUid((cur) =>
                                cur === line.uid ? null : cur
                              );
                            }, 200)
                          }
                          onChange={(e) => {
                            const val = e.target.value;
                            setFocusedDocLineUid(line.uid);
                            setDocCatalogQuery(val);
                            setFormLines((prev) =>
                              prev.map((item, i) =>
                                i === index
                                  ? { ...item, description: val }
                                  : item
                              )
                            );
                          }}
                          placeholder={`Descriere produs / serviciu #${index + 1}...`}
                          className="apple-input bg-white dark:bg-[#1c1c1e] h-9 flex-1 min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                        />

                        {formLines.length > 1 && (
                          <button
                            type="button"
                            onClick={() =>
                              setFormLines((prev) =>
                                prev.filter((_, i) => i !== index)
                              )
                            }
                            title="Elimină linia"
                            aria-label="Elimină linia"
                            className="w-8 h-8 rounded-full apple-btn-destructive-soft inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {focusedDocLineUid === line.uid &&
                          ((hasDocClientFilter &&
                            enrichedDocClientProducts.length > 0) ||
                            filteredDocCatalogProducts.length > 0) && (
                            <div
                              onMouseDown={(e) => e.stopPropagation()}
                              className="absolute top-10 left-0 right-0 z-50 bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.12] shadow-2xl rounded-2xl overflow-hidden flex flex-col"
                            >
                              {hasDocClientFilter &&
                              enrichedDocClientProducts.length > 0 &&
                              !showAllDocCatalog ? (
                                <div className="flex flex-col">
                                  <div className="px-3.5 py-2 bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] flex items-center justify-between gap-2 border-b border-black/[0.06] dark:border-white/[0.08] select-none flex-wrap">
                                    <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                                      Produse pentru{" "}
                                      {formClientName || "client"} (
                                      {filteredDocClientProducts.length})
                                    </span>
                                    <button
                                      type="button"
                                      onMouseDown={(e) => {
                                        e.preventDefault();
                                        setShowAllDocCatalog(true);
                                        setDocCatalogPage(1);
                                      }}
                                      className="text-[11px] font-semibold text-[#0071e3] dark:text-[#409cff] hover:underline cursor-pointer shrink-0"
                                    >
                                      Vezi tot catalogul (
                                      {filteredDocCatalogProducts.length})
                                    </button>
                                  </div>

                                  {filteredDocClientProducts.length === 0 ? (
                                    <div className="p-3.5 text-[12.5px] text-[#6e6e73] dark:text-[#98989d] flex items-center justify-between gap-2 flex-wrap">
                                      <span>
                                        Niciun produs al clientului nu
                                        corespunde căutării.
                                      </span>
                                      <button
                                        type="button"
                                        onMouseDown={(e) => {
                                          e.preventDefault();
                                          setShowAllDocCatalog(true);
                                        }}
                                        className="text-[#0071e3] dark:text-[#409cff] font-semibold hover:underline cursor-pointer shrink-0"
                                      >
                                        Caută în tot catalogul
                                      </button>
                                    </div>
                                  ) : (
                                    <div className="divide-y divide-black/[0.045] dark:divide-white/[0.06] max-h-64 overflow-y-auto overscroll-contain">
                                      {filteredDocClientProducts.map(
                                        (cp: any) => (
                                          <button
                                            key={`doc-cp-${cp.key}`}
                                            type="button"
                                            onMouseDown={(e) => {
                                              e.preventDefault();
                                              handleSelectClientProductForDocLine(
                                                line.uid,
                                                cp
                                              );
                                            }}
                                            className="w-full text-left px-3.5 py-2.5 hover:bg-[#f2f2f7] dark:hover:bg-[#2c2c2e] transition-colors flex items-center justify-between gap-3 group cursor-pointer"
                                          >
                                            <div className="flex-1 min-w-0">
                                              <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] whitespace-normal break-words leading-snug">
                                                {cp.adaptedDescription}
                                              </div>
                                              <div className="flex items-center gap-2 mt-1 text-[11.5px] text-[#6e6e73] dark:text-[#98989d] flex-wrap font-sans tabular-nums">
                                                <span className="inline-flex items-center px-1.5 py-0.5 rounded-md text-[10.5px] font-medium bg-[#0071e3]/10 text-[#0071e3] dark:text-[#409cff] border border-[#0071e3]/20">
                                                  Cant: {cp.defaultQuantity}{" "}
                                                  {cp.unit || "buc"}
                                                </span>
                                                {cp.dynamicPrice
                                                  .recalculatedFromForeign &&
                                                cp.dynamicPrice
                                                  .foreignUnitPrice &&
                                                cp.dynamicPrice
                                                  .foreignCurrency ? (
                                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20">
                                                    {cp.dynamicPrice.foreignUnitPrice.toLocaleString(
                                                      "ro-RO",
                                                      {
                                                        minimumFractionDigits: 2,
                                                        maximumFractionDigits: 2,
                                                      }
                                                    )}{" "}
                                                    {
                                                      cp.dynamicPrice
                                                        .foreignCurrency
                                                    }
                                                    {cp.dynamicPrice
                                                      .appliedRate &&
                                                    cp.dynamicPrice
                                                      .appliedRate !== 1
                                                      ? ` × ${cp.dynamicPrice.appliedRate.toFixed(4)} = `
                                                      : " → "}
                                                    {cp.dynamicPrice.unitPrice.toLocaleString(
                                                      "ro-RO",
                                                      {
                                                        minimumFractionDigits: 2,
                                                        maximumFractionDigits: 2,
                                                      }
                                                    )}{" "}
                                                    {formCurrency}
                                                  </span>
                                                ) : (
                                                  <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                                    Preț:{" "}
                                                    {cp.dynamicPrice.unitPrice.toLocaleString(
                                                      "ro-RO",
                                                      {
                                                        minimumFractionDigits: 2,
                                                        maximumFractionDigits: 2,
                                                      }
                                                    )}{" "}
                                                    {formCurrency}
                                                  </span>
                                                )}
                                                <span>TVA: {cp.vatRate}%</span>
                                                {cp.lastInvoiceNumber && (
                                                  <span className="text-[11px] text-[#8e8e93]">
                                                    din {cp.lastInvoiceNumber}
                                                  </span>
                                                )}
                                              </div>
                                            </div>
                                            <span className="text-[11.5px] text-[#0071e3] dark:text-[#409cff] font-semibold whitespace-nowrap px-2.5 py-1 rounded-full bg-[#0071e3]/10 border border-[#0071e3]/20 group-hover:bg-[#0071e3] group-hover:text-white transition-colors shrink-0">
                                              Selectează &rarr;
                                            </span>
                                          </button>
                                        )
                                      )}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                filteredDocCatalogProducts.length > 0 && (
                                  <div className="flex flex-col">
                                    <div className="px-3.5 py-2 bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] flex items-center justify-between gap-2 border-b border-black/[0.06] dark:border-white/[0.08] select-none flex-wrap">
                                      <span className="flex items-center gap-1.5">
                                        <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                          Toate produsele salvate (
                                          {filteredDocCatalogProducts.length})
                                        </span>
                                        {totalDocCatalogPages > 1 && (
                                          <span className="text-[#8e8e93] font-normal text-[11px] font-sans tabular-nums">
                                            (pag. {docCatalogPage}/
                                            {totalDocCatalogPages})
                                          </span>
                                        )}
                                      </span>
                                      {hasDocClientFilter &&
                                        enrichedDocClientProducts.length >
                                          0 && (
                                          <button
                                            type="button"
                                            onMouseDown={(e) => {
                                              e.preventDefault();
                                              setShowAllDocCatalog(false);
                                            }}
                                            className="text-[11px] font-semibold text-[#0071e3] dark:text-[#409cff] hover:underline cursor-pointer shrink-0"
                                          >
                                            Doar produsele clientului (
                                            {enrichedDocClientProducts.length})
                                          </button>
                                        )}
                                    </div>

                                    <div className="divide-y divide-black/[0.045] dark:divide-white/[0.06] max-h-64 overflow-y-auto overscroll-contain">
                                      {paginatedDocCatalog.map((p: any) => {
                                        const adaptedCatalogName =
                                          adaptRecurringDescriptionMonth(
                                            p.name || "",
                                            formIssueDate
                                          ).updatedDescription;
                                        const catDyn =
                                          p.baseForeignCurrency &&
                                          Number(p.baseForeignPrice) > 0
                                            ? computeDynamicClientProductPrice({
                                                candidate: {
                                                  lastUnitPrice:
                                                    parseFloat(
                                                      p.defaultPrice
                                                    ) || 0,
                                                  lastInvoiceCurrency: String(
                                                    p.currency || "RON"
                                                  ),
                                                  baseForeignCurrency:
                                                    p.baseForeignCurrency,
                                                  baseForeignPrice: Number(
                                                    p.baseForeignPrice
                                                  ),
                                                },
                                                targetCurrency: formCurrency,
                                                ratesToRon:
                                                  bnrRatesForIssueDate,
                                              })
                                            : null;
                                        return (
                                          <button
                                            key={`doc-cat-${p.id}`}
                                            type="button"
                                            onMouseDown={(e) => {
                                              e.preventDefault();
                                              handleSelectCatalogProductForDocLine(
                                                line.uid,
                                                p
                                              );
                                            }}
                                            className="w-full text-left px-3.5 py-2.5 hover:bg-[#f2f2f7] dark:hover:bg-[#2c2c2e] transition-colors flex items-center justify-between gap-3 group cursor-pointer"
                                          >
                                            <div className="flex-1 min-w-0">
                                              <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] whitespace-normal break-words leading-snug">
                                                {adaptedCatalogName}
                                              </div>
                                              <div className="flex items-center gap-2 mt-1 text-[11.5px] text-[#6e6e73] dark:text-[#98989d] flex-wrap font-sans tabular-nums">
                                                <span className="inline-flex items-center px-1.5 py-0.5 rounded-md text-[10.5px] font-medium bg-[#0071e3]/10 text-[#0071e3] dark:text-[#409cff] border border-[#0071e3]/20">
                                                  U.M: {p.unit || "buc"}
                                                </span>
                                                {catDyn &&
                                                catDyn.recalculatedFromForeign &&
                                                catDyn.foreignUnitPrice &&
                                                catDyn.foreignCurrency ? (
                                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20">
                                                    {catDyn.foreignUnitPrice.toLocaleString(
                                                      "ro-RO",
                                                      {
                                                        minimumFractionDigits: 2,
                                                        maximumFractionDigits: 2,
                                                      }
                                                    )}{" "}
                                                    {catDyn.foreignCurrency}
                                                    {catDyn.appliedRate &&
                                                    catDyn.appliedRate !== 1
                                                      ? ` × ${catDyn.appliedRate.toFixed(4)} = `
                                                      : " → "}
                                                    {catDyn.unitPrice.toLocaleString(
                                                      "ro-RO",
                                                      {
                                                        minimumFractionDigits: 2,
                                                        maximumFractionDigits: 2,
                                                      }
                                                    )}{" "}
                                                    {formCurrency}
                                                  </span>
                                                ) : (
                                                  <span className="font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                                                    Preț salvat:{" "}
                                                    {p.defaultPrice}{" "}
                                                    {formCurrency}
                                                  </span>
                                                )}
                                                {p.defaultVatRate !==
                                                  undefined && (
                                                  <span>
                                                    TVA: {p.defaultVatRate}%
                                                  </span>
                                                )}
                                              </div>
                                            </div>
                                            <span className="text-[11.5px] text-[#0071e3] dark:text-[#409cff] font-semibold whitespace-nowrap px-2.5 py-1 rounded-full bg-[#0071e3]/10 border border-[#0071e3]/20 group-hover:bg-[#0071e3] group-hover:text-white transition-colors shrink-0">
                                              Selectează &rarr;
                                            </span>
                                          </button>
                                        );
                                      })}
                                    </div>

                                    {totalDocCatalogPages > 1 && (
                                      <div className="px-3.5 py-2 bg-[#f2f2f7] dark:bg-[#2c2c2e] border-t border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between text-[11.5px] font-sans tabular-nums">
                                        <button
                                          type="button"
                                          disabled={docCatalogPage <= 1}
                                          onMouseDown={(e) => {
                                            e.preventDefault();
                                            setDocCatalogPage((p) =>
                                              Math.max(1, p - 1)
                                            );
                                          }}
                                          className="font-semibold text-[#0071e3] dark:text-[#409cff] disabled:opacity-40 cursor-pointer"
                                        >
                                          &larr; Precedenta
                                        </button>
                                        <span className="text-[#6e6e73] dark:text-[#98989d]">
                                          Pagina {docCatalogPage} din{" "}
                                          {totalDocCatalogPages}
                                        </span>
                                        <button
                                          type="button"
                                          disabled={
                                            docCatalogPage >=
                                            totalDocCatalogPages
                                          }
                                          onMouseDown={(e) => {
                                            e.preventDefault();
                                            setDocCatalogPage((p) =>
                                              Math.min(
                                                totalDocCatalogPages,
                                                p + 1
                                              )
                                            );
                                          }}
                                          className="font-semibold text-[#0071e3] dark:text-[#409cff] disabled:opacity-40 cursor-pointer"
                                        >
                                          Următoarea &rarr;
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                )
                              )}
                            </div>
                          )}
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 items-end min-w-0">
                        <div className="min-w-0">
                          <label className="block text-[10.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                            Cantitate
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            min="0.01"
                            required
                            value={line.quantity}
                            onChange={(e) =>
                              setFormLines((prev) =>
                                prev.map((item, i) =>
                                  i === index
                                    ? { ...item, quantity: e.target.value }
                                    : item
                                )
                              )
                            }
                            placeholder="1"
                            aria-label="Cantitate"
                            className="apple-input bg-white dark:bg-[#1c1c1e] h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                          />
                        </div>

                        <div className="min-w-0">
                          <label className="block text-[10.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                            U.M.
                          </label>
                          <select
                            value={line.unit}
                            onChange={(e) =>
                              setFormLines((prev) =>
                                prev.map((item, i) =>
                                  i === index
                                    ? { ...item, unit: e.target.value }
                                    : item
                                )
                              )
                            }
                            aria-label="Unitate de măsură"
                            className="apple-input bg-white dark:bg-[#1c1c1e] h-9 w-full min-w-0 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                          >
                            {!UNITS.includes(line.unit) && line.unit && (
                              <option value={line.unit}>{line.unit}</option>
                            )}
                            {UNITS.map((u) => (
                              <option key={u} value={u}>
                                {u}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="min-w-0">
                          <label className="block text-[10.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                            Preț fără TVA
                          </label>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            required
                            value={line.unitPrice}
                            onChange={(e) =>
                              setFormLines((prev) =>
                                prev.map((item, i) =>
                                  i === index
                                    ? {
                                        ...item,
                                        unitPrice: e.target.value,
                                        baseForeignCurrency: null,
                                        baseForeignPrice: null,
                                      }
                                    : item
                                )
                              )
                            }
                            placeholder="0.00"
                            aria-label="Preț unitar fără TVA"
                            className="apple-input bg-white dark:bg-[#1c1c1e] h-9 w-full min-w-0 px-3 text-[16px] md:text-[13px] touch-manipulation"
                          />
                        </div>

                        <div className="min-w-0">
                          <label className="block text-[10.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                            Cotă TVA
                          </label>
                          <select
                            value={line.vatRate}
                            onChange={(e) =>
                              setFormLines((prev) =>
                                prev.map((item, i) =>
                                  i === index
                                    ? { ...item, vatRate: e.target.value }
                                    : item
                                )
                              )
                            }
                            aria-label="Cotă TVA"
                            className="apple-input bg-white dark:bg-[#1c1c1e] h-9 w-full min-w-0 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                          >
                            {VAT_RATES.map((r) => (
                              <option key={r} value={String(r)}>
                                {r}%
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="col-span-2 sm:col-span-1 min-w-0">
                          <label className="block text-[10.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1 sm:text-right">
                            Valoare linie
                          </label>
                          <div className="h-9 px-3 rounded-xl bg-white/80 dark:bg-[#1c1c1e]/80 border border-black/[0.06] dark:border-white/[0.08] flex items-center justify-end text-[13px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] whitespace-nowrap">
                            {formatAmount(lineNet, formCurrency)}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Section 4: Notes & Totals Summary */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-stretch">
              <div className="sm:col-span-7 apple-surface p-3.5 sm:p-4 min-w-0">
                <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1.5">
                  Observații / Mențiuni pe document
                </label>
                <textarea
                  rows={2}
                  value={formNotes}
                  onChange={(e) => setFormNotes(e.target.value)}
                  placeholder="Mențiuni opționale afișate pe PDF..."
                  className="apple-input w-full min-w-0 px-3 py-2 text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>

              <div className="sm:col-span-5 apple-surface p-3.5 sm:p-4 flex flex-col justify-center space-y-1.5 font-sans tabular-nums">
                <div className="flex items-center justify-between gap-2 text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                  <span>Subtotal fără TVA</span>
                  <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] whitespace-nowrap">
                    {formatAmount(formTotals.subtotal, formCurrency)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2 text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                  <span>Total TVA</span>
                  <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] whitespace-nowrap">
                    {formatAmount(formTotals.vat, formCurrency)}
                  </span>
                </div>
                <div className="border-t border-black/[0.08] dark:border-white/[0.1] pt-1.5 flex items-center justify-between gap-2 text-[15.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  <span>Total</span>
                  <span className="whitespace-nowrap">
                    {formatAmount(formTotals.total, formCurrency)}
                  </span>
                </div>
              </div>
            </div>

            <DialogFooter className="gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="apple-btn-glass h-9 px-4 rounded-full text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="submit"
                disabled={createMutation.isPending || updateMutation.isPending}
                className="apple-btn-prominent h-9 px-5 rounded-full text-[13px] font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation disabled:opacity-60"
              >
                {(createMutation.isPending || updateMutation.isPending) && (
                  <Loader2 className="w-4 h-4 animate-spin" />
                )}
                <span>
                  {editingDocId !== null
                    ? "Salvează modificările"
                    : formDocType === "aviz"
                      ? "Emite avizul"
                      : "Emite proforma"}
                </span>
              </button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Convert Proformă / Avize to Fiscal Invoice Dialog */}
      <Dialog
        open={Boolean(convertTargetIds && convertTargetIds.length > 0)}
        onOpenChange={(open) => {
          if (!open) setConvertTargetIds(null);
        }}
      >
        <DialogContent className="w-[94vw] max-w-md bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl p-5 font-sans">
          <DialogHeader>
            <DialogTitle className="text-[17px] font-bold">
              Transformă în Factură Fiscală
            </DialogTitle>
            <DialogDescription className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
              {convertTargetIds && convertTargetIds.length > 1
                ? `Cele ${convertTargetIds.length} avize selectate vor fi reunite automat într-o singură factură fiscală pregătită pentru transmitere ANAF e-Factura.`
                : "Se va emite o factură fiscală oficială (cu XML UBL 2.1 e-Factura) preluând toate liniile și datele clientului."}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-2 font-sans tabular-nums">
            <div>
              <label className="block text-[11.5px] font-semibold text-[#6e6e73] dark:text-[#98989d] mb-1">
                Termen de plată (zile până la scadență)
              </label>
              <input
                type="number"
                min="0"
                max="365"
                value={convertDueDays}
                onChange={(e) => setConvertDueDays(e.target.value)}
                className="apple-input h-10 w-full px-3 text-[16px] md:text-[13px] touch-manipulation"
              />
            </div>

            <div className="flex items-center justify-between gap-3 rounded-xl bg-[#f5f5f7] dark:bg-[#2c2c2e] p-3">
              <div className="min-w-0">
                <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Marchează factura ca încasată
                </div>
                <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                  Activează dacă plata a fost deja recepționată.
                </div>
              </div>
              <Switch
                checked={convertMarkPaid}
                onCheckedChange={setConvertMarkPaid}
              />
            </div>
          </div>

          <DialogFooter className="gap-2">
            <button
              type="button"
              onClick={() => setConvertTargetIds(null)}
              className="apple-btn-glass h-9 px-4 rounded-full text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              Renunță
            </button>
            <button
              type="button"
              disabled={convertMutation.isPending}
              onClick={() => {
                if (!convertTargetIds) return;
                convertMutation.mutate({
                  documentIds: convertTargetIds,
                  dueDays: Math.max(0, parseInt(convertDueDays, 10) || 15),
                  markPaid: convertMarkPaid,
                });
              }}
              className="apple-btn-prominent h-9 px-5 rounded-full text-[13px] font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation disabled:opacity-60"
            >
              {convertMutation.isPending ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <FileCheck2 className="w-4 h-4" />
              )}
              <span>Emite Factura Fiscală</span>
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Inline Radix Delete Confirmation Dialog */}
      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent className="bg-white dark:bg-[#1c1c1e] text-[#1d1d1f] dark:text-[#f5f5f7] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl font-sans">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Ștergi documentul {deleteTarget?.number}?
            </AlertDialogTitle>
            <AlertDialogDescription className="text-[#6e6e73] dark:text-[#98989d]">
              Această acțiune va elimina definitiv{" "}
              {deleteTarget?.docType === "aviz"
                ? "avizul de însoțire"
                : "factura proformă"}{" "}
              pentru {deleteTarget?.clientName}.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full cursor-pointer">
              Anulează
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleteTarget) {
                  deleteMutation.mutate({ id: deleteTarget.id });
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
            className="w-[94vw] sm:max-w-5xl h-[90vh] p-0 gap-0 flex flex-col overflow-hidden bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.1] rounded-2xl font-sans"
          >
            <div className="px-4 py-2.5 border-b border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                {activeTab === "aviz" ? (
                  <Truck className="w-4 h-4 text-[#6e6e73] shrink-0" />
                ) : (
                  <FileText className="w-4 h-4 text-[#6e6e73] shrink-0" />
                )}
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

      <WhatsappSendModal
        open={Boolean(whatsappDocTarget)}
        onOpenChange={(open) => {
          if (!open) setWhatsappDocTarget(null);
        }}
        docType="proforma"
        docId={whatsappDocTarget?.id}
        docNumber={whatsappDocTarget?.number}
        clientId={whatsappDocTarget?.clientId}
        clientName={whatsappDocTarget?.clientName || ""}
        clientCUI={whatsappDocTarget?.clientCUI}
        defaultTemplate="new_invoice"
      />

      <ClientPortalShareModal
        open={Boolean(portalClientTarget)}
        onOpenChange={(open) => {
          if (!open) setPortalClientTarget(null);
        }}
        client={portalClientTarget}
        focusProformaId={portalClientTarget?.focusProformaId}
      />
    </div>
  );
}
