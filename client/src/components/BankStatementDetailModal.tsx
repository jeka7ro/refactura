import { useEffect, useMemo, useRef, useState } from "react";
import {
  Loader2,
  X,
  Eye,
  Download,
  FileText,
  Printer,
  Sparkles,
  Check,
  Clock,
  RefreshCw,
} from "lucide-react";
import { Link } from "wouter";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";
import { formatStatementPeriodLabel } from "@/lib/statementMonthGroups";
import { printSingleBankStatement } from "@/components/BankStatementPrintQueueModal";

export interface PendingBalanceNoticeMeta {
  id: number;
  bankName: string;
  iban?: string | null;
  currency: string;
  deltaAmount: number;
  previousBalance: number;
  newBalance: number;
  createdAt?: string | null;
}

interface BankStatementDetailModalProps {
  statementId: number | null;
  highlightTransactionId?: number | null;
  highlightTransactionIds?: number[] | null;
  pendingBalanceNotice?: PendingBalanceNoticeMeta | null;
  onClose: () => void;
  onOpenPdf?: (doc: { title: string; pdfUrl: string; filename?: string }) => void;
  onDownloadFile?: (stmt: any) => void;
  onPendingSynced?: (notifId: number) => void;
}

function extractPosMerchantFromRaw(raw?: string | null): string | null {
  const s = String(raw || "").trim();
  if (!s) return null;
  const m = s.match(
    /\b20\d{2}[.\-/]\d{2}[.\-/]\d{2}\s+(.+?)\s+(?:CUMPARARE\s+PRIN\s+POS|PLATA\s+POS|POS\s+PURCHASE|ECOMMERCE)\b/i
  );
  if (m?.[1]) {
    const clean = m[1].replace(/\s+/g, " ").trim();
    if (clean.length >= 2) return clean;
  }
  return null;
}

function formatMoney(val: number | null | undefined, currency = "RON"): string {
  if (val === null || val === undefined || isNaN(Number(val))) return "—";
  return `${Number(val).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${currency}`;
}

function formatIsoDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatSignedFxRon(val: number): string {
  const rounded = Math.round(val * 100) / 100;
  const sign = rounded > 0.004 ? "+" : rounded < -0.004 ? "-" : "";
  const absStr = Math.abs(rounded).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sign}${absStr} RON`;
}

function getInvoiceRouteHref(table: string, id: number): string {
  if (table === "emitted") return `/facturi-emise-nou/view/${id}`;
  if (table === "reinvoice") return `/re-facturi/${id}`;
  return `/facturi-primite/${id}`;
}

const OP_TYPE_LABELS: Record<string, string> = {
  incasare: "Încasare",
  plata: "Plată",
  card: "Card POS",
  comision: "Comision",
  schimb_valutar: "Schimb valutar",
};

export default function BankStatementDetailModal({
  statementId,
  highlightTransactionId,
  highlightTransactionIds,
  pendingBalanceNotice,
  onClose,
  onOpenPdf,
  onDownloadFile,
  onPendingSynced,
}: BankStatementDetailModalProps) {
  const modalBodyRef = useRef<HTMLDivElement>(null);
  const [applyingTxId, setApplyingTxId] = useState<number | null>(null);
  const utils = trpc.useUtils();

  const highlightedTxIdSet = useMemo(() => {
    const set = new Set<number>();
    if (highlightTransactionId && Number(highlightTransactionId) > 0) {
      set.add(Number(highlightTransactionId));
    }
    if (Array.isArray(highlightTransactionIds)) {
      for (const id of highlightTransactionIds) {
        if (Number(id) > 0) set.add(Number(id));
      }
    }
    return set;
  }, [highlightTransactionId, highlightTransactionIds]);

  const obSyncNowMut = trpc.openBanking.syncNow.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.bankStatements.getDetails.invalidate(),
        utils.bankStatements.list.invalidate(),
        utils.bankStatements.listTransactions.invalidate(),
        utils.bankStatements.accountBalances.invalidate(),
        utils.openBanking.listNotifications.invalidate(),
        utils.openBanking.getStatus.invalidate(),
      ]);
      if (pendingBalanceNotice?.id && onPendingSynced) {
        onPendingSynced(pendingBalanceNotice.id);
      }
      toast.success("Contul bancar PSD2 a fost sincronizat la zi.");
    },
    onError: (err) => {
      toast.error(err?.message || "Sincronizarea PSD2 nu a putut fi efectuată.");
    },
  });

  const { data, isLoading } = trpc.bankStatements.getDetails.useQuery(
    { id: statementId ?? 0 },
    { enabled: Boolean(statementId && statementId > 0) }
  );

  const smartProposalsQuery =
    trpc.bankStatements.smartReconciliationProposals.useQuery(
      { statementId: statementId ?? 0 },
      {
        enabled: Boolean(statementId && statementId > 0),
        refetchOnWindowFocus: false,
      }
    );

  const invalidateAfterSmartReconcile = async () => {
    await Promise.all([
      utils.bankStatements.getDetails.invalidate(),
      utils.bankStatements.smartReconciliationProposals.invalidate(),
      utils.bankStatements.list.invalidate(),
      utils.bankStatements.listTransactions.invalidate(),
      utils.accountantPortal.getData.invalidate(),
      utils.emittedInvoice.list.invalidate(),
      utils.invoiceArchive.list.invalidate(),
      utils.invoiceArchive.stats.invalidate(),
      utils.reinvoice.list.invalidate(),
    ]);
  };

  const applyOneSmartMutation =
    trpc.bankStatements.applySmartReconciliation.useMutation({
      onSuccess: async (res) => {
        setApplyingTxId(null);
        await invalidateAfterSmartReconcile();
        const fxInfo =
          res.fxSagaAccount && Math.abs(res.fxDiffRon || 0) >= 0.01
            ? ` (${formatSignedFxRon(res.fxDiffRon)} → Cont ${res.fxSagaAccount})`
            : "";
        toast.success(
          `Reconciliat: ${res.reconciledCount} ${
            res.reconciledCount === 1 ? "factură" : "facturi"
          }${fxInfo}.`
        );
      },
      onError: (err) => {
        setApplyingTxId(null);
        toast.error(err.message);
      },
    });

  const applyAllSmartMutation =
    trpc.bankStatements.applyAllSmartReconciliations.useMutation({
      onSuccess: async (res) => {
        await invalidateAfterSmartReconcile();
        toast.success(
          `${res.appliedProposals} ${
            res.appliedProposals === 1
              ? "propunere reconciliată"
              : "propuneri reconciliate"
          } (${res.reconciledInvoicesCount} ${
            res.reconciledInvoicesCount === 1 ? "factură" : "facturi"
          }).`
        );
      },
      onError: (err) => toast.error(err.message),
    });

  const statementProposals = smartProposalsQuery.data?.proposals || [];
  const proposalByTxId = useMemo(() => {
    const map = new Map<number, any>();
    for (const p of statementProposals) {
      map.set(Number(p.transaction.id), p);
    }
    return map;
  }, [statementProposals]);

  useEffect(() => {
    if (!statementId) return;
    let upperDialogOpenAtKeyStart = false;
    const handleCapture = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        upperDialogOpenAtKeyStart = Boolean(
          document.querySelector('[data-slot="dialog-content"][data-state="open"]')
        );
      }
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (ev.defaultPrevented || upperDialogOpenAtKeyStart) {
        upperDialogOpenAtKeyStart = false;
        return;
      }
      ev.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", handleCapture, true);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleCapture, true);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [statementId, onClose]);

  useEffect(() => {
    if (!statementId || !data) return;
    const raf = requestAnimationFrame(() => {
      if (highlightedTxIdSet.size > 0 && data.transactions?.length) {
        let targetEl: HTMLElement | null = null;
        for (const txId of Array.from(highlightedTxIdSet)) {
          const candidates = Array.from(
            modalBodyRef.current?.querySelectorAll(`[data-tx-id="${txId}"]`) ||
              []
          ) as HTMLElement[];
          const visible =
            candidates.find((el) => el.offsetParent !== null) || candidates[0];
          if (visible) {
            targetEl = visible;
            break;
          }
        }
        if (targetEl && "scrollIntoView" in targetEl) {
          targetEl.scrollIntoView({
            behavior: "smooth",
            block: "center",
          });
          return;
        }
      }
      if (pendingBalanceNotice) {
        const pendingEl = modalBodyRef.current?.querySelector(
          '[data-pending-balance-notice="1"]'
        ) as HTMLElement | null;
        if (pendingEl && "scrollIntoView" in pendingEl) {
          pendingEl.scrollIntoView({
            behavior: "smooth",
            block: "center",
          });
        }
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [statementId, highlightedTxIdSet, pendingBalanceNotice, data]);

  if (!statementId) return null;

  const stmt = data?.statement;
  const header = data?.header;
  const transactions = data?.transactions || [];
  const currency = stmt?.currency || "RON";
  const fileTypeLower = String(stmt?.fileType || "").toLowerCase();
  const isPdf = fileTypeLower === "pdf";
  const isPsd2 = fileTypeLower === "psd2";

  const handleFallbackDownload = async (s: any) => {
    try {
      const token = localStorage.getItem("authToken");
      const res = await fetch(`/api/pdf/bank-statement/${s.id}?download=1`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        credentials: "include",
      });
      if (!res.ok) throw new Error("Fișier indisponibil");
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      const rawName =
        s.fileName || `Extras_${s.bankName}_${s.statementMonth}`;
      a.download =
        String(s.fileType || "").toLowerCase() === "psd2" &&
        !rawName.toLowerCase().endsWith(".pdf")
          ? `${rawName}.pdf`
          : rawName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(blobUrl);
      toast.success("Extras descărcat!");
    } catch (err: any) {
      toast.error(err?.message || "Eroare la descărcarea extrasului");
    }
  };

  const computedCredit = transactions.reduce(
    (sum: number, t: any) => sum + (t.credit || 0),
    0
  );
  const computedDebit = transactions.reduce(
    (sum: number, t: any) => sum + (t.debit || 0),
    0
  );
  const displayCredit =
    stmt?.totalCredit !== null && stmt?.totalCredit !== undefined
      ? stmt.totalCredit
      : computedCredit;
  const displayDebit =
    stmt?.totalDebit !== null && stmt?.totalDebit !== undefined
      ? stmt.totalDebit
      : computedDebit;

  const isSmartBusy =
    applyOneSmartMutation.isPending || applyAllSmartMutation.isPending;

  const handleApplyProposal = (proposal: any) => {
    setApplyingTxId(Number(proposal.transaction.id));
    applyOneSmartMutation.mutate({
      transactionId: Number(proposal.transaction.id),
      invoices: proposal.invoices.map((i: any) => ({
        invoiceTable: i.invoiceTable,
        invoiceId: Number(i.invoiceId),
      })),
    });
  };

  const handleApplyAllStatementProposals = () => {
    if (statementProposals.length === 0) return;
    applyAllSmartMutation.mutate({
      proposals: statementProposals.slice(0, 50).map((p: any) => ({
        transactionId: Number(p.transaction.id),
        invoices: p.invoices.map((i: any) => ({
          invoiceTable: i.invoiceTable,
          invoiceId: Number(i.invoiceId),
        })),
      })),
    });
  };

  const renderMatchedInvoicePills = (matchedInvoice: any, mobile = false) => {
    if (!matchedInvoice) return null;
    const multiList =
      Array.isArray(matchedInvoice.matchedInvoices) &&
      matchedInvoice.matchedInvoices.length > 1
        ? matchedInvoice.matchedInvoices
        : null;
    const prefix = matchedInvoice.direction === "in" ? "Achitat" : "Încasat";
    const hasFx =
      Boolean(matchedInvoice.fxSagaAccount) &&
      matchedInvoice.fxDiffRon !== null &&
      matchedInvoice.fxDiffRon !== undefined &&
      Math.abs(Number(matchedInvoice.fxDiffRon)) >= 0.01;
    const isGain765 = matchedInvoice.fxSagaAccount === "765";
    const sizeCls = mobile
      ? "px-2.5 py-1 text-[11px]"
      : "px-2 py-0.5 text-[10.5px]";
    const iconCls = mobile ? "w-3 h-3" : "w-2.5 h-2.5";

    return (
      <div className="flex items-center gap-1 flex-wrap font-sans tabular-nums">
        {multiList ? (
          multiList.map((item: any, iIdx: number) => (
            <Link
              key={`${item.invoiceTable}:${item.invoiceId}`}
              href={getInvoiceRouteHref(item.invoiceTable, item.invoiceId)}
              onClick={() => onClose()}
              className={`inline-flex items-center gap-1 ${sizeCls} rounded-full font-medium leading-none tabular-nums bg-black/[0.045] hover:bg-black/[0.08] text-[#1d1d1f] border border-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.13] dark:text-[#f5f5f7] dark:border-white/[0.13] transition-colors cursor-pointer`}
              title={`OP Grupat (${multiList.length} facturi) — deschide ${item.invoiceNumber}`}
            >
              <FileText
                className={`${iconCls} shrink-0 opacity-75`}
                aria-hidden="true"
              />
              <span>
                {iIdx === 0
                  ? `${prefix} (${multiList.length}): ${item.invoiceNumber}`
                  : `+ ${item.invoiceNumber}`}
              </span>
            </Link>
          ))
        ) : (
          <Link
            href={getInvoiceRouteHref(
              matchedInvoice.invoiceTable,
              matchedInvoice.invoiceId
            )}
            onClick={() => onClose()}
            className={`inline-flex items-center gap-1 ${sizeCls} rounded-full font-medium leading-none tabular-nums bg-black/[0.045] hover:bg-black/[0.08] text-[#1d1d1f] border border-black/[0.09] dark:bg-white/[0.08] dark:hover:bg-white/[0.13] dark:text-[#f5f5f7] dark:border-white/[0.13] transition-colors cursor-pointer`}
            title="Factură bifată automat pe baza acestei tranzacții"
          >
            <FileText
              className={`${iconCls} shrink-0 opacity-75`}
              aria-hidden="true"
            />
            <span>
              {prefix}: {matchedInvoice.invoiceNumber}
            </span>
          </Link>
        )}

        {hasFx && (
          <span
            className={`inline-flex items-center ${sizeCls} rounded-full font-semibold leading-none tabular-nums border ${
              isGain765
                ? "bg-emerald-500/10 text-emerald-700 border-emerald-500/25 dark:bg-emerald-400/15 dark:text-emerald-300"
                : "bg-amber-500/10 text-amber-800 border-amber-500/25 dark:bg-amber-400/15 dark:text-amber-300"
            }`}
            title={
              isGain765
                ? "Cont SAGA 765 — Venituri din diferențe de curs valutar BNR"
                : "Cont SAGA 665 — Cheltuieli din diferențe de curs valutar BNR"
            }
          >
            {formatSignedFxRon(Number(matchedInvoice.fxDiffRon))} · Cont{" "}
            {matchedInvoice.fxSagaAccount}
          </span>
        )}
      </div>
    );
  };

  const renderInlineTxProposal = (txId: number) => {
    const proposal = proposalByTxId.get(Number(txId));
    if (!proposal) return null;
    const invSummary = proposal.invoices
      .slice(0, 2)
      .map((i: any) => i.invoiceNumber)
      .join(" + ");
    const extraCount =
      proposal.invoices.length > 2 ? ` (+${proposal.invoices.length - 2})` : "";
    const hasFx =
      Boolean(proposal.fxSagaAccount) &&
      Math.abs(Number(proposal.fxDiffRon || 0)) >= 0.01;
    const isApplying =
      applyOneSmartMutation.isPending && applyingTxId === Number(txId);

    return (
      <div className="mt-1.5 flex items-center gap-1.5 flex-wrap font-sans tabular-nums">
        <button
          type="button"
          onClick={() => handleApplyProposal(proposal)}
          disabled={isSmartBusy}
          title={`Reconciliază în 1 click: ${invSummary}${extraCount}${
            hasFx
              ? ` (${formatSignedFxRon(proposal.fxDiffRon)} → Cont ${proposal.fxSagaAccount})`
              : ""
          }`}
          aria-label={`Reconciliază ${invSummary}${extraCount}`}
          className="apple-btn-prominent w-7 h-7 rounded-full inline-flex items-center justify-center text-white shrink-0 cursor-pointer disabled:opacity-50"
        >
          {isApplying ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
          )}
        </button>
        <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 dark:bg-emerald-400/15 border border-emerald-500/20 px-2 py-0.5 rounded-full">
          Propunere Smart: {invSummary}
          {extraCount}
          {hasFx
            ? ` · ${formatSignedFxRon(proposal.fxDiffRon)} (Cont ${proposal.fxSagaAccount})`
            : ""}
        </span>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/70 backdrop-blur-sm px-2.5 pt-[max(env(safe-area-inset-top,0px)+10px,12px)] pb-[max(env(safe-area-inset-bottom,0px)+10px,12px)] sm:p-5 overscroll-contain"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white dark:bg-[#1c1c1e] border border-black/[0.08] dark:border-white/[0.10] rounded-[22px] shadow-2xl w-full max-w-6xl max-h-[calc(100dvh-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px)-20px)] sm:max-h-[92vh] flex flex-col overflow-hidden overscroll-contain">
        {/* Header */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-black/[0.06] dark:border-white/[0.08] flex items-start justify-between gap-2.5 sm:gap-3 shrink-0">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="text-[15.5px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                {stmt
                  ? `${stmt.bankName} — ${formatStatementPeriodLabel(
                      stmt.periodStart,
                      stmt.periodEnd,
                      stmt.statementMonth
                    )}`
                  : "Detalii extras de cont"}
              </h2>
              {stmt?.currency && (
                <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-[#f2f2f7] dark:bg-[#2c2c2e] text-[#1d1d1f] dark:text-[#f5f5f7] tabular-nums shrink-0">
                  {stmt.currency}
                </span>
              )}
            </div>
            {stmt && (
              <div className="text-[11.5px] sm:text-[12px] text-[#6e6e73] dark:text-[#98989d] mt-0.5 flex items-center gap-x-2 gap-y-0.5 flex-wrap tabular-nums min-w-0">
                {stmt.iban && (
                  <span className="truncate max-w-full">IBAN: {stmt.iban}</span>
                )}
                {header?.companyName && (
                  <span className="truncate max-w-full">· {header.companyName}</span>
                )}
                {header?.branch && (
                  <span className="truncate max-w-full">· {header.branch}</span>
                )}
                <span className="truncate max-w-full" title={stmt.fileName}>
                  · {stmt.fileName}
                </span>
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
            {stmt && (isPdf || isPsd2) && onOpenPdf && (
              <button
                type="button"
                onClick={() =>
                  onOpenPdf({
                    title: `Extras ${stmt.bankName} — ${formatStatementPeriodLabel(
                      stmt.periodStart,
                      stmt.periodEnd,
                      stmt.statementMonth
                    )}`,
                    pdfUrl: `/api/pdf/bank-statement/${stmt.id}`,
                    filename:
                      isPsd2 && stmt.fileName && !stmt.fileName.toLowerCase().endsWith(".pdf")
                        ? `${stmt.fileName}.pdf`
                        : stmt.fileName,
                  })
                }
                title="Previzualizează PDF"
                aria-label="Previzualizează PDF"
                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
              >
                <Eye className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
            {stmt && (
              <button
                type="button"
                onClick={() => printSingleBankStatement(stmt)}
                title="Printează extrasul"
                aria-label="Printează extrasul"
                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
            {stmt && (
              <button
                type="button"
                onClick={() =>
                  onDownloadFile ? onDownloadFile(stmt) : handleFallbackDownload(stmt)
                }
                title="Descarcă extrasul"
                aria-label="Descarcă extrasul"
                className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              title="Închide"
              aria-label="Închide"
              className="apple-btn-glass w-8 h-8 rounded-full flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div
          ref={modalBodyRef}
          className="p-4 sm:p-5 overflow-y-auto flex-1 space-y-3.5 overscroll-contain"
        >
          {isLoading ? (
            <div className="py-16 flex items-center justify-center">
              <Loader2 className="w-6 h-6 animate-spin text-[#6e6e73]" />
            </div>
          ) : !stmt ? (
            <div className="py-12 text-center text-[13px] text-[#6e6e73]">
              Extrasul nu a fost găsit.
            </div>
          ) : (
            <>
              {/* Compact 4-card Summary Strip */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 tabular-nums">
                <div className="rounded-[14px] border border-black/[0.06] dark:border-white/[0.08] bg-[#fafafa] dark:bg-[#242426] px-3.5 py-2 flex flex-col justify-center gap-0.5 min-w-0">
                  <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                    Sold inițial
                  </span>
                  <span className="text-[16px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
                    {formatMoney(stmt.openingBalance, currency)}
                  </span>
                </div>

                <div className="rounded-[14px] border border-black/[0.06] dark:border-white/[0.08] bg-[#fafafa] dark:bg-[#242426] px-3.5 py-2 flex flex-col justify-center gap-0.5 min-w-0">
                  <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                    Sume creditate (Încasări)
                  </span>
                  <span className="text-[16px] sm:text-[17px] font-bold text-emerald-600 dark:text-emerald-400 leading-tight truncate">
                    +{formatMoney(displayCredit, currency)}
                  </span>
                </div>

                <div className="rounded-[14px] border border-black/[0.06] dark:border-white/[0.08] bg-[#fafafa] dark:bg-[#242426] px-3.5 py-2 flex flex-col justify-center gap-0.5 min-w-0">
                  <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                    Sume debitate (Plăți)
                  </span>
                  <span className="text-[16px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
                    -{formatMoney(displayDebit, currency)}
                  </span>
                </div>

                <div className="rounded-[14px] border border-black/[0.06] dark:border-white/[0.08] bg-[#fafafa] dark:bg-[#242426] px-3.5 py-2 flex flex-col justify-center gap-0.5 min-w-0">
                  <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                    Sold final
                  </span>
                  <span className="text-[16px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
                    {formatMoney(stmt.closingBalance, currency)}
                  </span>
                </div>
              </div>

              {/* Inline 1-Click Smart Reconciliation Banner when proposals exist on this statement */}
              {statementProposals.length > 0 && (
                <div className="rounded-[14px] border border-emerald-500/25 bg-emerald-500/[0.07] dark:bg-emerald-400/[0.11] px-3.5 py-2.5 flex items-center justify-between gap-3 flex-wrap font-sans tabular-nums">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <Sparkles
                      className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="text-[12.5px] font-medium text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                      <strong>{statementProposals.length}</strong>{" "}
                      {statementProposals.length === 1
                        ? "propunere Smart detectată"
                        : "propuneri Smart detectate"}{" "}
                      pe acest extras (plăți grupate multi-factură / diferențe curs BNR Cont 665·765).
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={handleApplyAllStatementProposals}
                    disabled={isSmartBusy}
                    className="apple-btn-prominent h-8 px-3.5 rounded-full inline-flex items-center gap-1.5 text-[12px] font-semibold text-white shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {applyAllSmartMutation.isPending ? (
                      <Loader2
                        className="w-3.5 h-3.5 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {statementProposals.length === 1
                        ? "Reconciliază acum"
                        : `Reconciliază toate (${statementProposals.length})`}
                    </span>
                  </button>
                </div>
              )}

              {/* Highlighted Pending PSD2 Balance Movement Banner (when bank updated XPCD balance before publishing the settled transaction line) */}
              {pendingBalanceNotice && highlightedTxIdSet.size === 0 && (
                <div
                  data-pending-balance-notice="1"
                  className="rounded-[16px] border border-amber-500/35 bg-amber-500/[0.08] dark:bg-amber-400/[0.13] px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 font-sans tabular-nums ring-2 ring-inset ring-amber-500/25"
                >
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`text-[15px] font-bold ${
                          pendingBalanceNotice.deltaAmount > 0
                            ? "text-emerald-600 dark:text-emerald-400"
                            : "text-[#1d1d1f] dark:text-white"
                        }`}
                      >
                        {pendingBalanceNotice.deltaAmount > 0 ? "+" : ""}
                        {formatMoney(
                          pendingBalanceNotice.deltaAmount,
                          pendingBalanceNotice.currency
                        )}
                      </span>
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/20 text-amber-800 dark:text-amber-300">
                        <Clock className="w-3 h-3 shrink-0" />
                        <span>În curs de decontare la {pendingBalanceNotice.bankName}</span>
                      </span>
                    </div>
                    <div className="text-[12px] text-[#3a3a3c] dark:text-[#d1d1d6]">
                      Sold disponibil PSD2:{" "}
                      <strong>
                        {formatMoney(
                          pendingBalanceNotice.previousBalance,
                          pendingBalanceNotice.currency
                        )}
                      </strong>{" "}
                      →{" "}
                      <strong>
                        {formatMoney(
                          pendingBalanceNotice.newBalance,
                          pendingBalanceNotice.currency
                        )}
                      </strong>
                      . Suma este blocată / autorizată în cont și va apărea ca linie
                      individuală în extras imediat ce banca finalizează decontarea.
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => obSyncNowMut.mutate({ daysBack: 30 })}
                    disabled={obSyncNowMut.isPending}
                    title="Verifică acum la bancă dacă tranzacția a fost decontată"
                    className="apple-btn-glass h-8 px-3.5 rounded-full inline-flex items-center justify-center gap-1.5 text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0 cursor-pointer touch-manipulation disabled:opacity-50"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${obSyncNowMut.isPending ? "animate-spin" : ""}`}
                    />
                    <span>Verifică la bancă</span>
                  </button>
                </div>
              )}

              {/* Transactions Table */}
              {transactions.length === 0 ? (
                <div className="rounded-[16px] border border-black/[0.06] dark:border-white/[0.08] p-10 text-center space-y-2">
                  <FileText className="w-5 h-5 text-[#8e8e93] mx-auto" />
                  <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                    Nicio tranzacție individuală detectată în acest fișier
                  </div>
                  {isPdf && onOpenPdf && (
                    <button
                      type="button"
                      onClick={() =>
                        onOpenPdf({
                          title: `Extras ${stmt.bankName}`,
                          pdfUrl: `/api/pdf/bank-statement/${stmt.id}`,
                          filename: stmt.fileName,
                        })
                      }
                      title="Deschide PDF-ul original"
                      aria-label="Deschide PDF-ul original"
                      className="apple-btn-glass w-8 h-8 rounded-full inline-flex items-center justify-center text-[#3a3a3c] dark:text-[#ebebf5] cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
              ) : (
                <div className="rounded-[16px] border border-black/[0.06] dark:border-white/[0.08] overflow-hidden">
                  {/* Mobile Native iOS Transaction Cards (strictly < 768px) */}
                  <div className="md:hidden divide-y divide-black/[0.05] dark:divide-white/[0.07]">
                    {transactions.map((tx: any, idx: number) => {
                      const isHighlightedTx = highlightedTxIdSet.has(
                        Number(tx.id)
                      );
                      const isPendingPsd2 = String(
                        tx.operationRef || ""
                      ).startsWith("psd2-pdng:");
                      const partnerDisplay =
                        tx.counterparty ||
                        extractPosMerchantFromRaw(tx.rawDescription) ||
                        OP_TYPE_LABELS[tx.operationType] ||
                        "—";
                      return (
                        <div
                          key={tx.id || idx}
                          data-tx-id={tx.id}
                          className={`p-3.5 transition-colors ${
                            isHighlightedTx
                              ? "bg-emerald-500/[0.11] dark:bg-emerald-400/[0.16] ring-2 ring-inset ring-emerald-500/45"
                              : ""
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2.5">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] break-words leading-snug">
                                  {partnerDisplay}
                                </span>
                                {isHighlightedTx && (
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 leading-none">
                                    Selectată
                                  </span>
                                )}
                                {isPendingPsd2 && (
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/20 text-amber-800 dark:text-amber-300 leading-none">
                                    În curs de decontare
                                  </span>
                                )}
                              </div>
                              <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] tabular-nums mt-0.5">
                                #{idx + 1} · {formatIsoDateRo(tx.txDate)} ·{" "}
                                {OP_TYPE_LABELS[tx.operationType] || "Operațiune"}
                              </div>
                            </div>

                            <div className="text-right tabular-nums shrink-0">
                              {tx.credit ? (
                                <div className="text-[13.5px] font-bold text-emerald-600 dark:text-emerald-400">
                                  +{formatMoney(tx.credit, currency)}
                                </div>
                              ) : tx.debit ? (
                                <div className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]">
                                  -{formatMoney(tx.debit, currency)}
                                </div>
                              ) : (
                                <div className="text-[13px] text-[#8e8e93]">—</div>
                              )}
                              {tx.runningBalance !== null && tx.runningBalance !== undefined && (
                                <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] mt-0.5">
                                  Sold {formatMoney(tx.runningBalance, currency)}
                                </div>
                              )}
                            </div>
                          </div>

                          {tx.matchedInvoice ? (
                            <div className="mt-2">
                              {renderMatchedInvoicePills(tx.matchedInvoice, true)}
                            </div>
                          ) : (
                            renderInlineTxProposal(tx.id)
                          )}

                          {tx.rawDescription && (
                            <p className="mt-1.5 text-[12px] text-[#3a3a3c] dark:text-[#d1d1d6] leading-snug break-words">
                              {tx.rawDescription}
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* Desktop Table (100% unchanged) */}
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead className="bg-[#fafafa] dark:bg-white/[0.03] border-b border-black/[0.06] dark:border-white/[0.08]">
                        <tr>
                          <th className="px-3 py-2.5 text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] w-10 text-center">
                            Nr.
                          </th>
                          <th className="px-3 py-2.5 text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] whitespace-nowrap">
                            Dată
                          </th>
                          <th className="px-3 py-2.5 text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] min-w-[190px]">
                            Partener / Operațiune
                          </th>
                          <th className="px-3 py-2.5 text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] min-w-[280px]">
                            Descriere din extras
                          </th>
                          <th className="px-3 py-2.5 text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] text-right whitespace-nowrap">
                            Debit (Plată)
                          </th>
                          <th className="px-3 py-2.5 text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] text-right whitespace-nowrap">
                            Credit (Încasare)
                          </th>
                          <th className="px-3 py-2.5 text-[11.5px] font-medium text-[#6e6e73] dark:text-[#98989d] text-right whitespace-nowrap">
                            Sold
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-black/[0.045] dark:divide-white/[0.06]">
                        {transactions.map((tx: any, idx: number) => {
                          const isHighlightedTx = highlightedTxIdSet.has(
                            Number(tx.id)
                          );
                          const isPendingPsd2 = String(
                            tx.operationRef || ""
                          ).startsWith("psd2-pdng:");
                          const partnerDisplay =
                            tx.counterparty ||
                            extractPosMerchantFromRaw(tx.rawDescription) ||
                            OP_TYPE_LABELS[tx.operationType] ||
                            "—";
                          return (
                          <tr
                            key={tx.id || idx}
                            data-tx-id={tx.id}
                            className={`align-top transition-colors ${
                              isHighlightedTx
                                ? "bg-emerald-500/[0.11] dark:bg-emerald-400/[0.16] ring-2 ring-inset ring-emerald-500/40"
                                : "hover:bg-[#f5f5f7]/70 dark:hover:bg-white/[0.03]"
                            }`}
                          >
                            <td className="px-3 py-3 text-center text-[12px] text-[#8e8e93] tabular-nums">
                              {idx + 1}
                            </td>
                            <td className="px-3 py-3 whitespace-nowrap tabular-nums text-[12.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              <div>{formatIsoDateRo(tx.txDate)}</div>
                              <div className="text-[11px] font-normal text-[#8e8e93]">
                                {OP_TYPE_LABELS[tx.operationType] || "Operațiune"}
                              </div>
                            </td>
                            <td className="px-3 py-3 min-w-[190px] max-w-[250px]">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] break-words">
                                  {partnerDisplay}
                                </span>
                                {isHighlightedTx && (
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 leading-none">
                                    Selectată
                                  </span>
                                )}
                                {isPendingPsd2 && (
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/20 text-amber-800 dark:text-amber-300 leading-none">
                                    În curs de decontare
                                  </span>
                                )}
                              </div>
                              {(tx.counterpartyCui || tx.counterpartyIban) && (
                                <div className="text-[11px] text-[#6e6e73] dark:text-[#98989d] tabular-nums mt-0.5 break-all">
                                  {tx.counterpartyCui ? `CUI ${tx.counterpartyCui}` : ""}
                                  {tx.counterpartyCui && tx.counterpartyIban ? " · " : ""}
                                  {tx.counterpartyIban || ""}
                                </div>
                              )}
                              {tx.reference && tx.reference !== tx.rawDescription && (
                                <div className="text-[11.5px] text-[#3a3a3c] dark:text-[#ebebf5] mt-0.5 break-words">
                                  {tx.reference}
                                </div>
                              )}
                              {tx.matchedInvoice ? (
                                <div className="mt-1">
                                  {renderMatchedInvoicePills(tx.matchedInvoice, false)}
                                </div>
                              ) : (
                                renderInlineTxProposal(tx.id)
                              )}
                            </td>
                            <td className="px-3 py-3 text-[12px] text-[#3a3a3c] dark:text-[#d1d1d6] leading-relaxed break-words">
                              {tx.rawDescription}
                            </td>
                            <td className="px-3 py-3 text-right whitespace-nowrap tabular-nums text-[13px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7]">
                              {tx.debit ? `-${formatMoney(tx.debit, currency)}` : "—"}
                            </td>
                            <td className="px-3 py-3 text-right whitespace-nowrap tabular-nums text-[13px] font-semibold text-emerald-600 dark:text-emerald-400">
                              {tx.credit ? `+${formatMoney(tx.credit, currency)}` : "—"}
                            </td>
                            <td className="px-3 py-3 text-right whitespace-nowrap tabular-nums text-[12.5px] text-[#6e6e73] dark:text-[#98989d]">
                              {tx.runningBalance !== null
                                ? formatMoney(tx.runningBalance, currency)
                                : "—"}
                            </td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
