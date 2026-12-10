import { and, eq, inArray, sql } from "drizzle-orm";
import {
  emittedInvoices,
  invoiceArchive,
  reInvoices,
} from "../drizzle/schema";
import {
  type ReconcilableBankTx,
  type ReconcilableInvoice,
  type ReconcilableInvoiceTable,
  buildInvoiceCodeVariants,
  diffDaysBetweenIso,
  doesInvoiceNumberMatchInTx,
  doesPartnerNameMatch,
  ensureBankInvoiceReconciliationsTable,
  normalizeFiscalCui,
  normalizeIsoDate,
  normalizeLogicalDocKey,
  normalizeReconciliationCurrency,
  sanitizeBankTextForInvoiceLookup,
  stripDiacritics,
} from "./bankInvoiceReconciliation";
import { fetchBnrExchangeRates, fetchBnrYearRates } from "./bnrService";

export type SmartProposalKind = "multi_invoice" | "fx_diff" | "multi_invoice_fx";

export interface BnrRatesLookup {
  /** ISO date -> { EUR: 4.9750, USD: 4.5820, ... } */
  byDate?: Record<string, Record<string, number>>;
  /** Fallback/current rates -> { EUR: 4.9770, USD: 4.5900, ... } */
  latest?: Record<string, number>;
}

export type FlexibleBnrRatesInput =
  | BnrRatesLookup
  | Record<string, number | Record<string, number>>
  | undefined;

export interface FxClassificationInput {
  direction: "in" | "out";
  invoiceBookRon: number;
  settledRon: number;
}

export interface FxClassificationResult {
  /** Raw cash delta in RON: round2(settledRon - invoiceBookRon) */
  rawCashDiffRon: number;
  /**
   * Signed accounting P&L impact in RON:
   *  +abs -> Favorable FX Gain (Cont SAGA 765 — Venituri din diferențe de curs valutar)
   *  -abs -> Unfavorable FX Loss (Cont SAGA 665 — Cheltuieli din diferențe de curs valutar)
   *     0 -> No FX difference
   */
  fxDiffRon: number;
  /** Positive magnitude of the FX difference in RON */
  absDiffRon: number;
  /** Romanian OMFP 1802 / SAGA account: '765' (gain) or '665' (loss) */
  fxSagaAccount: "665" | "765" | null;
  /** Descriptive Romanian accounting label */
  fxSagaLabel: string | null;
  isFavorable: boolean | null;
}

export interface SmartProposalInvoiceItem {
  invoiceTable: ReconcilableInvoiceTable;
  invoiceId: number;
  invoiceNumber: string;
  direction: "in" | "out";
  partnerName: string | null;
  partnerCui: string | null;
  issueDate: string | null;
  dueDate: string | null;
  amount: number;
  currency: string;
  bookValueRon: number;
  fxInvoiceRate: number | null;
}

export interface SmartReconciliationProposal {
  proposalId: string;
  kind: SmartProposalKind;
  transaction: {
    id: number;
    statementId: number;
    txDate: string;
    bankName: string;
    currency: string;
    direction: "credit" | "debit";
    operationType: string;
    amount: number;
    counterparty: string | null;
    counterpartyCui: string | null;
    counterpartyIban: string | null;
    reference: string | null;
    rawDescription: string | null;
  };
  invoices: SmartProposalInvoiceItem[];
  invoicesCurrency: string;
  totalInvoicesOriginal: number;
  expectedRon: number;
  settledAmount: number;
  settledRon: number;
  fxDiffRon: number;
  fxSagaAccount: "665" | "765" | null;
  fxSagaLabel: string | null;
  fxInvoiceRate: number | null;
  fxSettlementRate: number | null;
  confidence: number;
  autoApplicable: boolean;
  matchStrategy:
    | "explicit_multi_ref"
    | "subset_sum_cui"
    | "subset_sum_partner"
    | "cross_currency_bnr"
    | "same_currency_fx_diff";
  explanation: string;
}

const NON_INVOICE_TX_REGEX =
  /\b(?:restituire\s+imprumut|acordare\s+imprumut|conform\s+imprumut|imrumut|creditare\s+societate|creditare\s+firma|aport\s+capital|dividende|plata\s+dividende|salariu|salarii|lichidare\s+salariu|avans\s+salariu|alimentare\s+cont|depunere\s+numerar|retragere\s+numerar|constituire\s+depozit|lichidare\s+depozit)\b/i;

const EXPLICIT_INVOICE_HINT_REGEX =
  /\b(?:fact(?:ura|urii|uri|urile)?|fcat|fct|inv(?:oice|oices)?|ff)\b/i;

const FX_MENTION_HINT_REGEX =
  /\b(?:curs|bnr|eur|euro|usd|diferenta\s+curs|fx|valut)\b/i;

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function round4(n: number): number {
  return Math.round((n + Number.EPSILON) * 10000) / 10000;
}

/**
 * Classifies an exchange-rate difference according to Romanian Accounting Standards
 * (OMFP 1802/2014 / SAGA Software — Cont 665 vs Cont 765):
 *
 * - Outgoing client invoice (`direction: "out"` — Încasare client):
 *     settledRon > invoiceBookRon -> Favorable Gain -> Cont 765 (+diff)
 *     settledRon < invoiceBookRon -> Unfavorable Loss -> Cont 665 (-diff)
 * - Incoming supplier invoice (`direction: "in"` — Plată furnizor):
 *     settledRon > invoiceBookRon -> Unfavorable Loss -> Cont 665 (-diff, paid more RON)
 *     settledRon < invoiceBookRon -> Favorable Gain -> Cont 765 (+diff, paid less RON)
 */
export function classifyRomanianFxDifference(
  input: FxClassificationInput
): FxClassificationResult {
  const rawCashDiffRon = round2(
    Number(input.settledRon || 0) - Number(input.invoiceBookRon || 0)
  );
  const absDiffRon = round2(Math.abs(rawCashDiffRon));

  if (absDiffRon < 0.01) {
    return {
      rawCashDiffRon: 0,
      fxDiffRon: 0,
      absDiffRon: 0,
      fxSagaAccount: null,
      fxSagaLabel: null,
      isFavorable: null,
    };
  }

  if (input.direction === "out") {
    if (rawCashDiffRon > 0) {
      return {
        rawCashDiffRon,
        fxDiffRon: absDiffRon,
        absDiffRon,
        fxSagaAccount: "765",
        fxSagaLabel: "Cont 765 · Venituri din diferențe de curs valutar",
        isFavorable: true,
      };
    }
    return {
      rawCashDiffRon,
      fxDiffRon: -absDiffRon,
      absDiffRon,
      fxSagaAccount: "665",
      fxSagaLabel: "Cont 665 · Cheltuieli din diferențe de curs valutar",
      isFavorable: false,
    };
  }

  // direction === "in" (incoming supplier invoice paid via debit)
  if (rawCashDiffRon > 0) {
    // Paid MORE RON than invoice book value -> unfavorable FX expense (665)
    return {
      rawCashDiffRon,
      fxDiffRon: -absDiffRon,
      absDiffRon,
      fxSagaAccount: "665",
      fxSagaLabel: "Cont 665 · Cheltuieli din diferențe de curs valutar",
      isFavorable: false,
    };
  }

  // Paid LESS RON than invoice book value -> favorable FX gain (765)
  return {
    rawCashDiffRon,
    fxDiffRon: absDiffRon,
    absDiffRon,
    fxSagaAccount: "765",
    fxSagaLabel: "Cont 765 · Venituri din diferențe de curs valutar",
    isFavorable: true,
  };
}

export function normalizeBnrRatesLookup(
  raw?: FlexibleBnrRatesInput
): BnrRatesLookup {
  if (!raw || typeof raw !== "object") {
    return { byDate: {}, latest: {} };
  }
  if ("byDate" in raw || "latest" in raw) {
    const typed = raw as BnrRatesLookup;
    return {
      byDate: typed.byDate || {},
      latest: typed.latest || {},
    };
  }

  const byDate: Record<string, Record<string, number>> = {};
  const latest: Record<string, number> = {};

  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      latest[k.trim().toUpperCase()] = v;
    } else if (v && typeof v === "object" && /^\d{4}-\d{2}-\d{2}$/.test(k)) {
      const dayMap: Record<string, number> = {};
      for (const [ck, cv] of Object.entries(v)) {
        if (typeof cv === "number" && Number.isFinite(cv) && cv > 0) {
          dayMap[ck.trim().toUpperCase()] = cv;
        }
      }
      byDate[k] = dayMap;
    }
  }

  return { byDate, latest };
}

export function resolveBnrRateForDate(
  currency: string,
  rawDate?: string | null,
  bnrRates?: FlexibleBnrRatesInput
): number | null {
  const cur = normalizeReconciliationCurrency(currency);
  if (cur === "RON") return 1;

  const lookup = normalizeBnrRatesLookup(bnrRates);
  const iso = normalizeIsoDate(rawDate);

  if (lookup.byDate && Object.keys(lookup.byDate).length > 0) {
    if (iso && lookup.byDate[iso]?.[cur] && lookup.byDate[iso][cur] > 0) {
      return lookup.byDate[iso][cur];
    }
    const dates = Object.keys(lookup.byDate)
      .filter((d) => Number(lookup.byDate?.[d]?.[cur] || 0) > 0)
      .sort((a, b) => b.localeCompare(a));

    if (dates.length > 0) {
      if (iso) {
        const priorOrEqual = dates.find((d) => d <= iso);
        if (priorOrEqual) {
          return lookup.byDate[priorOrEqual][cur];
        }
      }
      // Fallback to earliest available date if iso is slightly before loaded window
      return lookup.byDate[dates[dates.length - 1]][cur];
    }
  }

  if (lookup.latest && Number(lookup.latest[cur] || 0) > 0) {
    return lookup.latest[cur];
  }

  // Safe static fallback for offline unit contexts
  if (cur === "EUR") return 4.977;
  if (cur === "USD") return 4.58;
  if (cur === "GBP") return 5.85;
  if (cur === "CHF") return 5.25;
  return null;
}

function isEligibleReconciliationTx(tx: ReconcilableBankTx): boolean {
  if (!(tx.amount > 0)) return false;
  const opType = String(tx.operationType || "").toLowerCase();
  if (opType === "comision" || opType === "schimb_valutar") return false;

  const combined = `${tx.reference || ""} ${tx.rawDescription || ""} ${tx.counterparty || ""}`;
  if (
    NON_INVOICE_TX_REGEX.test(combined) &&
    !EXPLICIT_INVOICE_HINT_REGEX.test(combined)
  ) {
    return false;
  }
  return true;
}

function extractTxCui(tx: ReconcilableBankTx): string {
  const fromField = normalizeFiscalCui(tx.counterpartyCui);
  if (fromField) return fromField;
  const descMatch = stripDiacritics(
    `${tx.reference || ""} ${tx.rawDescription || ""}`
  ).match(/\bCUI\s*:?\s*(?:RO)?(\d{4,10})\b/i);
  return descMatch ? normalizeFiscalCui(descMatch[1]) : "";
}

function getPartnerGroupingKey(inv: ReconcilableInvoice): string {
  const cui = normalizeFiscalCui(inv.partnerCui);
  if (cui) return `CUI:${cui}`;
  const normName = stripDiacritics(inv.partnerName)
    .toUpperCase()
    .replace(/\b(?:SC|SRL|SA|PFA|II|IF|SRLD)\b/g, " ")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
  return normName ? `NAME:${normName}` : `INV:${inv.table}:${inv.id}`;
}

/**
 * Deduplicates SPV archive mirrors of platform-emitted/reinvoiced outgoing invoices
 * and filters strictly to open (unpaid/unprocessed) positive invoices.
 */
function preparePrimaryOpenInvoices(invoices: ReconcilableInvoice[]): {
  primaryOpen: ReconcilableInvoice[];
  mirrorsByPrimaryKey: Map<string, ReconcilableInvoice[]>;
} {
  const platformOutBySpv = new Map<string, ReconcilableInvoice>();
  const platformOutByDocKey = new Map<string, ReconcilableInvoice>();

  for (const inv of invoices) {
    if (inv.table === "emitted" || inv.table === "reinvoice") {
      if (inv.spvIndex && String(inv.spvIndex).trim()) {
        platformOutBySpv.set(String(inv.spvIndex).trim(), inv);
      }
      const dk = normalizeLogicalDocKey(
        inv.invoiceNumber,
        inv.series,
        inv.partnerCui,
        inv.partnerName
      );
      if (dk && !dk.startsWith("|")) {
        platformOutByDocKey.set(dk, inv);
      }
    }
  }

  const mirrorsByPrimaryKey = new Map<string, ReconcilableInvoice[]>();
  const primaryOpen: ReconcilableInvoice[] = [];

  for (const inv of invoices) {
    if (!(inv.total > 0)) continue;
    const st = String(inv.status || "").toLowerCase();
    if (
      st === "paid" ||
      st === "processed" ||
      st === "refactured" ||
      st === "cancelled" ||
      st === "archived" ||
      st === "storno"
    ) {
      continue;
    }

    if (
      (inv.table === "emitted" || inv.table === "reinvoice") &&
      st === "draft" &&
      !inv.spvIndex &&
      inv.spvStatus !== "validat" &&
      inv.spvStatus !== "in_procesare"
    ) {
      continue;
    }

    if (inv.table === "archive" && inv.direction === "out") {
      const spv = inv.spvIndex ? String(inv.spvIndex).trim() : "";
      const dk = normalizeLogicalDocKey(
        inv.invoiceNumber,
        inv.series,
        inv.partnerCui,
        inv.partnerName
      );
      const primary =
        (spv ? platformOutBySpv.get(spv) : undefined) ||
        (!dk.startsWith("|") ? platformOutByDocKey.get(dk) : undefined);

      if (primary) {
        const pKey = `${primary.table}:${primary.id}`;
        const list = mirrorsByPrimaryKey.get(pKey) || [];
        list.push(inv);
        mirrorsByPrimaryKey.set(pKey, list);
        continue;
      }
    }

    primaryOpen.push(inv);
  }

  return { primaryOpen, mirrorsByPrimaryKey };
}

/**
 * Extracts explicit invoice list tokens from multi-invoice bank references such as:
 *   "Plata fact 0015, 0016"
 *   "FF 101 / 102 / 103"
 *   "FACT-2026-014 + FACT-2026-015"
 *   "c/v facturile 14, 15 si 18"
 */
function extractExplicitMultiInvoiceListTokens(
  reference?: string | null,
  rawDescription?: string | null
): {
  alphaNumTokens: Set<string>;
  shortNumericTokens: Set<string>;
} {
  const sanitized = sanitizeBankTextForInvoiceLookup(
    reference,
    rawDescription
  ).toUpperCase();
  const alphaNumTokens = new Set<string>();
  const shortNumericTokens = new Set<string>();

  if (!sanitized.trim()) {
    return { alphaNumTokens, shortNumericTokens };
  }

  const listBlockRegex =
    /\b(?:FACT(?:URA|URII|URI|URILE)?|FCAT|FCT|INV(?:OICE|OICES)?|FF)(?:\s+NR\.?)?[\s:#.-]*([A-Z0-9][A-Z0-9./_-]*(?:\s*(?:[,/+;&]|\bSI\b|\bAND\b)\s*(?:(?:FACT(?:URA|URI)?|FCT|INV|FF|NR\.?)\s*)*[A-Z0-9][A-Z0-9./_-]*){1,9})/gi;

  let m: RegExpExecArray | null;
  while ((m = listBlockRegex.exec(sanitized)) !== null) {
    const rawList = m[1];
    const parts = rawList
      .split(/(?:[,/+;&]|\bSI\b|\bAND\b)+/i)
      .map((p) =>
        p
          .replace(/\b(?:FACT(?:URA|URI)?|FCAT|FCT|INV(?:OICE)?|FF|NR)\b\.?/gi, "")
          .trim()
      )
      .filter(Boolean);

    let activePrefix = "";
    for (const part of parts) {
      const compact = part.replace(/[^A-Z0-9]/g, "");
      if (!compact) continue;

      if (/[A-Z]/.test(compact) && /\d/.test(compact)) {
        alphaNumTokens.add(compact);
        const prefMatch = compact.match(/^([A-Z]+(?:20\d{2})?)0*(\d+)$/);
        if (prefMatch) {
          activePrefix = prefMatch[1];
          alphaNumTokens.add(`${prefMatch[1]}${prefMatch[2]}`);
          shortNumericTokens.add(prefMatch[2].replace(/^0+/, "") || "0");
        }
      } else if (/^\d{1,12}$/.test(compact)) {
        const trimmedNum = compact.replace(/^0+/, "") || "0";
        if (trimmedNum !== "0") {
          shortNumericTokens.add(trimmedNum);
          if (activePrefix) {
            alphaNumTokens.add(`${activePrefix}${trimmedNum}`);
            alphaNumTokens.add(`${activePrefix}${compact}`);
          }
        }
      }
    }
  }

  // Also detect standalone "+" or "/" joined full alphanumeric invoice codes like "FACT-2026-014 + FACT-2026-015"
  const joinedCodesRegex =
    /\b([A-Z]{2,10}[-./]?(?:20\d{2}[-./]?)?\d{1,10})(?:\s*(?:[,/+;&]|\bSI\b)\s*([A-Z]{2,10}[-./]?(?:20\d{2}[-./]?)?\d{1,10}|\d{1,10}))+/gi;
  let jm: RegExpExecArray | null;
  while ((jm = joinedCodesRegex.exec(sanitized)) !== null) {
    const fullChunk = jm[0];
    const items = fullChunk.split(/(?:[,/+;&]|\bSI\b)+/i).map((x) => x.trim());
    let prefix = "";
    for (const item of items) {
      const compact = item.replace(/[^A-Z0-9]/g, "");
      if (!compact) continue;
      if (/[A-Z]/.test(compact) && /\d/.test(compact)) {
        alphaNumTokens.add(compact);
        const pm = compact.match(/^([A-Z]+(?:20\d{2})?)0*(\d+)$/);
        if (pm) {
          prefix = pm[1];
          alphaNumTokens.add(`${pm[1]}${pm[2]}`);
          shortNumericTokens.add(pm[2].replace(/^0+/, "") || "0");
        }
      } else if (/^\d{1,10}$/.test(compact)) {
        const trimmed = compact.replace(/^0+/, "") || "0";
        if (trimmed !== "0") {
          shortNumericTokens.add(trimmed);
          if (prefix) {
            alphaNumTokens.add(`${prefix}${trimmed}`);
            alphaNumTokens.add(`${prefix}${compact}`);
          }
        }
      }
    }
  }

  return { alphaNumTokens, shortNumericTokens };
}

function doesInvoiceMatchMultiRefTokens(
  inv: ReconcilableInvoice,
  tx: ReconcilableBankTx,
  hasPartnerProof: boolean,
  listTokens: { alphaNumTokens: Set<string>; shortNumericTokens: Set<string> }
): "full" | "list_numeric" | null {
  const direct = doesInvoiceNumberMatchInTx({
    invoiceNumber: inv.invoiceNumber,
    series: inv.series,
    txReference: tx.reference,
    txRawDescription: tx.rawDescription,
    hasPartnerProof,
  });
  if (direct === "full") return "full";
  if (direct === "numeric_with_partner") return "list_numeric";

  const variants = buildInvoiceCodeVariants(inv.invoiceNumber, inv.series);
  for (const code of variants.fullAlphaNumCodes) {
    if (listTokens.alphaNumTokens.has(code)) {
      return "full";
    }
  }
  if (
    variants.pureNumericCode &&
    (listTokens.alphaNumTokens.has(variants.pureNumericCode) ||
      listTokens.shortNumericTokens.has(variants.pureNumericCode))
  ) {
    return "full";
  }
  if (
    hasPartnerProof &&
    variants.trailingNumber &&
    listTokens.shortNumericTokens.has(variants.trailingNumber)
  ) {
    return "list_numeric";
  }
  return null;
}

function buildProposalFromGroup(opts: {
  tx: ReconcilableBankTx;
  invoices: ReconcilableInvoice[];
  bnrRates?: FlexibleBnrRatesInput;
  confidence: number;
  autoApplicable: boolean;
  matchStrategy: SmartReconciliationProposal["matchStrategy"];
  explanationPrefix: string;
}): SmartReconciliationProposal {
  const { tx, invoices, bnrRates } = opts;
  const txCur = normalizeReconciliationCurrency(tx.currency);
  const txSettlementRate =
    txCur === "RON" ? 1 : resolveBnrRateForDate(txCur, tx.txDate, bnrRates) || 1;
  const settledRon =
    txCur === "RON" ? round2(tx.amount) : round2(tx.amount * txSettlementRate);

  const items: SmartProposalInvoiceItem[] = [];
  let sumOriginal = 0;
  let sumBookRon = 0;
  const invCurrencies = new Set<string>();
  let representativeInvRate: number | null = null;

  const sortedInvs = [...invoices].sort((a, b) => {
    const dA = normalizeIsoDate(a.issueDate) || "";
    const dB = normalizeIsoDate(b.issueDate) || "";
    if (dA !== dB) return dA.localeCompare(dB);
    return a.id - b.id;
  });

  for (const inv of sortedInvs) {
    const invCur = normalizeReconciliationCurrency(inv.currency);
    invCurrencies.add(invCur);
    const invRate =
      invCur === "RON"
        ? 1
        : resolveBnrRateForDate(invCur, inv.issueDate, bnrRates);
    const bookRon =
      invCur === "RON"
        ? round2(inv.total)
        : round2(inv.total * (invRate || 1));

    if (invCur !== "RON" && invRate && representativeInvRate === null) {
      representativeInvRate = invRate;
    }

    sumOriginal = round2(sumOriginal + inv.total);
    sumBookRon = round2(sumBookRon + bookRon);

    items.push({
      invoiceTable: inv.table,
      invoiceId: inv.id,
      invoiceNumber: inv.invoiceNumber,
      direction: inv.direction,
      partnerName: inv.partnerName || null,
      partnerCui: inv.partnerCui || null,
      issueDate: inv.issueDate || null,
      dueDate: inv.dueDate || null,
      amount: round2(inv.total),
      currency: invCur,
      bookValueRon: bookRon,
      fxInvoiceRate: invCur === "RON" ? null : invRate,
    });
  }

  const singleInvCur =
    invCurrencies.size === 1 ? Array.from(invCurrencies)[0] : "MIXED";
  const allSameCurrencyAsTx = singleInvCur === txCur;
  const exactSameCurrencySum =
    allSameCurrencyAsTx && Math.abs(sumOriginal - tx.amount) <= 0.05;

  const direction: "in" | "out" = tx.direction === "credit" ? "out" : "in";
  const fx = exactSameCurrencySum
    ? {
        rawCashDiffRon: 0,
        fxDiffRon: 0,
        absDiffRon: 0,
        fxSagaAccount: null,
        fxSagaLabel: null,
        isFavorable: null,
      }
    : classifyRomanianFxDifference({
        direction,
        invoiceBookRon: sumBookRon,
        settledRon,
      });

  const hasFxDiff = Boolean(fx.fxSagaAccount && Math.abs(fx.fxDiffRon) >= 0.05);
  const isMulti = items.length > 1;
  const kind: SmartProposalKind =
    isMulti && hasFxDiff
      ? "multi_invoice_fx"
      : isMulti
        ? "multi_invoice"
        : "fx_diff";

  let impliedSettlementRate: number | null = null;
  if (singleInvCur !== "RON" && singleInvCur !== "MIXED" && txCur === "RON" && sumOriginal > 0) {
    impliedSettlementRate = round4(tx.amount / sumOriginal);
  } else if (txCur !== "RON") {
    impliedSettlementRate = txSettlementRate;
  }

  const invIdsPart = items
    .map((i) => `${i.invoiceTable}:${i.invoiceId}`)
    .join("+");
  const proposalId = `smart_tx${tx.id}_${invIdsPart}`;

  const fxNote =
    hasFxDiff && fx.fxSagaAccount
      ? ` (${fx.fxDiffRon > 0 ? "+" : ""}${fx.fxDiffRon.toFixed(2)} RON → Cont ${fx.fxSagaAccount})`
      : "";

  return {
    proposalId,
    kind,
    transaction: {
      id: tx.id,
      statementId: tx.statementId,
      txDate: tx.txDate,
      bankName: tx.bankName,
      currency: txCur,
      direction: tx.direction,
      operationType: tx.operationType,
      amount: round2(tx.amount),
      counterparty: tx.counterparty || null,
      counterpartyCui: tx.counterpartyCui || null,
      counterpartyIban: tx.counterpartyIban || null,
      reference: tx.reference || null,
      rawDescription: tx.rawDescription || null,
    },
    invoices: items,
    invoicesCurrency: singleInvCur,
    totalInvoicesOriginal: sumOriginal,
    expectedRon: sumBookRon,
    settledAmount: round2(tx.amount),
    settledRon,
    fxDiffRon: hasFxDiff ? fx.fxDiffRon : 0,
    fxSagaAccount: hasFxDiff ? fx.fxSagaAccount : null,
    fxSagaLabel: hasFxDiff ? fx.fxSagaLabel : null,
    fxInvoiceRate: representativeInvRate,
    fxSettlementRate: impliedSettlementRate,
    confidence: opts.confidence,
    autoApplicable: hasFxDiff ? false : opts.autoApplicable,
    matchStrategy: opts.matchStrategy,
    explanation: `${opts.explanationPrefix}${fxNote}`,
  };
}

/**
 *Bounded subset-sum solver for k = 2..maxK on up to 12 candidate invoices.
 */
function findMatchingSubsets(
  candidates: ReconcilableInvoice[],
  targetAmount: number,
  tolerance: number,
  amountGetter: (inv: ReconcilableInvoice) => number,
  maxK = 6
): ReconcilableInvoice[][] {
  const matches: ReconcilableInvoice[][] = [];
  const n = candidates.length;
  if (n < 2) return matches;

  const vals = candidates.map(amountGetter);
  const chosenIdx: number[] = [];

  // Suffix sum pruning for instant < 0.2ms execution
  const suffixSum = new Array<number>(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    suffixSum[i] = suffixSum[i + 1] + Math.max(0, vals[i]);
  }

  const dfs = (startIdx: number, currentSum: number) => {
    const k = chosenIdx.length;
    if (k >= 2 && Math.abs(currentSum - targetAmount) <= tolerance) {
      matches.push(chosenIdx.map((idx) => candidates[idx]));
      if (matches.length >= 4) return; // Enough to prove non-uniqueness
    }
    if (k >= maxK || startIdx >= n || matches.length >= 4) return;
    if (currentSum > targetAmount + tolerance) return;
    if (currentSum + suffixSum[startIdx] < targetAmount - tolerance) return;

    for (let i = startIdx; i < n; i++) {
      const nextSum = currentSum + vals[i];
      if (nextSum > targetAmount + tolerance) continue;
      chosenIdx.push(i);
      dfs(i + 1, nextSum);
      chosenIdx.pop();
      if (matches.length >= 4) return;
    }
  };

  dfs(0, 0);
  return matches;
}

/**
 * Pure Solver 1 — Multi-Invoice Grouped OP Matcher (1 bank transaction -> 2..8 open invoices)
 * Covers:
 *   1A: Explicit Multi-Invoice Reference ("Plata fact 0015, 0016", "FF 101/102/103", "FACT-014 + FACT-015")
 *   1B: Bounded Subset-Sum Grouped OP (k = 2..6 open invoices of matching CUI / Partner Name)
 */
export function findMultiInvoiceGroupedMatches(
  unmatchedTxs: ReconcilableBankTx[],
  openInvoices: ReconcilableInvoice[],
  bnrRates?: FlexibleBnrRatesInput
): SmartReconciliationProposal[] {
  if (!unmatchedTxs.length || openInvoices.length < 2) return [];

  const { primaryOpen } = preparePrimaryOpenInvoices(openInvoices);
  if (primaryOpen.length < 2) return [];

  const rawCandidates: SmartReconciliationProposal[] = [];

  for (const tx of unmatchedTxs) {
    if (!isEligibleReconciliationTx(tx)) continue;

    const txCur = normalizeReconciliationCurrency(tx.currency);
    const txIso = normalizeIsoDate(tx.txDate);
    const txCui = extractTxCui(tx);
    const targetInvDirection: "in" | "out" =
      tx.direction === "credit" ? "out" : "in";

    const dirInvoices = primaryOpen.filter(
      (inv) => inv.direction === targetInvDirection
    );
    if (dirInvoices.length < 2) continue;

    // ── Strategy 1A: Explicit Multi-Invoice Reference ──
    const listTokens = extractExplicitMultiInvoiceListTokens(
      tx.reference,
      tx.rawDescription
    );

    const explicitByPartner = new Map<
      string,
      {
        invoices: ReconcilableInvoice[];
        hasFullCode: boolean;
        hasCui: boolean;
        hasName: boolean;
      }
    >();

    // First pass: check which partner groups have at least one full alphanumeric code or partner proof
    const partnerProofByGroup = new Map<
      string,
      { hasCui: boolean; hasName: boolean; hasFullCode: boolean }
    >();

    for (const inv of dirInvoices) {
      const pKey = getPartnerGroupingKey(inv);
      const invCui = normalizeFiscalCui(inv.partnerCui);
      const hasCui = Boolean(txCui && invCui && txCui === invCui);
      const hasName = doesPartnerNameMatch(
        tx.counterparty,
        tx.rawDescription,
        inv.partnerName
      );
      const directFull = doesInvoiceMatchMultiRefTokens(
        inv,
        tx,
        false,
        listTokens
      );

      const prev = partnerProofByGroup.get(pKey) || {
        hasCui: false,
        hasName: false,
        hasFullCode: false,
      };
      partnerProofByGroup.set(pKey, {
        hasCui: prev.hasCui || hasCui,
        hasName: prev.hasName || hasName,
        hasFullCode: prev.hasFullCode || directFull === "full",
      });
    }

    for (const inv of dirInvoices) {
      const pKey = getPartnerGroupingKey(inv);
      const groupProof = partnerProofByGroup.get(pKey)!;
      const allowShortNumbers =
        groupProof.hasCui || groupProof.hasName || groupProof.hasFullCode;

      const matchKind = doesInvoiceMatchMultiRefTokens(
        inv,
        tx,
        allowShortNumbers,
        listTokens
      );
      if (!matchKind) continue;

      const bucket = explicitByPartner.get(pKey) || {
        invoices: [],
        hasFullCode: false,
        hasCui: groupProof.hasCui,
        hasName: groupProof.hasName,
      };
      bucket.invoices.push(inv);
      if (matchKind === "full") bucket.hasFullCode = true;
      explicitByPartner.set(pKey, bucket);
    }

    let matchedExplicitForTx = false;

    for (const bucket of Array.from(explicitByPartner.values())) {
      if (bucket.invoices.length < 2 || bucket.invoices.length > 8) continue;

      const allSameCur = bucket.invoices.every(
        (i) => normalizeReconciliationCurrency(i.currency) === txCur
      );

      if (allSameCur) {
        const sumOrig = round2(
          bucket.invoices.reduce((acc, i) => acc + i.total, 0)
        );
        const diff = Math.abs(sumOrig - tx.amount);
        const maxFxTol = Math.min(
          Math.max(sumOrig * 0.025, 15),
          sumOrig * 0.05
        );

        if (diff <= 0.05) {
          const invLabel = bucket.invoices
            .map((i) => i.invoiceNumber)
            .join(", ");
          rawCandidates.push(
            buildProposalFromGroup({
              tx,
              invoices: bucket.invoices,
              bnrRates,
              confidence: 98,
              autoApplicable: true,
              matchStrategy: "explicit_multi_ref",
              explanationPrefix: `OP grupat cu ${bucket.invoices.length} facturi menționate explicit în detalii (${invLabel})`,
            })
          );
          matchedExplicitForTx = true;
        } else if (diff >= 0.06 && diff <= maxFxTol) {
          const invLabel = bucket.invoices
            .map((i) => i.invoiceNumber)
            .join(", ");
          rawCandidates.push(
            buildProposalFromGroup({
              tx,
              invoices: bucket.invoices,
              bnrRates,
              confidence: 92,
              autoApplicable: false,
              matchStrategy: "explicit_multi_ref",
              explanationPrefix: `OP grupat (${bucket.invoices.length} facturi menționate: ${invLabel}) cu diferență de curs/rotunjire`,
            })
          );
          matchedExplicitForTx = true;
        }
      } else if (txCur === "RON") {
        // Foreign-currency grouped invoices explicitly referenced and paid in RON
        const expectedBookRon = round2(
          bucket.invoices.reduce((acc, inv) => {
            const ic = normalizeReconciliationCurrency(inv.currency);
            const r = resolveBnrRateForDate(ic, inv.issueDate, bnrRates) || 1;
            return acc + round2(inv.total * r);
          }, 0)
        );
        const expectedTxDayRon = round2(
          bucket.invoices.reduce((acc, inv) => {
            const ic = normalizeReconciliationCurrency(inv.currency);
            const r = resolveBnrRateForDate(ic, tx.txDate, bnrRates) || 1;
            return acc + round2(inv.total * r);
          }, 0)
        );

        const diffBook = Math.abs(tx.amount - expectedBookRon);
        const diffSettle = Math.abs(tx.amount - expectedTxDayRon);
        const tol = Math.max(Math.max(expectedBookRon, expectedTxDayRon) * 0.035, 20);

        if (Math.min(diffBook, diffSettle) <= tol) {
          const invLabel = bucket.invoices
            .map((i) => i.invoiceNumber)
            .join(", ");
          rawCandidates.push(
            buildProposalFromGroup({
              tx,
              invoices: bucket.invoices,
              bnrRates,
              confidence: diffBook <= 0.05 ? 96 : 92,
              autoApplicable: false,
              matchStrategy: "explicit_multi_ref",
              explanationPrefix: `OP grupat în RON pentru ${bucket.invoices.length} facturi în valută (${invLabel})`,
            })
          );
          matchedExplicitForTx = true;
        }
      }
    }

    if (matchedExplicitForTx) continue;

    // ── Strategy 1B: Bounded Subset-Sum Grouped OP (k = 2..6) ──
    const partnerBuckets = new Map<
      string,
      {
        invoices: ReconcilableInvoice[];
        hasCuiMatch: boolean;
        hasNameMatch: boolean;
      }
    >();

    for (const inv of dirInvoices) {
      const invIso = normalizeIsoDate(inv.issueDate);
      const diffDays = diffDaysBetweenIso(txIso, invIso);
      if (diffDays !== null && (diffDays < -7 || diffDays > 180)) continue;

      const invCui = normalizeFiscalCui(inv.partnerCui);
      const hasCui = Boolean(txCui && invCui && txCui === invCui);
      const hasName = doesPartnerNameMatch(
        tx.counterparty,
        tx.rawDescription,
        inv.partnerName
      );
      if (!hasCui && !hasName) continue;

      const pKey = getPartnerGroupingKey(inv);
      const bucket = partnerBuckets.get(pKey) || {
        invoices: [],
        hasCuiMatch: false,
        hasNameMatch: false,
      };
      bucket.invoices.push(inv);
      if (hasCui) bucket.hasCuiMatch = true;
      if (hasName) bucket.hasNameMatch = true;
      partnerBuckets.set(pKey, bucket);
    }

    for (const bucket of Array.from(partnerBuckets.values())) {
      if (bucket.invoices.length < 2) continue;

      // Skip if there is already a 1:1 exact same-currency open invoice for this partner
      const hasExactSingle = bucket.invoices.some(
        (inv) =>
          normalizeReconciliationCurrency(inv.currency) === txCur &&
          Math.abs(inv.total - tx.amount) <= 0.05
      );
      if (hasExactSingle) continue;

      // 1B.1 Same-currency exact subset sum (|sum - tx.amount| <= 0.05)
      const sameCurPool = bucket.invoices
        .filter(
          (inv) =>
            normalizeReconciliationCurrency(inv.currency) === txCur &&
            inv.total <= tx.amount + 0.05
        )
        .sort((a, b) => {
          const dA = normalizeIsoDate(a.issueDate) || "";
          const dB = normalizeIsoDate(b.issueDate) || "";
          if (dB !== dA) return dB.localeCompare(dA);
          return b.id - a.id;
        })
        .slice(0, 12);

      if (sameCurPool.length >= 2) {
        const subsets = findMatchingSubsets(
          sameCurPool,
          tx.amount,
          0.05,
          (inv) => inv.total,
          6
        );

        if (subsets.length === 1) {
          const chosen = subsets[0];
          const allHaveCui =
            bucket.hasCuiMatch &&
            chosen.every(
              (i) => normalizeFiscalCui(i.partnerCui) === txCui && Boolean(txCui)
            );
          const partnerDisplay =
            chosen[0].partnerName || tx.counterparty || "Partener";
          rawCandidates.push(
            buildProposalFromGroup({
              tx,
              invoices: chosen,
              bnrRates,
              confidence: allHaveCui ? 95 : 88,
              autoApplicable: allHaveCui,
              matchStrategy: allHaveCui
                ? "subset_sum_cui"
                : "subset_sum_partner",
              explanationPrefix: allHaveCui
                ? `OP grupat (${chosen.length} facturi ${partnerDisplay}, CUI confirmat, sumă exactă)`
                : `OP grupat (${chosen.length} facturi ${partnerDisplay}, sumă exactă)`,
            })
          );
          continue;
        }
      }

      // 1B.2 Foreign-currency (EUR/USD) grouped OP settled in RON account
      if (txCur === "RON") {
        const fxPool = bucket.invoices
          .filter((inv) => normalizeReconciliationCurrency(inv.currency) !== "RON")
          .sort((a, b) => {
            const dA = normalizeIsoDate(a.issueDate) || "";
            const dB = normalizeIsoDate(b.issueDate) || "";
            if (dB !== dA) return dB.localeCompare(dA);
            return b.id - a.id;
          })
          .slice(0, 10);

        if (fxPool.length >= 2) {
          const txDayRonGetter = (inv: ReconcilableInvoice) => {
            const ic = normalizeReconciliationCurrency(inv.currency);
            const r = resolveBnrRateForDate(ic, tx.txDate, bnrRates) || 1;
            return round2(inv.total * r);
          };
          const tolRon = Math.max(tx.amount * 0.015, 5);
          const fxSubsets = findMatchingSubsets(
            fxPool,
            tx.amount,
            tolRon,
            txDayRonGetter,
            5
          );

          if (fxSubsets.length === 1) {
            const chosen = fxSubsets[0];
            const partnerDisplay =
              chosen[0].partnerName || tx.counterparty || "Partener";
            rawCandidates.push(
              buildProposalFromGroup({
                tx,
                invoices: chosen,
                bnrRates,
                confidence: bucket.hasCuiMatch ? 89 : 83,
                autoApplicable: false,
                matchStrategy: "subset_sum_partner",
                explanationPrefix: `OP grupat în RON pentru ${chosen.length} facturi în valută (${partnerDisplay})`,
              })
            );
          }
        }
      }
    }
  }

  return deduplicateSmartProposals(rawCandidates);
}

/**
 * Pure Solver 2 — BNR Exchange-Rate Difference Matcher (Cont SAGA 665 / 765)
 * Covers:
 *   1. Foreign-currency invoice (EUR / USD / GBP / CHF) settled in RON bank account
 *   2. Same-currency settlement with small BNR FX / tariff conversion difference when
 *      explicit invoice number OR (exact CUI + close date + FX/foreign-currency link) is present
 */
export function findBnrFxDifferenceMatches(
  unmatchedTxs: ReconcilableBankTx[],
  openInvoices: ReconcilableInvoice[],
  bnrRates?: FlexibleBnrRatesInput
): SmartReconciliationProposal[] {
  if (!unmatchedTxs.length || !openInvoices.length) return [];

  const { primaryOpen } = preparePrimaryOpenInvoices(openInvoices);
  if (!primaryOpen.length) return [];

  const rawCandidates: SmartReconciliationProposal[] = [];

  for (const tx of unmatchedTxs) {
    if (!isEligibleReconciliationTx(tx)) continue;

    const txCur = normalizeReconciliationCurrency(tx.currency);
    const txIso = normalizeIsoDate(tx.txDate);
    const txCui = extractTxCui(tx);
    const targetInvDirection: "in" | "out" =
      tx.direction === "credit" ? "out" : "in";
    const txCombinedText = `${tx.reference || ""} ${tx.rawDescription || ""}`;
    const hasTxFxHint = FX_MENTION_HINT_REGEX.test(
      stripDiacritics(txCombinedText)
    );

    for (const inv of primaryOpen) {
      if (inv.direction !== targetInvDirection) continue;

      const invCur = normalizeReconciliationCurrency(inv.currency);
      const invIso = normalizeIsoDate(inv.issueDate);
      const diffDays = diffDaysBetweenIso(txIso, invIso);
      if (diffDays !== null && diffDays < -7) continue;

      const invCui = normalizeFiscalCui(inv.partnerCui);
      const hasCuiMatch = Boolean(txCui && invCui && txCui === invCui);
      const hasNameMatch = doesPartnerNameMatch(
        tx.counterparty,
        tx.rawDescription,
        inv.partnerName
      );
      const hasPartnerProof = hasCuiMatch || hasNameMatch;

      const invNumMatch = doesInvoiceNumberMatchInTx({
        invoiceNumber: inv.invoiceNumber,
        series: inv.series,
        txReference: tx.reference,
        txRawDescription: tx.rawDescription,
        hasPartnerProof,
      });

      if (!invNumMatch && !hasPartnerProof) continue;
      if (!invNumMatch && diffDays !== null && diffDays > 120) continue;

      // Case 1: Foreign-currency invoice (EUR / USD / etc.) settled in RON bank account
      if (invCur !== "RON" && txCur === "RON") {
        const issueRate = resolveBnrRateForDate(invCur, invIso, bnrRates);
        if (!issueRate || issueRate <= 0) continue;
        const settlementBnrRate =
          resolveBnrRateForDate(invCur, txIso, bnrRates) || issueRate;

        const bookRon = round2(inv.total * issueRate);
        const expectedSettleRon = round2(inv.total * settlementBnrRate);

        const diffFromBook = Math.abs(tx.amount - bookRon);
        const diffFromSettle = Math.abs(tx.amount - expectedSettleRon);
        const closestDiff = Math.min(diffFromBook, diffFromSettle);

        // Realistic bank/BNR FX tolerance: ±4.5% when explicit invoice number matches, ±2.5% when partner CUI/Name matches
        const maxRelPct = invNumMatch ? 0.045 : 0.025;
        const maxAllowedDiff = Math.max(
          Math.max(bookRon, expectedSettleRon) * maxRelPct,
          invNumMatch ? 20 : 8
        );

        if (closestDiff > maxAllowedDiff) continue;

        const confidence = invNumMatch
          ? hasCuiMatch
            ? 96
            : 94
          : hasCuiMatch
            ? 90
            : 84;

        const impliedRate = round4(tx.amount / inv.total);
        rawCandidates.push(
          buildProposalFromGroup({
            tx,
            invoices: [inv],
            bnrRates,
            confidence,
            autoApplicable: false,
            matchStrategy: "cross_currency_bnr",
            explanationPrefix: `Factură ${inv.invoiceNumber} (${inv.total.toFixed(2)} ${invCur}, curs emitere ${issueRate.toFixed(4)}) decontată în RON la curs ${impliedRate.toFixed(4)}`,
          })
        );
        continue;
      }

      // Case 2: Same-currency settlement with small BNR FX rounding / tariff conversion difference
      if (invCur === txCur) {
        const absDiff = round2(Math.abs(tx.amount - inv.total));
        if (absDiff < 0.06) continue; // <= 0.05 is handled by standard 1:1 exact reconciliation

        const maxTol = Math.min(
          Math.max(inv.total * 0.025, 15),
          inv.total * 0.05
        );
        if (absDiff > maxTol) continue;

        const closeDate =
          diffDays === null || (diffDays >= -2 && diffDays <= 45);
        const isSafeSameCurrencyFx =
          invNumMatch !== null ||
          (hasCuiMatch && closeDate && (invCur !== "RON" || hasTxFxHint));

        if (!isSafeSameCurrencyFx) continue;

        const confidence = invNumMatch
          ? hasCuiMatch
            ? 94
            : 91
          : 86;

        rawCandidates.push(
          buildProposalFromGroup({
            tx,
            invoices: [inv],
            bnrRates,
            confidence,
            autoApplicable: false,
            matchStrategy: "same_currency_fx_diff",
            explanationPrefix: `Decontare factură ${inv.invoiceNumber} cu diferență de curs / conversie BNR`,
          })
        );
      }
    }
  }

  return deduplicateSmartProposals(rawCandidates);
}

export function deduplicateSmartProposals(
  candidates: SmartReconciliationProposal[]
): SmartReconciliationProposal[] {
  if (candidates.length <= 1) return candidates;

  const sorted = [...candidates].sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    if (b.invoices.length !== a.invoices.length) {
      return b.invoices.length - a.invoices.length;
    }
    const aAbsFx = Math.abs(a.fxDiffRon || 0);
    const bAbsFx = Math.abs(b.fxDiffRon || 0);
    if (Math.abs(aAbsFx - bAbsFx) > 0.01) return aAbsFx - bAbsFx;
    const dCmp = String(b.transaction.txDate || "").localeCompare(
      String(a.transaction.txDate || "")
    );
    if (dCmp !== 0) return dCmp;
    return a.transaction.id - b.transaction.id;
  });

  const usedTxIds = new Set<number>();
  const usedInvKeys = new Set<string>();
  const accepted: SmartReconciliationProposal[] = [];

  for (const prop of sorted) {
    if (usedTxIds.has(prop.transaction.id)) continue;
    const hasConflictInv = prop.invoices.some((i) =>
      usedInvKeys.has(`${i.invoiceTable}:${i.invoiceId}`)
    );
    if (hasConflictInv) continue;

    usedTxIds.add(prop.transaction.id);
    for (const inv of prop.invoices) {
      usedInvKeys.add(`${inv.invoiceTable}:${inv.invoiceId}`);
    }
    accepted.push(prop);
  }

  return accepted;
}

export async function loadBnrRatesForReconciliation(
  dates: Array<string | null | undefined>,
  currencies: Array<string | null | undefined>
): Promise<BnrRatesLookup> {
  const foreignCurrencies = Array.from(
    new Set(
      currencies
        .map((c) => normalizeReconciliationCurrency(c))
        .filter((c) => c !== "RON")
    )
  );

  if (foreignCurrencies.length === 0) {
    return { byDate: {}, latest: { RON: 1 } };
  }

  const years = new Set<number>();
  const currentYear = new Date().getFullYear();

  for (const rawDate of dates) {
    const iso = normalizeIsoDate(rawDate);
    if (!iso) continue;
    const y = parseInt(iso.slice(0, 4), 10);
    if (y >= 2018 && y <= currentYear + 1) {
      years.add(y);
      if (iso.slice(5, 7) === "01") {
        years.add(y - 1);
      }
    }
  }
  if (years.size === 0) {
    years.add(currentYear);
  }

  const byDate: Record<string, Record<string, number>> = {};
  const latest: Record<string, number> = { RON: 1 };

  await Promise.all([
    ...Array.from(years).map(async (yr) => {
      try {
        const cubes = await fetchBnrYearRates(yr);
        for (const c of cubes) {
          byDate[c.date] = { ...(byDate[c.date] || {}), ...c.rates };
        }
      } catch {
        // Fallback handled below
      }
    }),
    (async () => {
      try {
        const live = await fetchBnrExchangeRates();
        if (live?.rates) {
          for (const [k, v] of Object.entries(live.rates)) {
            if (typeof v === "number" && Number.isFinite(v) && v > 0) {
              latest[k] = v;
            }
          }
        }
        if (Array.isArray(live?.history)) {
          for (const h of live.history) {
            byDate[h.date] = {
              ...(byDate[h.date] || {}),
              EUR: h.EUR,
              USD: h.USD,
              GBP: h.GBP,
              CHF: h.CHF,
              MDL: h.MDL,
            };
          }
        }
      } catch {
        // Offline / test fallback
      }
    })(),
  ]);

  return { byDate, latest };
}

async function loadTenantInvoicesForSmartReconciliation(
  db: any,
  tenantId: number
): Promise<ReconcilableInvoice[]> {
  const [emRows, arRows, reRows] = await Promise.all([
    db
      .select({
        id: emittedInvoices.id,
        number: emittedInvoices.number,
        series: emittedInvoices.series,
        clientName: emittedInvoices.clientName,
        clientCUI: emittedInvoices.clientCUI,
        issueDate: emittedInvoices.issueDate,
        dueDate: emittedInvoices.dueDate,
        total: emittedInvoices.total,
        currency: emittedInvoices.currency,
        status: emittedInvoices.status,
        spvIndex: emittedInvoices.spvIndex,
        spvStatus: emittedInvoices.spvStatus,
      })
      .from(emittedInvoices)
      .where(eq(emittedInvoices.tenantId, tenantId)),
    db
      .select({
        id: invoiceArchive.id,
        direction: invoiceArchive.direction,
        invoiceNumber: invoiceArchive.invoiceNumber,
        supplierName: invoiceArchive.supplierName,
        supplierCUI: invoiceArchive.supplierCUI,
        issueDate: invoiceArchive.issueDate,
        dueDate: invoiceArchive.dueDate,
        total: invoiceArchive.total,
        currency: invoiceArchive.currency,
        status: invoiceArchive.status,
        spvIndex: invoiceArchive.spvIndex,
      })
      .from(invoiceArchive)
      .where(eq(invoiceArchive.tenantId, tenantId)),
    db
      .select({
        id: reInvoices.id,
        number: reInvoices.number,
        clientName: reInvoices.clientName,
        clientCUI: reInvoices.clientCUI,
        issueDate: reInvoices.issueDate,
        dueDate: reInvoices.dueDate,
        total: reInvoices.total,
        currency: reInvoices.currency,
        status: reInvoices.status,
        spvIndex: reInvoices.spvIndex,
        spvStatus: reInvoices.spvStatus,
      })
      .from(reInvoices)
      .where(eq(reInvoices.tenantId, tenantId)),
  ]);

  const invoices: ReconcilableInvoice[] = [];

  for (const e of emRows) {
    invoices.push({
      table: "emitted",
      id: e.id,
      direction: "out",
      invoiceNumber: e.number || `FACT-${e.id}`,
      series: e.series,
      partnerName: e.clientName,
      partnerCui: e.clientCUI,
      issueDate: e.issueDate,
      dueDate: e.dueDate,
      total: parseFloat(String(e.total || "0")) || 0,
      currency: e.currency || "RON",
      status: String(e.status || "sent"),
      spvIndex: e.spvIndex,
      spvStatus: e.spvStatus,
    });
  }

  for (const a of arRows) {
    invoices.push({
      table: "archive",
      id: a.id,
      direction: a.direction === "out" ? "out" : "in",
      invoiceNumber: a.invoiceNumber || `#${a.id}`,
      series: null,
      partnerName: a.supplierName,
      partnerCui: a.supplierCUI,
      issueDate: a.issueDate,
      dueDate: a.dueDate,
      total: parseFloat(String(a.total || "0")) || 0,
      currency: a.currency || "RON",
      status: String(a.status || "pending"),
      spvIndex: a.spvIndex,
      spvStatus: null,
    });
  }

  for (const r of reRows) {
    invoices.push({
      table: "reinvoice",
      id: r.id,
      direction: "out",
      invoiceNumber: r.number || `RF-${r.id}`,
      series: null,
      partnerName: r.clientName,
      partnerCui: r.clientCUI,
      issueDate: r.issueDate,
      dueDate: r.dueDate,
      total: parseFloat(String(r.total || "0")) || 0,
      currency: r.currency || "RON",
      status: String(r.status || "sent"),
      spvIndex: r.spvIndex,
      spvStatus: r.spvStatus,
    });
  }

  return invoices;
}

export async function detectTenantSmartReconciliationProposals(
  db: any,
  tenantId: number,
  options?: { statementId?: number }
): Promise<SmartReconciliationProposal[]> {
  if (!db || !tenantId) return [];

  await ensureBankInvoiceReconciliationsTable(db);

  const [txRows]: any = await db.execute(sql`
    SELECT
      tx.id,
      tx.statementId,
      tx.txDate,
      COALESCE(bs.currency, tx.currency, 'RON') AS currency,
      COALESCE(bs.bankName, tx.bankName, 'Cont Bancar') AS bankName,
      tx.direction,
      tx.operationType,
      tx.amount,
      tx.counterparty,
      tx.counterpartyCui,
      tx.counterpartyIban,
      tx.reference,
      tx.rawDescription
    FROM bankStatementTransactions tx
    INNER JOIN bankStatements bs
      ON bs.id = tx.statementId AND bs.tenantId = tx.tenantId
    WHERE tx.tenantId = ${tenantId}
    ORDER BY tx.txDate DESC, tx.statementId DESC, tx.txIndex ASC, tx.id DESC
  `);

  if (!txRows || txRows.length === 0) return [];

  const [recRows]: any = await db.execute(sql`
    SELECT transactionId, invoiceTable, invoiceId, dismissed
    FROM bankInvoiceReconciliations
    WHERE tenantId = ${tenantId}
  `);

  const reconciledTxIds = new Set<number>();
  const excludedInvKeys = new Set<string>();
  for (const r of recRows || []) {
    const invKey = `${r.invoiceTable}:${r.invoiceId}`;
    excludedInvKeys.add(invKey);
    if (Number(r.dismissed) === 0) {
      reconciledTxIds.add(Number(r.transactionId));
    }
  }

  const unmatchedTxs: ReconcilableBankTx[] = (txRows || [])
    .filter((t: any) => !reconciledTxIds.has(Number(t.id)))
    .map((t: any) => ({
      id: Number(t.id),
      statementId: Number(t.statementId),
      txDate: String(t.txDate || ""),
      currency: String(t.currency || "RON"),
      bankName: String(t.bankName || "Cont Bancar"),
      direction: String(t.direction || "debit") === "credit" ? "credit" : "debit",
      operationType: String(t.operationType || "plata"),
      amount: Number(t.amount || 0),
      counterparty: t.counterparty || null,
      counterpartyCui: t.counterpartyCui || null,
      counterpartyIban: t.counterpartyIban || null,
      reference: t.reference || null,
      rawDescription: t.rawDescription || null,
    }));

  if (unmatchedTxs.length === 0) return [];

  const allInvoices = await loadTenantInvoicesForSmartReconciliation(db, tenantId);
  const openInvoices = allInvoices.filter(
    (inv) => !excludedInvKeys.has(`${inv.table}:${inv.id}`)
  );

  if (openInvoices.length === 0) return [];

  const bnrRates = await loadBnrRatesForReconciliation(
    [
      ...unmatchedTxs.map((t) => t.txDate),
      ...openInvoices.map((i) => i.issueDate),
    ],
    [
      ...unmatchedTxs.map((t) => t.currency),
      ...openInvoices.map((i) => i.currency),
    ]
  );

  const multiMatches = findMultiInvoiceGroupedMatches(
    unmatchedTxs,
    openInvoices,
    bnrRates
  );
  const fxMatches = findBnrFxDifferenceMatches(
    unmatchedTxs,
    openInvoices,
    bnrRates
  );

  const combined = deduplicateSmartProposals([...multiMatches, ...fxMatches]);

  if (options?.statementId && options.statementId > 0) {
    return combined.filter(
      (p) => p.transaction.statementId === options.statementId
    );
  }

  return combined;
}

export interface ApplySmartReconciliationResult {
  transactionId: number;
  statementId: number;
  reconciledCount: number;
  newlyMarkedCount: number;
  fxDiffRon: number;
  fxSagaAccount: "665" | "765" | null;
  groupMatchId: string | null;
  newlyMarkedInvoices: Array<{
    invoiceTable: ReconcilableInvoiceTable;
    invoiceId: number;
    invoiceNumber: string;
    direction: "in" | "out";
    amount: number;
    currency: string;
  }>;
}

export async function applyTenantSmartReconciliationProposal(
  db: any,
  tenantId: number,
  input: {
    transactionId: number;
    invoices: Array<{
      invoiceTable: ReconcilableInvoiceTable;
      invoiceId: number;
    }>;
  }
): Promise<ApplySmartReconciliationResult> {
  if (!db || !tenantId) {
    throw new Error("Baza de date sau firma activă este indisponibilă.");
  }
  if (!input.invoices || input.invoices.length === 0) {
    throw new Error("Selectează cel puțin o factură pentru reconciliere.");
  }

  await ensureBankInvoiceReconciliationsTable(db);

  // 1. Strictly verify transaction belongs to tenantId
  const [txRows]: any = await db.execute(sql`
    SELECT
      tx.id,
      tx.statementId,
      tx.txDate,
      COALESCE(bs.currency, tx.currency, 'RON') AS currency,
      COALESCE(bs.bankName, tx.bankName, 'Cont Bancar') AS bankName,
      tx.direction,
      tx.operationType,
      tx.amount
    FROM bankStatementTransactions tx
    INNER JOIN bankStatements bs
      ON bs.id = tx.statementId AND bs.tenantId = tx.tenantId
    WHERE tx.tenantId = ${tenantId}
      AND tx.id = ${input.transactionId}
    LIMIT 1
  `);

  const txRow = txRows?.[0];
  if (!txRow) {
    throw new Error(
      "Tranzacția bancară nu a fost găsită sau nu aparține firmei active."
    );
  }

  const txId = Number(txRow.id);
  const statementId = Number(txRow.statementId);
  const txDate = String(txRow.txDate || "");
  const txCur = normalizeReconciliationCurrency(txRow.currency);
  const bankName = String(txRow.bankName || "Cont Bancar");
  const txDirection: "credit" | "debit" =
    String(txRow.direction || "debit") === "credit" ? "credit" : "debit";
  const txAmount = round2(Number(txRow.amount || 0));
  const expectedInvDirection: "in" | "out" =
    txDirection === "credit" ? "out" : "in";

  // Deduplicate requested invoice keys
  const requestedMap = new Map<
    string,
    { invoiceTable: ReconcilableInvoiceTable; invoiceId: number }
  >();
  for (const item of input.invoices) {
    requestedMap.set(`${item.invoiceTable}:${item.invoiceId}`, item);
  }
  const uniqueRequested = Array.from(requestedMap.values());

  // 2. Load tenant's invoices and strictly verify ownership of every requested (invoiceTable, invoiceId)
  const allTenantInvoices = await loadTenantInvoicesForSmartReconciliation(
    db,
    tenantId
  );
  const byKey = new Map<string, ReconcilableInvoice>();
  for (const inv of allTenantInvoices) {
    byKey.set(`${inv.table}:${inv.id}`, inv);
  }

  const verifiedInvoices: ReconcilableInvoice[] = [];
  for (const req of uniqueRequested) {
    const found = byKey.get(`${req.invoiceTable}:${req.invoiceId}`);
    if (!found) {
      throw new Error(
        `Factura ${req.invoiceTable}#${req.invoiceId} nu a fost găsită sau nu aparține firmei active.`
      );
    }
    if (found.direction !== expectedInvDirection) {
      throw new Error(
        `Direcția facturii ${found.invoiceNumber} nu corespunde cu sensul tranzacției bancare.`
      );
    }
    verifiedInvoices.push(found);
  }

  // Also locate any SPV archive mirrors for outgoing emitted/reinvoice items so they stay in sync
  const { mirrorsByPrimaryKey } = preparePrimaryOpenInvoices(allTenantInvoices);

  // 3. Load BNR exchange rates to compute exact RON book value & FX difference (665 / 765)
  const bnrRates = await loadBnrRatesForReconciliation(
    [txDate, ...verifiedInvoices.map((i) => i.issueDate)],
    [txCur, ...verifiedInvoices.map((i) => i.currency)]
  );

  const txRate =
    txCur === "RON" ? 1 : resolveBnrRateForDate(txCur, txDate, bnrRates) || 1;
  const settledRon =
    txCur === "RON" ? txAmount : round2(txAmount * txRate);

  const perInvCalc = verifiedInvoices.map((inv) => {
    const invCur = normalizeReconciliationCurrency(inv.currency);
    const invRate =
      invCur === "RON"
        ? 1
        : resolveBnrRateForDate(invCur, inv.issueDate, bnrRates) || 1;
    const bookRon =
      invCur === "RON" ? round2(inv.total) : round2(inv.total * invRate);
    return {
      inv,
      invCur,
      invRate: invCur === "RON" ? null : invRate,
      bookRon,
    };
  });

  const sumOriginal = round2(
    perInvCalc.reduce((acc, x) => acc + x.inv.total, 0)
  );
  const sumBookRon = round2(perInvCalc.reduce((acc, x) => acc + x.bookRon, 0));
  const allSameCurAsTx = perInvCalc.every((x) => x.invCur === txCur);
  const isExactSameCurrency =
    allSameCurAsTx && Math.abs(sumOriginal - txAmount) <= 0.05;

  const fx = isExactSameCurrency
    ? {
        rawCashDiffRon: 0,
        fxDiffRon: 0,
        absDiffRon: 0,
        fxSagaAccount: null as "665" | "765" | null,
      }
    : classifyRomanianFxDifference({
        direction: expectedInvDirection,
        invoiceBookRon: sumBookRon,
        settledRon,
      });

  const hasFxDiff = Boolean(fx.fxSagaAccount && Math.abs(fx.fxDiffRon) >= 0.05);
  const totalFxDiffRon = hasFxDiff ? fx.fxDiffRon : 0;
  const fxSagaAccount = hasFxDiff ? fx.fxSagaAccount : null;

  const isMulti = perInvCalc.length > 1;
  const groupMatchId = isMulti ? `grp_tx_${txId}` : null;
  const matchReason =
    isMulti && hasFxDiff
      ? "smart_multi_fx"
      : isMulti
        ? "smart_multi_invoice"
        : hasFxDiff
          ? "smart_bnr_fx"
          : "smart_cross_currency";

  // Check existing reconciliation rows for previousStatus preservation
  const [existingRows]: any = await db.execute(
    sql`SELECT invoiceTable, invoiceId, autoMarkedPaid, previousStatus FROM bankInvoiceReconciliations WHERE tenantId = ${tenantId}`
  );
  const existingByKey = new Map<string, any>();
  for (const r of existingRows || []) {
    existingByKey.set(`${r.invoiceTable}:${r.invoiceId}`, r);
  }

  let allocatedAmtSoFar = 0;
  let allocatedFxSoFar = 0;
  let newlyMarkedCount = 0;
  const newlyMarkedInvoices: ApplySmartReconciliationResult["newlyMarkedInvoices"] =
    [];

  for (let idx = 0; idx < perInvCalc.length; idx++) {
    const item = perInvCalc[idx];
    const inv = item.inv;
    const isLast = idx === perInvCalc.length - 1;
    const weight =
      sumBookRon > 0 ? item.bookRon / sumBookRon : 1 / perInvCalc.length;

    const allocatedTxAmt = isLast
      ? round2(txAmount - allocatedAmtSoFar)
      : round2(txAmount * weight);
    allocatedAmtSoFar = round2(allocatedAmtSoFar + allocatedTxAmt);

    const allocatedFxRon = hasFxDiff
      ? isLast
        ? round2(totalFxDiffRon - allocatedFxSoFar)
        : round2(totalFxDiffRon * weight)
      : null;
    if (allocatedFxRon !== null) {
      allocatedFxSoFar = round2(allocatedFxSoFar + allocatedFxRon);
    }

    const impliedSettlementRate =
      item.invCur !== "RON" && txCur === "RON" && inv.total > 0
        ? round4(allocatedTxAmt / inv.total)
        : txCur !== "RON"
          ? txRate
          : null;

    const invKey = `${inv.table}:${inv.id}`;
    const existingRec = existingByKey.get(invKey);
    const curStatus = String(inv.status || "pending");
    let didChangeStatus = false;

    if (inv.table === "emitted") {
      if (curStatus !== "paid" && curStatus !== "cancelled") {
        await db
          .update(emittedInvoices)
          .set({ status: "paid" })
          .where(
            and(
              eq(emittedInvoices.id, inv.id),
              eq(emittedInvoices.tenantId, tenantId)
            )
          );
        didChangeStatus = true;
      }
    } else if (inv.table === "reinvoice") {
      if (curStatus !== "paid" && curStatus !== "cancelled") {
        await db
          .update(reInvoices)
          .set({ status: "paid" })
          .where(
            and(
              eq(reInvoices.id, inv.id),
              eq(reInvoices.tenantId, tenantId)
            )
          );
        didChangeStatus = true;
      }
    } else if (inv.table === "archive") {
      if (
        curStatus !== "processed" &&
        curStatus !== "refactured" &&
        curStatus !== "archived"
      ) {
        await db
          .update(invoiceArchive)
          .set({ status: "processed" })
          .where(
            and(
              eq(invoiceArchive.id, inv.id),
              eq(invoiceArchive.tenantId, tenantId)
            )
          );
        didChangeStatus = true;
      }
    }

    const preservedAutoFlag =
      didChangeStatus ||
      (existingRec && Number(existingRec.autoMarkedPaid) === 1)
        ? 1
        : 0;
    const preservedPrevStatus = didChangeStatus
      ? curStatus
      : existingRec?.previousStatus || curStatus;

    if (didChangeStatus) {
      newlyMarkedCount++;
      newlyMarkedInvoices.push({
        invoiceTable: inv.table,
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        direction: inv.direction,
        amount: allocatedTxAmt,
        currency: txCur,
      });
    }

    await db.execute(sql`
      INSERT INTO bankInvoiceReconciliations (
        tenantId, statementId, transactionId, invoiceTable, invoiceId,
        invoiceNumber, invoiceDirection, matchedAmount, currency,
        txDate, bankName, matchReason, confidence,
        autoMarkedPaid, previousStatus, dismissed,
        fxDiffRon, fxSagaAccount, fxInvoiceRate, fxSettlementRate, groupMatchId
      ) VALUES (
        ${tenantId}, ${statementId}, ${txId}, ${inv.table}, ${inv.id},
        ${inv.invoiceNumber ? inv.invoiceNumber.slice(0, 100) : null},
        ${inv.direction},
        ${allocatedTxAmt.toFixed(2)},
        ${txCur.slice(0, 10)},
        ${txDate.slice(0, 20)},
        ${bankName ? bankName.slice(0, 150) : null},
        ${matchReason},
        ${95},
        ${preservedAutoFlag},
        ${preservedPrevStatus ? String(preservedPrevStatus).slice(0, 32) : null},
        0,
        ${allocatedFxRon !== null ? allocatedFxRon.toFixed(2) : null},
        ${fxSagaAccount},
        ${item.invRate !== null ? item.invRate.toFixed(4) : null},
        ${impliedSettlementRate !== null ? impliedSettlementRate.toFixed(4) : null},
        ${groupMatchId}
      )
      ON DUPLICATE KEY UPDATE
        statementId = VALUES(statementId),
        transactionId = VALUES(transactionId),
        invoiceNumber = VALUES(invoiceNumber),
        invoiceDirection = VALUES(invoiceDirection),
        matchedAmount = VALUES(matchedAmount),
        currency = VALUES(currency),
        txDate = VALUES(txDate),
        bankName = VALUES(bankName),
        matchReason = VALUES(matchReason),
        confidence = VALUES(confidence),
        autoMarkedPaid = IF(autoMarkedPaid = 1, 1, VALUES(autoMarkedPaid)),
        previousStatus = COALESCE(previousStatus, VALUES(previousStatus)),
        dismissed = 0,
        fxDiffRon = VALUES(fxDiffRon),
        fxSagaAccount = VALUES(fxSagaAccount),
        fxInvoiceRate = VALUES(fxInvoiceRate),
        fxSettlementRate = VALUES(fxSettlementRate),
        groupMatchId = VALUES(groupMatchId)
    `);

    // Keep SPV archive mirrors of platform-emitted/reinvoiced outgoing invoices in sync
    const mirrors = mirrorsByPrimaryKey.get(invKey) || [];
    if (mirrors.length > 0) {
      const mirrorIdsToMark = mirrors
        .filter((m) => {
          const mst = String(m.status || "").toLowerCase();
          return (
            mst !== "processed" && mst !== "refactured" && mst !== "archived"
          );
        })
        .map((m) => m.id);

      if (mirrorIdsToMark.length > 0) {
        await db
          .update(invoiceArchive)
          .set({ status: "processed" })
          .where(
            and(
              eq(invoiceArchive.tenantId, tenantId),
              inArray(invoiceArchive.id, mirrorIdsToMark)
            )
          );
      }

      for (const mir of mirrors) {
        const mirPrev = String(mir.status || "pending");
        const mirChanged = mirrorIdsToMark.includes(mir.id) ? 1 : 0;
        await db.execute(sql`
          INSERT INTO bankInvoiceReconciliations (
            tenantId, statementId, transactionId, invoiceTable, invoiceId,
            invoiceNumber, invoiceDirection, matchedAmount, currency,
            txDate, bankName, matchReason, confidence,
            autoMarkedPaid, previousStatus, dismissed,
            fxDiffRon, fxSagaAccount, fxInvoiceRate, fxSettlementRate, groupMatchId
          ) VALUES (
            ${tenantId}, ${statementId}, ${txId}, ${"archive"}, ${mir.id},
            ${(mir.invoiceNumber || inv.invoiceNumber || "").slice(0, 100) || null},
            ${mir.direction},
            ${allocatedTxAmt.toFixed(2)},
            ${txCur.slice(0, 10)},
            ${txDate.slice(0, 20)},
            ${bankName ? bankName.slice(0, 150) : null},
            ${matchReason},
            ${95},
            ${mirChanged},
            ${mirPrev.slice(0, 32)},
            0,
            ${null},
            ${fxSagaAccount},
            ${item.invRate !== null ? item.invRate.toFixed(4) : null},
            ${impliedSettlementRate !== null ? impliedSettlementRate.toFixed(4) : null},
            ${groupMatchId}
          )
          ON DUPLICATE KEY UPDATE
            statementId = VALUES(statementId),
            transactionId = VALUES(transactionId),
            matchedAmount = VALUES(matchedAmount),
            currency = VALUES(currency),
            txDate = VALUES(txDate),
            bankName = VALUES(bankName),
            matchReason = VALUES(matchReason),
            dismissed = 0,
            fxSagaAccount = VALUES(fxSagaAccount),
            groupMatchId = VALUES(groupMatchId)
        `);
      }
    }
  }

  return {
    transactionId: txId,
    statementId,
    reconciledCount: perInvCalc.length,
    newlyMarkedCount,
    fxDiffRon: totalFxDiffRon,
    fxSagaAccount,
    groupMatchId,
    newlyMarkedInvoices,
  };
}
