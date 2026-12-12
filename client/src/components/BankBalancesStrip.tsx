import { useState, useMemo } from "react";
import { Link } from "wouter";
import { Landmark, RefreshCw, Copy, Check, ArrowRight } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc";

export interface FilteredAccountCardStat {
  iban?: string | null;
  bankName: string;
  currency: string;
  credit: number;
  debit: number;
  net: number;
  count: number;
}

export interface ActiveBankFilterSummary {
  isActive: boolean;
  currencyFilter?: string;
  focusMode?: "all" | "credit" | "debit";
  unitLabel?: { singular: string; plural: string };
  byAccount: FilteredAccountCardStat[];
}

export interface BankingKpiCurrencyTotal {
  currency: string;
  credit: number;
  debit: number;
  net?: number;
}

export interface BankingUnifiedKpiSummary {
  countLabel: string;
  countValue: number;
  countSubtext: string;
  compactCountBadge: string;
  inflowsLabel: string;
  outflowsLabel: string;
  netLabel: string;
  fallbackCurrency: string;
  totalsByCurrency: BankingKpiCurrencyTotal[];
}

interface BankBalancesStripProps {
  mode: "banking" | "dashboard";
  eurRate?: number;
  usdRate?: number;
  gbpRate?: number;
  chfRate?: number;
  activeFilter?: ActiveBankFilterSummary;
  kpiSummary?: BankingUnifiedKpiSummary;
}

function formatBalanceRo(amount: number, currency: string): string {
  const formatted = new Intl.NumberFormat("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(amount) ? amount : 0);
  return `${formatted}\u00A0${currency}`;
}

function formatIbanSpaced(iban: string | null): string {
  if (!iban) return "";
  return iban
    .replace(/\s+/g, "")
    .toUpperCase()
    .replace(/(.{4})/g, "$1 ")
    .trim();
}

function formatUpdatedAtRo(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}$/.test(trimmed)) {
    const [y, m] = trimmed.split("-");
    return `${m}.${y}`;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split("-");
    return `${d}.${m}.${y}`;
  }
  const isoCandidate = trimmed.includes("T")
    ? trimmed
    : `${trimmed.replace(" ", "T")}Z`;
  const dt = new Date(isoCandidate);
  if (Number.isNaN(dt.getTime())) return null;
  return new Intl.DateTimeFormat("ro-RO", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(dt);
}

export function BankBalancesStrip({
  mode,
  eurRate = 4.977,
  usdRate = 4.55,
  gbpRate = 5.85,
  chfRate = 5.32,
  activeFilter,
  kpiSummary,
}: BankBalancesStripProps) {
  const utils = trpc.useUtils();
  const [copiedIban, setCopiedIban] = useState<string | null>(null);

  const { data, isLoading } = trpc.bankStatements.accountBalances.useQuery(
    undefined,
    {
      staleTime: 15 * 1000,
      refetchOnWindowFocus: true,
      refetchInterval: 60 * 1000,
    }
  );

  const syncMutation = trpc.openBanking.syncNow.useMutation({
    onSuccess: async (res: any) => {
      const newTx =
        typeof res?.newTransactions === "number"
          ? res.newTransactions
          : res.importedTransactions;
      const recPart =
        res.autoReconciledInvoices > 0
          ? ` · ${res.autoReconciledInvoices} facturi bifate automat`
          : "";
      toast.success(
        newTx > 0
          ? `Sincronizat cu banca: ${newTx} tranzacții noi${recPart}.`
          : `Solduri verificate la zi cu banca (nicio mișcare nouă)${recPart}.`
      );
      await Promise.all([
        utils.bankStatements.accountBalances.invalidate(),
        utils.bankStatements.accountBalances.refetch(),
        utils.bankStatements.list.invalidate(),
        utils.bankStatements.listTransactions.invalidate(),
        utils.openBanking.getStatus.invalidate(),
        utils.openBanking.listNotifications.invalidate(),
        utils.emittedInvoice.list.invalidate(),
        utils.invoiceArchive.list.invalidate(),
      ]);
    },
    onError: (err) => toast.error(err.message),
  });

  const accounts = data?.accounts || [];
  const hasPsd2 = Boolean(data?.hasActivePsd2Connection);

  const totalRonEquivalent = useMemo(() => {
    if (accounts.length === 0) return 0;
    let sum = 0;
    for (const acc of accounts) {
      const cur = acc.currency.toUpperCase();
      if (cur === "EUR") sum += acc.balance * eurRate;
      else if (cur === "USD") sum += acc.balance * usdRate;
      else if (cur === "GBP") sum += acc.balance * gbpRate;
      else if (cur === "CHF") sum += acc.balance * chfRate;
      else sum += acc.balance;
    }
    return sum;
  }, [accounts, eurRate, usdRate, gbpRate, chfRate]);

  const hasForeignCurrency = useMemo(
    () => accounts.some((a) => a.currency.toUpperCase() !== "RON"),
    [accounts]
  );

  const handleCopyIban = (iban: string) => {
    navigator.clipboard.writeText(iban);
    setCopiedIban(iban);
    toast.success("IBAN copiat în clipboard");
    setTimeout(() => setCopiedIban(null), 1800);
  };

  if (mode === "banking") {
    if (!kpiSummary && (isLoading || accounts.length === 0)) {
      return null;
    }

    const isFiltering = Boolean(activeFilter?.isActive);
    const unitSingular = activeFilter?.unitLabel?.singular || "tranzacție";
    const unitPlural = activeFilter?.unitLabel?.plural || "tranzacții";
    const normIban = (s?: string | null) =>
      String(s || "").replace(/\s+/g, "").toUpperCase();

    const accountCards = isLoading
      ? []
      : accounts
          .map((acc) => {
            const accIban = normIban(acc.iban);
            const accCur = acc.currency.toUpperCase();
            const stat = activeFilter?.byAccount.find((st) => {
              const stCur = st.currency.toUpperCase();
              if (stCur !== accCur) return false;
              const stIban = normIban(st.iban);
              if (accIban && stIban) return accIban === stIban;
              return (
                st.bankName.trim().toLowerCase() ===
                acc.bankName.trim().toLowerCase()
              );
            });
            return {
              acc,
              stat: stat || {
                iban: acc.iban,
                bankName: acc.bankName,
                currency: accCur,
                credit: 0,
                debit: 0,
                net: 0,
                count: 0,
              },
            };
          })
          .filter(({ acc, stat }) => {
            if (!isFiltering || !activeFilter) return true;
            if (
              activeFilter.currencyFilter &&
              activeFilter.currencyFilter !== "all" &&
              acc.currency.toUpperCase() !==
                activeFilter.currencyFilter.toUpperCase()
            ) {
              return false;
            }
            const anyAccountHasMatches = activeFilter.byAccount.some(
              (x) => x.count > 0
            );
            if (anyAccountHasMatches && stat.count === 0) return false;
            return true;
          });

    if (!kpiSummary && accountCards.length === 0) {
      return null;
    }

    const accCount = accountCards.length;
    const accCountAttr =
      accCount === 0
        ? "0"
        : accCount === 1
          ? "1"
          : accCount === 2
            ? "2"
            : "many";
    const legacyGridClass =
      accCount === 1
        ? "grid grid-cols-1 gap-2.5 tabular-nums"
        : accCount === 2
          ? "grid grid-cols-1 sm:grid-cols-2 gap-2.5 tabular-nums"
          : "grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 tabular-nums";

    const normalizedTotals = (kpiSummary?.totalsByCurrency || []).map((c) => ({
      currency: c.currency,
      credit: c.credit,
      debit: c.debit,
      net:
        typeof c.net === "number"
          ? c.net
          : Number((c.credit - c.debit).toFixed(2)),
    }));

    const renderCurrencyLines = (
      modeType: "credit" | "debit" | "net"
    ): { lines: { currency: string; text: string }[]; extraTooltip?: string } => {
      const fallbackCur = kpiSummary?.fallbackCurrency || "RON";
      const filteredList =
        modeType === "credit"
          ? normalizedTotals.filter((c) => c.credit > 0)
          : modeType === "debit"
            ? normalizedTotals.filter((c) => c.debit > 0)
            : normalizedTotals;
      const sourceList =
        filteredList.length > 0 ? filteredList : normalizedTotals.slice(0, 1);

      if (sourceList.length === 0) {
        return {
          lines: [{ currency: fallbackCur, text: formatBalanceRo(0, fallbackCur) }],
        };
      }

      const formatItem = (c: {
        currency: string;
        credit: number;
        debit: number;
        net: number;
      }) => {
        if (modeType === "credit") {
          return `${c.credit > 0 ? "+" : ""}${formatBalanceRo(c.credit, c.currency)}`;
        }
        if (modeType === "debit") {
          return `${c.debit > 0 ? "-" : ""}${formatBalanceRo(c.debit, c.currency)}`;
        }
        const sign = c.net > 0 ? "+" : c.net < 0 ? "-" : "";
        return `${sign}${formatBalanceRo(Math.abs(c.net), c.currency)}`;
      };

      const allFormatted = sourceList.map((c) => ({
        currency: c.currency,
        text: formatItem(c),
      }));

      // Enforce maximum 2 currency lines (Line 2 + Line 3) so card never exceeds 3 total rows
      const visible = allFormatted.slice(0, 2);
      const hidden = allFormatted.slice(2);
      return {
        lines: visible,
        extraTooltip:
          hidden.length > 0
            ? hidden.map((h) => h.text).join(" · ")
            : undefined,
      };
    };

    const inflowsRender = kpiSummary ? renderCurrencyLines("credit") : null;
    const outflowsRender = kpiSummary ? renderCurrencyLines("debit") : null;
    const netRender = kpiSummary ? renderCurrencyLines("net") : null;

    const stripContent = (
      <div
        className={
          kpiSummary ? "banking-unified-strip tabular-nums" : legacyGridClass
        }
        data-acc-count={kpiSummary ? accCountAttr : undefined}
      >
        {accountCards.map(({ acc, stat }) => {
          const updatedLabel = formatUpdatedAtRo(acc.updatedAt);
          const shortDateLabel = updatedLabel
            ? updatedLabel.split(",")[0].trim()
            : null;
          const spacedIban = formatIbanSpaced(acc.iban);
          const cur = acc.currency.toUpperCase();

          let filteredHeadline = "";
          if (isFiltering && activeFilter) {
            if (
              activeFilter.focusMode === "credit" ||
              (stat.credit > 0 && stat.debit === 0)
            ) {
              filteredHeadline = `+${formatBalanceRo(stat.credit, cur)}`;
            } else if (
              activeFilter.focusMode === "debit" ||
              (stat.debit > 0 && stat.credit === 0)
            ) {
              filteredHeadline = `-${formatBalanceRo(stat.debit, cur)}`;
            } else if (stat.count === 0) {
              filteredHeadline = formatBalanceRo(0, cur);
            } else {
              filteredHeadline = `${stat.net >= 0 ? "+" : "-"}${formatBalanceRo(
                Math.abs(stat.net),
                cur
              )}`;
            }
          }

          return (
            <div
              key={acc.key}
              className="apple-surface px-2.5 sm:px-3 py-2.5 flex flex-col justify-between gap-1 min-w-0"
            >
              {/* Row 1: Bank Name + Currency + Compact PSD2/Filter status */}
              <div className="flex items-center justify-between gap-1 min-w-0 flex-nowrap">
                <div className="flex items-center gap-1 min-w-0">
                  <Landmark
                    className="banking-acc-landmark w-3.5 h-3.5 text-[#6e6e73] dark:text-[#98989d] shrink-0"
                    aria-hidden="true"
                  />
                  <span className="text-[11.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                    {acc.bankName}
                  </span>
                  <span
                    translate="no"
                    className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[#f2f2f7] text-[#3a3a3c] dark:bg-[#2c2c2e] dark:text-[#ebebf5] border border-black/[0.06] dark:border-white/[0.08] shrink-0"
                  >
                    {acc.currency}
                  </span>
                </div>

                {isFiltering && activeFilter ? (
                  <span
                    className="text-[10px] font-medium text-[#6e6e73] dark:text-[#98989d] shrink-0"
                    title={
                      stat.credit > 0 || stat.debit > 0
                        ? `Încasări: +${formatBalanceRo(stat.credit, cur)} · Plăți: -${formatBalanceRo(stat.debit, cur)}`
                        : undefined
                    }
                  >
                    {stat.count} {stat.count === 1 ? unitSingular : unitPlural}
                  </span>
                ) : (
                  <span
                    className="inline-flex items-center gap-1 text-[10px] font-medium text-[#6e6e73] dark:text-[#98989d] shrink-0"
                    title={
                      acc.source === "psd2"
                        ? `Sold live PSD2${updatedLabel ? ` · ${updatedLabel}` : ""}`
                        : `Sold din extras${updatedLabel ? ` · ${updatedLabel}` : ""}`
                    }
                  >
                    {acc.source === "psd2" && (
                      <span
                        className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    {updatedLabel ? (
                      <>
                        <span className="banking-acc-time-short">
                          {shortDateLabel}
                        </span>
                        <span className="banking-acc-time-full">
                          {updatedLabel}
                        </span>
                      </>
                    ) : acc.source === "psd2" ? (
                      "PSD2"
                    ) : (
                      "Extras"
                    )}
                  </span>
                )}
              </div>

              {/* Row 2: Balance (or Filtered Sum + Live Balance inline) */}
              {isFiltering && activeFilter ? (
                <div className="flex items-baseline justify-between gap-1.5 min-w-0 flex-nowrap">
                  <span className="text-[15.5px] sm:text-[17px] font-bold tracking-[-0.022em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
                    {filteredHeadline}
                  </span>
                  <span className="text-[10px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate shrink-0">
                    Sold {formatBalanceRo(acc.balance, acc.currency)}
                  </span>
                </div>
              ) : (
                <div className="text-[16px] sm:text-[17.5px] font-bold tracking-[-0.022em] text-[#1d1d1f] dark:text-[#f5f5f7] leading-tight truncate">
                  {formatBalanceRo(acc.balance, acc.currency)}
                </div>
              )}

              {/* Row 3: IBAN + 1-click Copy */}
              {acc.iban ? (
                <div className="flex items-center justify-between gap-1 min-w-0">
                  <span
                    translate="no"
                    className="banking-acc-iban font-sans tabular-nums text-[10px] tracking-[-0.01em] font-medium text-[#6e6e73] dark:text-[#98989d] truncate"
                    title={spacedIban}
                  >
                    {spacedIban}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopyIban(acc.iban!)}
                    aria-label={`Copiază IBAN ${acc.currency}`}
                    title="Copiază IBAN"
                    className="w-5 h-5 rounded inline-flex items-center justify-center text-[#6e6e73] hover:text-[#1d1d1f] hover:bg-black/[0.05] dark:text-[#98989d] dark:hover:text-white dark:hover:bg-white/[0.08] transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/30 dark:focus-visible:ring-white/40"
                  >
                    {copiedIban === acc.iban ? (
                      <Check className="w-3 h-3" aria-hidden="true" />
                    ) : (
                      <Copy className="w-3 h-3" aria-hidden="true" />
                    )}
                  </button>
                </div>
              ) : (
                <div className="text-[10.5px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                  {acc.source === "psd2" ? "Cont conectat PSD2" : "Cont din extrase"}
                </div>
              )}
            </div>
          );
        })}

        {kpiSummary && accCount === 0 && (
          <div className="apple-surface px-2.5 sm:px-3.5 py-2.5 flex flex-col justify-start gap-1 min-w-0">
            <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
              {kpiSummary.countLabel}
            </span>
            <span className="text-[16px] sm:text-[17px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.02em] leading-tight">
              {kpiSummary.countValue}
            </span>
            <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
              {kpiSummary.countSubtext}
            </span>
          </div>
        )}

        {kpiSummary && inflowsRender && (
          <div
            className="apple-surface px-2.5 sm:px-3.5 py-2.5 flex flex-col justify-start gap-1 min-w-0"
            title={inflowsRender.extraTooltip}
          >
            <div className="flex items-center justify-between gap-1.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                {kpiSummary.inflowsLabel}
              </span>
              {inflowsRender.extraTooltip && (
                <span className="text-[10px] font-medium text-[#6e6e73] dark:text-[#98989d] shrink-0">
                  +1
                </span>
              )}
            </div>
            <div className="flex flex-col gap-0.5 min-w-0">
              {inflowsRender.lines.map((line, idx) => (
                <div
                  key={line.currency}
                  className={`${
                    idx === 0
                      ? "banking-kpi-primary text-[15px] sm:text-[16px] font-bold"
                      : "text-[12.5px] sm:text-[13.5px] font-semibold opacity-90"
                  } text-emerald-600 dark:text-emerald-400 tracking-[-0.015em] leading-tight truncate`}
                >
                  {line.text}
                </div>
              ))}
            </div>
          </div>
        )}

        {kpiSummary && outflowsRender && (
          <div
            className="apple-surface px-2.5 sm:px-3.5 py-2.5 flex flex-col justify-start gap-1 min-w-0"
            title={outflowsRender.extraTooltip}
          >
            <div className="flex items-center justify-between gap-1.5 min-w-0">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                {kpiSummary.outflowsLabel}
              </span>
              {outflowsRender.extraTooltip && (
                <span className="text-[10px] font-medium text-[#6e6e73] dark:text-[#98989d] shrink-0">
                  +1
                </span>
              )}
            </div>
            <div className="flex flex-col gap-0.5 min-w-0">
              {outflowsRender.lines.map((line, idx) => (
                <div
                  key={line.currency}
                  className={`${
                    idx === 0
                      ? "banking-kpi-primary text-[15px] sm:text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]"
                      : "text-[12.5px] sm:text-[13.5px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]"
                  } tracking-[-0.015em] leading-tight truncate`}
                >
                  {line.text}
                </div>
              ))}
            </div>
          </div>
        )}

        {kpiSummary && netRender && (
          <div
            className="banking-unified-net-card apple-surface px-2.5 sm:px-3.5 py-2.5 flex flex-col justify-start gap-1 min-w-0"
            title={netRender.extraTooltip}
          >
            <div className="flex items-center justify-between gap-1.5 min-w-0 flex-nowrap">
              <span className="text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate">
                {kpiSummary.netLabel}
              </span>
              {accCount > 0 && (
                <span className="text-[10px] sm:text-[10.5px] font-medium text-[#6e6e73] dark:text-[#98989d] shrink-0">
                  {kpiSummary.compactCountBadge}
                </span>
              )}
            </div>
            <div className="flex flex-col gap-0.5 min-w-0">
              {netRender.lines.map((line, idx) => (
                <div
                  key={line.currency}
                  className={`${
                    idx === 0
                      ? "banking-kpi-primary text-[15px] sm:text-[16px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7]"
                      : "text-[12.5px] sm:text-[13.5px] font-semibold text-[#3a3a3c] dark:text-[#d1d1d6]"
                  } tracking-[-0.015em] leading-tight truncate`}
                >
                  {line.text}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    );

    if (kpiSummary) {
      return <div className="banking-unified-strip-wrap">{stripContent}</div>;
    }

    return stripContent;
  }

  if (isLoading || accounts.length === 0) {
    return null;
  }

  // Dashboard mode
  return (
    <div className="bg-white dark:bg-[#1c1c1e] rounded-[20px] border border-black/[0.06] dark:border-white/[0.09] px-4 py-3.5 shadow-[0_1px_2px_rgba(0,0,0,0.03),0_4px_14px_-4px_rgba(0,0,0,0.04)] tabular-nums">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2 flex-wrap min-w-0">
          <Landmark
            className="w-4 h-4 text-[#1d1d1f] dark:text-[#f5f5f7] shrink-0"
            aria-hidden="true"
          />
          <h2 className="text-[13.5px] font-bold text-[#1d1d1f] dark:text-white tracking-[-0.015em]">
            Solduri Conturi Bancare
          </h2>
          {(accounts.length > 1 || hasForeignCurrency) && (
            <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-[#f2f2f7] text-[#3a3a3c] dark:bg-[#2c2c2e] dark:text-[#ebebf5] border border-black/[0.06] dark:border-white/[0.08]">
              Echivalent total: {formatBalanceRo(totalRonEquivalent, "RON")}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {hasPsd2 && (
            <button
              type="button"
              onClick={() => syncMutation.mutate({ daysBack: 90 })}
              disabled={syncMutation.isPending}
              title="Sincronizează soldurile cu banca"
              aria-label="Sincronizează soldurile cu banca"
              className="apple-btn-glass w-7 h-7 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/30 dark:focus-visible:ring-white/40"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${syncMutation.isPending ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
            </button>
          )}

          <Link
            href="/extrase-cont"
            title="Deschide Bancă & Extrase"
            aria-label="Deschide Bancă & Extrase"
            className="apple-btn-glass w-7 h-7 rounded-full inline-flex items-center justify-center text-[#1d1d1f] dark:text-[#f5f5f7] hover:bg-black/[0.05] dark:hover:bg-white/[0.08] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/30 dark:focus-visible:ring-white/40"
          >
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </Link>
        </div>
      </div>

      <div
        className={`mt-2.5 grid grid-cols-1 ${
          accounts.length === 1
            ? "sm:grid-cols-1"
            : accounts.length === 2
              ? "sm:grid-cols-2"
              : "sm:grid-cols-2 lg:grid-cols-3"
        } gap-2.5`}
      >
        {accounts.map((acc) => {
          const updatedLabel = formatUpdatedAtRo(acc.updatedAt);
          const spacedIban = formatIbanSpaced(acc.iban);
          return (
            <div
              key={acc.key}
              className="rounded-2xl bg-[#f8f8fa] dark:bg-[#242426] border border-black/[0.05] dark:border-white/[0.07] px-3.5 py-2.5 flex flex-col justify-between gap-1 min-w-0"
            >
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[12px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                    {acc.bankName}
                  </span>
                  <span
                    translate="no"
                    className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold bg-white dark:bg-[#1c1c1e] text-[#3a3a3c] dark:text-[#ebebf5] border border-black/[0.06] dark:border-white/[0.08] shrink-0"
                  >
                    {acc.currency}
                  </span>
                </div>

                <span className="text-[10.5px] font-medium text-[#6e6e73] dark:text-[#98989d] shrink-0">
                  {acc.source === "psd2" ? "PSD2" : "Din extras"}
                  {updatedLabel ? ` · ${updatedLabel}` : ""}
                </span>
              </div>

              <div className="text-[18px] sm:text-[20px] font-bold tracking-[-0.022em] text-[#1d1d1f] dark:text-white leading-tight truncate">
                {formatBalanceRo(acc.balance, acc.currency)}
              </div>

              {acc.iban && (
                <div className="flex items-center justify-between gap-2 min-w-0">
                  <span
                    translate="no"
                    className="font-sans tabular-nums text-[11px] font-medium text-[#6e6e73] dark:text-[#98989d] truncate"
                    title={spacedIban}
                  >
                    {spacedIban}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleCopyIban(acc.iban!)}
                    aria-label={`Copiază IBAN ${acc.currency}`}
                    title="Copiază IBAN"
                    className="w-5 h-5 rounded inline-flex items-center justify-center text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white transition-colors shrink-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black/30 dark:focus-visible:ring-white/40"
                  >
                    {copiedIban === acc.iban ? (
                      <Check className="w-3 h-3" aria-hidden="true" />
                    ) : (
                      <Copy className="w-3 h-3" aria-hidden="true" />
                    )}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
