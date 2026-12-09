import { useEffect, useMemo, useState } from "react";
import { useLocation } from "wouter";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileOutput,
  FileSignature,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { useTableSort } from "@/hooks/useTableSort";
import {
  adaptRecurringDescriptionPeriod,
  type RecurringBillingFrequency,
} from "@shared/clientRecurringProducts";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogDescription,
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
import { GenerateAddendumModal } from "@/components/GenerateAddendumModal";
import { ClientPortalShareModal } from "@/components/ClientPortalShareModal";

type TariffPeriodStyle = "dash_period" | "dash_abonament_period" | "none";

interface TariffItem {
  id: number;
  tenantId: number;
  clientId: number | null;
  clientName: string;
  clientCUI: string | null;
  serviceName: string;
  contractRef: string | null;
  quantity: number;
  unit: string;
  unitPrice: number;
  tariffCurrency: "EUR" | "RON" | "USD" | "GBP";
  billingCurrency: "RON" | "EUR" | "USD" | "GBP";
  vatRate: number;
  frequency: RecurringBillingFrequency;
  billingDay: number;
  autoAppendPeriod: boolean;
  periodStyle: TariffPeriodStyle;
  periodLanguage: "ro" | "en";
  isActive: boolean;
  sourceInvoiceNumber: string | null;
  notes: string | null;
  previewDescription: string;
}

interface TariffFormState {
  id: number | null;
  clientId: number | null;
  clientName: string;
  clientCUI: string;
  serviceName: string;
  contractRef: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  tariffCurrency: "EUR" | "RON" | "USD" | "GBP";
  billingCurrency: "RON" | "EUR" | "USD" | "GBP";
  vatRate: string;
  frequency: RecurringBillingFrequency;
  billingDay: number;
  autoAppendPeriod: boolean;
  periodStyle: TariffPeriodStyle;
  periodLanguage: "ro" | "en";
  isActive: boolean;
  notes: string;
}

const FREQUENCY_LABELS: Record<RecurringBillingFrequency, string> = {
  daily: "Zilnic",
  weekly: "Săptămânal",
  biweekly: "La 2 săptămâni",
  monthly: "Lunar",
  bimonthly: "La 2 luni",
  quarterly: "Trimestrial",
  semiannual: "Semestrial",
  yearly: "Anual",
};

const FREQUENCY_PILLS: Array<{
  value: RecurringBillingFrequency;
  label: string;
}> = [
  { value: "weekly", label: "Săptămânal" },
  { value: "biweekly", label: "La 2 săpt." },
  { value: "monthly", label: "Lunar" },
  { value: "quarterly", label: "Trimestrial" },
  { value: "semiannual", label: "Semestrial" },
  { value: "yearly", label: "Anual" },
  { value: "daily", label: "Zilnic" },
];

const WEEKDAY_LABELS: Record<number, string> = {
  1: "Luni",
  2: "Marți",
  3: "Miercuri",
  4: "Joi",
  5: "Vineri",
  6: "Sâmbătă",
  7: "Duminică",
};

function formatMoneyRo(amount: number, currency = "RON"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function monthlyMultiplier(freq: RecurringBillingFrequency): number {
  switch (freq) {
    case "daily":
      return 365 / 12;
    case "weekly":
      return 52 / 12;
    case "biweekly":
      return 26 / 12;
    case "bimonthly":
      return 1 / 2;
    case "quarterly":
      return 1 / 3;
    case "semiannual":
      return 1 / 6;
    case "yearly":
      return 1 / 12;
    default:
      return 1;
  }
}

function formatScheduleDay(item: {
  frequency: RecurringBillingFrequency;
  billingDay: number;
}): string {
  if (item.frequency === "daily") return "În fiecare zi";
  if (item.frequency === "weekly" || item.frequency === "biweekly") {
    return WEEKDAY_LABELS[item.billingDay] || "Luni";
  }
  return `Ziua ${item.billingDay}`;
}

function buildLocalPreviewDescription(form: TariffFormState): string {
  const today = new Date().toISOString().split("T")[0];
  let base = form.serviceName.trim();
  if (!base) return "—";
  const seedMonth =
    form.periodLanguage === "en" ? "December 2026" : "Decembrie 2026";

  if (/\{(?:PERIOAD[AĂ]|LUN[AĂ]|MONTH|PERIOD)\}/i.test(base)) {
    const token = adaptRecurringDescriptionPeriod(
      `__T__ - ${seedMonth}`,
      today,
      form.frequency
    ).updatedDescription.replace(/^__T__\s*-\s*/, "");
    base = adaptRecurringDescriptionPeriod(base, today, form.frequency)
      .updatedDescription;
    base = base.replace(/\{(?:PERIOAD[AĂ]|LUN[AĂ]|MONTH|PERIOD)\}/gi, token);
  } else if (form.autoAppendPeriod && form.periodStyle !== "none") {
    const hasMonthAlready =
      /\b(ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie|january|february|march|april|may|june|july|august|september|octom?ber|november|december)\b/i.test(
        base
      );
    if (hasMonthAlready) {
      base = adaptRecurringDescriptionPeriod(base, today, form.frequency)
        .updatedDescription;
    } else {
      const conn =
        form.periodStyle === "dash_abonament_period" &&
        !/\babonament\b/i.test(base)
          ? " - abonament "
          : " - ";
      base = adaptRecurringDescriptionPeriod(
        `${base}${conn}${seedMonth}`,
        today,
        form.frequency
      ).updatedDescription;
    }
  } else {
    base = adaptRecurringDescriptionPeriod(base, today, form.frequency)
      .updatedDescription;
  }

  const cRef = form.contractRef.trim();
  if (cRef && !base.toLowerCase().includes(cRef.toLowerCase())) {
    base = `${base} - ${cRef}`;
  }
  return base;
}

function makeDefaultForm(): TariffFormState {
  return {
    id: null,
    clientId: null,
    clientName: "",
    clientCUI: "",
    serviceName: "",
    contractRef: "",
    quantity: "1",
    unit: "buc",
    unitPrice: "",
    tariffCurrency: "EUR",
    billingCurrency: "RON",
    vatRate: "21",
    frequency: "monthly",
    billingDay: 7,
    autoAppendPeriod: true,
    periodStyle: "dash_period",
    periodLanguage: "ro",
    isActive: true,
    notes: "",
  };
}

export default function TarifeAbonamentePage() {
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const tariffsApi = (trpc as any).subscriptionTariffs;

  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [clientFilter, setClientFilter] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [rowsPerPage, setRowsPerPage] = useState(15);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);

  const [editorOpen, setEditorOpen] = useState(false);
  const [form, setForm] = useState<TariffFormState>(() => makeDefaultForm());
  const [deleteTarget, setDeleteTarget] = useState<TariffItem | null>(null);
  const [editingOriginalSnapshot, setEditingOriginalSnapshot] = useState<{
    id: number;
    quantity: number;
    unitPrice: number;
    serviceName: string;
  } | null>(null);
  const [addendumModalState, setAddendumModalState] = useState<{
    open: boolean;
    tariff: TariffItem | null;
    previousSnapshot: {
      quantity: number;
      unitPrice: number;
      serviceName: string;
    } | null;
  }>({ open: false, tariff: null, previousSnapshot: null });
  const [addendumPromptBanner, setAddendumPromptBanner] = useState<{
    tariff: TariffItem;
    previousSnapshot: {
      quantity: number;
      unitPrice: number;
      serviceName: string;
    };
  } | null>(null);
  const [portalShareClient, setPortalShareClient] = useState<{
    id?: number | null;
    name: string;
    cui?: string | null;
  } | null>(null);

  const tariffsQuery = tariffsApi.list.useQuery();
  const clientsQuery = trpc.clients.list.useQuery();
  const bnrQuery = trpc.system.getBnrRates.useQuery(undefined, {
    staleTime: 5 * 60 * 1000,
  });

  const tariffsList: TariffItem[] = tariffsQuery.data || [];
  const clientsList: any[] = (clientsQuery.data as any[]) || [];

  const eurRate = Number(bnrQuery.data?.rates?.EUR) || 5.3494;
  const usdRate = Number(bnrQuery.data?.rates?.USD) || 4.9235;
  const gbpRate = Number(bnrQuery.data?.rates?.GBP) || 6.4126;

  const rateToRon = (cur: string): number => {
    if (cur === "EUR") return eurRate;
    if (cur === "USD") return usdRate;
    if (cur === "GBP") return gbpRate;
    return 1;
  };

  const computeBilledNet = (item: {
    quantity: number;
    unitPrice: number;
    tariffCurrency: string;
    billingCurrency: string;
  }) => {
    const qty = Number(item.quantity) || 1;
    const baseUnit = Number(item.unitPrice) || 0;
    let billedUnit = baseUnit;
    if (item.tariffCurrency !== item.billingCurrency) {
      if (item.billingCurrency === "RON") {
        billedUnit =
          Math.round(baseUnit * rateToRon(item.tariffCurrency) * 100) / 100;
      } else if (item.tariffCurrency === "RON") {
        const r = rateToRon(item.billingCurrency);
        billedUnit = r > 0 ? Math.round((baseUnit / r) * 100) / 100 : baseUnit;
      } else {
        const inRon = baseUnit * rateToRon(item.tariffCurrency);
        const targetR = rateToRon(item.billingCurrency);
        billedUnit =
          targetR > 0 ? Math.round((inRon / targetR) * 100) / 100 : baseUnit;
      }
    }
    const net = Math.round(qty * billedUnit * 100) / 100;
    return { billedUnit, net };
  };

  const invalidateAllTariffConsumers = async () => {
    await Promise.all([
      tariffsQuery.refetch(),
      utils.emittedInvoice.clientProducts.invalidate().catch(() => {}),
      utils.products.list.invalidate().catch(() => {}),
      (utils as any).billingAutomation?.listRecurring
        ?.invalidate?.()
        .catch(() => {}),
    ]);
  };

  const createMut = tariffsApi.create.useMutation({
    onSuccess: async () => {
      toast.success("Tariful de abonament a fost salvat.");
      setEditorOpen(false);
      await invalidateAllTariffConsumers();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la salvarea tarifului."),
  });

  const updateMut = tariffsApi.update.useMutation({
    onSuccess: async () => {
      toast.success("Tariful de abonament a fost actualizat.");
      setEditorOpen(false);
      await invalidateAllTariffConsumers();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la actualizarea tarifului."),
  });

  const toggleMut = tariffsApi.toggleActive.useMutation({
    onSuccess: async (res: { isActive: boolean }) => {
      toast.success(
        res.isActive
          ? "Tariful a fost reactivat."
          : "Tariful a fost pus pe pauză."
      );
      await invalidateAllTariffConsumers();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la schimbarea stării."),
  });

  const deleteMut = tariffsApi.delete.useMutation({
    onSuccess: async () => {
      toast.success("Tariful de abonament a fost șters.");
      setDeleteTarget(null);
      await invalidateAllTariffConsumers();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la ștergerea tarifului."),
  });

  const syncFromInvoicesMut = tariffsApi.syncFromInvoices.useMutation({
    onSuccess: async (res: { insertedCount: number }) => {
      if (res.insertedCount > 0) {
        toast.success(
          `Au fost importate ${res.insertedCount} tarife noi din facturile emise.`
        );
      } else {
        toast.info(
          "Toate tarifele active din facturile emise sunt deja în tabel."
        );
      }
      await invalidateAllTariffConsumers();
    },
    onError: (err: any) =>
      toast.error(err?.message || "Eroare la sincronizarea din facturi."),
  });

  const syncToRecurringMut =
    tariffsApi.syncClientToRecurringTemplate.useMutation({
      onSuccess: async (res: { updated: boolean }) => {
        toast.success(
          res.updated
            ? "Abonamentul recurent al clientului a fost sincronizat."
            : "Abonamentul recurent automat a fost creat."
        );
        await invalidateAllTariffConsumers();
      },
      onError: (err: any) =>
        toast.error(
          err?.message || "Eroare la sincronizarea abonamentului recurent."
        ),
    });

  const handleBulkDelete = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    try {
      for (const id of ids) {
        await deleteMut.mutateAsync({ id });
      }
      setSelectedIds(new Set());
      setBulkDeleteOpen(false);
    } catch {
      // individual toast already shown
    }
  };

  // Distinct service templates for quick 1-click reuse in modal
  const distinctServicePresets = useMemo(() => {
    const map = new Map<
      string,
      {
        serviceName: string;
        unit: string;
        unitPrice: number;
        tariffCurrency: "EUR" | "RON" | "USD" | "GBP";
        billingCurrency: "RON" | "EUR" | "USD" | "GBP";
        vatRate: number;
        periodStyle: TariffPeriodStyle;
        periodLanguage: "ro" | "en";
      }
    >();
    for (const t of tariffsList) {
      const k = t.serviceName.trim().toLowerCase();
      if (!k || map.has(k)) continue;
      map.set(k, {
        serviceName: t.serviceName,
        unit: t.unit,
        unitPrice: t.unitPrice,
        tariffCurrency: t.tariffCurrency,
        billingCurrency: t.billingCurrency,
        vatRate: t.vatRate,
        periodStyle: t.periodStyle,
        periodLanguage: t.periodLanguage,
      });
    }
    return Array.from(map.values());
  }, [tariffsList]);

  const tariffClientOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of tariffsList) {
      const key = t.clientCUI || t.clientName;
      if (key && !map.has(key)) {
        map.set(key, t.clientName);
      }
    }
    return Array.from(map.entries());
  }, [tariffsList]);

  const kpiStats = useMemo(() => {
    const active = tariffsList.filter((t) => t.isActive);
    const clientKeys = new Set<string>();
    let monthlyRonNet = 0;
    let monthlyEurEquiv = 0;
    let ronBnrCount = 0;
    let directForeignCount = 0;

    for (const t of active) {
      clientKeys.add((t.clientCUI || t.clientName || "").trim().toUpperCase());
      const mult = monthlyMultiplier(t.frequency);
      const lineBase = (Number(t.quantity) || 1) * (Number(t.unitPrice) || 0);
      const lineRon = lineBase * rateToRon(t.tariffCurrency) * mult;
      monthlyRonNet += lineRon;
      monthlyEurEquiv += eurRate > 0 ? lineRon / eurRate : 0;

      if (t.billingCurrency === "RON" && t.tariffCurrency !== "RON") {
        ronBnrCount += 1;
      } else if (t.billingCurrency !== "RON") {
        directForeignCount += 1;
      }
    }

    return {
      activeClients: clientKeys.size,
      activeTariffs: active.length,
      monthlyEurEquiv: Math.round(monthlyEurEquiv * 100) / 100,
      monthlyRonNet: Math.round(monthlyRonNet * 100) / 100,
      ronBnrCount,
      directForeignCount,
    };
  }, [tariffsList, eurRate, usdRate, gbpRate]);

  // Enrich rows with computed sortable fields for useTableSort
  const enrichedRows = useMemo(() => {
    return tariffsList.map((t) => {
      const lineBase =
        Math.round((Number(t.quantity) || 1) * (Number(t.unitPrice) || 0) * 100) /
        100;
      const { billedUnit, net } = computeBilledNet(t);
      const ronEquivalent =
        t.billingCurrency === "RON"
          ? net
          : Math.round(net * rateToRon(t.billingCurrency) * 100) / 100;
      return {
        ...t,
        lineBase,
        billedUnit,
        billedNet: net,
        ronEquivalent,
      };
    });
  }, [tariffsList, eurRate, usdRate, gbpRate]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enrichedRows.filter((t) => {
      if (statusFilter === "active" && !t.isActive) return false;
      if (statusFilter === "paused" && t.isActive) return false;
      if (
        statusFilter === "ron_bnr" &&
        !(t.billingCurrency === "RON" && t.tariffCurrency !== "RON")
      ) {
        return false;
      }
      if (statusFilter === "direct_eur" && t.billingCurrency === "RON") {
        return false;
      }
      if (clientFilter !== "all") {
        const cKey = t.clientCUI || t.clientName;
        if (cKey !== clientFilter) return false;
      }
      if (!q) return true;
      return (
        t.clientName.toLowerCase().includes(q) ||
        String(t.clientCUI || "").toLowerCase().includes(q) ||
        t.serviceName.toLowerCase().includes(q) ||
        String(t.contractRef || "").toLowerCase().includes(q)
      );
    });
  }, [enrichedRows, statusFilter, clientFilter, search]);

  useEffect(() => {
    setPage(1);
  }, [statusFilter, clientFilter, search, rowsPerPage]);

  const { sortedData, handleSort, getSortIcon } = useTableSort(
    filteredRows,
    "tarife_abonamente"
  );

  const totalPages = Math.max(1, Math.ceil(sortedData.length / rowsPerPage));
  const safePage = Math.min(page, totalPages);
  const paginatedRows = useMemo(() => {
    const start = (safePage - 1) * rowsPerPage;
    return sortedData.slice(start, start + rowsPerPage);
  }, [sortedData, safePage, rowsPerPage]);

  const toggleSelectRow = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllOnPage = () => {
    const allSelected =
      paginatedRows.length > 0 &&
      paginatedRows.every((r) => selectedIds.has(r.id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        for (const r of paginatedRows) next.delete(r.id);
      } else {
        for (const r of paginatedRows) next.add(r.id);
      }
      return next;
    });
  };

  const openCreateModal = () => {
    setForm(makeDefaultForm());
    setEditorOpen(true);
  };

  const openEditModal = (item: TariffItem) => {
    setEditingOriginalSnapshot({
      id: item.id,
      quantity: Number(item.quantity),
      unitPrice: Number(item.unitPrice),
      serviceName: item.serviceName,
    });
    setForm({
      id: item.id,
      clientId: item.clientId,
      clientName: item.clientName,
      clientCUI: item.clientCUI || "",
      serviceName: item.serviceName,
      contractRef: item.contractRef || "",
      quantity: String(item.quantity),
      unit: item.unit || "buc",
      unitPrice: String(item.unitPrice),
      tariffCurrency: item.tariffCurrency,
      billingCurrency: item.billingCurrency,
      vatRate: String(Math.round(Number(item.vatRate))),
      frequency: item.frequency,
      billingDay: item.billingDay || 7,
      autoAppendPeriod: item.autoAppendPeriod,
      periodStyle: item.periodStyle,
      periodLanguage: item.periodLanguage,
      isActive: item.isActive,
      notes: item.notes || "",
    });
    setEditorOpen(true);
  };

  const handleSelectClientInModal = (val: string) => {
    if (val === "manual") {
      setForm((p) => ({ ...p, clientId: null }));
      return;
    }
    const cid = parseInt(val, 10);
    const found = clientsList.find((c) => Number(c.id) === cid);
    if (!found) return;
    const cui = String(found.cui || "").trim();
    const isForeignEu =
      (found.country && String(found.country).toUpperCase() !== "RO") ||
      (/^[A-Z]{2}/i.test(cui) && !/^RO/i.test(cui));

    setForm((p) => ({
      ...p,
      clientId: found.id,
      clientName: found.name || p.clientName,
      clientCUI: cui,
      billingCurrency: !p.id && isForeignEu ? "EUR" : p.billingCurrency,
      vatRate: !p.id && isForeignEu ? "0" : p.vatRate,
      periodLanguage: !p.id && isForeignEu ? "en" : p.periodLanguage,
    }));
  };

  const handleSaveForm = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.clientName.trim()) {
      toast.error("Selectează sau introdu numele clientului.");
      return;
    }
    if (!form.serviceName.trim()) {
      toast.error("Completează denumirea serviciului / abonamentului.");
      return;
    }
    const qty = parseFloat(form.quantity.replace(",", ".")) || 0;
    const price = parseFloat(form.unitPrice.replace(",", "."));
    if (qty <= 0) {
      toast.error("Cantitatea trebuie să fie mai mare ca 0.");
      return;
    }
    if (!Number.isFinite(price) || price < 0) {
      toast.error("Introdu suma / tariful unitar.");
      return;
    }

    const payload = {
      clientId: form.clientId,
      clientName: form.clientName.trim(),
      clientCUI: form.clientCUI.trim() || null,
      serviceName: form.serviceName.trim(),
      contractRef: form.contractRef.trim() || null,
      quantity: qty,
      unit: form.unit.trim() || "buc",
      unitPrice: price,
      tariffCurrency: form.tariffCurrency,
      billingCurrency: form.billingCurrency,
      vatRate: parseFloat(form.vatRate) || 0,
      frequency: form.frequency,
      billingDay: Math.min(31, Math.max(1, Number(form.billingDay) || 1)),
      autoAppendPeriod: form.autoAppendPeriod,
      periodStyle: form.autoAppendPeriod ? form.periodStyle : ("none" as const),
      periodLanguage: form.periodLanguage,
      isActive: form.isActive,
      notes: form.notes.trim() || null,
    };

    if (form.id) {
      const prevSnap =
        editingOriginalSnapshot && editingOriginalSnapshot.id === form.id
          ? editingOriginalSnapshot
          : null;
      const changedTariffOrQty =
        prevSnap !== null &&
        (Math.abs(prevSnap.quantity - qty) > 0.0001 ||
          Math.abs(prevSnap.unitPrice - price) > 0.0001);
      updateMut.mutate(
        { ...payload, id: form.id },
        {
          onSuccess: () => {
            if (changedTariffOrQty && prevSnap) {
              setAddendumPromptBanner({
                tariff: {
                  id: form.id!,
                  tenantId: 0,
                  ...payload,
                  sourceInvoiceNumber: null,
                  previewDescription: buildLocalPreviewDescription(form),
                },
                previousSnapshot: {
                  quantity: prevSnap.quantity,
                  unitPrice: prevSnap.unitPrice,
                  serviceName: prevSnap.serviceName,
                },
              });
            }
          },
        }
      );
    } else {
      createMut.mutate(payload);
    }
  };

  const handleEmitInvoiceFromTariff = (item: TariffItem) => {
    const qs = new URLSearchParams();
    if (item.clientId) qs.set("clientId", String(item.clientId));
    if (item.clientName) qs.set("clientName", item.clientName);
    if (item.clientCUI) qs.set("clientCUI", item.clientCUI);
    qs.set("prefillTariffs", "1");
    qs.set("tariffId", String(item.id));
    navigate(`/facturi-emise-nou/new?${qs.toString()}`);
  };

  const modalPreview = useMemo(() => {
    const desc = buildLocalPreviewDescription(form);
    const qty = parseFloat(form.quantity.replace(",", ".")) || 0;
    const price = parseFloat(form.unitPrice.replace(",", ".")) || 0;
    const vat = parseFloat(form.vatRate) || 0;
    const { billedUnit, net } = computeBilledNet({
      quantity: qty,
      unitPrice: price,
      tariffCurrency: form.tariffCurrency,
      billingCurrency: form.billingCurrency,
    });
    const gross = Math.round(net * (1 + vat / 100) * 100) / 100;
    return { desc, qty, price, billedUnit, net, gross, vat };
  }, [form, eurRate, usdRate, gbpRate]);

  return (
    <div className="p-3 sm:p-5 max-w-[1440px] mx-auto space-y-3.5 font-sans min-w-0">
      {/* Header — clean title + circular icon-only action buttons */}
      <div className="flex items-center justify-between gap-2.5 flex-wrap">
        <h1 className="text-[20px] sm:text-[24px] font-bold tracking-[-0.02em] text-[#1d1d1f] dark:text-[#f5f5f7]">
          Tarife Abonamente
        </h1>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={syncFromInvoicesMut.isPending}
            onClick={() => syncFromInvoicesMut.mutate()}
            title="Importă tarife noi din facturile emise"
            aria-label="Importă tarife noi din facturile emise"
            className="apple-btn-glass w-9 h-9 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
          >
            <RefreshCw
              className={`w-4 h-4 ${syncFromInvoicesMut.isPending ? "animate-spin" : ""}`}
            />
          </button>

          <button
            type="button"
            onClick={openCreateModal}
            title="Tarif abonament nou"
            aria-label="Tarif abonament nou"
            style={{ backgroundColor: "var(--tenant-theme-color, #0071e3)" }}
            className="w-9 h-9 rounded-full text-white shadow-sm hover:opacity-95 inline-flex items-center justify-center cursor-pointer touch-manipulation"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* KPI Cards */}
      {addendumPromptBanner && (
        <div className="apple-surface px-4 py-2.5 border border-[#0071e3]/25 bg-[#0071e3]/[0.05] dark:bg-[#0a84ff]/[0.12] flex items-center justify-between gap-3 flex-wrap font-sans tabular-nums">
          <div className="text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7] min-w-0">
            Tariful pentru <strong>{addendumPromptBanner.tariff.clientName}</strong> a fost modificat (
            {addendumPromptBanner.previousSnapshot.quantity} ×{" "}
            {formatMoneyRo(
              addendumPromptBanner.previousSnapshot.unitPrice,
              addendumPromptBanner.tariff.tariffCurrency
            )}{" "}
            &rarr; {addendumPromptBanner.tariff.quantity} ×{" "}
            {formatMoneyRo(
              addendumPromptBanner.tariff.unitPrice,
              addendumPromptBanner.tariff.tariffCurrency
            )}
            ). Poți genera acum Actul Adițional PDF în 1 click.
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setAddendumModalState({
                  open: true,
                  tariff: addendumPromptBanner.tariff,
                  previousSnapshot: addendumPromptBanner.previousSnapshot,
                });
                setAddendumPromptBanner(null);
              }}
              title="Generează Act Adițional PDF"
              aria-label="Generează Act Adițional PDF"
              style={{ backgroundColor: "var(--tenant-theme-color, #0071e3)" }}
              className="w-8 h-8 rounded-full text-white inline-flex items-center justify-center cursor-pointer touch-manipulation"
            >
              <FileSignature className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setAddendumPromptBanner(null)}
              title="Închide sugestia"
              aria-label="Închide sugestia"
              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#6e6e73] dark:text-[#98989d] cursor-pointer touch-manipulation"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 font-sans tabular-nums">
        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Clienți cu abonament activ
          </span>
          <span className="text-[17px] sm:text-[19px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight">
            {kpiStats.activeClients}
          </span>
          <span className="text-[11px] text-[#8e8e93] truncate">
            {kpiStats.activeTariffs} servicii active
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Bază lunară abonamente (EUR)
          </span>
          <span className="text-[16px] sm:text-[18px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
            {formatMoneyRo(kpiStats.monthlyEurEquiv, "EUR")}
          </span>
          <span className="text-[11px] text-[#8e8e93] truncate">
            fără TVA · echivalent lunar
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Echivalent lunar RON (curs BNR)
          </span>
          <span className="text-[16px] sm:text-[18px] font-bold text-emerald-700 dark:text-emerald-400 tracking-[-0.02em] leading-tight truncate">
            {formatMoneyRo(kpiStats.monthlyRonNet, "RON")}
          </span>
          <span className="text-[11px] text-[#8e8e93] truncate">
            1 EUR = {eurRate.toFixed(4)} RON
          </span>
        </div>

        <div className="apple-surface px-3.5 py-2.5 flex flex-col justify-center gap-0.5 min-w-0">
          <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
            Regim facturare tarife
          </span>
          <span className="text-[14px] sm:text-[15px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.02em] leading-tight truncate">
            {kpiStats.ronBnrCount} în RON (BNR) · {kpiStats.directForeignCount}{" "}
            în EUR
          </span>
          <span className="text-[11px] text-[#8e8e93] truncate">
            Sursă unică pentru facturare
          </span>
        </div>
      </div>

      {/* Filter & Search Bar */}
      <div className="apple-surface p-2.5 flex flex-col sm:flex-row items-stretch sm:items-center gap-2 min-w-0">
        <div className="relative flex-1 min-w-0">
          <Search className="w-4 h-4 text-[#8e8e93] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Caută client, CUI, serviciu, contract..."
            className="apple-input w-full min-w-0 h-9 pl-9 pr-3 text-[16px] md:text-[13px] touch-manipulation"
          />
        </div>

        <div className="grid grid-cols-2 sm:flex items-center gap-2 min-w-0">
          <select
            value={clientFilter}
            onChange={(e) => setClientFilter(e.target.value)}
            aria-label="Filtrează după client"
            className="apple-input h-9 px-3 text-[16px] md:text-[12.5px] min-w-0 sm:max-w-[230px] touch-manipulation"
          >
            <option value="all">Toți clienții</option>
            {tariffClientOptions.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filtrează după regim"
            className="apple-input h-9 px-3 text-[16px] md:text-[12.5px] min-w-0 sm:max-w-[200px] touch-manipulation"
          >
            <option value="all">Toate tarifele</option>
            <option value="active">Doar active</option>
            <option value="paused">În pauză</option>
            <option value="ron_bnr">EUR → RON la curs BNR</option>
            <option value="direct_eur">Facturate direct în EUR</option>
          </select>
        </div>
      </div>

      {/* Bulk Selection Bar */}
      {selectedIds.size > 0 && (
        <div className="apple-surface px-4 py-2.5 flex items-center justify-between gap-3">
          <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums">
            {selectedIds.size} selectate
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setBulkDeleteOpen(true)}
              title="Șterge selectate"
              aria-label="Șterge selectate"
              className="apple-btn-destructive-soft w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer touch-manipulation"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              title="Anulează selecția"
              aria-label="Anulează selecția"
              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Clean Data Table Surface (matching Facturi / Facturi Emise) */}
      <div className="apple-surface overflow-hidden min-w-0">
        {tariffsQuery.isLoading ? (
          <div className="py-12 flex items-center justify-center">
            <Loader2 className="w-6 h-6 animate-spin text-[#0071e3]" />
          </div>
        ) : sortedData.length === 0 ? (
          <div className="py-12 px-4 text-center text-[13px] text-[#6e6e73] dark:text-[#98989d]">
            Niciun tarif de abonament găsit pentru filtrele selectate.
          </div>
        ) : (
          <>
            {/* Mobile Compact List (< 768px) */}
            <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07]">
              {paginatedRows.map((item, idx) => (
                <div
                  key={item.id}
                  onClick={() => openEditModal(item)}
                  className={`p-3.5 space-y-2 min-w-0 cursor-pointer active:bg-black/[0.02] ${
                    !item.isActive ? "opacity-55" : ""
                  }`}
                >
                  <div className="flex items-start justify-between gap-2 min-w-0">
                    <div className="min-w-0">
                      <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                        {(safePage - 1) * rowsPerPage + idx + 1}.{" "}
                        {item.clientName}
                      </div>
                      <div className="text-[12.5px] font-medium text-[#1d1d1f] dark:text-[#d1d1d6] break-words mt-0.5">
                        {item.serviceName}
                      </div>
                      <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] mt-0.5 font-sans tabular-nums">
                        {FREQUENCY_LABELS[item.frequency]} ·{" "}
                        {formatScheduleDay(item)} · {item.quantity} {item.unit}
                      </div>
                    </div>
                    <div className="text-right font-sans tabular-nums shrink-0">
                      <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-white">
                        {formatMoneyRo(item.lineBase, item.tariffCurrency)}
                      </div>
                      <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                        {formatMoneyRo(item.billedNet, item.billingCurrency)} ·
                        TVA {item.vatRate}%
                      </div>
                    </div>
                  </div>
                  <div
                    className="flex items-center justify-end gap-1.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={() => handleEmitInvoiceFromTariff(item)}
                      title="Emite factură"
                      aria-label="Emite factură"
                      className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-emerald-700 dark:text-emerald-400 cursor-pointer touch-manipulation"
                    >
                      <FileOutput className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        syncToRecurringMut.mutate({
                          clientId: item.clientId,
                          clientCUI: item.clientCUI,
                          clientName: item.clientName,
                        })
                      }
                      title="Sincronizează în Abonamente Recurente"
                      aria-label="Sincronizează în Abonamente Recurente"
                      className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer touch-manipulation"
                    >
                      <Repeat className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setAddendumModalState({
                          open: true,
                          tariff: item,
                          previousSnapshot: null,
                        })
                      }
                      title="Generează Act Adițional PDF"
                      aria-label="Generează Act Adițional PDF"
                      className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                    >
                      <FileSignature className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setPortalShareClient({
                          id: item.clientId,
                          name: item.clientName,
                          cui: item.clientCUI,
                        })
                      }
                      title="Portal Client Self-Service"
                      aria-label="Portal Client Self-Service"
                      className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => openEditModal(item)}
                      title="Editează tariful"
                      aria-label="Editează tariful"
                      className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleMut.mutate({ id: item.id })}
                      title={item.isActive ? "Pune pe pauză" : "Reactivează"}
                      aria-label={
                        item.isActive ? "Pune pe pauză" : "Reactivează"
                      }
                      className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
                    >
                      {item.isActive ? (
                        <Pause className="w-3.5 h-3.5" />
                      ) : (
                        <Play className="w-3.5 h-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(item)}
                      title="Șterge tariful"
                      aria-label="Șterge tariful"
                      className="apple-btn-destructive-soft w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer touch-manipulation"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {/* Desktop Table (>= 768px) */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead className="bg-[#fafafa] dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07]">
                  <tr>
                    <th className="px-3 py-3 w-10 text-center">
                      <input
                        type="checkbox"
                        className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 cursor-pointer"
                        checked={
                          paginatedRows.length > 0 &&
                          paginatedRows.every((r) => selectedIds.has(r.id))
                        }
                        onChange={toggleSelectAllOnPage}
                        title="Selectează toate de pe pagină"
                      />
                    </th>
                    <th className="px-2.5 py-3 w-11 text-center text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                      Nr.
                    </th>
                    <th
                      onClick={() => handleSort("clientName")}
                      className="px-3.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Client {getSortIcon("clientName")}
                    </th>
                    <th
                      onClick={() => handleSort("serviceName")}
                      className="px-3.5 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none"
                    >
                      Serviciu / Abonament {getSortIcon("serviceName")}
                    </th>
                    <th
                      onClick={() => handleSort("frequency")}
                      className="px-3 py-3 text-left text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Perioadă {getSortIcon("frequency")}
                    </th>
                    <th
                      onClick={() => handleSort("quantity")}
                      className="px-3 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Cant. {getSortIcon("quantity")}
                    </th>
                    <th
                      onClick={() => handleSort("lineBase")}
                      className="px-3.5 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Tarif bază {getSortIcon("lineBase")}
                    </th>
                    <th
                      onClick={() => handleSort("ronEquivalent")}
                      className="px-3.5 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] cursor-pointer hover:text-[#1d1d1f] dark:hover:text-white select-none whitespace-nowrap"
                    >
                      Facturare & TVA {getSortIcon("ronEquivalent")}
                    </th>
                    <th className="px-3 py-3 text-center text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                      Stare
                    </th>
                    <th className="px-4 py-3 text-right text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                      Acțiuni
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06] font-sans tabular-nums">
                  {paginatedRows.map((item, idx) => {
                    const isRonAtBnr =
                      item.billingCurrency === "RON" &&
                      item.tariffCurrency !== "RON";
                    return (
                      <tr
                        key={item.id}
                        onClick={() => openEditModal(item)}
                        className={`hover:bg-black/[0.02] dark:hover:bg-white/[0.03] transition-colors cursor-pointer ${
                          selectedIds.has(item.id)
                            ? "bg-[#0071e3]/[0.05] dark:bg-[#0a84ff]/[0.10]"
                            : ""
                        } ${!item.isActive ? "opacity-55" : ""}`}
                      >
                        <td
                          className="px-3 py-3 text-center"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 cursor-pointer"
                            checked={selectedIds.has(item.id)}
                            onChange={() => toggleSelectRow(item.id)}
                          />
                        </td>

                        <td className="px-2.5 py-3 text-center text-[12px] text-[#8e8e93]">
                          {(safePage - 1) * rowsPerPage + idx + 1}
                        </td>

                        <td className="px-3.5 py-3">
                          <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {item.clientName}
                          </div>
                          {item.clientCUI && (
                            <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                              CUI {item.clientCUI}
                            </div>
                          )}
                        </td>

                        <td className="px-3.5 py-3 max-w-[340px]">
                          <div className="text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                            {item.serviceName}
                          </div>
                          {item.contractRef && (
                            <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] break-words">
                              {item.contractRef}
                            </div>
                          )}
                        </td>

                        <td className="px-3 py-3 whitespace-nowrap">
                          <div className="text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {FREQUENCY_LABELS[item.frequency] || item.frequency}
                          </div>
                          <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                            {formatScheduleDay(item)}
                          </div>
                        </td>

                        <td className="px-3 py-3 text-right whitespace-nowrap text-[13px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {item.quantity} {item.unit}
                        </td>

                        <td className="px-3.5 py-3 text-right whitespace-nowrap">
                          <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-white">
                            {formatMoneyRo(item.lineBase, item.tariffCurrency)}
                          </div>
                          {item.quantity !== 1 && (
                            <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                              {formatMoneyRo(item.unitPrice, item.tariffCurrency)}{" "}
                              / {item.unit}
                            </div>
                          )}
                        </td>

                        <td className="px-3.5 py-3 text-right whitespace-nowrap">
                          <div
                            className={`text-[13.5px] font-bold ${
                              isRonAtBnr
                                ? "text-emerald-700 dark:text-emerald-400"
                                : "text-[#1d1d1f] dark:text-white"
                            }`}
                          >
                            {formatMoneyRo(
                              item.billedNet,
                              item.billingCurrency
                            )}
                          </div>
                          <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                            {isRonAtBnr
                              ? "Curs BNR"
                              : `Direct ${item.billingCurrency}`}{" "}
                            · TVA {item.vatRate}%
                          </div>
                        </td>

                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          <span
                            className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold ${
                              item.isActive
                                ? "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                                : "bg-black/[0.06] text-[#636366] dark:bg-white/[0.08] dark:text-[#98989d]"
                            }`}
                          >
                            {item.isActive ? "Activ" : "Pauză"}
                          </span>
                        </td>

                        <td
                          className="px-4 py-3 text-right whitespace-nowrap"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleEmitInvoiceFromTariff(item)}
                              title="Emite factură acum"
                              aria-label="Emite factură acum"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-emerald-700 dark:text-emerald-400 cursor-pointer"
                            >
                              <FileOutput className="w-3.5 h-3.5" />
                            </button>

                            <button
                              type="button"
                              disabled={syncToRecurringMut.isPending}
                              onClick={() =>
                                syncToRecurringMut.mutate({
                                  clientId: item.clientId,
                                  clientCUI: item.clientCUI,
                                  clientName: item.clientName,
                                })
                              }
                              title="Sincronizează în Abonamente Recurente"
                              aria-label="Sincronizează în Abonamente Recurente"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#0071e3] dark:text-[#409cff] cursor-pointer"
                            >
                              <Repeat className="w-3.5 h-3.5" />
                            </button>

                            <button
                              type="button"
                              onClick={() =>
                                setAddendumModalState({
                                  open: true,
                                  tariff: item,
                                  previousSnapshot: null,
                                })
                              }
                              title="Generează Act Adițional PDF"
                              aria-label="Generează Act Adițional PDF"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                            >
                              <FileSignature className="w-3.5 h-3.5" />
                            </button>

                            <button
                              type="button"
                              onClick={() =>
                                setPortalShareClient({
                                  id: item.clientId,
                                  name: item.clientName,
                                  cui: item.clientCUI,
                                })
                              }
                              title="Portal Client Self-Service"
                              aria-label="Portal Client Self-Service"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </button>

                            <button
                              type="button"
                              onClick={() => openEditModal(item)}
                              title="Editează tariful"
                              aria-label="Editează tariful"
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>

                            <button
                              type="button"
                              onClick={() => toggleMut.mutate({ id: item.id })}
                              title={
                                item.isActive
                                  ? "Pune pe pauză"
                                  : "Reactivează tariful"
                              }
                              aria-label={
                                item.isActive
                                  ? "Pune pe pauză"
                                  : "Reactivează tariful"
                              }
                              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                            >
                              {item.isActive ? (
                                <Pause className="w-3.5 h-3.5" />
                              ) : (
                                <Play className="w-3.5 h-3.5" />
                              )}
                            </button>

                            <button
                              type="button"
                              onClick={() => setDeleteTarget(item)}
                              title="Șterge tariful"
                              aria-label="Șterge tariful"
                              className="apple-btn-destructive-soft w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer"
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

            {/* Table Pagination Footer */}
            <div className="px-4 py-2.5 bg-[#fafafa] dark:bg-white/[0.025] border-t border-black/[0.05] dark:border-white/[0.07] flex items-center justify-between gap-3 flex-wrap text-[12px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
              <span>
                Total: <strong className="text-[#1d1d1f] dark:text-white">{sortedData.length}</strong>{" "}
                {sortedData.length === 1 ? "tarif" : "tarife"}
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

      {/* Create / Edit Tariff Modal */}
      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent className="sm:max-w-[740px] max-h-[90vh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] font-sans">
          <div className="p-4 sm:p-5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
            <DialogHeader className="text-left">
              <DialogTitle className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                {form.id
                  ? "Editează tariful de abonament"
                  : "Tarif abonament nou per client"}
              </DialogTitle>
              <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
                Bază unică de calcul pentru Emite Factură, Abonamente Recurente
                și Proforme & Avize.
              </DialogDescription>
            </DialogHeader>
          </div>

          <form onSubmit={handleSaveForm} className="p-4 sm:p-5 space-y-3.5">
            {/* 1. Client */}
            <div className="apple-surface p-3.5 space-y-2.5">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 min-w-0">
                <div className="sm:col-span-2 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Alege client din nomenclator
                  </label>
                  <select
                    value={form.clientId ? String(form.clientId) : "manual"}
                    onChange={(e) => handleSelectClientInModal(e.target.value)}
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  >
                    <option value="manual">
                      — Introducere manuală / Client nou —
                    </option>
                    {clientsList
                      .filter((c) => !c.isSupplier)
                      .map((c) => (
                        <option key={c.id} value={String(c.id)}>
                          {c.name} {c.cui ? `(${c.cui})` : ""}
                        </option>
                      ))}
                  </select>
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Denumire client
                  </label>
                  <input
                    type="text"
                    required
                    value={form.clientName}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, clientName: e.target.value }))
                    }
                    placeholder="Ex: CIS REAL EVOLUTION S.R.L."
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    CUI / Cod TVA
                  </label>
                  <input
                    type="text"
                    value={form.clientCUI}
                    onChange={(e) =>
                      setForm((p) => ({
                        ...p,
                        clientCUI: e.target.value.toUpperCase(),
                      }))
                    }
                    placeholder="RO23739712"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>
              </div>
            </div>

            {/* 2. Service Name, Period & Contract */}
            <div className="apple-surface p-3.5 space-y-2.5">
              {!form.id && distinctServicePresets.length > 0 && (
                <div className="space-y-1">
                  <span className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    Preluare rapidă serviciu existent:
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {distinctServicePresets.slice(0, 6).map((preset) => (
                      <button
                        key={preset.serviceName}
                        type="button"
                        onClick={() =>
                          setForm((p) => ({
                            ...p,
                            serviceName: preset.serviceName,
                            unit: preset.unit,
                            unitPrice: p.unitPrice || String(preset.unitPrice),
                            tariffCurrency: preset.tariffCurrency,
                            periodStyle: preset.periodStyle,
                            periodLanguage: preset.periodLanguage,
                          }))
                        }
                        className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] hover:bg-[#0071e3]/12 hover:text-[#0071e3] transition-colors cursor-pointer truncate max-w-full"
                      >
                        {preset.serviceName} ({preset.unitPrice}{" "}
                        {preset.tariffCurrency})
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="min-w-0">
                <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Serviciu / Denumire abonament
                </label>
                <input
                  type="text"
                  required
                  value={form.serviceName}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, serviceName: e.target.value }))
                  }
                  placeholder="Ex: Abonament lunar servicii Smart QR Pontaj"
                  className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>

              <div className="min-w-0">
                <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Mențiune contract pe linie (opțional)
                </label>
                <input
                  type="text"
                  value={form.contractRef}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, contractRef: e.target.value }))
                  }
                  placeholder="Ex: Contract Nr. 10 din data de 10.10.2026"
                  className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>

              <div className="space-y-1.5 pt-0.5">
                <span className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                  Perioadă abonament
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {FREQUENCY_PILLS.map((opt) => {
                    const active = form.frequency === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() =>
                          setForm((p) => ({
                            ...p,
                            frequency: opt.value,
                            billingDay:
                              (opt.value === "weekly" ||
                                opt.value === "biweekly") &&
                              p.billingDay > 7
                                ? 1
                                : p.billingDay,
                          }))
                        }
                        className={`h-7 px-2.5 rounded-full text-[11.5px] font-semibold transition-colors cursor-pointer touch-manipulation ${
                          active
                            ? "bg-[var(--tenant-theme-color,#0071e3)] text-white"
                            : "bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 min-w-0">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Perioadă facturare
                  </label>
                  <select
                    value={form.frequency}
                    onChange={(e) =>
                      setForm((p) => ({
                        ...p,
                        frequency: e.target.value as RecurringBillingFrequency,
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                  >
                    <option value="daily">Zilnic</option>
                    <option value="weekly">Săptămânal</option>
                    <option value="biweekly">La 2 săptămâni</option>
                    <option value="monthly">Lunar</option>
                    <option value="bimonthly">La 2 luni</option>
                    <option value="quarterly">Trimestrial (3 luni)</option>
                    <option value="semiannual">Semestrial (6 luni)</option>
                    <option value="yearly">Anual (12 luni)</option>
                  </select>
                </div>

                <div className="min-w-0">
                  {form.frequency === "weekly" ||
                  form.frequency === "biweekly" ? (
                    <>
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Ziua săptămânii
                      </label>
                      <select
                        value={String(
                          form.billingDay >= 1 && form.billingDay <= 7
                            ? form.billingDay
                            : 1
                        )}
                        onChange={(e) =>
                          setForm((p) => ({
                            ...p,
                            billingDay: parseInt(e.target.value, 10) || 1,
                          }))
                        }
                        className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                      >
                        <option value="1">Luni</option>
                        <option value="2">Marți</option>
                        <option value="3">Miercuri</option>
                        <option value="4">Joi</option>
                        <option value="5">Vineri</option>
                        <option value="6">Sâmbătă</option>
                        <option value="7">Duminică</option>
                      </select>
                    </>
                  ) : (
                    <>
                      <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Ziua emiterii
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={31}
                        value={form.billingDay}
                        onChange={(e) =>
                          setForm((p) => ({
                            ...p,
                            billingDay: parseInt(e.target.value, 10) || 1,
                          }))
                        }
                        className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                      />
                    </>
                  )}
                </div>

                <div className="col-span-2 sm:col-span-1 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Limbă perioadă pe factură
                  </label>
                  <select
                    value={form.periodLanguage}
                    onChange={(e) =>
                      setForm((p) => ({
                        ...p,
                        periodLanguage: e.target.value as "ro" | "en",
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                  >
                    <option value="ro">Română (ex: Decembrie 2026)</option>
                    <option value="en">Engleză (ex: December 2026)</option>
                  </select>
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 pt-1">
                <label className="inline-flex items-center gap-2 text-[12.5px] text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer">
                  <Switch
                    checked={form.autoAppendPeriod}
                    onCheckedChange={(v) =>
                      setForm((p) => ({
                        ...p,
                        autoAppendPeriod: v,
                        periodStyle:
                          v && p.periodStyle === "none"
                            ? "dash_period"
                            : p.periodStyle,
                      }))
                    }
                  />
                  <span>
                    Include automat luna / perioada curentă pe factură
                  </span>
                </label>
              </div>
            </div>

            {/* 3. Pricing, Currency & VAT */}
            <div className="apple-surface p-3.5 space-y-2.5">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 min-w-0">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Cantitate
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0.01"
                    required
                    value={form.quantity}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, quantity: e.target.value }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    U.M.
                  </label>
                  <input
                    type="text"
                    list="tariff-units-list"
                    value={form.unit}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, unit: e.target.value }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  />
                  <datalist id="tariff-units-list">
                    <option value="buc" />
                    <option value="pers" />
                    <option value="lună" />
                    <option value="licență" />
                    <option value="ecran" />
                    <option value="serv" />
                    <option value="ore" />
                  </datalist>
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Tarif fără TVA
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    required
                    value={form.unitPrice}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, unitPrice: e.target.value }))
                    }
                    placeholder="200.00"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Monedă tarif
                  </label>
                  <select
                    value={form.tariffCurrency}
                    onChange={(e) =>
                      setForm((p) => ({
                        ...p,
                        tariffCurrency: e.target.value as any,
                      }))
                    }
                    className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] font-sans touch-manipulation"
                  >
                    <option value="EUR">EUR</option>
                    <option value="RON">RON</option>
                    <option value="USD">USD</option>
                    <option value="GBP">GBP</option>
                  </select>
                </div>

                <div className="col-span-2 sm:col-span-1 min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    TVA %
                  </label>
                  <select
                    value={form.vatRate}
                    onChange={(e) =>
                      setForm((p) => ({ ...p, vatRate: e.target.value }))
                    }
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
              </div>

              <div className="min-w-0 pt-1">
                <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Monedă în care se emite factura
                </label>
                <select
                  value={form.billingCurrency}
                  onChange={(e) =>
                    setForm((p) => ({
                      ...p,
                      billingCurrency: e.target.value as any,
                    }))
                  }
                  className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                >
                  <option value="RON">
                    RON (convertește automat din {form.tariffCurrency} la cursul
                    BNR al zilei)
                  </option>
                  <option value="EUR">EUR (facturare directă în EUR)</option>
                  <option value="USD">USD (facturare directă în USD)</option>
                </select>
              </div>

              {/* Live Preview Box */}
              <div className="rounded-xl bg-emerald-500/[0.08] dark:bg-emerald-500/[0.14] border border-emerald-500/20 p-3 space-y-1 font-sans tabular-nums">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-800 dark:text-emerald-300">
                  Previzualizare linie pe factură azi
                </div>
                <div className="text-[13px] font-semibold text-[#1d1d1f] dark:text-white break-words">
                  „{modalPreview.desc}”
                </div>
                <div className="text-[12px] text-[#1d1d1f] dark:text-[#e5e5ea]">
                  {modalPreview.qty} {form.unit || "buc"} ×{" "}
                  {formatMoneyRo(modalPreview.price, form.tariffCurrency)} ={" "}
                  {formatMoneyRo(modalPreview.net, form.billingCurrency)} fără
                  TVA · Total cu TVA ({modalPreview.vat}%):{" "}
                  <strong>
                    {formatMoneyRo(modalPreview.gross, form.billingCurrency)}
                  </strong>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setEditorOpen(false)}
                className="apple-btn-glass h-9 px-4 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Anulează
              </button>
              <button
                type="submit"
                disabled={createMut.isPending || updateMut.isPending}
                style={{
                  backgroundColor: "var(--tenant-theme-color, #0071e3)",
                }}
                className="h-9 px-5 rounded-full text-[12.5px] font-semibold text-white shadow-sm hover:opacity-95 inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
              >
                {(createMut.isPending || updateMut.isPending) && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>Salvează tariful</span>
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* Single Delete AlertDialog */}
      <AlertDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent className="rounded-2xl font-sans">
          <AlertDialogHeader>
            <AlertDialogTitle>Ștergi tariful de abonament?</AlertDialogTitle>
            <AlertDialogDescription>
              Tariful „{deleteTarget?.serviceName}” pentru{" "}
              <strong>{deleteTarget?.clientName}</strong> va fi eliminat din
              baza de calcul a abonamentelor. Facturile deja emise nu sunt
              afectate.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full">
              Anulează
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleteTarget) {
                  deleteMut.mutate({ id: deleteTarget.id });
                }
              }}
              className="rounded-full bg-[#ff3b30] hover:bg-[#e0352b] text-white"
            >
              Șterge tariful
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Bulk Delete AlertDialog */}
      <AlertDialog open={bulkDeleteOpen} onOpenChange={setBulkDeleteOpen}>
        <AlertDialogContent className="rounded-2xl font-sans">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Ștergi cele {selectedIds.size} tarife selectate?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Tarifele selectate vor fi eliminate din baza de calcul a
              abonamentelor. Facturile deja emise nu sunt afectate.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-full">
              Anulează
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={handleBulkDelete}
              className="rounded-full bg-[#ff3b30] hover:bg-[#e0352b] text-white"
            >
              Șterge selectate
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <GenerateAddendumModal
        open={addendumModalState.open}
        onOpenChange={(open) =>
          setAddendumModalState((prev) => ({ ...prev, open }))
        }
        tariff={addendumModalState.tariff}
        previousSnapshot={addendumModalState.previousSnapshot}
        onSuccess={() => {
          invalidateAllTariffConsumers();
        }}
      />

      <ClientPortalShareModal
        open={Boolean(portalShareClient)}
        onOpenChange={(open) => {
          if (!open) setPortalShareClient(null);
        }}
        client={portalShareClient}
      />
    </div>
  );
}
