import { useState, useMemo } from "react";
import {
  Truck,
  Plus,
  Search,
  X,
  FileCode2,
  Send,
  CheckCircle2,
  Pencil,
  Trash2,
  Loader2,
  AlertTriangle,
  FileDown,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { normalizeText } from "@/lib/utils";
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

type OperationType = "TTN" | "AIC" | "LIC" | "IMP" | "EXP";

const OPERATION_TYPES: Array<{ id: OperationType; label: string; short: string }> = [
  { id: "TTN", short: "TTN", label: "TTN · Transport pe teritoriul național" },
  { id: "AIC", short: "AIC", label: "AIC · Achiziție intracomunitară" },
  { id: "LIC", short: "LIC", label: "LIC · Livrare intracomunitară" },
  { id: "IMP", short: "IMP", label: "IMP · Import vamal" },
  { id: "EXP", short: "EXP", label: "EXP · Export vamal" },
];

const STATUS_META: Record<
  string,
  { label: string; className: string }
> = {
  draft: {
    label: "Ciornă XML",
    className:
      "bg-black/[0.05] dark:bg-white/[0.09] text-[#6e6e73] dark:text-[#98989d]",
  },
  in_procesare: {
    label: "În procesare ANAF",
    className: "bg-amber-500/14 text-amber-700 dark:text-amber-400",
  },
  validat: {
    label: "UIT Validat",
    className: "bg-emerald-500/14 text-emerald-700 dark:text-emerald-400",
  },
  confirmat: {
    label: "Transport Confirmat",
    className: "bg-blue-500/14 text-blue-700 dark:text-blue-400",
  },
  eroare: {
    label: "Atenție SPV",
    className: "bg-red-500/14 text-red-700 dark:text-red-400",
  },
};

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatNum(val: number | null | undefined, decimals = 2): string {
  const n = Number(val);
  if (!Number.isFinite(n)) return "0,00";
  return n.toLocaleString("ro-RO", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

interface ETransportItemForm {
  ncCode: string;
  name: string;
  quantity: string;
  unit: string;
  netWeightKg: string;
  grossWeightKg: string;
  valueWithoutVat: string;
}

interface ETransportFormState {
  id: number | null;
  operationType: OperationType;
  sourceDocType: "emitted" | "received" | "aviz" | null;
  sourceDocId: number | null;
  docNumber: string;
  docDate: string;
  partnerName: string;
  partnerCui: string;
  partnerCountry: string;
  carrierName: string;
  carrierCui: string;
  carrierCountry: string;
  vehicleNumber: string;
  trailerNumber: string;
  transportDate: string;
  startCounty: string;
  startCity: string;
  startAddress: string;
  borderPoint: string;
  endCounty: string;
  endCity: string;
  endAddress: string;
  currency: string;
  items: ETransportItemForm[];
}

const DEFAULT_ITEM: ETransportItemForm = {
  ncCode: "",
  name: "",
  quantity: "1",
  unit: "buc",
  netWeightKg: "",
  grossWeightKg: "",
  valueWithoutVat: "",
};

function makeEmptyForm(): ETransportFormState {
  const todayIso = new Date().toISOString().slice(0, 10);
  return {
    id: null,
    operationType: "TTN",
    sourceDocType: null,
    sourceDocId: null,
    docNumber: "",
    docDate: todayIso,
    partnerName: "",
    partnerCui: "",
    partnerCountry: "RO",
    carrierName: "",
    carrierCui: "",
    carrierCountry: "RO",
    vehicleNumber: "",
    trailerNumber: "",
    transportDate: todayIso,
    startCounty: "București",
    startCity: "",
    startAddress: "",
    borderPoint: "",
    endCounty: "",
    endCity: "",
    endAddress: "",
    currency: "RON",
    items: [{ ...DEFAULT_ITEM }],
  };
}

export default function ETransportPage() {
  const utils = trpc.useUtils();
  const ft = (trpc as any).fiscalAndTransport;

  const { data: declarations = [], isLoading, refetch } = ft.listETransport.useQuery();
  const { data: emittedList = [] } = trpc.emittedInvoice.list.useQuery();
  const { data: receivedList = [] } = trpc.invoices.list.useQuery();

  const [search, setSearch] = useState("");
  const [opFilter, setOpFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");

  const [modalOpen, setModalOpen] = useState(false);
  const [prefillValue, setPrefillValue] = useState<string>("none");
  const [prefilling, setPrefilling] = useState(false);
  const [form, setForm] = useState<ETransportFormState>(() => makeEmptyForm());

  const [confirmModalTarget, setConfirmModalTarget] = useState<any | null>(null);
  const [confirmationChoice, setConfirmationChoice] = useState<
    "confirmat" | "confirmat_partial" | "infirmat"
  >("confirmat");
  const [deleteTarget, setDeleteTarget] = useState<any | null>(null);
  const [submittingId, setSubmittingId] = useState<number | null>(null);

  const createMut = ft.createETransport.useMutation({
    onSuccess: () => {
      toast.success("Notificarea RO e-Transport a fost salvată.");
      setModalOpen(false);
      refetch();
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la salvare."),
  });

  const updateMut = ft.updateETransport.useMutation({
    onSuccess: () => {
      toast.success("Notificarea RO e-Transport a fost actualizată.");
      setModalOpen(false);
      refetch();
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la actualizare."),
  });

  const deleteMut = ft.deleteETransport.useMutation({
    onSuccess: () => {
      toast.success("Notificarea a fost ștearsă.");
      setDeleteTarget(null);
      refetch();
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la ștergere."),
  });

  const downloadXmlMut = ft.downloadETransportXml.useMutation({
    onSuccess: (res: { xml: string; filename: string }) => {
      const blob = new Blob([res.xml], { type: "application/xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = res.filename || "RO_eTransport_v2.xml";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success("Fișierul XML ANAF RO e-Transport v2 a fost descărcat.");
    },
    onError: (err: any) => toast.error(err?.message || "Eroare descărcare XML."),
  });

  const submitSpvMut = ft.submitETransportSpv.useMutation({
    onSuccess: (res: any) => {
      setSubmittingId(null);
      refetch();
      if (res?.success) {
        toast.success(
          res.uitCode
            ? `Transmis în SPV ANAF. Cod UIT: ${res.uitCode}`
            : `Transmis în SPV ANAF (Index încărcare: ${res.anafUploadIndex || "în procesare"}).`
        );
      } else {
        toast.error(
          res?.error ||
            "ANAF SPV a refuzat sau nu există token activ. Poți descărca fișierul XML v2."
        );
      }
    },
    onError: (err: any) => {
      setSubmittingId(null);
      toast.error(err?.message || "Eroare la transmiterea în SPV.");
    },
  });

  const confirmSpvMut = ft.confirmETransportSpv.useMutation({
    onSuccess: (res: any) => {
      refetch();
      if (res?.success) {
        toast.success("Confirmarea transportului a fost transmisă în ANAF SPV.");
        setConfirmModalTarget(null);
      } else {
        toast.error(res?.error || "Confirmarea nu a putut fi transmisă în SPV.");
      }
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la confirmare."),
  });

  const filteredDeclarations = useMemo(() => {
    const q = normalizeText(search.trim());
    return (declarations as any[]).filter((d) => {
      if (opFilter !== "all" && d.operationType !== opFilter) return false;
      if (statusFilter !== "all" && d.status !== statusFilter) return false;
      if (q) {
        const hay = normalizeText(
          `${d.uitCode || ""} ${d.docNumber || ""} ${d.partnerName || ""} ${d.partnerCui || ""} ${d.carrierName || ""} ${d.vehicleNumber || ""} ${d.startCity || ""} ${d.endCity || ""}`
        );
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [declarations, opFilter, statusFilter, search]);

  const kpis = useMemo(() => {
    let activeUitCount = 0;
    let totalGrossKg = 0;
    let totalGoodsVal = 0;

    for (const d of filteredDeclarations) {
      if (d.uitCode && (d.status === "validat" || d.status === "confirmat")) {
        activeUitCount += 1;
      }
      totalGrossKg += Number(d.totalGrossWeightKg) || 0;
      totalGoodsVal += Number(d.totalValue) || 0;
    }

    return {
      totalCount: filteredDeclarations.length,
      activeUitCount,
      totalGrossKg: Math.round(totalGrossKg * 100) / 100,
      totalGoodsVal: Math.round(totalGoodsVal * 100) / 100,
    };
  }, [filteredDeclarations]);

  const handlePrefillSelect = async (val: string) => {
    setPrefillValue(val);
    if (!val || val === "none") return;
    const [sourceType, rawId] = val.split(":");
    const sourceId = parseInt(rawId, 10);
    if (!sourceType || !Number.isFinite(sourceId)) return;

    setPrefilling(true);
    try {
      const prefilled = await (utils as any).fiscalAndTransport.prefillFromDocument.fetch({
        sourceType: sourceType as "emitted" | "received" | "aviz",
        sourceId,
      });

      if (prefilled) {
        setForm((prev) => ({
          ...prev,
          sourceDocType: prefilled.sourceDocType,
          sourceDocId: prefilled.sourceDocId,
          operationType: (prefilled.operationType as OperationType) || prev.operationType,
          docNumber: prefilled.docNumber || prev.docNumber,
          docDate: prefilled.docDate || prev.docDate,
          partnerName: prefilled.partnerName || prev.partnerName,
          partnerCui: prefilled.partnerCui || prev.partnerCui,
          partnerCountry: prefilled.partnerCountry || prev.partnerCountry,
          endCity: prefilled.endCity || prev.endCity,
          endAddress: prefilled.endAddress || prev.endAddress,
          currency: prefilled.currency || prev.currency,
          items:
            Array.isArray(prefilled.items) && prefilled.items.length > 0
              ? prefilled.items.map((it: any) => ({
                  ncCode:
                    it.ncCode && it.ncCode !== "00000000" ? String(it.ncCode) : "",
                  name: String(it.name || ""),
                  quantity: String(it.quantity ?? 1),
                  unit: String(it.unit || "buc"),
                  netWeightKg: it.netWeightKg ? String(it.netWeightKg) : "",
                  grossWeightKg: it.grossWeightKg ? String(it.grossWeightKg) : "",
                  valueWithoutVat: String(it.valueWithoutVat ?? 0),
                }))
              : prev.items,
        }));
        toast.success("Datele din factură au fost preluate. Completează codul NC, greutatea și auto.");
      }
    } catch (err: any) {
      toast.error(err?.message || "Nu s-au putut prelua datele din document.");
    } finally {
      setPrefilling(false);
    }
  };

  const openCreateModal = () => {
    setForm(makeEmptyForm());
    setPrefillValue("none");
    setModalOpen(true);
  };

  const openEditModal = (d: any) => {
    const parsedItems: any[] = Array.isArray(d.items) ? d.items : [];
    setForm({
      id: Number(d.id),
      operationType: (d.operationType as OperationType) || "TTN",
      sourceDocType: d.sourceDocType || null,
      sourceDocId: d.sourceDocId ? Number(d.sourceDocId) : null,
      docNumber: d.docNumber || "",
      docDate: d.docDate || "",
      partnerName: d.partnerName || "",
      partnerCui: d.partnerCui || "",
      partnerCountry: d.partnerCountry || "RO",
      carrierName: d.carrierName || "",
      carrierCui: d.carrierCui || "",
      carrierCountry: d.carrierCountry || "RO",
      vehicleNumber: d.vehicleNumber || "",
      trailerNumber: d.trailerNumber || "",
      transportDate: d.transportDate || "",
      startCounty: d.startCounty || "",
      startCity: d.startCity || "",
      startAddress: d.startAddress || "",
      borderPoint: d.borderPoint || "",
      endCounty: d.endCounty || "",
      endCity: d.endCity || "",
      endAddress: d.endAddress || "",
      currency: d.currency || "RON",
      items:
        parsedItems.length > 0
          ? parsedItems.map((it) => ({
              ncCode: String(it.ncCode || ""),
              name: String(it.name || ""),
              quantity: String(it.quantity ?? 1),
              unit: String(it.unit || "buc"),
              netWeightKg: String(it.netWeightKg ?? 0),
              grossWeightKg: String(it.grossWeightKg ?? 0),
              valueWithoutVat: String(it.valueWithoutVat ?? 0),
            }))
          : [{ ...DEFAULT_ITEM }],
    });
    setPrefillValue("none");
    setModalOpen(true);
  };

  const updateItemField = (
    idx: number,
    field: keyof ETransportItemForm,
    value: string
  ) => {
    setForm((prev) => ({
      ...prev,
      items: prev.items.map((it, i) => (i === idx ? { ...it, [field]: value } : it)),
    }));
  };

  const handleSaveDeclaration = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.docNumber.trim() || !form.partnerName.trim()) {
      toast.error("Completează numărul documentului și partenerul comercial.");
      return;
    }
    if (!form.carrierName.trim() || !form.vehicleNumber.trim()) {
      toast.error("Completează transportatorul și numărul de înmatriculare auto.");
      return;
    }
    if (!form.startCity.trim() || !form.endCity.trim()) {
      toast.error("Completează localitatea de încărcare și cea de descărcare.");
      return;
    }

    const normalizedItems = form.items.map((it) => {
      const cleanNc = it.ncCode.replace(/[^0-9]/g, "");
      const qty = parseFloat(it.quantity.replace(",", ".")) || 1;
      const netKg = parseFloat(it.netWeightKg.replace(",", ".")) || 0;
      const grossKg = Math.max(
        netKg,
        parseFloat(it.grossWeightKg.replace(",", ".")) || netKg
      );
      const val = parseFloat(it.valueWithoutVat.replace(",", ".")) || 0;
      return {
        ncCode: cleanNc,
        name: it.name.trim(),
        quantity: qty,
        unit: it.unit.trim() || "buc",
        netWeightKg: netKg,
        grossWeightKg: grossKg,
        valueWithoutVat: val,
      };
    });

    for (const it of normalizedItems) {
      if (!it.name || it.ncCode.length < 4) {
        toast.error(
          "Fiecare bun transportat trebuie să aibă denumire și Cod Tarifar NC (minim 4–8 cifre)."
        );
        return;
      }
    }

    const payload = {
      operationType: form.operationType,
      sourceDocType: form.sourceDocType,
      sourceDocId: form.sourceDocId,
      docNumber: form.docNumber.trim(),
      docDate: form.docDate.trim(),
      partnerName: form.partnerName.trim(),
      partnerCui: form.partnerCui.trim() || null,
      partnerCountry: form.partnerCountry.trim().toUpperCase() || "RO",
      carrierName: form.carrierName.trim(),
      carrierCui: form.carrierCui.trim() || null,
      carrierCountry: form.carrierCountry.trim().toUpperCase() || "RO",
      vehicleNumber: form.vehicleNumber.trim().toUpperCase(),
      trailerNumber: form.trailerNumber.trim().toUpperCase() || null,
      transportDate: form.transportDate.trim(),
      startCounty: form.startCounty.trim() || null,
      startCity: form.startCity.trim(),
      startAddress: form.startAddress.trim() || null,
      borderPoint: form.borderPoint.trim() || null,
      endCounty: form.endCounty.trim() || null,
      endCity: form.endCity.trim(),
      endAddress: form.endAddress.trim() || null,
      currency: form.currency || "RON",
      items: normalizedItems,
    };

    if (form.id) {
      updateMut.mutate({ id: form.id, ...payload });
    } else {
      createMut.mutate(payload);
    }
  };

  const hasActiveFilters =
    opFilter !== "all" || statusFilter !== "all" || search.trim() !== "";

  return (
    <div className="p-3 sm:p-5 max-w-full space-y-4 min-w-0 overflow-x-hidden font-sans">
      {/* Header — Zero count <p> subtitle under <h1> */}
      <div className="flex items-center justify-between gap-3 flex-wrap px-0.5 min-w-0">
        <div className="min-w-0">
          <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
            RO e-Transport (UIT)
          </h1>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={openCreateModal}
            title="Notificare UIT nouă"
            aria-label="Notificare UIT nouă"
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
            Notificări totale
          </span>
          <span className="text-[18px] sm:text-[20px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight">
            {kpis.totalCount}
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Coduri UIT active
          </span>
          <span className="text-[18px] sm:text-[20px] font-bold text-emerald-600 dark:text-emerald-400 tracking-[-0.02em] leading-tight">
            {kpis.activeUitCount}
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Masă brută totală (kg)
          </span>
          <span className="text-[16px] sm:text-[20px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight truncate">
            {formatNum(kpis.totalGrossKg)} kg
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Valoare bunuri transportate
          </span>
          <span className="text-[16px] sm:text-[20px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight truncate">
            {formatNum(kpis.totalGoodsVal)} RON
          </span>
        </div>
      </div>

      {/* Filter Toolbar */}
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
                placeholder="Caută cod UIT, nr. auto, partener..."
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
                  setOpFilter("all");
                  setStatusFilter("all");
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

          <div className="grid grid-cols-2 gap-1.5 min-w-0">
            <Select value={opFilter} onValueChange={setOpFilter}>
              <SelectTrigger
                data-filtered={opFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] truncate"
              >
                <SelectValue placeholder="Tip operațiune" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Operațiune: Toate</SelectItem>
                {OPERATION_TYPES.map((op) => (
                  <SelectItem key={op.id} value={op.id}>
                    {op.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger
                data-filtered={statusFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-2.5 text-[12px] truncate"
              >
                <SelectValue placeholder="Stare SPV" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Stare: Toate</SelectItem>
                <SelectItem value="draft">Ciornă XML</SelectItem>
                <SelectItem value="in_procesare">În procesare</SelectItem>
                <SelectItem value="validat">UIT Validat</SelectItem>
                <SelectItem value="confirmat">Confirmat</SelectItem>
                <SelectItem value="eroare">Atenție SPV</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* Desktop single-row toolbar */}
        <div className="hidden md:flex flex-wrap xl:flex-nowrap items-center gap-2 w-full min-w-0">
          <div className="apple-segmented max-w-full overflow-x-auto no-scrollbar shrink-0">
            <button
              type="button"
              data-active={opFilter === "all"}
              onClick={() => setOpFilter("all")}
              className="apple-segmented-item px-3 shrink-0"
            >
              Toate
            </button>
            {OPERATION_TYPES.map((op) => (
              <button
                key={op.id}
                type="button"
                data-active={opFilter === op.id}
                onClick={() => setOpFilter(op.id)}
                className="apple-segmented-item px-3 shrink-0"
              >
                {op.short}
              </button>
            ))}
          </div>

          <div className="xl:ml-auto flex items-center gap-2 flex-1 justify-end min-w-0">
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger
                data-filtered={statusFilter !== "all"}
                className="apple-pill-control h-[34px] w-auto min-w-[145px] px-3 shrink-0"
              >
                <SelectValue placeholder="Toate stările" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Toate stările</SelectItem>
                <SelectItem value="draft">Ciornă XML</SelectItem>
                <SelectItem value="in_procesare">În procesare</SelectItem>
                <SelectItem value="validat">UIT Validat</SelectItem>
                <SelectItem value="confirmat">Confirmat</SelectItem>
                <SelectItem value="eroare">Atenție SPV</SelectItem>
              </SelectContent>
            </Select>

            <div className="relative flex-1 min-w-[170px] max-w-[280px]">
              <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Caută cod UIT, auto, partener..."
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
                  setOpFilter("all");
                  setStatusFilter("all");
                  setSearch("");
                }}
                title="Elimină filtrele"
                aria-label="Elimină filtrele"
                className="apple-pill-control w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Declarations List */}
      {isLoading ? (
        <div className="apple-surface py-16 flex flex-col items-center justify-center gap-2 text-[#6e6e73] dark:text-[#98989d]">
          <Loader2 className="w-6 h-6 animate-spin" />
          <span className="text-[13px] font-medium">Se încarcă notificările RO e-Transport…</span>
        </div>
      ) : filteredDeclarations.length === 0 ? (
        <div className="apple-surface py-14 px-4 flex flex-col items-center justify-center text-center gap-3">
          <div className="w-11 h-11 rounded-2xl bg-black/[0.04] dark:bg-white/[0.06] flex items-center justify-center">
            <Truck className="w-5 h-5 text-[#6e6e73] dark:text-[#98989d]" />
          </div>
          <div className="space-y-1 max-w-sm">
            <p className="text-[14.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
              Nicio notificare RO e-Transport
            </p>
            <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
              Preia cu 1 click datele dintr-o factură emisă sau primită, generează XML-ul conform ANAF v2 și transmite-l în SPV pentru obținerea codului UIT.
            </p>
          </div>
        </div>
      ) : (
        <>
          {/* Mobile Cards */}
          <div className="md:hidden space-y-2.5 min-w-0">
            {filteredDeclarations.map((d: any) => {
              const st = STATUS_META[d.status] || STATUS_META.draft;
              return (
                <div
                  key={d.id}
                  className="apple-surface p-3.5 space-y-2.5 min-w-0 font-sans tabular-nums"
                >
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-black/[0.06] dark:bg-white/[0.11] text-[#1d1d1f] dark:text-white">
                          {d.operationType}
                        </span>
                        <span className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                          {d.partnerName}
                        </span>
                      </div>
                      <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate mt-0.5">
                        Doc {d.docNumber} · Auto {d.vehicleNumber}
                        {d.trailerNumber ? ` / ${d.trailerNumber}` : ""}
                      </p>
                      <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                        {d.startCity} → {d.endCity} ({formatDateRo(d.transportDate)})
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                        {formatNum(d.totalGrossWeightKg)} kg
                      </p>
                      <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                        {formatNum(d.totalValue)} {d.currency}
                      </p>
                    </div>
                  </div>

                  {d.uitCode && (
                    <div className="px-2.5 py-1.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-[12px] font-semibold text-emerald-700 dark:text-emerald-300 truncate">
                      UIT: {d.uitCode}
                    </div>
                  )}

                  {d.anafError && (
                    <div className="px-2.5 py-1.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-[11.5px] text-amber-800 dark:text-amber-300 flex items-start gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span className="line-clamp-2">{d.anafError}</span>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-black/[0.05] dark:border-white/[0.07] min-w-0">
                    <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${st.className}`}>
                      {st.label}
                    </span>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => downloadXmlMut.mutate({ id: d.id })}
                        title="Descarcă XML ANAF v2"
                        aria-label="Descarcă XML ANAF v2"
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                      >
                        <FileCode2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>

                      <button
                        type="button"
                        disabled={submittingId === d.id}
                        onClick={() => {
                          setSubmittingId(d.id);
                          submitSpvMut.mutate({ id: d.id });
                        }}
                        title="Transmite în SPV e-Transport"
                        aria-label="Transmite în SPV e-Transport"
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#0a84ff] cursor-pointer disabled:opacity-50 touch-manipulation"
                      >
                        {submittingId === d.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Send className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setConfirmModalTarget(d);
                          setConfirmationChoice("confirmat");
                        }}
                        title="Confirmă transportul la destinație"
                        aria-label="Confirmă transportul la destinație"
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-emerald-600 dark:text-emerald-400 cursor-pointer touch-manipulation"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>

                      <button
                        type="button"
                        onClick={() => openEditModal(d)}
                        title="Editează notificarea"
                        aria-label="Editează notificarea"
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                      >
                        <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>

                      <button
                        type="button"
                        onClick={() => setDeleteTarget(d)}
                        title="Șterge notificarea"
                        aria-label="Șterge notificarea"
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
                    <th className="px-4 py-3">Tip / Data</th>
                    <th className="px-4 py-3">Partener & Document</th>
                    <th className="px-3 py-3">Transportator / Auto</th>
                    <th className="px-3 py-3">Traseu</th>
                    <th className="px-3 py-3 text-right">Masă brută</th>
                    <th className="px-3 py-3 text-right">Valoare fără TVA</th>
                    <th className="px-3 py-3">Cod UIT / Stare SPV</th>
                    <th className="px-4 py-3 text-right">Acțiuni</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-black/[0.04] dark:divide-white/[0.06] text-[13px]">
                  {filteredDeclarations.map((d: any) => {
                    const st = STATUS_META[d.status] || STATUS_META.draft;
                    return (
                      <tr
                        key={d.id}
                        className="hover:bg-black/[0.015] dark:hover:bg-white/[0.025] transition-colors"
                      >
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-1.5">
                            <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-black/[0.06] dark:bg-white/[0.11] text-[#1d1d1f] dark:text-white">
                              {d.operationType}
                            </span>
                            <span className="font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {formatDateRo(d.transportDate)}
                            </span>
                          </div>
                        </td>

                        <td className="px-4 py-3 max-w-[220px]">
                          <div className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                            {d.partnerName}
                          </div>
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                            Doc {d.docNumber}
                            {d.partnerCui ? ` · ${d.partnerCui}` : ""}
                          </div>
                        </td>

                        <td className="px-3 py-3 max-w-[190px]">
                          <div className="font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {d.vehicleNumber}
                            {d.trailerNumber ? ` / ${d.trailerNumber}` : ""}
                          </div>
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                            {d.carrierName}
                          </div>
                        </td>

                        <td className="px-3 py-3 text-[#1d1d1f] dark:text-[#f5f5f7]">
                          <div>
                            {d.startCity} → {d.endCity}
                          </div>
                          {d.borderPoint && (
                            <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                              PTF: {d.borderPoint}
                            </div>
                          )}
                        </td>

                        <td className="px-3 py-3 text-right font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {formatNum(d.totalGrossWeightKg)} kg
                        </td>

                        <td className="px-3 py-3 text-right font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {formatNum(d.totalValue)} {d.currency}
                        </td>

                        <td className="px-3 py-3 max-w-[230px]">
                          <div className="flex flex-col items-start gap-1">
                            <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${st.className}`}>
                              {d.uitCode ? `UIT: ${d.uitCode}` : st.label}
                            </span>
                            {d.anafError && (
                              <span
                                title={d.anafError}
                                className="text-[11px] text-amber-700 dark:text-amber-400 truncate max-w-[215px]"
                              >
                                {d.anafError}
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="px-4 py-3">
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => downloadXmlMut.mutate({ id: d.id })}
                              title="Descarcă XML ANAF v2"
                              aria-label="Descarcă XML ANAF v2"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                            >
                              <FileCode2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>

                            <button
                              type="button"
                              disabled={submittingId === d.id}
                              onClick={() => {
                                setSubmittingId(d.id);
                                submitSpvMut.mutate({ id: d.id });
                              }}
                              title="Transmite în SPV e-Transport"
                              aria-label="Transmite în SPV e-Transport"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#0a84ff] cursor-pointer disabled:opacity-50"
                            >
                              {submittingId === d.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Send className="w-3.5 h-3.5" aria-hidden="true" />
                              )}
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                setConfirmModalTarget(d);
                                setConfirmationChoice("confirmat");
                              }}
                              title="Confirmă transportul la destinație"
                              aria-label="Confirmă transportul la destinație"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-emerald-600 dark:text-emerald-400 cursor-pointer"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>

                            <button
                              type="button"
                              onClick={() => openEditModal(d)}
                              title="Editează"
                              aria-label="Editează"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>

                            <button
                              type="button"
                              onClick={() => setDeleteTarget(d)}
                              title="Șterge"
                              aria-label="Șterge"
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

      {/* Create / Edit Notificare UIT Modal */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent className="sm:max-w-[840px] max-h-[90dvh] overflow-y-auto overscroll-contain font-sans">
          <DialogHeader>
            <DialogTitle className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
              {form.id
                ? "Editează Notificarea RO e-Transport"
                : "Notificare RO e-Transport (UIT) nouă"}
            </DialogTitle>
          </DialogHeader>

          <form onSubmit={handleSaveDeclaration} className="space-y-4 min-w-0">
            {/* 1-Click Prefill from Emitted or Received Invoice */}
            {!form.id && (
              <div className="p-3 rounded-2xl bg-black/[0.03] dark:bg-white/[0.05] space-y-1.5 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] flex items-center gap-1.5">
                    <FileDown className="w-4 h-4 text-[#0071e3] dark:text-[#0a84ff]" />
                    <span>Preia datele dintr-o Factură Emisă / Factură Primită</span>
                  </label>
                  {prefilling && (
                    <Loader2 className="w-4 h-4 animate-spin text-[#0071e3]" />
                  )}
                </div>
                <select
                  value={prefillValue}
                  onChange={(e) => handlePrefillSelect(e.target.value)}
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                >
                  <option value="none">Selectează o factură pentru precompletare automată…</option>
                  {(emittedList as any[]).length > 0 && (
                    <optgroup label="Facturi Emise">
                      {(emittedList as any[]).slice(0, 50).map((inv: any) => (
                        <option key={`emitted:${inv.id}`} value={`emitted:${inv.id}`}>
                          [Emisă] {inv.number} · {inv.clientName} ({inv.total} {inv.currency || "RON"})
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {(receivedList as any[]).length > 0 && (
                    <optgroup label="Facturi Primite">
                      {(receivedList as any[]).slice(0, 50).map((inv: any) => (
                        <option key={`received:${inv.id}`} value={`received:${inv.id}`}>
                          [Primită] {inv.invoiceNumber || `#${inv.id}`} · {inv.supplierName} ({inv.total} {inv.currency || "RON"})
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>
            )}

            {/* Operation & Document Details */}
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 min-w-0">
              <div className="sm:col-span-5 space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Tip operațiune ANAF *
                </label>
                <select
                  value={form.operationType}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      operationType: e.target.value as OperationType,
                    }))
                  }
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                >
                  {OPERATION_TYPES.map((op) => (
                    <option key={op.id} value={op.id}>
                      {op.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="sm:col-span-4 space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Nr. Document Transport / Factură *
                </label>
                <input
                  type="text"
                  required
                  value={form.docNumber}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, docNumber: e.target.value }))
                  }
                  placeholder="Ex: FACT-0125"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>

              <div className="sm:col-span-3 space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Data documentului *
                </label>
                <input
                  type="date"
                  required
                  value={form.docDate}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, docDate: e.target.value }))
                  }
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>
            </div>

            {/* Partner & Carrier */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 min-w-0">
              <div className="space-y-1 min-w-0 sm:col-span-1">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Partener comercial *
                </label>
                <input
                  type="text"
                  required
                  value={form.partnerName}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, partnerName: e.target.value }))
                  }
                  placeholder="Denumire partener"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  CUI / Cod TVA Partener
                </label>
                <input
                  type="text"
                  value={form.partnerCui}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, partnerCui: e.target.value }))
                  }
                  placeholder="Ex: RO12345678"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Țară Partener (ISO-2)
                </label>
                <input
                  type="text"
                  maxLength={2}
                  value={form.partnerCountry}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      partnerCountry: e.target.value.toUpperCase(),
                    }))
                  }
                  placeholder="RO"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 min-w-0">
              <div className="space-y-1 min-w-0 sm:col-span-2">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Transportator (Organizator transport) *
                </label>
                <input
                  type="text"
                  required
                  value={form.carrierName}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, carrierName: e.target.value }))
                  }
                  placeholder="Denumire transportator"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  CUI Transportator
                </label>
                <input
                  type="text"
                  value={form.carrierCui}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, carrierCui: e.target.value }))
                  }
                  placeholder="RO..."
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Data transportului *
                </label>
                <input
                  type="date"
                  required
                  value={form.transportDate}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, transportDate: e.target.value }))
                  }
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>

              <div className="space-y-1 min-w-0 sm:col-span-2">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Nr. Înmatriculare Vehicul *
                </label>
                <input
                  type="text"
                  required
                  value={form.vehicleNumber}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      vehicleNumber: e.target.value.toUpperCase(),
                    }))
                  }
                  placeholder="Ex: B101TRK"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>

              <div className="space-y-1 min-w-0 sm:col-span-2">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Nr. Remorcă / Semiremorcă
                </label>
                <input
                  type="text"
                  value={form.trailerNumber}
                  onChange={(e) =>
                    setForm((prev) => ({
                      ...prev,
                      trailerNumber: e.target.value.toUpperCase(),
                    }))
                  }
                  placeholder="Opțional (Ex: IF99REM)"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>
            </div>

            {/* Route: Start / PTF / End */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 min-w-0">
              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Județ & Localitate încărcare *
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    type="text"
                    value={form.startCounty}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, startCounty: e.target.value }))
                    }
                    placeholder="Județ"
                    className="apple-input w-full h-10 px-2.5 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                  />
                  <input
                    type="text"
                    required
                    value={form.startCity}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, startCity: e.target.value }))
                    }
                    placeholder="Localitate *"
                    className="apple-input w-full h-10 px-2.5 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Punct Trecere Frontieră (PTF)
                </label>
                <input
                  type="text"
                  value={form.borderPoint}
                  onChange={(e) =>
                    setForm((prev) => ({ ...prev, borderPoint: e.target.value }))
                  }
                  placeholder="Ex: Nădlac II / Borș / Giurgiu"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>

              <div className="space-y-1 min-w-0">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Județ & Localitate descărcare *
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    type="text"
                    value={form.endCounty}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, endCounty: e.target.value }))
                    }
                    placeholder="Județ"
                    className="apple-input w-full h-10 px-2.5 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                  />
                  <input
                    type="text"
                    required
                    value={form.endCity}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, endCity: e.target.value }))
                    }
                    placeholder="Localitate *"
                    className="apple-input w-full h-10 px-2.5 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>
              </div>
            </div>

            {/* Goods Table */}
            <div className="space-y-2 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Bunuri transportate (Cod Tarifar NC 8 cifre & Greutate)
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setForm((prev) => ({
                      ...prev,
                      items: [...prev.items, { ...DEFAULT_ITEM }],
                    }))
                  }
                  title="Adaugă linie bun"
                  aria-label="Adaugă linie bun"
                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-2.5">
                {form.items.map((item, idx) => (
                  <div
                    key={idx}
                    className="p-3 rounded-2xl bg-black/[0.025] dark:bg-white/[0.04] space-y-2.5 min-w-0 font-sans tabular-nums"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end min-w-0">
                      <div className="sm:col-span-3 space-y-0.5 min-w-0">
                        <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                          Cod NC (8 cifre) *
                        </label>
                        <input
                          type="text"
                          maxLength={10}
                          required
                          value={item.ncCode}
                          onChange={(e) =>
                            updateItemField(idx, "ncCode", e.target.value)
                          }
                          placeholder="04069021"
                          className="apple-input w-full h-9 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                        />
                      </div>

                      <div className="sm:col-span-9 flex items-end gap-2 min-w-0">
                        <div className="flex-1 space-y-0.5 min-w-0">
                          <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                            Denumire marfă *
                          </label>
                          <input
                            type="text"
                            required
                            value={item.name}
                            onChange={(e) =>
                              updateItemField(idx, "name", e.target.value)
                            }
                            placeholder="Denumire produs transportat"
                            className="apple-input w-full h-9 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                          />
                        </div>

                        {form.items.length > 1 && (
                          <button
                            type="button"
                            onClick={() =>
                              setForm((prev) => ({
                                ...prev,
                                items: prev.items.filter((_, i) => i !== idx),
                              }))
                            }
                            title="Elimină linia"
                            aria-label="Elimină linia"
                            className="apple-btn-destructive-soft w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 mb-0.5 cursor-pointer touch-manipulation"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 items-end min-w-0">
                      <div className="space-y-0.5 min-w-0">
                        <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                          Cantitate *
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0.01"
                          required
                          value={item.quantity}
                          onChange={(e) =>
                            updateItemField(idx, "quantity", e.target.value)
                          }
                          className="apple-input w-full h-9 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                        />
                      </div>

                      <div className="space-y-0.5 min-w-0">
                        <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                          U.M.
                        </label>
                        <input
                          type="text"
                          value={item.unit}
                          onChange={(e) =>
                            updateItemField(idx, "unit", e.target.value)
                          }
                          className="apple-input w-full h-9 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                        />
                      </div>

                      <div className="space-y-0.5 min-w-0">
                        <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                          Greutate netă (kg) *
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          required
                          value={item.netWeightKg}
                          onChange={(e) =>
                            updateItemField(idx, "netWeightKg", e.target.value)
                          }
                          placeholder="0.00"
                          className="apple-input w-full h-9 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                        />
                      </div>

                      <div className="space-y-0.5 min-w-0">
                        <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                          Greutate brută (kg) *
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          required
                          value={item.grossWeightKg}
                          onChange={(e) =>
                            updateItemField(idx, "grossWeightKg", e.target.value)
                          }
                          placeholder="0.00"
                          className="apple-input w-full h-9 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                        />
                      </div>

                      <div className="col-span-2 sm:col-span-1 space-y-0.5 min-w-0">
                        <label className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                          Valoare fără TVA *
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0"
                          required
                          value={item.valueWithoutVat}
                          onChange={(e) =>
                            updateItemField(
                              idx,
                              "valueWithoutVat",
                              e.target.value
                            )
                          }
                          placeholder="0.00"
                          className="apple-input w-full h-9 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>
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
                <span>
                  {form.id ? "Salvează modificările" : "Salvează notificarea"}
                </span>
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Confirm Transport Destination Modal */}
      <Dialog
        open={Boolean(confirmModalTarget)}
        onOpenChange={(open) => !open && setConfirmModalTarget(null)}
      >
        <DialogContent className="max-w-md font-sans">
          <DialogHeader>
            <DialogTitle className="text-[17px] font-bold">
              Confirmare transport în ANAF SPV
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
              Selectează starea recepției la destinație pentru notificarea{" "}
              <strong className="text-[#1d1d1f] dark:text-white font-sans tabular-nums">
                {confirmModalTarget?.uitCode || confirmModalTarget?.docNumber}
              </strong>
              :
            </p>
            <select
              value={confirmationChoice}
              onChange={(e) =>
                setConfirmationChoice(
                  e.target.value as "confirmat" | "confirmat_partial" | "infirmat"
                )
              }
              className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
            >
              <option value="confirmat">10 · Confirmat integral la destinație</option>
              <option value="confirmat_partial">20 · Confirmat parțial (cu diferențe)</option>
              <option value="infirmat">30 · Infirmat / Transport anulat</option>
            </select>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmModalTarget(null)}
                className="apple-btn-glass rounded-full h-9 px-4 text-[13px] font-medium cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="button"
                disabled={confirmSpvMut.isPending}
                onClick={() =>
                  confirmModalTarget &&
                  confirmSpvMut.mutate({
                    id: Number(confirmModalTarget.id),
                    confirmationState: confirmationChoice,
                  })
                }
                className="apple-btn-prominent rounded-full h-9 px-5 text-[13px] font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 touch-manipulation"
              >
                {confirmSpvMut.isPending && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>Transmite confirmarea</span>
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent className="font-sans">
          <AlertDialogHeader>
            <AlertDialogTitle>Ștergi această notificare RO e-Transport?</AlertDialogTitle>
            <AlertDialogDescription>
              Notificarea pentru documentul{" "}
              <strong className="text-[#1d1d1f] dark:text-white font-sans tabular-nums">
                {deleteTarget?.docNumber}
              </strong>{" "}
              ({deleteTarget?.partnerName}) va fi ștearsă din evidența aplicației.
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
              Șterge notificarea
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
