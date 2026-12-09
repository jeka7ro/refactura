import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "wouter";
import {
  CheckCircle2,
  ExternalLink,
  FileSignature,
  FileText,
  Loader2,
} from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export type AddendumCurrency = "EUR" | "RON" | "USD" | "GBP";

export interface AddendumTariffInput {
  id: number;
  clientId: number | null;
  clientName: string;
  clientCUI: string | null;
  serviceName: string;
  contractId?: number | null;
  contractRef: string | null;
  quantity: number;
  unit: string;
  unitPrice: number;
  tariffCurrency: AddendumCurrency;
  billingCurrency: AddendumCurrency;
  vatRate: number;
  periodLanguage?: "ro" | "en";
}

export interface AddendumCreatedResult {
  addendumId: number;
  parentContractId: number;
  pdfUrl: string;
  addendumNumber: string;
  baseContractNumber?: string;
}

export interface GenerateAddendumModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tariff: AddendumTariffInput | null;
  previousSnapshot?: {
    quantity: number;
    unitPrice: number;
    serviceName: string;
  } | null;
  onSuccess?: (result: AddendumCreatedResult) => void;
}

interface ClientContractOption {
  id: number;
  partnerId: number | null;
  partnerName: string | null;
  partnerCui: string | null;
  number: string;
  title: string;
  date: string;
  addendumCount: number;
  nextAddendumNumber: string;
  language: string;
}

function parseContractRefLocal(ref?: string | null): {
  number: string;
  dateIso: string;
} {
  const txt = String(ref || "").trim();
  if (!txt) return { number: "", dateIso: "" };

  const numMatch = txt.match(
    /\b(?:contract(?:ul)?\s*(?:nr\.?|no\.?|#)?\s*|nr\.?\s*)([A-Za-z0-9/_-]+)\b/i
  );
  const dateMatch = txt.match(
    /\b(\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})\b/
  );

  let dateIso = "";
  if (dateMatch) {
    const raw = dateMatch[1];
    const ymd = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    const dmy = raw.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
    if (ymd) {
      dateIso = raw;
    } else if (dmy) {
      dateIso = `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
    }
  }

  return {
    number: numMatch ? numMatch[1].trim() : "",
    dateIso,
  };
}

function formatMoneyRo(amount: number, currency: string): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatDateRoShort(dateStr?: string | null): string {
  const raw = String(dateStr || "").trim();
  if (!raw) return "—";
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return raw;
}

export function GenerateAddendumModal({
  open,
  onOpenChange,
  tariff,
  previousSnapshot,
  onSuccess,
}: GenerateAddendumModalProps) {
  const [, navigate] = useLocation();
  const utils = trpc.useUtils();
  const addendumApi = (trpc as any).tariffAddendums;

  const todayIso = useMemo(() => new Date().toISOString().split("T")[0], []);

  const [selectedContractMode, setSelectedContractMode] =
    useState<string>("manual");
  const [baseContractNumber, setBaseContractNumber] = useState("");
  const [baseContractDate, setBaseContractDate] = useState(todayIso);
  const [addendumNumber, setAddendumNumber] = useState("AA-1");
  const [addendumDate, setAddendumDate] = useState(todayIso);
  const [effectiveDate, setEffectiveDate] = useState(todayIso);
  const [language, setLanguage] = useState<"ro" | "en">("ro");

  const [previousServiceName, setPreviousServiceName] = useState("");
  const [previousQuantity, setPreviousQuantity] = useState("1");
  const [previousUnitPrice, setPreviousUnitPrice] = useState("0");

  const [newServiceName, setNewServiceName] = useState("");
  const [newQuantity, setNewQuantity] = useState("1");
  const [unit, setUnit] = useState("buc");
  const [newUnitPrice, setNewUnitPrice] = useState("0");
  const [tariffCurrency, setTariffCurrency] = useState<AddendumCurrency>("EUR");
  const [reason, setReason] = useState("");

  const [generatedResult, setGeneratedResult] =
    useState<AddendumCreatedResult | null>(null);
  const userTouchedContractSelectRef = useRef(false);

  const contractsQuery = addendumApi.listClientContracts.useQuery(
    {
      tariffId: tariff?.id ?? null,
      clientId: tariff?.clientId ?? null,
      clientCUI: tariff?.clientCUI ?? null,
      clientName: tariff?.clientName ?? null,
    },
    {
      enabled: open && Boolean(tariff),
      refetchOnWindowFocus: false,
    }
  );

  // Initialize form whenever modal opens for a tariff
  useEffect(() => {
    if (!open || !tariff) return;

    userTouchedContractSelectRef.current = false;
    setGeneratedResult(null);

    const parsedRef = parseContractRefLocal(tariff.contractRef);
    setBaseContractNumber(parsedRef.number || "");
    setBaseContractDate(parsedRef.dateIso || todayIso);
    setAddendumDate(todayIso);
    setEffectiveDate(todayIso);
    setAddendumNumber("AA-1");
    setLanguage(tariff.periodLanguage === "en" ? "en" : "ro");

    if (tariff.contractId) {
      setSelectedContractMode(String(tariff.contractId));
    } else {
      setSelectedContractMode("manual");
    }

    const prevSvc = previousSnapshot?.serviceName ?? tariff.serviceName;
    const prevQty = previousSnapshot?.quantity ?? tariff.quantity;
    const prevPrice = previousSnapshot?.unitPrice ?? tariff.unitPrice;

    setPreviousServiceName(prevSvc);
    setPreviousQuantity(String(prevQty));
    setPreviousUnitPrice(String(prevPrice));

    setNewServiceName(tariff.serviceName);
    setNewQuantity(String(tariff.quantity));
    setUnit(tariff.unit || "buc");
    setNewUnitPrice(String(tariff.unitPrice));
    setTariffCurrency(tariff.tariffCurrency || "EUR");
    setReason("");
  }, [open, tariff?.id]);

  // Apply auto-suggested client contract when query resolves
  useEffect(() => {
    if (!open || !tariff || userTouchedContractSelectRef.current) return;
    const suggested = contractsQuery.data?.suggestedContract;
    if (suggested?.contractId) {
      setSelectedContractMode(String(suggested.contractId));
      setAddendumNumber(suggested.nextAddendumNumber || "AA-1");
      if (suggested.contractNumber) {
        setBaseContractNumber(suggested.contractNumber);
      }
      if (suggested.contractDate) {
        setBaseContractDate(suggested.contractDate.slice(0, 10));
      }
    }
  }, [open, tariff?.id, contractsQuery.data?.suggestedContract?.contractId]);

  const allContracts: ClientContractOption[] =
    contractsQuery.data?.contracts || [];
  const clientContracts: ClientContractOption[] =
    contractsQuery.data?.clientContracts || [];

  const clientContractIds = useMemo(
    () => new Set(clientContracts.map((c) => c.id)),
    [clientContracts]
  );
  const otherContracts = useMemo(
    () => allContracts.filter((c) => !clientContractIds.has(c.id)),
    [allContracts, clientContractIds]
  );

  const handleSelectContractChange = (val: string) => {
    userTouchedContractSelectRef.current = true;
    setSelectedContractMode(val);
    if (val === "manual") {
      setAddendumNumber("AA-1");
      return;
    }
    const found = allContracts.find((c) => String(c.id) === val);
    if (found) {
      setAddendumNumber(found.nextAddendumNumber || "AA-1");
      setBaseContractNumber(found.number || "");
      if (found.date) {
        setBaseContractDate(found.date.slice(0, 10));
      }
      if (found.language === "en") {
        setLanguage("en");
      }
    }
  };

  const prevQtyNum = parseFloat(previousQuantity.replace(",", ".")) || 0;
  const prevPriceNum = parseFloat(previousUnitPrice.replace(",", ".")) || 0;
  const prevTotalNet = Math.round(prevQtyNum * prevPriceNum * 100) / 100;

  const newQtyNum = parseFloat(newQuantity.replace(",", ".")) || 0;
  const newPriceNum = parseFloat(newUnitPrice.replace(",", ".")) || 0;
  const newTotalNet = Math.round(newQtyNum * newPriceNum * 100) / 100;
  const deltaNet = Math.round((newTotalNet - prevTotalNet) * 100) / 100;

  const createAddendumMut = addendumApi.createAddendum.useMutation({
    onSuccess: async (res: AddendumCreatedResult) => {
      setGeneratedResult(res);
      toast.success(
        `Actul Adițional Nr. ${res.addendumNumber} a fost generat și tariful a fost actualizat.`
      );
      await Promise.all([
        (utils as any).subscriptionTariffs?.list?.invalidate?.().catch(() => {}),
        utils.contracts.list.invalidate().catch(() => {}),
        utils.contracts.getStats.invalidate().catch(() => {}),
        utils.emittedInvoice.clientProducts.invalidate().catch(() => {}),
        utils.products.list.invalidate().catch(() => {}),
        (utils as any).billingAutomation?.listRecurring
          ?.invalidate?.()
          .catch(() => {}),
        contractsQuery.refetch().catch(() => {}),
      ]);
      onSuccess?.(res);
    },
    onError: (err: any) => {
      toast.error(
        err?.message || "Eroare la generarea Actului Adițional PDF."
      );
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!tariff) return;

    const isManualBase = selectedContractMode === "manual";
    const parentContractId = isManualBase
      ? null
      : parseInt(selectedContractMode, 10) || null;

    if (!parentContractId && !baseContractNumber.trim()) {
      toast.error(
        "Selectează un contract existent sau completează numărul contractului de bază."
      );
      return;
    }

    if (!newServiceName.trim()) {
      toast.error("Completează denumirea serviciului din Actul Adițional.");
      return;
    }

    if (newQtyNum <= 0) {
      toast.error("Cantitatea nouă trebuie să fie mai mare ca 0.");
      return;
    }

    if (!Number.isFinite(newPriceNum) || newPriceNum < 0) {
      toast.error("Introdu tariful unitar nou.");
      return;
    }

    createAddendumMut.mutate({
      tariffId: tariff.id,
      parentContractId,
      baseContractNumber: baseContractNumber.trim() || undefined,
      baseContractDate: baseContractDate || todayIso,
      addendumNumber: addendumNumber.trim() || undefined,
      addendumDate: addendumDate || todayIso,
      effectiveDate: effectiveDate || todayIso,
      previousServiceName:
        previousServiceName.trim() || tariff.serviceName.trim(),
      newServiceName: newServiceName.trim(),
      previousQuantity: prevQtyNum > 0 ? prevQtyNum : tariff.quantity || 1,
      newQuantity: newQtyNum,
      unit: unit.trim() || "buc",
      previousUnitPrice: prevPriceNum >= 0 ? prevPriceNum : tariff.unitPrice,
      newUnitPrice: newPriceNum,
      tariffCurrency,
      billingCurrency: tariff.billingCurrency || "RON",
      vatRate: Number(tariff.vatRate ?? 21),
      reason: reason.trim() || undefined,
      language,
      applyToTariff: true,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[740px] max-h-[90vh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] font-sans">
        <div className="p-4 sm:p-5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
          <DialogHeader className="text-left">
            <DialogTitle className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] flex items-center gap-2">
              <FileSignature className="w-5 h-5 text-[#0071e3] shrink-0" />
              <span>Act Adițional modificare tarif abonament</span>
            </DialogTitle>
            <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d]">
              {tariff ? (
                <>
                  Beneficiar:{" "}
                  <strong className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                    {tariff.clientName}
                  </strong>
                  {tariff.clientCUI ? ` (${tariff.clientCUI})` : ""}
                </>
              ) : (
                "Generează Actul Adițional comercial și actualizează automat tariful de abonament."
              )}
            </DialogDescription>
          </DialogHeader>
        </div>

        {generatedResult ? (
          <div className="p-4 sm:p-5 space-y-4 font-sans tabular-nums">
            <div className="apple-surface p-4 sm:p-5 space-y-3 border border-emerald-500/25 bg-emerald-500/[0.05] dark:bg-emerald-500/[0.10]">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 inline-flex items-center justify-center shrink-0">
                  <CheckCircle2 className="w-5 h-5" />
                </div>
                <div className="min-w-0 space-y-1">
                  <div className="text-[15px] font-bold text-[#1d1d1f] dark:text-white">
                    Actul Adițional Nr. {generatedResult.addendumNumber} a fost
                    generat și înregistrat
                  </div>
                  <div className="text-[12.5px] text-[#6e6e73] dark:text-[#aeaeb2] break-words">
                    Tariful abonamentului pentru{" "}
                    <strong className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                      {tariff?.clientName}
                    </strong>{" "}
                    a fost actualizat la{" "}
                    <strong className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                      {newQtyNum} {unit} ×{" "}
                      {formatMoneyRo(newPriceNum, tariffCurrency)} ={" "}
                      {formatMoneyRo(newTotalNet, tariffCurrency)}
                    </strong>{" "}
                    (fără TVA), cu intrare în vigoare la{" "}
                    {formatDateRoShort(effectiveDate)}.
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 pt-2">
                <a
                  href={generatedResult.pdfUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    backgroundColor: "var(--tenant-theme-color, #0071e3)",
                  }}
                  className="h-9 px-4 rounded-full text-[12.5px] font-semibold text-white shadow-sm hover:opacity-95 inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
                >
                  <FileText className="w-3.5 h-3.5 shrink-0" />
                  <span>Previzualizează / Descarcă PDF</span>
                </a>

                <button
                  type="button"
                  onClick={() => {
                    onOpenChange(false);
                    navigate(`/contracte/${generatedResult.addendumId}`);
                  }}
                  className="apple-btn-glass h-9 px-4 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
                >
                  <ExternalLink className="w-3.5 h-3.5 shrink-0" />
                  <span>Vezi în Bibliotecă Contracte</span>
                </button>
              </div>
            </div>

            <div className="flex items-center justify-end">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="apple-btn-glass h-9 px-4 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Închide
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="p-4 sm:p-5 space-y-3.5">
            {/* Section 1: Contract de bază */}
            <div className="apple-surface p-3.5 space-y-3 min-w-0">
              <div className="text-[12px] font-bold uppercase tracking-wider text-[#6e6e73] dark:text-[#98989d]">
                Contract de bază
              </div>

              <div className="min-w-0">
                <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Contract existent în Bibliotecă Contracte
                </label>
                <select
                  value={selectedContractMode}
                  onChange={(e) => handleSelectContractChange(e.target.value)}
                  className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                >
                  <option value="manual">
                    — Introdu / înregistrează contract de bază manual —
                  </option>
                  {clientContracts.length > 0 && (
                    <optgroup label="Contractele clientului">
                      {clientContracts.map((ctr) => (
                        <option key={ctr.id} value={String(ctr.id)}>
                          Contract Nr. {ctr.number} din{" "}
                          {formatDateRoShort(ctr.date)} —{" "}
                          {ctr.partnerName || ctr.title} ({ctr.addendumCount}{" "}
                          {ctr.addendumCount === 1
                            ? "act adițional"
                            : "acte adiționale"}
                          )
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {otherContracts.length > 0 && (
                    <optgroup label="Alte contracte din bibliotecă">
                      {otherContracts.map((ctr) => (
                        <option key={ctr.id} value={String(ctr.id)}>
                          Contract Nr. {ctr.number} din{" "}
                          {formatDateRoShort(ctr.date)} —{" "}
                          {ctr.partnerName || ctr.title}
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>

              {selectedContractMode === "manual" && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 min-w-0">
                  <div className="min-w-0">
                    <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                      Nr. contract de bază
                    </label>
                    <input
                      type="text"
                      required
                      value={baseContractNumber}
                      onChange={(e) => setBaseContractNumber(e.target.value)}
                      placeholder="Ex: 10"
                      className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                    />
                  </div>

                  <div className="min-w-0">
                    <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                      Data contractului de bază
                    </label>
                    <input
                      type="date"
                      required
                      value={baseContractDate}
                      onChange={(e) => setBaseContractDate(e.target.value)}
                      className="apple-input w-full min-w-[160px] h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                    />
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 min-w-0">
                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Nr. Act Adițional (auto)
                  </label>
                  <input
                    type="text"
                    value={addendumNumber}
                    onChange={(e) => setAddendumNumber(e.target.value)}
                    placeholder="Auto (AA-1)"
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Data intrării în vigoare
                  </label>
                  <input
                    type="date"
                    required
                    value={effectiveDate}
                    onChange={(e) => setEffectiveDate(e.target.value)}
                    className="apple-input w-full min-w-[160px] h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                  />
                </div>

                <div className="min-w-0">
                  <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                    Limbă document
                  </label>
                  <select
                    value={language}
                    onChange={(e) =>
                      setLanguage(e.target.value as "ro" | "en")
                    }
                    className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                  >
                    <option value="ro">Română</option>
                    <option value="en">Engleză</option>
                  </select>
                </div>
              </div>
            </div>

            {/* Section 2: Modificare tarif / cantitate abonament */}
            <div className="apple-surface p-3.5 space-y-3 min-w-0 font-sans tabular-nums">
              <div className="text-[12px] font-bold uppercase tracking-wider text-[#6e6e73] dark:text-[#98989d]">
                Modificare tarif / cantitate abonament
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                {/* Left Column: Valori anterioare */}
                <div className="rounded-xl bg-[#f5f5f7] dark:bg-white/[0.04] border border-black/[0.06] dark:border-white/[0.08] p-3 space-y-2.5 min-w-0">
                  <div className="text-[11.5px] font-bold text-[#6e6e73] dark:text-[#98989d]">
                    Valori anterioare
                  </div>

                  <div className="min-w-0">
                    <label className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                      Serviciu anterior
                    </label>
                    <input
                      type="text"
                      value={previousServiceName}
                      onChange={(e) => setPreviousServiceName(e.target.value)}
                      className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[12.5px] touch-manipulation"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2 min-w-0">
                    <div className="min-w-0">
                      <label className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Cantitate ({unit || "buc"})
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0.01"
                        value={previousQuantity}
                        onChange={(e) => setPreviousQuantity(e.target.value)}
                        className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                      />
                    </div>

                    <div className="min-w-0">
                      <label className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Tarif unitar ({tariffCurrency})
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={previousUnitPrice}
                        onChange={(e) => setPreviousUnitPrice(e.target.value)}
                        className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                      />
                    </div>
                  </div>

                  <div className="pt-1 border-t border-black/[0.06] dark:border-white/[0.08] flex items-center justify-between gap-2 text-[12px]">
                    <span className="text-[#6e6e73] dark:text-[#98989d]">
                      Total anterior (fără TVA)
                    </span>
                    <strong className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                      {formatMoneyRo(prevTotalNet, tariffCurrency)}
                    </strong>
                  </div>
                </div>

                {/* Right Column: Valori noi în Actul Adițional */}
                <div className="rounded-xl bg-[#0071e3]/[0.05] dark:bg-[#0a84ff]/[0.10] border border-[#0071e3]/25 p-3 space-y-2.5 min-w-0">
                  <div className="text-[11.5px] font-bold text-[#0071e3] dark:text-[#64b5f6]">
                    Valori noi în Actul Adițional
                  </div>

                  <div className="min-w-0">
                    <label className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                      Serviciu / Abonament
                    </label>
                    <input
                      type="text"
                      required
                      value={newServiceName}
                      onChange={(e) => setNewServiceName(e.target.value)}
                      className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[12.5px] touch-manipulation"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2 min-w-0">
                    <div className="min-w-0">
                      <label className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Cantitate nouă
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0.01"
                        required
                        value={newQuantity}
                        onChange={(e) => setNewQuantity(e.target.value)}
                        className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] font-semibold touch-manipulation"
                      />
                    </div>

                    <div className="min-w-0">
                      <label className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        U.M.
                      </label>
                      <input
                        type="text"
                        required
                        value={unit}
                        onChange={(e) => setUnit(e.target.value)}
                        className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2 min-w-0">
                    <div className="min-w-0">
                      <label className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Tarif unitar nou
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        required
                        value={newUnitPrice}
                        onChange={(e) => setNewUnitPrice(e.target.value)}
                        className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] font-semibold touch-manipulation"
                      />
                    </div>

                    <div className="min-w-0">
                      <label className="block text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                        Monedă
                      </label>
                      <select
                        value={tariffCurrency}
                        onChange={(e) =>
                          setTariffCurrency(e.target.value as AddendumCurrency)
                        }
                        className="apple-input w-full min-w-0 h-9 px-2.5 text-[16px] md:text-[13px] touch-manipulation"
                      >
                        <option value="EUR">EUR</option>
                        <option value="RON">RON</option>
                        <option value="USD">USD</option>
                        <option value="GBP">GBP</option>
                      </select>
                    </div>
                  </div>

                  <div className="pt-1 border-t border-[#0071e3]/20 flex items-center justify-between gap-2 text-[12.5px]">
                    <span className="font-medium text-[#1d1d1f] dark:text-[#e5e5ea]">
                      Total lunar nou (fără TVA)
                    </span>
                    <strong className="text-[14px] text-[#0071e3] dark:text-[#64b5f6]">
                      {formatMoneyRo(newTotalNet, tariffCurrency)}
                    </strong>
                  </div>
                </div>
              </div>

              {Math.abs(deltaNet) >= 0.01 && (
                <div className="text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                  Diferență față de valoarea anterioară:{" "}
                  <strong
                    className={
                      deltaNet > 0
                        ? "text-emerald-700 dark:text-emerald-400"
                        : "text-amber-700 dark:text-amber-400"
                    }
                  >
                    {deltaNet > 0 ? "Creștere cu " : "Reducere cu "}
                    {formatMoneyRo(Math.abs(deltaNet), tariffCurrency)}
                  </strong>
                </div>
              )}

              <div className="min-w-0">
                <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                  Motiv / Notă justificare (opțional)
                </label>
                <input
                  type="text"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="Ex: Suplimentare număr utilizatori activi conform solicitării beneficiarului"
                  className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] touch-manipulation"
                />
              </div>
            </div>

            {/* Modal Footer */}
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="apple-btn-glass h-9 px-4 rounded-full text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer touch-manipulation"
              >
                Anulează
              </button>

              <button
                type="submit"
                disabled={createAddendumMut.isPending}
                style={{
                  backgroundColor: "var(--tenant-theme-color, #0071e3)",
                }}
                className="h-9 px-5 rounded-full text-[12.5px] font-semibold text-white shadow-sm hover:opacity-95 disabled:opacity-60 inline-flex items-center gap-1.5 cursor-pointer touch-manipulation"
              >
                {createAddendumMut.isPending && (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                )}
                <span>Generează Actul Adițional PDF</span>
              </button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export default GenerateAddendumModal;
