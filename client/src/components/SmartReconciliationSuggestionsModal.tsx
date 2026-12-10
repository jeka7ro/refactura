import { useMemo, useState } from "react";
import {
  Check,
  CheckCircle2,
  FileText,
  Layers,
  Loader2,
  RefreshCw,
  Scale,
  Sparkles,
  X,
} from "lucide-react";
import { Link } from "wouter";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

export interface SmartReconciliationSuggestionsModalProps {
  open: boolean;
  onClose: () => void;
  statementId?: number | null;
  onReconciled?: () => void;
}

type CategoryFilter = "all" | "multi" | "fx";

function formatMoneyRo(
  val: number | null | undefined,
  currency = "RON"
): string {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return "—";
  return `${Number(val).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatSignedRon(val: number): string {
  const rounded = Math.round(val * 100) / 100;
  const sign = rounded > 0.004 ? "+" : rounded < -0.004 ? "-" : "";
  const absStr = Math.abs(rounded).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sign}${absStr} RON`;
}

function formatRateRo(rate: number | null | undefined): string {
  if (!rate || !Number.isFinite(rate)) return "";
  return rate.toLocaleString("ro-RO", {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  });
}

function formatIsoDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function getInvoiceHref(table: string, id: number): string {
  if (table === "emitted") return `/facturi-emise-nou/view/${id}`;
  if (table === "reinvoice") return `/re-facturi/${id}`;
  return `/facturi-primite/${id}`;
}

export default function SmartReconciliationSuggestionsModal({
  open,
  onClose,
  statementId,
  onReconciled,
}: SmartReconciliationSuggestionsModalProps) {
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>("all");
  const [applyingTxId, setApplyingTxId] = useState<number | null>(null);

  const utils = trpc.useUtils();

  const proposalsQuery =
    trpc.bankStatements.smartReconciliationProposals.useQuery(
      statementId && statementId > 0 ? { statementId } : undefined,
      {
        enabled: open,
        refetchOnWindowFocus: false,
      }
    );

  const invalidateAllReconciliationViews = async () => {
    await Promise.all([
      utils.bankStatements.smartReconciliationProposals.invalidate(),
      utils.bankStatements.list.invalidate(),
      utils.bankStatements.listTransactions.invalidate(),
      utils.bankStatements.getDetails.invalidate(),
      utils.accountantPortal.getData.invalidate(),
      utils.emittedInvoice.list.invalidate(),
      utils.invoiceArchive.list.invalidate(),
      utils.invoiceArchive.stats.invalidate(),
      utils.reinvoice.list.invalidate(),
    ]);
  };

  const rescanMutation = trpc.bankStatements.reconcileInvoices.useMutation({
    onSuccess: async (res) => {
      await invalidateAllReconciliationViews();
      await proposalsQuery.refetch();
      onReconciled?.();
      if (res.newlyMarkedCount > 0) {
        toast.success(
          `Rescanare completă: ${res.newlyMarkedCount} ${
            res.newlyMarkedCount === 1
              ? "factură bifată automat"
              : "facturi bifate automat"
          }.`
        );
      } else {
        toast.success("Tranzacțiile și cursurile BNR au fost rescanate la zi.");
      }
    },
    onError: (err) => toast.error(err.message),
  });

  const applyOneMutation =
    trpc.bankStatements.applySmartReconciliation.useMutation({
      onSuccess: async (res) => {
        setApplyingTxId(null);
        await invalidateAllReconciliationViews();
        onReconciled?.();
        const fxSuffix =
          res.fxSagaAccount && Math.abs(res.fxDiffRon || 0) >= 0.01
            ? ` · ${formatSignedRon(res.fxDiffRon)} pe Cont ${res.fxSagaAccount}`
            : "";
        toast.success(
          `Reconciliat cu succes: ${res.reconciledCount} ${
            res.reconciledCount === 1 ? "factură" : "facturi"
          }${fxSuffix}.`
        );
      },
      onError: (err) => {
        setApplyingTxId(null);
        toast.error(err.message);
      },
    });

  const applyAllMutation =
    trpc.bankStatements.applyAllSmartReconciliations.useMutation({
      onSuccess: async (res) => {
        await invalidateAllReconciliationViews();
        onReconciled?.();
        toast.success(
          `${res.appliedProposals} ${
            res.appliedProposals === 1
              ? "reconciliere aplicată"
              : "reconcilieri aplicate"
          } (${res.reconciledInvoicesCount} ${
            res.reconciledInvoicesCount === 1 ? "factură" : "facturi"
          } marcate achitate).`
        );
      },
      onError: (err) => toast.error(err.message),
    });

  const allProposals = proposalsQuery.data?.proposals || [];
  const multiCount = proposalsQuery.data?.summary?.multiInvoiceCount || 0;
  const fxCount = proposalsQuery.data?.summary?.fxDiffCount || 0;

  const visibleProposals = useMemo(() => {
    if (categoryFilter === "multi") {
      return allProposals.filter(
        (p: any) =>
          p.kind === "multi_invoice" || p.kind === "multi_invoice_fx"
      );
    }
    if (categoryFilter === "fx") {
      return allProposals.filter(
        (p: any) => p.kind === "fx_diff" || p.kind === "multi_invoice_fx"
      );
    }
    return allProposals;
  }, [allProposals, categoryFilter]);

  const isBusy =
    applyOneMutation.isPending ||
    applyAllMutation.isPending ||
    rescanMutation.isPending;

  const handleApplySingle = (proposal: any) => {
    setApplyingTxId(proposal.transaction.id);
    applyOneMutation.mutate({
      transactionId: proposal.transaction.id,
      invoices: proposal.invoices.map((inv: any) => ({
        invoiceTable: inv.invoiceTable,
        invoiceId: inv.invoiceId,
      })),
    });
  };

  const handleApplyAllVisible = () => {
    if (visibleProposals.length === 0) return;
    applyAllMutation.mutate({
      proposals: visibleProposals.slice(0, 50).map((p: any) => ({
        transactionId: p.transaction.id,
        invoices: p.invoices.map((inv: any) => ({
          invoiceTable: inv.invoiceTable,
          invoiceId: inv.invoiceId,
        })),
      })),
    });
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        className="sm:max-w-3xl p-0 gap-0 overflow-hidden rounded-[22px] max-h-[calc(100dvh-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px)-24px)] sm:max-h-[88vh] flex flex-col bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.11] overscroll-contain"
      >
        {/* Pinned Non-Wrapping Header */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-black/[0.06] dark:border-white/[0.08] flex items-start justify-between gap-3 shrink-0">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              <span className="w-7 h-7 rounded-full bg-emerald-500/12 dark:bg-emerald-400/15 text-emerald-600 dark:text-emerald-400 inline-flex items-center justify-center shrink-0">
                <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
              </span>
              <DialogTitle className="text-[16px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                Reconciliere Smart · Multi-Factură & Curs BNR
              </DialogTitle>
            </div>
            <DialogDescription className="text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-1 leading-snug">
              Împerechere 1 OP → N facturi grupate și decontări în valută cu clasificare contabilă SAGA Cont 665 / 765.
            </DialogDescription>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => rescanMutation.mutate()}
              disabled={isBusy || proposalsQuery.isFetching}
              title="Rescanează tranzacțiile și cursurile BNR"
              aria-label="Rescanează tranzacțiile și cursurile BNR"
              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer disabled:opacity-50"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${
                  rescanMutation.isPending || proposalsQuery.isFetching
                    ? "animate-spin"
                    : ""
                }`}
                aria-hidden="true"
              />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="Închide"
              aria-label="Închide"
              className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Summary Filter Pills & Batch Action */}
        <div className="px-4 sm:px-5 py-2.5 bg-[#fafafa]/90 dark:bg-white/[0.025] border-b border-black/[0.05] dark:border-white/[0.07] flex items-center justify-between gap-2 flex-wrap shrink-0">
          <div className="flex items-center gap-1.5 flex-wrap min-w-0 font-sans tabular-nums">
            <button
              type="button"
              onClick={() => setCategoryFilter("all")}
              className={`px-3 py-1.5 rounded-full text-[11.5px] font-semibold transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
                categoryFilter === "all"
                  ? "bg-[#1d1d1f] text-white dark:bg-[#f5f5f7] dark:text-[#1d1d1f]"
                  : "bg-black/[0.045] hover:bg-black/[0.08] text-[#3a3a3c] dark:bg-white/[0.08] dark:hover:bg-white/[0.13] dark:text-[#ebebf5]"
              }`}
            >
              <span>Toate</span>
              <span className="opacity-80">({allProposals.length})</span>
            </button>

            <button
              type="button"
              onClick={() => setCategoryFilter("multi")}
              className={`px-3 py-1.5 rounded-full text-[11.5px] font-semibold transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
                categoryFilter === "multi"
                  ? "bg-[#1d1d1f] text-white dark:bg-[#f5f5f7] dark:text-[#1d1d1f]"
                  : "bg-black/[0.045] hover:bg-black/[0.08] text-[#3a3a3c] dark:bg-white/[0.08] dark:hover:bg-white/[0.13] dark:text-[#ebebf5]"
              }`}
            >
              <Layers className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span>Plăți Grupate (1 OP → N Facturi)</span>
              <span className="opacity-80">({multiCount})</span>
            </button>

            <button
              type="button"
              onClick={() => setCategoryFilter("fx")}
              className={`px-3 py-1.5 rounded-full text-[11.5px] font-semibold transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
                categoryFilter === "fx"
                  ? "bg-[#1d1d1f] text-white dark:bg-[#f5f5f7] dark:text-[#1d1d1f]"
                  : "bg-black/[0.045] hover:bg-black/[0.08] text-[#3a3a3c] dark:bg-white/[0.08] dark:hover:bg-white/[0.13] dark:text-[#ebebf5]"
              }`}
            >
              <Scale className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span>Diferențe Curs BNR (Cont 665 / 765)</span>
              <span className="opacity-80">({fxCount})</span>
            </button>
          </div>

          {visibleProposals.length > 1 && (
            <button
              type="button"
              onClick={handleApplyAllVisible}
              disabled={isBusy}
              className="apple-btn-prominent h-8 px-3.5 rounded-full inline-flex items-center gap-1.5 text-[12px] font-semibold text-white font-sans tabular-nums cursor-pointer disabled:opacity-50 shrink-0"
            >
              {applyAllMutation.isPending ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>Reconciliază toate ({visibleProposals.length})</span>
            </button>
          )}
        </div>

        {/* Scrollable Proposals Body */}
        <div className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-3 overscroll-contain">
          {proposalsQuery.isLoading ? (
            <div className="py-16 flex flex-col items-center justify-center gap-2.5 text-[#6e6e73] dark:text-[#98989d]">
              <Loader2 className="w-6 h-6 animate-spin" />
              <span className="text-[12.5px]">
                Se analizează extrasele bancare și cursurile BNR...
              </span>
            </div>
          ) : visibleProposals.length === 0 ? (
            <div className="py-12 px-4 text-center space-y-3">
              <div className="w-11 h-11 rounded-full bg-emerald-500/12 dark:bg-emerald-400/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-5 h-5" aria-hidden="true" />
              </div>
              <div className="space-y-1 max-w-md mx-auto">
                <div className="text-[14px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                  {allProposals.length === 0
                    ? "Toate plățile grupate și diferențele de curs BNR sunt reconciliate la zi."
                    : "Nicio propunere în categoria selectată."}
                </div>
                <p className="text-[12px] text-[#6e6e73] dark:text-[#98989d] leading-relaxed">
                  {allProposals.length === 0
                    ? "Poți lansa o rescanare proaspătă după încărcarea de extrase noi sau actualizarea facturilor din SPV."
                    : "Comută pe filtrul „Toate” pentru a vedea celelalte propuneri disponibile."}
                </p>
              </div>
              <div className="pt-1">
                {allProposals.length === 0 ? (
                  <button
                    type="button"
                    onClick={() => rescanMutation.mutate()}
                    disabled={isBusy || proposalsQuery.isFetching}
                    className="apple-btn-glass h-8 px-4 rounded-full inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${
                        rescanMutation.isPending ? "animate-spin" : ""
                      }`}
                      aria-hidden="true"
                    />
                    <span>Rescanează acum</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setCategoryFilter("all")}
                    className="apple-btn-glass h-8 px-4 rounded-full inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer"
                  >
                    <span>Vezi toate ({allProposals.length})</span>
                  </button>
                )}
              </div>
            </div>
          ) : (
            visibleProposals.map((proposal: any) => {
              const tx = proposal.transaction;
              const isCredit = tx.direction === "credit";
              const isMulti = proposal.invoices.length > 1;
              const hasFx =
                Boolean(proposal.fxSagaAccount) &&
                Math.abs(Number(proposal.fxDiffRon || 0)) >= 0.01;
              const isGain765 = proposal.fxSagaAccount === "765";
              const isThisApplying =
                applyOneMutation.isPending && applyingTxId === tx.id;

              return (
                <div
                  key={proposal.proposalId}
                  className="rounded-[16px] border border-black/[0.07] dark:border-white/[0.09] bg-[#fafafa]/70 dark:bg-[#242426] p-3.5 sm:p-4 space-y-3 transition-colors"
                >
                  {/* Top Row: Bank Transaction & Action Button */}
                  <div className="flex items-start justify-between gap-3 flex-wrap sm:flex-nowrap">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap font-sans tabular-nums">
                        {isMulti && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-blue-500/10 text-blue-700 dark:bg-blue-400/15 dark:text-blue-300 border border-blue-500/20">
                            <Layers className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                            <span>OP Grupat · {proposal.invoices.length} facturi</span>
                          </span>
                        )}
                        {hasFx && (
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold border ${
                              isGain765
                                ? "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300 border-emerald-500/25"
                                : "bg-amber-500/10 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300 border-amber-500/25"
                            }`}
                          >
                            <Scale className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                            <span>
                              Diferență curs BNR · Cont {proposal.fxSagaAccount}
                            </span>
                          </span>
                        )}
                        {!isMulti && !hasFx && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-black/[0.05] dark:bg-white/[0.09] text-[#3a3a3c] dark:text-[#ebebf5]">
                            <span>Decontare valută la curs BNR</span>
                          </span>
                        )}
                        <span className="text-[11px] text-[#6e6e73] dark:text-[#98989d]">
                          Încredere {proposal.confidence}%
                        </span>
                      </div>

                      <div className="flex items-baseline gap-x-2 gap-y-0.5 flex-wrap min-w-0 font-sans tabular-nums">
                        <span className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                          {tx.counterparty ||
                            (isCredit ? "Încasare bancară" : "Plată bancară")}
                        </span>
                        <span className="text-[12px] text-[#6e6e73] dark:text-[#98989d]">
                          {formatIsoDateRo(tx.txDate)} · {tx.bankName}
                        </span>
                        {tx.counterpartyCui && (
                          <span className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d]">
                            · CUI {tx.counterpartyCui}
                          </span>
                        )}
                      </div>

                      {(tx.reference || tx.rawDescription) && (
                        <p className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] line-clamp-2 break-words">
                          {tx.reference || tx.rawDescription}
                        </p>
                      )}
                    </div>

                    <div className="flex sm:flex-col items-center sm:items-end justify-between w-full sm:w-auto gap-2 shrink-0 font-sans tabular-nums">
                      <div
                        className={`text-[15px] font-bold ${
                          isCredit
                            ? "text-emerald-600 dark:text-emerald-400"
                            : "text-[#1d1d1f] dark:text-[#f5f5f7]"
                        }`}
                      >
                        {isCredit ? "+" : "-"}
                        {formatMoneyRo(tx.amount, tx.currency)}
                      </div>

                      <button
                        type="button"
                        onClick={() => handleApplySingle(proposal)}
                        disabled={isBusy}
                        className="apple-btn-prominent h-8 px-3.5 rounded-full inline-flex items-center gap-1.5 text-[12px] font-semibold text-white cursor-pointer disabled:opacity-50"
                      >
                        {isThisApplying ? (
                          <Loader2
                            className="w-3.5 h-3.5 animate-spin"
                            aria-hidden="true"
                          />
                        ) : (
                          <Check className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                        <span>Reconciliază</span>
                      </button>
                    </div>
                  </div>

                  {/* Middle: Matched Invoices List (1..6) */}
                  <div className="rounded-[12px] bg-white dark:bg-[#1c1c1e] border border-black/[0.05] dark:border-white/[0.07] divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                    {proposal.invoices.map((inv: any) => (
                      <div
                        key={`${inv.invoiceTable}:${inv.invoiceId}`}
                        className="px-3 py-2 flex items-center justify-between gap-2.5 text-[12px] font-sans tabular-nums"
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          <FileText
                            className="w-3.5 h-3.5 text-[#6e6e73] dark:text-[#98989d] shrink-0"
                            aria-hidden="true"
                          />
                          <Link
                            href={getInvoiceHref(inv.invoiceTable, inv.invoiceId)}
                            onClick={() => onClose()}
                            className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] hover:text-[#0071e3] dark:hover:text-[#0a84ff] truncate cursor-pointer"
                          >
                            {inv.invoiceNumber}
                          </Link>
                          {inv.partnerName && (
                            <span className="text-[#6e6e73] dark:text-[#98989d] truncate hidden sm:inline">
                              · {inv.partnerName}
                            </span>
                          )}
                          {inv.issueDate && (
                            <span className="text-[#8e8e93] shrink-0">
                              · {formatIsoDateRo(inv.issueDate)}
                            </span>
                          )}
                        </div>

                        <div className="text-right shrink-0">
                          <span className="font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                            {formatMoneyRo(inv.amount, inv.currency)}
                          </span>
                          {inv.currency !== "RON" && inv.fxInvoiceRate && (
                            <span className="text-[11px] text-[#6e6e73] dark:text-[#98989d] ml-1.5 hidden sm:inline">
                              ({formatMoneyRo(inv.bookValueRon, "RON")} @{" "}
                              {formatRateRo(inv.fxInvoiceRate)})
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Accounting FX Pill & Totals Footer */}
                  <div className="flex items-center justify-between gap-2 flex-wrap pt-0.5 font-sans tabular-nums text-[11.5px]">
                    <div className="text-[#6e6e73] dark:text-[#98989d] min-w-0">
                      <span>
                        Total facturi:{" "}
                        <strong className="text-[#1d1d1f] dark:text-[#f5f5f7]">
                          {proposal.invoicesCurrency !== "MIXED"
                            ? formatMoneyRo(
                                proposal.totalInvoicesOriginal,
                                proposal.invoicesCurrency
                              )
                            : formatMoneyRo(proposal.expectedRon, "RON")}
                        </strong>
                      </span>
                      {proposal.invoicesCurrency !== "RON" &&
                        proposal.invoicesCurrency !== "MIXED" && (
                          <span>
                            {" "}
                            (valoare contabilă{" "}
                            {formatMoneyRo(proposal.expectedRon, "RON")}
                            {proposal.fxSettlementRate
                              ? ` · curs decontare ${formatRateRo(
                                  proposal.fxSettlementRate
                                )}`
                              : ""}
                            )
                          </span>
                        )}
                    </div>

                    {hasFx && (
                      <div
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
                          isGain765
                            ? "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300 border-emerald-500/25"
                            : "bg-amber-500/10 text-amber-800 dark:bg-amber-400/15 dark:text-amber-300 border-amber-500/25"
                        }`}
                      >
                        <span>
                          {formatSignedRon(proposal.fxDiffRon)} · Cont{" "}
                          {proposal.fxSagaAccount} (
                          {isGain765
                            ? "Venit diferență curs BNR"
                            : "Cheltuială diferență curs BNR"}
                          )
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer when multiple proposals exist */}
        {visibleProposals.length > 1 && (
          <div className="px-4 sm:px-5 py-3 border-t border-black/[0.06] dark:border-white/[0.08] bg-[#fafafa]/90 dark:bg-white/[0.02] flex items-center justify-between gap-3 shrink-0 font-sans tabular-nums">
            <span className="text-[12px] text-[#6e6e73] dark:text-[#98989d] truncate">
              {visibleProposals.length} propuneri pregătite pentru reconciliere
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onClose}
                className="apple-btn-glass h-8 px-3.5 rounded-full text-[12px] font-semibold text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
              >
                Închide
              </button>
              <button
                type="button"
                onClick={handleApplyAllVisible}
                disabled={isBusy}
                className="apple-btn-prominent h-8 px-4 rounded-full inline-flex items-center gap-1.5 text-[12px] font-semibold text-white cursor-pointer disabled:opacity-50"
              >
                {applyAllMutation.isPending ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>Reconciliază toate ({visibleProposals.length})</span>
              </button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
