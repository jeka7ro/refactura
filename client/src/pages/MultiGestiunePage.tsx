import { useState, useMemo, useCallback } from "react";
import {
  Warehouse,
  ArrowLeftRight,
  ClipboardCheck,
  Plus,
  Search,
  X,
  FileText,
  FileSpreadsheet,
  Trash2,
  CheckCircle2,
  Save,
  Loader2,
  Eye,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { normalizeText } from "@/lib/utils";
import DocumentModalPreview from "@/components/DocumentModalPreview";
import {
  MobilePdfQuickLookSheet,
  buildAuthenticatedPdfFetchInit,
} from "@/components/MobilePdfCanvasViewer";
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

type ActiveTab = "warehouses" | "transfers" | "inventory";

const WAREHOUSE_TYPE_LABELS: Record<string, string> = {
  cantitativ_valoric: "Cantitativ-valoric",
  global_valoric: "Global-valoric",
  punct_lucru: "Punct de lucru",
};

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatNum(val: number | null | undefined): string {
  const n = Number(val);
  if (!Number.isFinite(n)) return "0,00";
  return n.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

interface TransferLineForm {
  productName: string;
  sku: string;
  unit: string;
  quantity: string;
  unitCost: string;
}

interface EditableSessionLine {
  id?: number;
  inventoryItemId?: number | null;
  productName: string;
  unit: string;
  unitPrice: number;
  scripticQty: number;
  fapticQty: string;
}

export default function MultiGestiunePage() {
  const ft = (trpc as any).fiscalAndTransport;

  const {
    data: warehouses = [],
    isLoading: loadingWh,
    refetch: refetchWh,
  } = ft.listWarehouses.useQuery();
  const {
    data: transfers = [],
    isLoading: loadingTr,
    refetch: refetchTr,
  } = ft.listTransfers.useQuery();
  const {
    data: sessions = [],
    isLoading: loadingSess,
    refetch: refetchSess,
  } = ft.listInventorySessions.useQuery();
  const { data: liveStock = [] } = trpc.inventory.list.useQuery();

  const [tab, setTab] = useState<ActiveTab>("warehouses");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");

  // Modals & active targets
  const [whModalOpen, setWhModalOpen] = useState(false);
  const [whForm, setWhForm] = useState({
    name: "",
    code: "",
    warehouseType: "cantitativ_valoric" as
      | "cantitativ_valoric"
      | "global_valoric"
      | "punct_lucru",
    address: "",
    managerName: "",
    isDefault: false,
  });
  const [deleteWhTarget, setDeleteWhTarget] = useState<any | null>(null);

  const [trModalOpen, setTrModalOpen] = useState(false);
  const [trForm, setTrForm] = useState<{
    transferDate: string;
    fromWarehouseId: string;
    toWarehouseId: string;
    notes: string;
    lines: TransferLineForm[];
  }>({
    transferDate: new Date().toISOString().slice(0, 10),
    fromWarehouseId: "",
    toWarehouseId: "",
    notes: "",
    lines: [{ productName: "", sku: "", unit: "buc", quantity: "1", unitCost: "0" }],
  });

  const [sessModalOpen, setSessModalOpen] = useState(false);
  const [sessForm, setSessForm] = useState({
    sessionDate: new Date().toISOString().slice(0, 10),
    warehouseId: "",
    commissionMembers: "",
    notes: "",
  });

  // Active counting session state
  const [activeSessionId, setActiveSessionId] = useState<number | null>(null);
  const [countingLines, setCountingLines] = useState<EditableSessionLine[]>([]);
  const [finalizeTarget, setFinalizeTarget] = useState<any | null>(null);
  const [downloadingXlsxId, setDownloadingXlsxId] = useState<number | null>(null);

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

  const createWhMut = ft.createWarehouse.useMutation({
    onSuccess: () => {
      toast.success("Gestiunea a fost creată.");
      setWhModalOpen(false);
      setWhForm({
        name: "",
        code: "",
        warehouseType: "cantitativ_valoric",
        address: "",
        managerName: "",
        isDefault: false,
      });
      refetchWh();
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la creare gestiune."),
  });

  const deleteWhMut = ft.deleteWarehouse.useMutation({
    onSuccess: () => {
      toast.success("Gestiunea a fost ștearsă.");
      setDeleteWhTarget(null);
      refetchWh();
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la ștergere."),
  });

  const createTrMut = ft.createTransfer.useMutation({
    onSuccess: () => {
      toast.success("Nota de transfer a fost emisă.");
      setTrModalOpen(false);
      refetchTr();
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la emitere transfer."),
  });

  const createSessMut = ft.createInventorySession.useMutation({
    onSuccess: async (res: any) => {
      toast.success(`Sesiunea ${res.sessionNumber} a fost deschisă.`);
      setSessModalOpen(false);
      const refreshed = await refetchSess();
      const created = (refreshed.data || []).find(
        (s: any) => Number(s.id) === Number(res.id)
      );
      if (created) {
        openSessionCounting(created);
      }
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la deschidere inventar."),
  });

  const updateSessLinesMut = ft.updateInventorySessionLines.useMutation({
    onSuccess: () => {
      toast.success("Stocurile faptice și diferențele au fost salvate.");
      refetchSess();
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la salvare diferențe."),
  });

  const finalizeSessMut = ft.finalizeInventorySession.useMutation({
    onSuccess: () => {
      toast.success("Inventarul a fost finalizat și stocurile au fost reglate.");
      setFinalizeTarget(null);
      refetchSess();
    },
    onError: (err: any) => toast.error(err?.message || "Eroare la finalizare."),
  });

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

  const handleDownloadSessionXlsx = async (session: any) => {
    setDownloadingXlsxId(Number(session.id));
    try {
      const rawUrl = `/api/export/proces-verbal-inventar/${session.id}.xlsx`;
      const { url, headers } = buildAuthenticatedPdfFetchInit(rawUrl);
      const res = await fetch(url, { credentials: "include", headers });
      if (!res.ok) throw new Error(`Export eșuat (${res.status})`);
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `PV_Inventar_${session.sessionNumber || session.id}.xlsx`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(blobUrl);
      toast.success("Procesul-verbal Excel (.xlsx) a fost descărcat.");
    } catch (err: any) {
      toast.error(err?.message || "Eroare la descărcarea Excel.");
    } finally {
      setDownloadingXlsxId(null);
    }
  };

  const openSessionCounting = (s: any) => {
    setActiveSessionId(Number(s.id));
    setCountingLines(
      (s.lines || []).map((ln: any) => ({
        id: Number(ln.id),
        inventoryItemId: ln.inventoryItemId ? Number(ln.inventoryItemId) : null,
        productName: String(ln.productName || ""),
        unit: String(ln.unit || "buc"),
        unitPrice: Number(ln.unitPrice) || 0,
        scripticQty: Number(ln.scripticQty) || 0,
        fapticQty: String(ln.fapticQty ?? ln.scripticQty ?? 0),
      }))
    );
  };

  const activeSession = useMemo(
    () =>
      (sessions as any[]).find((s) => Number(s.id) === Number(activeSessionId)) ||
      null,
    [sessions, activeSessionId]
  );

  const liveCountingSummary = useMemo(() => {
    let scripticVal = 0;
    let fapticVal = 0;
    let plusVal = 0;
    let minusVal = 0;

    const rows = countingLines.map((ln) => {
      const fQty = parseFloat(String(ln.fapticQty).replace(",", ".")) || 0;
      const sQty = Number(ln.scripticQty) || 0;
      const price = Number(ln.unitPrice) || 0;
      const diffQty = Math.round((fQty - sQty) * 100) / 100;
      const diffValue = Math.round(diffQty * price * 100) / 100;

      scripticVal += sQty * price;
      fapticVal += fQty * price;
      if (diffValue > 0) plusVal += diffValue;
      else if (diffValue < 0) minusVal += Math.abs(diffValue);

      return {
        ...ln,
        parsedFaptic: fQty,
        diffQty,
        diffValue,
      };
    });

    return {
      rows,
      scripticVal: Math.round(scripticVal * 100) / 100,
      fapticVal: Math.round(fapticVal * 100) / 100,
      plusVal: Math.round(plusVal * 100) / 100,
      minusVal: Math.round(minusVal * 100) / 100,
      netVal: Math.round((fapticVal - scripticVal) * 100) / 100,
    };
  }, [countingLines]);

  const kpis = useMemo(() => {
    const stockVal = (liveStock as any[]).reduce(
      (sum, it) =>
        sum + (Number(it.availableQty) || 0) * (Number(it.unitPrice) || 0),
      0
    );
    return {
      warehousesCount: (warehouses as any[]).length,
      transfersCount: (transfers as any[]).length,
      sessionsCount: (sessions as any[]).length,
      stockVal: Math.round(stockVal * 100) / 100,
    };
  }, [warehouses, transfers, sessions, liveStock]);

  const q = normalizeText(search.trim());

  const filteredWarehouses = useMemo(() => {
    return (warehouses as any[]).filter((w) => {
      if (statusFilter !== "all" && tab === "warehouses" && w.warehouseType !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return normalizeText(
        `${w.name || ""} ${w.code || ""} ${w.address || ""} ${w.managerName || ""}`
      ).includes(q);
    });
  }, [warehouses, statusFilter, tab, q]);

  const filteredTransfers = useMemo(() => {
    return (transfers as any[]).filter((tr) => {
      if (statusFilter !== "all" && tab === "transfers" && tr.status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return normalizeText(
        `${tr.transferNumber || ""} ${tr.fromWarehouseName || ""} ${tr.toWarehouseName || ""} ${tr.notes || ""}`
      ).includes(q);
    });
  }, [transfers, statusFilter, tab, q]);

  const filteredSessions = useMemo(() => {
    return (sessions as any[]).filter((s) => {
      if (statusFilter !== "all" && tab === "inventory" && s.status !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return normalizeText(
        `${s.sessionNumber || ""} ${s.warehouseName || ""} ${s.commissionMembers || ""}`
      ).includes(q);
    });
  }, [sessions, statusFilter, tab, q]);

  const handlePrimaryCta = () => {
    if (tab === "warehouses") {
      setWhModalOpen(true);
    } else if (tab === "transfers") {
      setTrForm({
        transferDate: new Date().toISOString().slice(0, 10),
        fromWarehouseId: (warehouses as any[])[0]?.id
          ? String((warehouses as any[])[0].id)
          : "",
        toWarehouseId: (warehouses as any[])[1]?.id
          ? String((warehouses as any[])[1].id)
          : "",
        notes: "",
        lines: [{ productName: "", sku: "", unit: "buc", quantity: "1", unitCost: "0" }],
      });
      setTrModalOpen(true);
    } else {
      setSessForm({
        sessionDate: new Date().toISOString().slice(0, 10),
        warehouseId: (warehouses as any[])[0]?.id
          ? String((warehouses as any[])[0].id)
          : "",
        commissionMembers: "",
        notes: "",
      });
      setSessModalOpen(true);
    }
  };

  const primaryCtaLabel =
    tab === "warehouses"
      ? "Gestiune nouă"
      : tab === "transfers"
        ? "Notă de Transfer"
        : "Sesiune Inventar";

  const handleSaveTransfer = (e: React.FormEvent) => {
    e.preventDefault();
    const fromId = parseInt(trForm.fromWarehouseId, 10);
    const toId = parseInt(trForm.toWarehouseId, 10);
    if (!Number.isFinite(fromId) || !Number.isFinite(toId)) {
      toast.error("Selectează gestiunea predătoare și cea primitoare.");
      return;
    }
    if (fromId === toId) {
      toast.error("Gestiunea predătoare și cea primitoare trebuie să fie diferite.");
      return;
    }
    const validLines = trForm.lines
      .map((ln) => ({
        productName: ln.productName.trim(),
        sku: ln.sku.trim() || null,
        unit: ln.unit.trim() || "buc",
        quantity: parseFloat(ln.quantity.replace(",", ".")) || 0,
        unitCost: parseFloat(ln.unitCost.replace(",", ".")) || 0,
      }))
      .filter((ln) => ln.productName && ln.quantity > 0);

    if (validLines.length === 0) {
      toast.error("Adaugă cel puțin un produs cu cantitate pozitivă.");
      return;
    }

    createTrMut.mutate({
      transferDate: trForm.transferDate,
      fromWarehouseId: fromId,
      toWarehouseId: toId,
      notes: trForm.notes.trim() || null,
      lines: validLines,
    });
  };

  const handleSaveCounting = async (andOpenFinalize = false) => {
    if (!activeSession) return;
    await updateSessLinesMut.mutateAsync({
      sessionId: Number(activeSession.id),
      lines: countingLines.map((ln) => ({
        id: ln.id,
        inventoryItemId: ln.inventoryItemId || null,
        productName: ln.productName.trim() || "Articol",
        unit: ln.unit.trim() || "buc",
        unitPrice: Number(ln.unitPrice) || 0,
        scripticQty: Number(ln.scripticQty) || 0,
        fapticQty: Math.max(0, parseFloat(String(ln.fapticQty).replace(",", ".")) || 0),
      })),
    });
    if (andOpenFinalize) {
      setFinalizeTarget(activeSession);
    }
  };

  return (
    <div className="p-3 sm:p-5 max-w-full space-y-4 min-w-0 overflow-x-hidden font-sans">
      {/* Header — Zero count <p> subtitle under <h1> */}
      <div className="flex items-center justify-between gap-3 flex-wrap px-0.5 min-w-0">
        <div className="min-w-0">
          <h1 className="text-[22px] sm:text-[26px] font-bold tracking-[-0.026em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
            Multi-Gestiune & Inventar
          </h1>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handlePrimaryCta}
            title={primaryCtaLabel}
            aria-label={primaryCtaLabel}
            className="apple-btn-prominent w-9 h-9 rounded-full text-white inline-flex items-center justify-center cursor-pointer touch-manipulation shrink-0"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Apple Segmented Tabs */}
      <div className="flex items-center min-w-0">
        <div className="apple-segmented max-w-full overflow-x-auto no-scrollbar">
          <button
            type="button"
            data-active={tab === "warehouses"}
            onClick={() => {
              setTab("warehouses");
              setStatusFilter("all");
            }}
            className="apple-segmented-item px-3.5 flex items-center gap-1.5 shrink-0"
          >
            <Warehouse className="w-3.5 h-3.5" />
            <span>Gestiuni & Depozite</span>
          </button>
          <button
            type="button"
            data-active={tab === "transfers"}
            onClick={() => {
              setTab("transfers");
              setStatusFilter("all");
            }}
            className="apple-segmented-item px-3.5 flex items-center gap-1.5 shrink-0"
          >
            <ArrowLeftRight className="w-3.5 h-3.5" />
            <span>Note de Transfer</span>
          </button>
          <button
            type="button"
            data-active={tab === "inventory"}
            onClick={() => {
              setTab("inventory");
              setStatusFilter("all");
            }}
            className="apple-segmented-item px-3.5 flex items-center gap-1.5 shrink-0"
          >
            <ClipboardCheck className="w-3.5 h-3.5" />
            <span>Inventar cu Diferențe</span>
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Gestiuni configurate
          </span>
          <span className="text-[18px] sm:text-[20px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
            {kpis.warehousesCount}
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Note de transfer
          </span>
          <span className="text-[18px] sm:text-[20px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
            {kpis.transfersCount}
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Sesiuni de inventar
          </span>
          <span className="text-[18px] sm:text-[20px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight">
            {kpis.sessionsCount}
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Valoare stoc curent NIR
          </span>
          <span className="text-[16px] sm:text-[20px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
            {formatNum(kpis.stockVal)} RON
          </span>
        </div>
      </div>

      {/* Filter Toolbar (Mobile 2-Row + Desktop Single-Row) */}
      <div className="apple-surface px-3 py-2.5 min-w-0">
        <div className="md:hidden space-y-2 min-w-0">
          <div className="relative w-full min-w-0">
            <Search className="w-4 h-4 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Caută gestiune, nr. transfer sau PV inventar..."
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

          <div className="grid grid-cols-1 gap-1.5 min-w-0">
            <Select value={statusFilter} onValueChange={setStatusFilter}>
              <SelectTrigger
                data-filtered={statusFilter !== "all"}
                className="apple-pill-control h-[34px] w-full min-w-0 px-3 text-[12px]"
              >
                <SelectValue placeholder="Filtru" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Toate înregistrările</SelectItem>
                {tab === "warehouses" && (
                  <>
                    <SelectItem value="cantitativ_valoric">Cantitativ-valoric</SelectItem>
                    <SelectItem value="global_valoric">Global-valoric</SelectItem>
                    <SelectItem value="punct_lucru">Punct de lucru</SelectItem>
                  </>
                )}
                {tab === "transfers" && (
                  <>
                    <SelectItem value="finalized">Finalizate</SelectItem>
                    <SelectItem value="draft">Ciorne</SelectItem>
                  </>
                )}
                {tab === "inventory" && (
                  <>
                    <SelectItem value="open">În lucru (deschise)</SelectItem>
                    <SelectItem value="finalized">Finalizate</SelectItem>
                  </>
                )}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="hidden md:flex items-center justify-between gap-2 min-w-0">
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger
              data-filtered={statusFilter !== "all"}
              className="apple-pill-control h-[34px] w-auto min-w-[180px] px-3 shrink-0"
            >
              <SelectValue placeholder="Toate înregistrările" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Toate înregistrările</SelectItem>
              {tab === "warehouses" && (
                <>
                  <SelectItem value="cantitativ_valoric">Cantitativ-valoric</SelectItem>
                  <SelectItem value="global_valoric">Global-valoric</SelectItem>
                  <SelectItem value="punct_lucru">Punct de lucru</SelectItem>
                </>
              )}
              {tab === "transfers" && (
                <>
                  <SelectItem value="finalized">Finalizate</SelectItem>
                  <SelectItem value="draft">Ciorne</SelectItem>
                </>
              )}
              {tab === "inventory" && (
                <>
                  <SelectItem value="open">În lucru (deschise)</SelectItem>
                  <SelectItem value="finalized">Finalizate</SelectItem>
                </>
              )}
            </SelectContent>
          </Select>

          <div className="relative flex-1 max-w-[300px] min-w-[180px]">
            <Search className="w-3.5 h-3.5 text-[#8e8e93] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Caută în lista curentă..."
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
        </div>
      </div>

      {/* ── TAB 1: WAREHOUSES ──────────────────────────────────────────────── */}
      {tab === "warehouses" && (
        <>
          {loadingWh ? (
            <div className="apple-surface py-14 flex items-center justify-center gap-2 text-[#6e6e73]">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span className="text-[13px]">Se încarcă gestiunile…</span>
            </div>
          ) : filteredWarehouses.length === 0 ? (
            <div className="apple-surface py-14 px-4 flex flex-col items-center justify-center text-center gap-2.5">
              <Warehouse className="w-7 h-7 text-[#8e8e93]" />
              <p className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Nicio gestiune definită
              </p>
              <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] max-w-sm">
                Adaugă depozite, magazine sau puncte de lucru pentru a emite note de transfer și procese-verbale de inventariere.
              </p>
            </div>
          ) : (
            <>
              <div className="md:hidden space-y-2.5 min-w-0">
                {filteredWarehouses.map((w: any) => (
                  <div key={w.id} className="apple-surface p-3.5 space-y-2 min-w-0">
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                            {w.name}
                          </span>
                          <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-black/[0.05] dark:bg-white/[0.1] font-sans tabular-nums">
                            {w.code}
                          </span>
                          {w.isDefault && (
                            <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/14 text-emerald-700 dark:text-emerald-400">
                              Principală
                            </span>
                          )}
                        </div>
                        <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                          {WAREHOUSE_TYPE_LABELS[w.warehouseType] || w.warehouseType}
                          {w.managerName ? ` · Gestionar: ${w.managerName}` : ""}
                        </p>
                        {w.address && (
                          <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] truncate">
                            {w.address}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => setDeleteWhTarget(w)}
                        title="Șterge gestiunea"
                        aria-label="Șterge gestiunea"
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-red-600 dark:text-red-400 shrink-0 cursor-pointer touch-manipulation"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="hidden md:block apple-surface overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left whitespace-nowrap font-sans tabular-nums">
                    <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                      <tr className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        <th className="px-4 py-3">Cod</th>
                        <th className="px-4 py-3">Denumire gestiune</th>
                        <th className="px-4 py-3">Tip gestiune</th>
                        <th className="px-4 py-3">Gestionar</th>
                        <th className="px-4 py-3">Adresă</th>
                        <th className="px-4 py-3 text-right">Acțiuni</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.04] dark:divide-white/[0.06] text-[13px]">
                      {filteredWarehouses.map((w: any) => (
                        <tr key={w.id} className="hover:bg-black/[0.015] dark:hover:bg-white/[0.025]">
                          <td className="px-4 py-3 font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {w.code}
                          </td>
                          <td className="px-4 py-3 font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            <div className="flex items-center gap-2">
                              <span>{w.name}</span>
                              {w.isDefault && (
                                <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/14 text-emerald-700 dark:text-emerald-400">
                                  Principală
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-3 text-[#6e6e73] dark:text-[#98989d]">
                            {WAREHOUSE_TYPE_LABELS[w.warehouseType] || w.warehouseType}
                          </td>
                          <td className="px-4 py-3 text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {w.managerName || "—"}
                          </td>
                          <td className="px-4 py-3 text-[#6e6e73] dark:text-[#98989d] max-w-[260px] truncate">
                            {w.address || "—"}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={() => setDeleteWhTarget(w)}
                              title="Șterge gestiunea"
                              aria-label="Șterge gestiunea"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-red-600 dark:text-red-400 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </>
      )}

      {/* ── TAB 2: STOCK TRANSFERS ─────────────────────────────────────────── */}
      {tab === "transfers" && (
        <>
          {loadingTr ? (
            <div className="apple-surface py-14 flex items-center justify-center gap-2 text-[#6e6e73]">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span className="text-[13px]">Se încarcă notele de transfer…</span>
            </div>
          ) : filteredTransfers.length === 0 ? (
            <div className="apple-surface py-14 px-4 flex flex-col items-center justify-center text-center gap-2.5">
              <ArrowLeftRight className="w-7 h-7 text-[#8e8e93]" />
              <p className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Nicio notă de transfer între gestiuni
              </p>
              <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] max-w-sm">
                Emite note de transfer valorice și cantitative între depozitele firmei cu PDF tipizat A4.
              </p>
            </div>
          ) : (
            <>
              <div className="md:hidden space-y-2.5 min-w-0 font-sans tabular-nums">
                {filteredTransfers.map((tr: any) => (
                  <div key={tr.id} className="apple-surface p-3.5 space-y-2 min-w-0">
                    <div className="flex items-start justify-between gap-2 min-w-0">
                      <div className="min-w-0">
                        <p className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {tr.transferNumber} · {formatDateRo(tr.transferDate)}
                        </p>
                        <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] truncate">
                          {tr.fromWarehouseName} → {tr.toWarehouseName}
                        </p>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-[14px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {formatNum(tr.totalValue)} RON
                        </p>
                        <p className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                          {(tr.lines || []).length} poziții
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center justify-end pt-1 border-t border-black/[0.05] dark:border-white/[0.07]">
                      <button
                        type="button"
                        onClick={() =>
                          openPdfUrl(
                            `/api/pdf/nota-transfer/${tr.id}`,
                            `Notă de Transfer ${tr.transferNumber}`,
                            `Nota_Transfer_${tr.transferNumber}.pdf`
                          )
                        }
                        title="Previzualizează PDF Notă de Transfer"
                        aria-label="Previzualizează PDF Notă de Transfer"
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                      >
                        <FileText className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="hidden md:block apple-surface overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left whitespace-nowrap font-sans tabular-nums">
                    <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                      <tr className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                        <th className="px-4 py-3">Nr. Document</th>
                        <th className="px-4 py-3">Data</th>
                        <th className="px-4 py-3">Gestiune Predătoare</th>
                        <th className="px-4 py-3">Gestiune Primitoare</th>
                        <th className="px-3 py-3 text-center">Poziții</th>
                        <th className="px-4 py-3 text-right">Valoare Totală</th>
                        <th className="px-4 py-3 text-right">Acțiuni</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.04] dark:divide-white/[0.06] text-[13px]">
                      {filteredTransfers.map((tr: any) => (
                        <tr key={tr.id} className="hover:bg-black/[0.015] dark:hover:bg-white/[0.025]">
                          <td className="px-4 py-3 font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {tr.transferNumber}
                          </td>
                          <td className="px-4 py-3 text-[#6e6e73] dark:text-[#98989d]">
                            {formatDateRo(tr.transferDate)}
                          </td>
                          <td className="px-4 py-3 font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {tr.fromWarehouseName}
                          </td>
                          <td className="px-4 py-3 font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {tr.toWarehouseName}
                          </td>
                          <td className="px-3 py-3 text-center text-[#6e6e73] dark:text-[#98989d]">
                            {(tr.lines || []).length}
                          </td>
                          <td className="px-4 py-3 text-right font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {formatNum(tr.totalValue)} RON
                          </td>
                          <td className="px-4 py-3 text-right">
                            <button
                              type="button"
                              onClick={() =>
                                openPdfUrl(
                                  `/api/pdf/nota-transfer/${tr.id}`,
                                  `Notă de Transfer ${tr.transferNumber}`,
                                  `Nota_Transfer_${tr.transferNumber}.pdf`
                                )
                              }
                              title="PDF Notă de Transfer"
                              aria-label="PDF Notă de Transfer"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                            >
                              <FileText className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </>
      )}

      {/* ── TAB 3: INVENTORY SESSIONS & LIVE DIFFERENCES WORKSPACE ─────────── */}
      {tab === "inventory" && (
        <div className="space-y-4 min-w-0">
          {loadingSess ? (
            <div className="apple-surface py-14 flex items-center justify-center gap-2 text-[#6e6e73]">
              <Loader2 className="w-5 h-5 animate-spin" />
              <span className="text-[13px]">Se încarcă sesiunile de inventariere…</span>
            </div>
          ) : filteredSessions.length === 0 ? (
            <div className="apple-surface py-14 px-4 flex flex-col items-center justify-center text-center gap-2.5">
              <ClipboardCheck className="w-7 h-7 text-[#8e8e93]" />
              <p className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                Nicio sesiune de inventariere deschisă
              </p>
              <p className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d] max-w-sm">
                Deschide un Proces-Verbal de Inventariere pentru a număra stocul faptic comparativ cu stocul scriptic și a calcula automat plusurile și minusurile.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-2.5 min-w-0 font-sans tabular-nums">
              {filteredSessions.map((s: any) => {
                const isSelected = Number(activeSessionId) === Number(s.id);
                const diff = Number(s.totalDiffValue) || 0;
                return (
                  <div
                    key={s.id}
                    className={`apple-surface p-3.5 transition-all min-w-0 ${
                      isSelected
                        ? "ring-2 ring-[#0071e3] dark:ring-[#0a84ff]"
                        : ""
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3 flex-wrap min-w-0">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[14.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {s.sessionNumber}
                          </span>
                          <span className="text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                            · {s.warehouseName} · {formatDateRo(s.sessionDate)}
                          </span>
                          <span
                            className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                              s.status === "finalized"
                                ? "bg-emerald-500/14 text-emerald-700 dark:text-emerald-400"
                                : "bg-amber-500/14 text-amber-700 dark:text-amber-400"
                            }`}
                          >
                            {s.status === "finalized" ? "Finalizat" : "În lucru"}
                          </span>
                        </div>
                        <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-1 flex flex-wrap gap-x-4 gap-y-0.5">
                          <span>Scriptic: {formatNum(s.totalScripticValue)} RON</span>
                          <span>Faptic: {formatNum(s.totalFapticValue)} RON</span>
                          <span
                            className={`font-semibold ${
                              diff > 0
                                ? "text-emerald-600 dark:text-emerald-400"
                                : diff < 0
                                  ? "text-red-600 dark:text-red-400"
                                  : ""
                            }`}
                          >
                            Diferență: {diff > 0 ? "+" : ""}
                            {formatNum(diff)} RON
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            isSelected
                              ? setActiveSessionId(null)
                              : openSessionCounting(s)
                          }
                          title="Deschide tabelul de numărare Stoc Faptic vs Scriptic"
                          aria-label="Deschide tabelul de numărare"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#0a84ff] cursor-pointer touch-manipulation"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={() =>
                            openPdfUrl(
                              `/api/pdf/proces-verbal-inventar/${s.id}`,
                              `Proces-Verbal Inventar ${s.sessionNumber}`,
                              `PV_Inventar_${s.sessionNumber}.pdf`
                            )
                          }
                          title="Previzualizează PDF Proces-Verbal Inventar"
                          aria-label="PDF Proces-Verbal Inventar"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                        >
                          <FileText className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          disabled={downloadingXlsxId === Number(s.id)}
                          onClick={() => handleDownloadSessionXlsx(s)}
                          title="Descarcă Excel Diferențe Inventar (.xlsx)"
                          aria-label="Excel Diferențe Inventar"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50 touch-manipulation"
                        >
                          {downloadingXlsxId === Number(s.id) ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <FileSpreadsheet className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Inline Live Stoc Faptic vs Stoc Scriptic Counting Table */}
                    {isSelected && activeSession && (
                      <div className="mt-4 pt-3.5 border-t border-black/[0.06] dark:border-white/[0.08] space-y-3 min-w-0">
                        <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
                          <div className="text-[12.5px] font-medium flex flex-wrap items-center gap-3">
                            <span className="text-emerald-600 dark:text-emerald-400 font-semibold">
                              Plusuri: +{formatNum(liveCountingSummary.plusVal)} RON
                            </span>
                            <span className="text-red-600 dark:text-red-400 font-semibold">
                              Minusuri: -{formatNum(liveCountingSummary.minusVal)} RON
                            </span>
                            <span className="font-bold text-[#1d1d1f] dark:text-white">
                              Sold net: {liveCountingSummary.netVal >= 0 ? "+" : ""}
                              {formatNum(liveCountingSummary.netVal)} RON
                            </span>
                          </div>

                          {activeSession.status !== "finalized" && (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setCountingLines((prev) => [
                                    ...prev,
                                    {
                                      productName: "",
                                      unit: "buc",
                                      unitPrice: 0,
                                      scripticQty: 0,
                                      fapticQty: "1",
                                    },
                                  ])
                                }
                                title="Adaugă linie produs constatat faptic"
                                aria-label="Adaugă linie la inventar"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer touch-manipulation"
                              >
                                <Plus className="w-4 h-4" />
                              </button>

                              <button
                                type="button"
                                disabled={updateSessLinesMut.isPending}
                                onClick={() => handleSaveCounting(false)}
                                title="Salvează numărătoarea"
                                aria-label="Salvează numărătoarea"
                                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-white cursor-pointer disabled:opacity-50 touch-manipulation"
                              >
                                {updateSessLinesMut.isPending ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                ) : (
                                  <Save className="w-3.5 h-3.5" />
                                )}
                              </button>

                              <button
                                type="button"
                                disabled={updateSessLinesMut.isPending}
                                onClick={() => handleSaveCounting(true)}
                                className="apple-btn-prominent rounded-full h-8 px-3.5 text-[12px] font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
                              >
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                <span>Finalizează PV</span>
                              </button>
                            </div>
                          )}
                        </div>

                        <div className="overflow-x-auto rounded-xl border border-black/[0.06] dark:border-white/[0.08]">
                          <table className="w-full text-left whitespace-nowrap text-[12.5px] font-sans tabular-nums">
                            <thead className="bg-[#fafafa] dark:bg-white/[0.03] border-b border-black/[0.05] dark:border-white/[0.07]">
                              <tr className="text-[#6e6e73] dark:text-[#98989d]">
                                <th className="px-3 py-2">Produs / Articol</th>
                                <th className="px-2 py-2">U.M.</th>
                                <th className="px-3 py-2 text-right">Preț unit.</th>
                                <th className="px-3 py-2 text-right">Stoc Scriptic</th>
                                <th className="px-3 py-2 text-right">Stoc Faptic</th>
                                <th className="px-3 py-2 text-right">Plus / Minus Cant.</th>
                                <th className="px-3 py-2 text-right">Diferență Valorică</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-black/[0.04] dark:divide-white/[0.06]">
                              {liveCountingSummary.rows.length === 0 ? (
                                <tr>
                                  <td
                                    colSpan={7}
                                    className="px-4 py-6 text-center text-[#6e6e73] dark:text-[#98989d]"
                                  >
                                    Niciun articol în sesiune. Apasă + pentru a adăuga articole inventariate.
                                  </td>
                                </tr>
                              ) : (
                                liveCountingSummary.rows.map((row, idx) => {
                                  const isEditable = activeSession.status !== "finalized";
                                  return (
                                    <tr key={row.id || `new-${idx}`}>
                                      <td className="px-3 py-2 min-w-[180px]">
                                        {isEditable && !row.id ? (
                                          <input
                                            type="text"
                                            value={row.productName}
                                            onChange={(e) =>
                                              setCountingLines((prev) =>
                                                prev.map((l, i) =>
                                                  i === idx
                                                    ? { ...l, productName: e.target.value }
                                                    : l
                                                )
                                              )
                                            }
                                            placeholder="Denumire produs..."
                                            className="apple-input h-8 px-2.5 rounded-lg w-full text-[16px] md:text-[12.5px] touch-manipulation"
                                          />
                                        ) : (
                                          <span className="font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                                            {row.productName}
                                          </span>
                                        )}
                                      </td>
                                      <td className="px-2 py-2 text-[#6e6e73] dark:text-[#98989d]">
                                        {row.unit}
                                      </td>
                                      <td className="px-3 py-2 text-right">
                                        {isEditable && !row.id ? (
                                          <input
                                            type="number"
                                            step="0.01"
                                            min="0"
                                            value={row.unitPrice}
                                            onChange={(e) =>
                                              setCountingLines((prev) =>
                                                prev.map((l, i) =>
                                                  i === idx
                                                    ? {
                                                        ...l,
                                                        unitPrice:
                                                          parseFloat(e.target.value) || 0,
                                                      }
                                                    : l
                                                )
                                              )
                                            }
                                            className="apple-input h-8 w-24 px-2 rounded-lg text-right text-[16px] md:text-[12.5px] touch-manipulation"
                                          />
                                        ) : (
                                          formatNum(row.unitPrice)
                                        )}
                                      </td>
                                      <td className="px-3 py-2 text-right font-medium">
                                        {formatNum(row.scripticQty)}
                                      </td>
                                      <td className="px-3 py-2 text-right">
                                        {isEditable ? (
                                          <input
                                            type="number"
                                            step="0.01"
                                            min="0"
                                            value={row.fapticQty}
                                            onChange={(e) =>
                                              setCountingLines((prev) =>
                                                prev.map((l, i) =>
                                                  i === idx
                                                    ? { ...l, fapticQty: e.target.value }
                                                    : l
                                                )
                                              )
                                            }
                                            className="apple-input h-8 w-24 px-2 rounded-lg text-right font-semibold text-[16px] md:text-[12.5px] touch-manipulation"
                                          />
                                        ) : (
                                          <span className="font-semibold">
                                            {formatNum(row.parsedFaptic)}
                                          </span>
                                        )}
                                      </td>
                                      <td
                                        className={`px-3 py-2 text-right font-semibold ${
                                          row.diffQty > 0
                                            ? "text-emerald-600 dark:text-emerald-400"
                                            : row.diffQty < 0
                                              ? "text-red-600 dark:text-red-400"
                                              : "text-[#6e6e73]"
                                        }`}
                                      >
                                        {row.diffQty > 0 ? "+" : ""}
                                        {formatNum(row.diffQty)}
                                      </td>
                                      <td
                                        className={`px-3 py-2 text-right font-bold ${
                                          row.diffValue > 0
                                            ? "text-emerald-600 dark:text-emerald-400"
                                            : row.diffValue < 0
                                              ? "text-red-600 dark:text-red-400"
                                              : "text-[#6e6e73]"
                                        }`}
                                      >
                                        {row.diffValue > 0 ? "+" : ""}
                                        {formatNum(row.diffValue)} RON
                                      </td>
                                    </tr>
                                  );
                                })
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Create Warehouse Modal */}
      <Dialog open={whModalOpen} onOpenChange={setWhModalOpen}>
        <DialogContent className="max-w-md font-sans">
          <DialogHeader>
            <DialogTitle className="text-[18px] font-bold">
              Gestiune / Depozit nou
            </DialogTitle>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!whForm.name.trim() || !whForm.code.trim()) {
                toast.error("Completează denumirea și codul gestiunii.");
                return;
              }
              createWhMut.mutate(whForm);
            }}
            className="space-y-3.5"
          >
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2 space-y-1">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Denumire gestiune *
                </label>
                <input
                  type="text"
                  required
                  value={whForm.name}
                  onChange={(e) =>
                    setWhForm((p) => ({ ...p, name: e.target.value }))
                  }
                  placeholder="Ex: Depozit Central Ilfov"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Cod *
                </label>
                <input
                  type="text"
                  required
                  value={whForm.code}
                  onChange={(e) =>
                    setWhForm((p) => ({
                      ...p,
                      code: e.target.value.toUpperCase(),
                    }))
                  }
                  placeholder="DEP-01"
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                Metodă evidență gestiune
              </label>
              <select
                value={whForm.warehouseType}
                onChange={(e) =>
                  setWhForm((p) => ({
                    ...p,
                    warehouseType: e.target.value as any,
                  }))
                }
                className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
              >
                <option value="cantitativ_valoric">Cantitativ-valoric</option>
                <option value="global_valoric">Global-valoric (amănunt)</option>
                <option value="punct_lucru">Punct de lucru / Șantier</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                Gestionar responsabil
              </label>
              <input
                type="text"
                value={whForm.managerName}
                onChange={(e) =>
                  setWhForm((p) => ({ ...p, managerName: e.target.value }))
                }
                placeholder="Nume gestionar"
                className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                Adresă depozit / punct de lucru
              </label>
              <input
                type="text"
                value={whForm.address}
                onChange={(e) =>
                  setWhForm((p) => ({ ...p, address: e.target.value }))
                }
                placeholder="Stradă, localitate, județ"
                className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
              />
            </div>

            <div className="flex items-center justify-between p-2.5 rounded-xl bg-black/[0.03] dark:bg-white/[0.05]">
              <span className="text-[13px] font-medium">
                Gestiune implicită a firmei
              </span>
              <Switch
                checked={whForm.isDefault}
                onCheckedChange={(checked) =>
                  setWhForm((p) => ({ ...p, isDefault: checked }))
                }
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setWhModalOpen(false)}
                className="apple-btn-glass rounded-full h-9 px-4 text-[13px] font-medium cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="submit"
                disabled={createWhMut.isPending}
                className="apple-btn-prominent rounded-full h-9 px-5 text-[13px] font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 touch-manipulation"
              >
                {createWhMut.isPending && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>Salvează gestiunea</span>
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Create Stock Transfer Modal */}
      <Dialog open={trModalOpen} onOpenChange={setTrModalOpen}>
        <DialogContent className="sm:max-w-[760px] max-h-[90dvh] overflow-y-auto overscroll-contain font-sans">
          <DialogHeader>
            <DialogTitle className="text-[18px] font-bold">
              Notă de Transfer între Gestiuni
            </DialogTitle>
          </DialogHeader>

          <form onSubmit={handleSaveTransfer} className="space-y-4 min-w-0">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Gestiune predătoare *
                </label>
                <select
                  required
                  value={trForm.fromWarehouseId}
                  onChange={(e) =>
                    setTrForm((p) => ({ ...p, fromWarehouseId: e.target.value }))
                  }
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                >
                  <option value="">Alege sursa…</option>
                  {(warehouses as any[]).map((w: any) => (
                    <option key={w.id} value={w.id}>
                      {w.name} ({w.code})
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Gestiune primitoare *
                </label>
                <select
                  required
                  value={trForm.toWarehouseId}
                  onChange={(e) =>
                    setTrForm((p) => ({ ...p, toWarehouseId: e.target.value }))
                  }
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                >
                  <option value="">Alege destinația…</option>
                  {(warehouses as any[]).map((w: any) => (
                    <option key={w.id} value={w.id}>
                      {w.name} ({w.code})
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Data transferului *
                </label>
                <input
                  type="date"
                  required
                  value={trForm.transferDate}
                  onChange={(e) =>
                    setTrForm((p) => ({ ...p, transferDate: e.target.value }))
                  }
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                />
              </div>
            </div>

            {(liveStock as any[]).length > 0 && (
              <div className="space-y-1">
                <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Adaugă rapid un articol din stocul NIR existent
                </label>
                <select
                  defaultValue=""
                  onChange={(e) => {
                    const idx = parseInt(e.target.value, 10);
                    e.target.value = "";
                    const item = (liveStock as any[])[idx];
                    if (!item) return;
                    setTrForm((p) => ({
                      ...p,
                      lines: [
                        ...p.lines.filter((l) => l.productName.trim() !== ""),
                        {
                          productName: String(item.description || ""),
                          sku: String(item.nirNumber || ""),
                          unit: String(item.unit || "buc"),
                          quantity: String(item.availableQty || 1),
                          unitCost: String(item.unitPrice || 0),
                        },
                      ],
                    }));
                  }}
                  className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
                >
                  <option value="">Alege produs din stoc pentru adăugare în notă…</option>
                  {(liveStock as any[]).slice(0, 80).map((it: any, idx: number) => (
                    <option key={`${it.lineId}-${idx}`} value={idx}>
                      {it.description} (Disp: {it.availableQty} {it.unit} · {it.unitPrice} RON)
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[13px] font-semibold">
                  Articole transferate
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setTrForm((p) => ({
                      ...p,
                      lines: [
                        ...p.lines,
                        {
                          productName: "",
                          sku: "",
                          unit: "buc",
                          quantity: "1",
                          unitCost: "0",
                        },
                      ],
                    }))
                  }
                  title="Adaugă linie produs"
                  aria-label="Adaugă linie produs"
                  className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer touch-manipulation"
                >
                  <Plus className="w-4 h-4" />
                </button>
              </div>

              {trForm.lines.map((ln, idx) => (
                <div
                  key={idx}
                  className="p-2.5 rounded-2xl bg-black/[0.025] dark:bg-white/[0.04] grid grid-cols-2 sm:grid-cols-12 gap-2 items-end font-sans tabular-nums"
                >
                  <div className="col-span-2 sm:col-span-5 space-y-0.5">
                    <label className="text-[11px] text-[#6e6e73]">Produs *</label>
                    <input
                      type="text"
                      required
                      value={ln.productName}
                      onChange={(e) =>
                        setTrForm((p) => ({
                          ...p,
                          lines: p.lines.map((l, i) =>
                            i === idx ? { ...l, productName: e.target.value } : l
                          ),
                        }))
                      }
                      placeholder="Denumire articol"
                      className="apple-input w-full h-9 px-2.5 rounded-xl text-[16px] md:text-[12.5px] touch-manipulation"
                    />
                  </div>
                  <div className="col-span-1 sm:col-span-2 space-y-0.5">
                    <label className="text-[11px] text-[#6e6e73]">U.M.</label>
                    <input
                      type="text"
                      value={ln.unit}
                      onChange={(e) =>
                        setTrForm((p) => ({
                          ...p,
                          lines: p.lines.map((l, i) =>
                            i === idx ? { ...l, unit: e.target.value } : l
                          ),
                        }))
                      }
                      className="apple-input w-full h-9 px-2 rounded-xl text-[16px] md:text-[12.5px] touch-manipulation"
                    />
                  </div>
                  <div className="col-span-1 sm:col-span-2 space-y-0.5">
                    <label className="text-[11px] text-[#6e6e73]">Cantitate *</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      required
                      value={ln.quantity}
                      onChange={(e) =>
                        setTrForm((p) => ({
                          ...p,
                          lines: p.lines.map((l, i) =>
                            i === idx ? { ...l, quantity: e.target.value } : l
                          ),
                        }))
                      }
                      className="apple-input w-full h-9 px-2 rounded-xl text-[16px] md:text-[12.5px] touch-manipulation"
                    />
                  </div>
                  <div className="col-span-2 sm:col-span-3 flex items-end gap-1.5">
                    <div className="flex-1 space-y-0.5">
                      <label className="text-[11px] text-[#6e6e73]">
                        Cost unitar (RON)
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        required
                        value={ln.unitCost}
                        onChange={(e) =>
                          setTrForm((p) => ({
                            ...p,
                            lines: p.lines.map((l, i) =>
                              i === idx ? { ...l, unitCost: e.target.value } : l
                            ),
                          }))
                        }
                        className="apple-input w-full h-9 px-2 rounded-xl text-[16px] md:text-[12.5px] touch-manipulation"
                      />
                    </div>
                    {trForm.lines.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          setTrForm((p) => ({
                            ...p,
                            lines: p.lines.filter((_, i) => i !== idx),
                          }))
                        }
                        title="Elimină linia"
                        aria-label="Elimină linia"
                        className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-red-600 shrink-0 mb-0.5 cursor-pointer touch-manipulation"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setTrModalOpen(false)}
                className="apple-btn-glass rounded-full h-9 px-4 text-[13px] font-medium cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="submit"
                disabled={createTrMut.isPending}
                className="apple-btn-prominent rounded-full h-9 px-5 text-[13px] font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 touch-manipulation"
              >
                {createTrMut.isPending && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>Emite Nota de Transfer</span>
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Create Inventory Session Modal */}
      <Dialog open={sessModalOpen} onOpenChange={setSessModalOpen}>
        <DialogContent className="max-w-md font-sans">
          <DialogHeader>
            <DialogTitle className="text-[18px] font-bold">
              Deschide Sesiune de Inventar
            </DialogTitle>
          </DialogHeader>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const whId = sessForm.warehouseId
                ? parseInt(sessForm.warehouseId, 10)
                : null;
              const selectedWh = (warehouses as any[]).find(
                (w) => Number(w.id) === whId
              );
              createSessMut.mutate({
                sessionDate: sessForm.sessionDate,
                warehouseId: whId || null,
                warehouseName: selectedWh?.name || "Gestiune Principală",
                commissionMembers: sessForm.commissionMembers.trim() || null,
                notes: sessForm.notes.trim() || null,
              });
            }}
            className="space-y-3.5"
          >
            <div className="space-y-1">
              <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                Gestiune inventariată
              </label>
              <select
                value={sessForm.warehouseId}
                onChange={(e) =>
                  setSessForm((p) => ({ ...p, warehouseId: e.target.value }))
                }
                className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
              >
                <option value="">Gestiune Principală (toate articolele active)</option>
                {(warehouses as any[]).map((w: any) => (
                  <option key={w.id} value={w.id}>
                    {w.name} ({w.code})
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                Data inventarierii *
              </label>
              <input
                type="date"
                required
                value={sessForm.sessionDate}
                onChange={(e) =>
                  setSessForm((p) => ({ ...p, sessionDate: e.target.value }))
                }
                className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                Membrii comisiei de inventariere
              </label>
              <input
                type="text"
                value={sessForm.commissionMembers}
                onChange={(e) =>
                  setSessForm((p) => ({
                    ...p,
                    commissionMembers: e.target.value,
                  }))
                }
                placeholder="Ex: Ionescu Maria, Popa Vlad"
                className="apple-input w-full h-10 px-3 rounded-xl text-[16px] md:text-[13px] touch-manipulation"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setSessModalOpen(false)}
                className="apple-btn-glass rounded-full h-9 px-4 text-[13px] font-medium cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="submit"
                disabled={createSessMut.isPending}
                className="apple-btn-prominent rounded-full h-9 px-5 text-[13px] font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 touch-manipulation"
              >
                {createSessMut.isPending && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>Preia stocul scriptic & deschide</span>
              </button>
            </div>
          </form>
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

      {/* Delete Warehouse Confirmation Dialog */}
      <AlertDialog
        open={Boolean(deleteWhTarget)}
        onOpenChange={(open) => !open && setDeleteWhTarget(null)}
      >
        <AlertDialogContent className="font-sans">
          <AlertDialogHeader>
            <AlertDialogTitle>Ștergi această gestiune?</AlertDialogTitle>
            <AlertDialogDescription>
              Gestiunea{" "}
              <strong className="text-[#1d1d1f] dark:text-white">
                {deleteWhTarget?.name} ({deleteWhTarget?.code})
              </strong>{" "}
              va fi eliminată din nomenclator.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full">Anulează</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                deleteWhTarget &&
                deleteWhMut.mutate({ id: Number(deleteWhTarget.id) })
              }
              className="rounded-full bg-red-600 hover:bg-red-700 text-white"
            >
              Șterge gestiunea
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Finalize Inventory Session Confirmation Dialog */}
      <AlertDialog
        open={Boolean(finalizeTarget)}
        onOpenChange={(open) => !open && setFinalizeTarget(null)}
      >
        <AlertDialogContent className="font-sans">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Finalizezi Procesul-Verbal {finalizeTarget?.sessionNumber}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              La finalizare, cantitățile din nomenclatorul de inventar al firmei vor fi
              actualizate la <strong>Stocul Faptic</strong> numărat, iar sesiunea va fi
              închisă oficial pentru arhivare.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full">Anulează</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                finalizeTarget &&
                finalizeSessMut.mutate({ id: Number(finalizeTarget.id) })
              }
              className="rounded-full bg-emerald-600 hover:bg-emerald-700 text-white"
            >
              Confirmă & Finalizează
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
