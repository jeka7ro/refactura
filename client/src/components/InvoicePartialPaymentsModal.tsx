import { useEffect, useMemo, useState } from "react";
import {
  Banknote,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  Download,
  ExternalLink,
  Landmark,
  Loader2,
  Plus,
  QrCode,
  RefreshCw,
  Trash2,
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

export interface InvoicePartialPaymentsModalProps {
  isOpen: boolean;
  onClose: () => void;
  targetType: "emitted" | "received";
  targetId: number;
  invoiceNumber: string;
  partnerName: string;
  total: number;
  currency: string;
  onUpdated?: () => void;
}

const METHOD_LABELS: Record<string, string> = {
  bank: "Ordin de plată (Bancă)",
  cash: "Numerar / Chitanță",
  card: "Card POS / Online",
  stripe: "Card Online (Stripe)",
  compensare: "Compensare",
};

function formatMoneyRo(amount: number, currency: string): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return `${safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatDateRo(raw?: string | null): string {
  if (!raw) return "—";
  const s = String(raw).split("T")[0];
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return s;
}

export function InvoicePartialPaymentsModal({
  isOpen,
  onClose,
  targetType,
  targetId,
  invoiceNumber,
  partnerName,
  total,
  currency,
  onUpdated,
}: InvoicePartialPaymentsModalProps) {
  const billingApi = (trpc as any).billingAutomation;
  const utils = trpc.useUtils();

  const todayIso = useMemo(() => new Date().toISOString().split("T")[0], []);
  const [amountInput, setAmountInput] = useState<string>("");
  const [paymentDate, setPaymentDate] = useState<string>(todayIso);
  const [method, setMethod] = useState<
    "bank" | "cash" | "card" | "compensare"
  >("bank");
  const [reference, setReference] = useState<string>("");
  const [deletePaymentId, setDeletePaymentId] = useState<number | null>(null);
  const [stripeCheckoutUrl, setStripeCheckoutUrl] = useState<string | null>(
    null
  );
  const [copiedStripe, setCopiedStripe] = useState(false);

  const paymentsQuery = billingApi.getInvoicePayments.useQuery(
    { targetType, targetId },
    { enabled: isOpen && targetId > 0 }
  );

  const qrQuery = billingApi.getPaymentQr.useQuery(
    { emittedInvoiceId: targetId },
    { enabled: isOpen && targetId > 0 && targetType === "emitted" }
  );

  const effectiveTotal = useMemo(() => {
    if (
      typeof paymentsQuery.data?.invoiceTotal === "number" &&
      paymentsQuery.data.invoiceTotal > 0
    ) {
      return paymentsQuery.data.invoiceTotal;
    }
    return Math.abs(Number(total) || 0);
  }, [paymentsQuery.data?.invoiceTotal, total]);

  const effectiveCurrency = useMemo(
    () =>
      String(
        paymentsQuery.data?.currency || currency || "RON"
      ).toUpperCase(),
    [paymentsQuery.data?.currency, currency]
  );

  const progress = useMemo(() => {
    if (paymentsQuery.data?.progress) {
      return paymentsQuery.data.progress as {
        paidAmount: number;
        remainingAmount: number;
        state: "unpaid" | "partial" | "paid";
        percent: number;
      };
    }
    return {
      paidAmount: 0,
      remainingAmount: effectiveTotal,
      state: "unpaid" as const,
      percent: 0,
    };
  }, [paymentsQuery.data?.progress, effectiveTotal]);

  useEffect(() => {
    if (!isOpen) {
      setStripeCheckoutUrl(null);
      setCopiedStripe(false);
      setDeletePaymentId(null);
      return;
    }
    if (progress.remainingAmount > 0) {
      setAmountInput(progress.remainingAmount.toFixed(2));
    } else {
      setAmountInput("");
    }
  }, [isOpen, targetId, progress.remainingAmount]);

  const refreshAll = async () => {
    await Promise.all([
      paymentsQuery.refetch(),
      targetType === "emitted" ? qrQuery.refetch() : Promise.resolve(),
      utils.emittedInvoice.list.invalidate().catch(() => {}),
      utils.invoiceArchive.list.invalidate().catch(() => {}),
    ]);
    onUpdated?.();
  };

  const addMutation = billingApi.addInvoicePayment.useMutation({
    onSuccess: async () => {
      toast.success(
        targetType === "emitted"
          ? "Încasarea a fost înregistrată."
          : "Plata către furnizor a fost înregistrată."
      );
      setReference("");
      setStripeCheckoutUrl(null);
      await refreshAll();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Eroare la înregistrarea tranșei.");
    },
  });

  const removeMutation = billingApi.removeInvoicePayment.useMutation({
    onSuccess: async () => {
      toast.success("Tranșa a fost ștearsă.");
      setDeletePaymentId(null);
      setStripeCheckoutUrl(null);
      await refreshAll();
    },
    onError: (err: any) => {
      toast.error(err?.message || "Eroare la ștergerea tranșei.");
    },
  });

  const stripeLinkMutation = billingApi.createStripeLink.useMutation({
    onSuccess: async (res: { url: string }) => {
      setStripeCheckoutUrl(res.url);
      try {
        await navigator.clipboard.writeText(res.url);
        setCopiedStripe(true);
        setTimeout(() => setCopiedStripe(false), 2200);
        toast.success("Linkul de plată Stripe a fost generat și copiat.");
      } catch {
        toast.success("Linkul de plată Stripe a fost generat.");
      }
    },
    onError: (err: any) => {
      toast.error(
        err?.message || "Nu s-a putut genera linkul de plată Stripe."
      );
    },
  });

  const handleQuickChip = (ratio: number | "rest") => {
    if (ratio === "rest") {
      setAmountInput(Math.max(0, progress.remainingAmount).toFixed(2));
      return;
    }
    const base =
      progress.remainingAmount > 0 ? effectiveTotal : effectiveTotal;
    const computed = Math.min(
      progress.remainingAmount > 0 ? progress.remainingAmount : base,
      Math.round(base * ratio * 100) / 100
    );
    setAmountInput(Math.max(0, computed).toFixed(2));
  };

  const handleAddSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseFloat(String(amountInput).replace(",", "."));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      toast.error("Introdu o sumă validă mai mare decât 0.");
      return;
    }
    addMutation.mutate({
      targetType,
      targetId,
      paymentDate: paymentDate || todayIso,
      amount: Math.round(parsed * 100) / 100,
      currency: effectiveCurrency,
      method,
      reference: reference.trim() || null,
    });
  };

  const handleDownloadQr = () => {
    const dataUrl = qrQuery.data?.qrDataUrl;
    if (!dataUrl) return;
    const a = document.createElement("a");
    a.href = dataUrl;
    const safeInv = String(invoiceNumber || `factura-${targetId}`).replace(
      /[^A-Za-z0-9._-]/g,
      "_"
    );
    a.download = `QR_Plata_${safeInv}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    toast.success("Codul QR bancar a fost descărcat.");
  };

  const handleCopyStripeUrl = async () => {
    if (!stripeCheckoutUrl) return;
    try {
      await navigator.clipboard.writeText(stripeCheckoutUrl);
      setCopiedStripe(true);
      setTimeout(() => setCopiedStripe(false), 2000);
      toast.success("Linkul Stripe a fost copiat în clipboard.");
    } catch {
      toast.error("Nu s-a putut copia linkul în clipboard.");
    }
  };

  const isEmitted = targetType === "emitted";
  const paidLabel = isEmitted ? "Încasat" : "Achitat";
  const remainingLabel = isEmitted ? "Rest de încasat" : "Rest de plată";

  const stateBadge = useMemo(() => {
    if (progress.state === "paid") {
      return {
        label: isEmitted ? "Încasată integral" : "Achitată integral",
        cls: "bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300 border-emerald-500/25",
      };
    }
    if (progress.state === "partial") {
      return {
        label: isEmitted
          ? `Încasată parțial (${progress.percent}%)`
          : `Achitată parțial (${progress.percent}%)`,
        cls: "bg-amber-500/12 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300 border-amber-500/25",
      };
    }
    return {
      label: isEmitted ? "Neîncasată" : "Neachitată",
      cls: "bg-black/[0.05] text-[#636366] dark:bg-white/[0.08] dark:text-[#98989d] border-transparent",
    };
  }, [progress.state, progress.percent, isEmitted]);

  const tranches: any[] = paymentsQuery.data?.payments || [];

  return (
    <>
      <Dialog
        open={isOpen}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <DialogContent className="sm:max-w-[600px] max-h-[88vh] overflow-y-auto overscroll-contain p-0 gap-0 bg-[#f5f5f7] dark:bg-[#141416] border-black/[0.08] dark:border-white/[0.1] font-sans">
          <div className="p-4 sm:p-5 bg-white dark:bg-[#1c1c1e] border-b border-black/[0.06] dark:border-white/[0.08]">
            <DialogHeader className="text-left space-y-1">
              <div className="flex items-center gap-2 flex-wrap pr-7 min-w-0">
                <DialogTitle className="text-[18px] font-bold tracking-[-0.02em] text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums">
                  {invoiceNumber}
                </DialogTitle>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border leading-tight ${stateBadge.cls}`}
                >
                  {stateBadge.label}
                </span>
              </div>
              <DialogDescription className="text-[13px] text-[#6e6e73] dark:text-[#98989d] truncate">
                {partnerName} · Total factură{" "}
                <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums">
                  {formatMoneyRo(effectiveTotal, effectiveCurrency)}
                </span>
              </DialogDescription>
            </DialogHeader>

            {/* Visual Payment Progress Bar */}
            <div className="mt-4 rounded-2xl bg-[#f5f5f7] dark:bg-[#2c2c2e]/75 p-3.5 space-y-2.5">
              <div className="grid grid-cols-2 gap-3 min-w-0">
                <div className="min-w-0">
                  <div className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    {paidLabel}
                  </div>
                  <div className="text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums truncate">
                    {formatMoneyRo(progress.paidAmount, effectiveCurrency)}
                  </div>
                </div>
                <div className="text-right min-w-0">
                  <div className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d]">
                    {remainingLabel}
                  </div>
                  <div
                    className={`text-[16px] font-bold font-sans tabular-nums truncate ${
                      progress.remainingAmount > 0.05
                        ? "text-[#1d1d1f] dark:text-[#f5f5f7]"
                        : "text-emerald-600 dark:text-emerald-400"
                    }`}
                  >
                    {formatMoneyRo(progress.remainingAmount, effectiveCurrency)}
                  </div>
                </div>
              </div>

              <div className="h-2.5 w-full rounded-full bg-black/[0.08] dark:bg-white/[0.1] overflow-hidden">
                <div
                  className="h-full rounded-full transition-all duration-300"
                  style={{
                    width: `${Math.min(100, Math.max(0, progress.percent))}%`,
                    backgroundColor:
                      progress.state === "paid"
                        ? "#34c759"
                        : "var(--tenant-theme-color, #16a34a)",
                  }}
                />
              </div>
            </div>
          </div>

          <div className="p-4 sm:p-5 space-y-4">
            {/* Quick Add Payment Tranche Form */}
            {progress.state !== "paid" && (
              <form
                onSubmit={handleAddSubmit}
                className="apple-surface p-3.5 sm:p-4 space-y-3"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap min-w-0">
                  <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    {isEmitted
                      ? "Înregistrează încasare (parțială sau integrală)"
                      : "Înregistrează plată furnizor"}
                  </span>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleQuickChip(0.25)}
                      className="apple-pill-control h-7 px-2.5 text-[11.5px] font-semibold font-sans tabular-nums cursor-pointer touch-manipulation"
                    >
                      25%
                    </button>
                    <button
                      type="button"
                      onClick={() => handleQuickChip(0.5)}
                      className="apple-pill-control h-7 px-2.5 text-[11.5px] font-semibold font-sans tabular-nums cursor-pointer touch-manipulation"
                    >
                      50%
                    </button>
                    <button
                      type="button"
                      onClick={() => handleQuickChip("rest")}
                      className="apple-pill-control h-7 px-2.5 text-[11.5px] font-semibold font-sans tabular-nums cursor-pointer touch-manipulation"
                    >
                      Rest integral
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 min-w-0">
                  <div className="min-w-0">
                    <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                      Sumă ({effectiveCurrency})
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      required
                      value={amountInput}
                      onChange={(e) => setAmountInput(e.target.value)}
                      placeholder="0.00"
                      className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                    />
                  </div>

                  <div className="min-w-0">
                    <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                      Dată
                    </label>
                    <input
                      type="date"
                      required
                      value={paymentDate}
                      onChange={(e) => setPaymentDate(e.target.value)}
                      className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans tabular-nums touch-manipulation"
                    />
                  </div>

                  <div className="min-w-0">
                    <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                      Metodă
                    </label>
                    <select
                      value={method}
                      onChange={(e) => setMethod(e.target.value as any)}
                      className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans touch-manipulation"
                    >
                      <option value="bank">Bancă (OP)</option>
                      <option value="cash">Numerar</option>
                      <option value="card">Card</option>
                      <option value="compensare">Compensare</option>
                    </select>
                  </div>

                  <div className="min-w-0">
                    <label className="block text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] mb-1">
                      Referință / Document
                    </label>
                    <input
                      type="text"
                      value={reference}
                      onChange={(e) => setReference(e.target.value)}
                      placeholder="OP 124 / Chitanță / Notă"
                      className="apple-input w-full min-w-0 h-9 px-3 text-[16px] md:text-[13px] font-sans touch-manipulation"
                    />
                  </div>
                </div>

                <div className="flex justify-end pt-1">
                  <button
                    type="submit"
                    disabled={addMutation.isPending}
                    className="apple-btn-prominent rounded-full h-9 px-4 text-[12.5px] font-semibold text-white inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation disabled:opacity-60"
                  >
                    {addMutation.isPending ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Plus className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {isEmitted
                        ? "Salvează încasarea"
                        : "Salvează plata"}
                    </span>
                  </button>
                </div>
              </form>
            )}

            {/* Recorded Tranches List */}
            <div className="apple-surface p-3.5 sm:p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-2 min-w-0">
                <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  Tranșe înregistrate
                </span>
                <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums">
                  {tranches.length}{" "}
                  {tranches.length === 1 ? "operațiune" : "operațiuni"}
                </span>
              </div>

              {paymentsQuery.isLoading ? (
                <div className="py-6 flex items-center justify-center">
                  <Loader2 className="w-5 h-5 animate-spin text-[#6e6e73]" />
                </div>
              ) : tranches.length === 0 ? (
                <div className="py-4 text-center text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                  {progress.state === "paid"
                    ? "Factura este marcată ca achitată integral."
                    : "Nicio tranșă parțială înregistrată până acum."}
                </div>
              ) : (
                <div className="divide-y divide-black/[0.06] dark:divide-white/[0.08]">
                  {tranches.map((tr) => (
                    <div
                      key={tr.id}
                      className="py-2.5 flex items-center justify-between gap-3 min-w-0"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums">
                            {formatMoneyRo(
                              Number(tr.amount || 0),
                              tr.currency || effectiveCurrency
                            )}
                          </span>
                          <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-black/[0.05] dark:bg-white/[0.08] text-[#3a3a3c] dark:text-[#d1d1d6]">
                            {METHOD_LABELS[tr.method] || tr.method}
                          </span>
                        </div>
                        <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums truncate mt-0.5">
                          {formatDateRo(tr.paymentDate)}
                          {tr.reference ? ` · ${tr.reference}` : ""}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => setDeletePaymentId(Number(tr.id))}
                        title="Șterge tranșa"
                        aria-label="Șterge tranșa"
                        className="apple-btn-destructive-soft w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Emitted Invoice Smart Payment Channels: EPC QR + Stripe Card Link */}
            {isEmitted && progress.remainingAmount > 0.05 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
                {/* EPC / RoPay Banking QR Card */}
                <div className="apple-surface p-3.5 flex flex-col justify-between gap-3 min-w-0">
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <QrCode className="w-4 h-4 text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0" />
                      <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                        Cod QR Bancar (EPC / RoPay)
                      </span>
                    </div>
                    <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] leading-snug">
                      Clientul scanează din aplicația bancară și plătește exact{" "}
                      <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums">
                        {formatMoneyRo(
                          progress.remainingAmount,
                          effectiveCurrency
                        )}
                      </span>
                      .
                    </p>
                  </div>

                  {qrQuery.isLoading ? (
                    <div className="py-6 flex items-center justify-center">
                      <Loader2 className="w-5 h-5 animate-spin text-[#6e6e73]" />
                    </div>
                  ) : qrQuery.data?.available && qrQuery.data?.qrDataUrl ? (
                    <div className="flex flex-col items-center gap-2.5">
                      <div className="p-2 rounded-xl bg-white border border-black/[0.08] shadow-xs">
                        <img
                          src={qrQuery.data.qrDataUrl}
                          alt={`Cod QR plată ${invoiceNumber}`}
                          className="w-32 h-32 object-contain"
                        />
                      </div>
                      <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums text-center break-all">
                        {qrQuery.data.iban}
                      </div>
                      <button
                        type="button"
                        onClick={handleDownloadQr}
                        title="Descarcă codul QR"
                        aria-label="Descarcă codul QR"
                        className="apple-btn-glass w-8 h-8 rounded-full text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center cursor-pointer touch-manipulation"
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : (
                    <div className="rounded-xl bg-[#f5f5f7] dark:bg-[#2c2c2e] p-2.5 text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                      {qrQuery.data?.reason ||
                        "Adaugă IBAN-ul firmei în setări pentru generarea codului QR."}
                    </div>
                  )}
                </div>

                {/* Stripe Card Payment Link Card */}
                <div className="apple-surface p-3.5 flex flex-col justify-between gap-3 min-w-0">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <CreditCard className="w-4 h-4 text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0" />
                      <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                        Link Plată Card (Stripe)
                      </span>
                    </div>
                    <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] leading-snug">
                      Generează un link securizat Stripe Checkout pentru soldul
                      rămas de{" "}
                      <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] font-sans tabular-nums">
                        {formatMoneyRo(
                          progress.remainingAmount,
                          effectiveCurrency
                        )}
                      </span>
                      . La plată, factura se marchează automat încasată prin
                      webhook.
                    </p>
                  </div>

                  <div className="space-y-2 min-w-0">
                    {stripeCheckoutUrl && (
                      <div className="rounded-xl bg-[#f5f5f7] dark:bg-[#2c2c2e] p-2 flex items-center gap-1.5 min-w-0">
                        <span className="text-[11.5px] text-[#1d1d1f] dark:text-[#f5f5f7] truncate flex-1 min-w-0 font-sans">
                          {stripeCheckoutUrl}
                        </span>
                        <button
                          type="button"
                          onClick={handleCopyStripeUrl}
                          title="Copiază linkul Stripe"
                          aria-label="Copiază linkul Stripe"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation"
                        >
                          {copiedStripe ? (
                            <Check className="w-3.5 h-3.5 text-emerald-600" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <a
                          href={stripeCheckoutUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="Deschide pagina Stripe Checkout"
                          aria-label="Deschide pagina Stripe Checkout"
                          className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center shrink-0"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      </div>
                    )}

                    <button
                      type="button"
                      disabled={stripeLinkMutation.isPending}
                      onClick={() =>
                        stripeLinkMutation.mutate({
                          emittedInvoiceId: targetId,
                          origin:
                            typeof window !== "undefined"
                              ? window.location.origin
                              : undefined,
                        })
                      }
                      className="apple-btn-glass w-full h-9 px-3.5 rounded-full text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] inline-flex items-center justify-center gap-1.5 cursor-pointer touch-manipulation disabled:opacity-60"
                    >
                      {stripeLinkMutation.isPending ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : stripeCheckoutUrl ? (
                        <RefreshCw className="w-3.5 h-3.5" />
                      ) : (
                        <CreditCard className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {stripeCheckoutUrl
                          ? "Regenerează & Copiază Link"
                          : "Generează & Copiază Link Card"}
                      </span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Non-native Apple HIG Confirmation Dialog for Deleting a Tranche */}
      <AlertDialog
        open={deletePaymentId !== null}
        onOpenChange={(open) => {
          if (!open) setDeletePaymentId(null);
        }}
      >
        <AlertDialogContent className="font-sans">
          <AlertDialogHeader>
            <AlertDialogTitle>Ștergi această tranșă?</AlertDialogTitle>
            <AlertDialogDescription>
              Soldul rămas și statusul facturii {invoiceNumber} vor fi
              recalculate automat.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Anulează</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deletePaymentId !== null) {
                  removeMutation.mutate({ paymentId: deletePaymentId });
                }
              }}
              className="bg-[#ff3b30] hover:bg-[#d70015] text-white"
            >
              Șterge tranșa
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export default InvoicePartialPaymentsModal;
