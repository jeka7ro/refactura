import { and, desc, eq, sql } from "drizzle-orm";
import {
  bankStatements,
  emittedInvoices,
  invoiceArchive,
  reInvoices,
  tenants,
} from "../drizzle/schema";
import {
  getTenantBankReconciliationMaps,
  isPrepaidOrCardPaidReceivedXml,
  normalizeFiscalCui,
  normalizeReconciliationCurrency,
} from "./bankInvoiceReconciliation";
import { detectBankFromIban, ensureBankStatementsTable } from "./bankStatementsRouter";
import {
  addDaysIso,
  ensureBillingAutomationTables,
  normalizeIsoDate,
  todayIsoBucharest,
  unwrapSqlRows,
} from "./billingAutomationService";
import { fetchBnrExchangeRates, getBnrRateForDate } from "./bnrService";
import { ensureFiscalAndTransportTables } from "./fiscalReceiptsAndETransportService";
import {
  doesTariffMatchClient,
  ensureSubscriptionTariffsTables,
  listTenantSubscriptionTariffs,
  type ClientSubscriptionTariffRow,
} from "./subscriptionTariffsService";

export type CashFlowEventKind =
  | "inflow_invoice"
  | "inflow_subscription"
  | "outflow_supplier"
  | "outflow_vat";

export interface RawCashFlowEvent {
  id: string;
  date: string;
  kind: CashFlowEventKind;
  title: string;
  partnerName: string;
  amountOriginal: number;
  currency: string;
  amountRon: number;
  isOverdue: boolean;
  href: string;
}

export interface ProjectedCashFlowEvent extends RawCashFlowEvent {
  signedImpactRon: number;
  projectedBalanceAfterRon: number;
}

export interface CashFlowTimelinePoint {
  date: string;
  shortDate: string;
  projectedBalanceRon: number;
  inflowsRon: number;
  outflowsRon: number;
  isVatDueDate: boolean;
}

export interface VatRadarBreakdown {
  vatMonth: string;
  vatDueDate: string;
  collectedVatRon: number;
  collectedBaseNetRon: number;
  collectedGrossRon: number;
  emittedInvoicesCount: number;
  reInvoicesCount: number;
  deductibleVatSpvRon: number;
  deductibleBaseSpvRon: number;
  spvInvoicesCount: number;
  deductibleVatReceiptsRon: number;
  deductibleReceiptsGrossRon: number;
  deductibleReceiptsCount: number;
  totalDeductibleVatRon: number;
  netVatPayableRon: number;
  direction: "payable" | "recoverable" | "zero";
}

export interface AvailableLiquidBalances {
  bankByCurrency: Record<string, number>;
  cashByCurrency: Record<string, number>;
  combinedByCurrency: Record<string, number>;
  accountsCount: number;
  totalBankRon: number;
  totalCashRon: number;
  totalAvailableRon: number;
}

export interface VatAndCashFlowRadarResult {
  vatMonth: string;
  availableVatMonths: string[];
  horizonDays: 30 | 60;
  todayIso: string;
  bnrRates: Record<string, number>;
  vatRadar: VatRadarBreakdown;
  availableBalances: AvailableLiquidBalances;
  cashFlow: {
    horizonDays: 30 | 60;
    startingAvailableRon: number;
    expectedInflowsRon: number;
    expectedInflowsInvoicesRon: number;
    expectedInflowsInvoicesCount: number;
    expectedInflowsSubscriptionsRon: number;
    expectedInflowsSubscriptionsCount: number;
    expectedOutflowsRon: number;
    expectedOutflowsSuppliersRon: number;
    expectedOutflowsSuppliersCount: number;
    expectedOutflowsVatRon: number;
    projectedFreeCashHorizonRon: number;
    projectedFreeCash30dRon: number;
    projectedFreeCash60dRon: number;
    lowestBalanceInHorizonRon: number;
    lowestBalanceDate: string;
    timeline: CashFlowTimelinePoint[];
    upcomingEvents: ProjectedCashFlowEvent[];
  };
}

export function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function parseStrictDocIsoDate(raw?: string | null): string | null {
  if (!raw) return null;
  const s = String(raw).trim().split("T")[0];
  const ymd = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (ymd) {
    return `${ymd[1]}-${ymd[2].padStart(2, "0")}-${ymd[3].padStart(2, "0")}`;
  }
  const dmy = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  }
  return null;
}

/**
 * Given a VAT period `YYYY-MM`, returns the statutory Romanian VAT due date `YYYY-MM-25`
 * of the immediately following calendar month.
 */
export function computeVatDueDateForMonth(vatMonth: string): string {
  const m = String(vatMonth || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) {
    const today = todayIsoBucharest();
    return computeVatDueDateForMonth(today.slice(0, 7));
  }
  let year = parseInt(m[1], 10);
  let month = parseInt(m[2], 10) + 1;
  if (month > 12) {
    month = 1;
    year += 1;
  }
  return `${year}-${String(month).padStart(2, "0")}-25`;
}

/**
 * Extracts document-level VAT amount, currency, and credit-note indicator from UBL 2.1 e-Factura XML.
 * Ignores line-level `<cac:TaxTotal>` elements so VAT is never double-counted.
 */
export function extractVatFromUblXml(rawXml?: string | null): {
  vatAmount: number | null;
  currency: string | null;
  ronTaxAmount: number | null;
  isCreditNote: boolean;
} {
  const xml = String(rawXml || "");
  if (!xml || xml.length < 30) {
    return { vatAmount: null, currency: null, ronTaxAmount: null, isCreditNote: false };
  }

  const isCreditNote =
    /<(?:cbc:)?CreditNote\b/i.test(xml) ||
    /<(?:cbc:)?CreditNoteLine\b/i.test(xml) ||
    /<(?:cbc:)?InvoiceTypeCode[^>]*>\s*381\s*<\//i.test(xml);

  const docCurMatch = xml.match(
    /<(?:cbc:)?DocumentCurrencyCode[^>]*>([^<]+)<\/(?:cbc:)?DocumentCurrencyCode>/i
  );
  const docCur = docCurMatch ? normalizeReconciliationCurrency(docCurMatch[1]) : null;

  // Strip invoice lines so we only inspect document-level TaxTotal & LegalMonetaryTotal
  const lineCutIdx = xml.search(/<(?:cac:)?(?:InvoiceLine|CreditNoteLine)\b/i);
  const headerXml = lineCutIdx > 0 ? xml.slice(0, lineCutIdx) : xml;

  const taxTotalBlocks =
    headerXml.match(/<(?:cac:)?TaxTotal\b[\s\S]*?<\/(?:cac:)?TaxTotal>/gi) || [];

  let primaryAmount: number | null = null;
  let primaryCur: string | null = docCur;
  let ronTaxAmount: number | null = null;

  for (const block of taxTotalBlocks) {
    // Remove TaxSubtotal children before extracting direct TaxTotal > TaxAmount
    const withoutSubtotals = block.replace(
      /<(?:cac:)?TaxSubtotal\b[\s\S]*?<\/(?:cac:)?TaxSubtotal>/gi,
      ""
    );
    const amtMatch = withoutSubtotals.match(
      /<(?:cbc:)?TaxAmount(?:\s+[^>]*?currencyID=["']([^"']+)["'])?[^>]*>([^<]+)<\/(?:cbc:)?TaxAmount>/i
    );
    if (!amtMatch) continue;
    const cur = amtMatch[1] ? normalizeReconciliationCurrency(amtMatch[1]) : docCur;
    const val = parseFloat(amtMatch[2].trim());
    if (!Number.isFinite(val)) continue;

    if (cur === "RON") {
      ronTaxAmount = val;
    }
    if (primaryAmount === null || (docCur && cur === docCur)) {
      primaryAmount = val;
      primaryCur = cur;
    }
  }

  if (primaryAmount !== null) {
    return {
      vatAmount: round2(primaryAmount),
      currency: primaryCur,
      ronTaxAmount: ronTaxAmount !== null ? round2(ronTaxAmount) : null,
      isCreditNote,
    };
  }

  // Fallback: TaxInclusiveAmount - TaxExclusiveAmount in LegalMonetaryTotal
  const taxIncM = headerXml.match(
    /<(?:cbc:)?TaxInclusiveAmount[^>]*>([^<]+)<\/(?:cbc:)?TaxInclusiveAmount>/i
  );
  const taxExcM = headerXml.match(
    /<(?:cbc:)?TaxExclusiveAmount[^>]*>([^<]+)<\/(?:cbc:)?TaxExclusiveAmount>/i
  );
  if (taxIncM && taxExcM) {
    const inc = parseFloat(taxIncM[1].trim());
    const exc = parseFloat(taxExcM[1].trim());
    if (Number.isFinite(inc) && Number.isFinite(exc)) {
      return {
        vatAmount: round2(inc - exc),
        currency: docCur,
        ronTaxAmount: null,
        isCreditNote,
      };
    }
  }

  return { vatAmount: null, currency: docCur, ronTaxAmount: null, isCreditNote };
}

/**
 * Pure fiscal calculator for an invoice's base net, VAT, and gross in RON,
 * handling storno / credit notes, explicit exchangeRate, notes BNR rate, or date BNR rate.
 */
export function computeInvoiceVatAndBaseRon(
  inv: {
    subtotal?: number | string | null;
    totalVAT?: number | string | null;
    vatAmount?: number | string | null;
    netAmount?: number | string | null;
    total?: number | string | null;
    currency?: string | null;
    exchangeRate?: number | string | null;
    notes?: string | null;
    rawXml?: string | null;
    isStorno?: boolean | null;
  },
  bnrRateToRon: number
): {
  baseNetRon: number;
  vatRon: number;
  grossRon: number;
  rateUsed: number;
  isStorno: boolean;
} {
  const cur = normalizeReconciliationCurrency(inv.currency);
  let rate = 1;
  if (cur !== "RON") {
    const explicitRate = parseFloat(String(inv.exchangeRate ?? ""));
    if (Number.isFinite(explicitRate) && explicitRate > 1) {
      rate = explicitRate;
    } else {
      const notesMatch = String(inv.notes || "").match(
        /curs(?:\s+BNR)?[:\s]+([0-9]+[.,][0-9]+)/i
      );
      if (notesMatch) {
        const parsed = parseFloat(notesMatch[1].replace(",", "."));
        if (Number.isFinite(parsed) && parsed > 1) {
          rate = parsed;
        } else if (bnrRateToRon > 0) {
          rate = bnrRateToRon;
        }
      } else if (bnrRateToRon > 0) {
        rate = bnrRateToRon;
      }
    }
  }

  const parseOpt = (v: unknown): number | null => {
    if (v === null || v === undefined || String(v).trim() === "") return null;
    const n = parseFloat(String(v));
    return Number.isFinite(n) ? n : null;
  };

  const rawTotal = parseOpt(inv.total) ?? 0;
  const rawSub = parseOpt(inv.subtotal) ?? parseOpt(inv.netAmount);
  const rawVat = parseOpt(inv.totalVAT) ?? parseOpt(inv.vatAmount);
  const xmlParsed = inv.rawXml ? extractVatFromUblXml(inv.rawXml) : null;

  const hasNegativeValues =
    rawTotal < -0.004 ||
    (rawSub !== null && rawSub < -0.004) ||
    (rawVat !== null && rawVat < -0.004);

  const explicitStornoNote =
    Boolean(inv.isStorno) ||
    Boolean(xmlParsed?.isCreditNote) ||
    /^(?:\s*storno\b|\s*factura\s+storno\b|\s*credit\s+note\b)/i.test(
      String(inv.notes || "")
    );

  const isStorno = hasNegativeValues || explicitStornoNote;

  let vatOrig = 0;
  let directVatRon: number | null = null;

  if (rawVat !== null && Math.abs(rawVat) > 0.004) {
    vatOrig = rawVat;
  } else if (rawSub !== null && Math.abs(rawTotal - rawSub) > 0.004) {
    vatOrig = round2(rawTotal - rawSub);
  } else if (xmlParsed && xmlParsed.vatAmount !== null) {
    if (cur !== "RON" && xmlParsed.ronTaxAmount !== null && Math.abs(xmlParsed.ronTaxAmount) > 0.004) {
      directVatRon = xmlParsed.ronTaxAmount;
    }
    vatOrig = xmlParsed.vatAmount;
  }

  let grossOrig = rawTotal;
  let baseOrig = rawSub !== null ? rawSub : round2(grossOrig - vatOrig);

  if (isStorno) {
    if (grossOrig > 0) grossOrig = -grossOrig;
    if (vatOrig > 0) vatOrig = -vatOrig;
    if (baseOrig > 0) baseOrig = -baseOrig;
    if (directVatRon !== null && directVatRon > 0) directVatRon = -directVatRon;
  }

  const grossRon = round2(grossOrig * rate);
  const vatRon = directVatRon !== null ? round2(directVatRon) : round2(vatOrig * rate);
  const baseNetRon =
    rawSub !== null ? round2(baseOrig * rate) : round2(grossRon - vatRon);

  return {
    baseNetRon,
    vatRon,
    grossRon,
    rateUsed: rate,
    isStorno,
  };
}

function daysInUtcMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function isoDayOfWeek1To7(isoDate: string): number {
  const [y, m, d] = isoDate.split("-").map((v) => parseInt(v, 10));
  const jsDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return jsDay === 0 ? 7 : jsDay;
}

/**
 * Projects upcoming billing dates within `[windowStartIso, windowEndIso]` for an active subscription tariff.
 */
export function projectSubscriptionBillingDates(params: {
  frequency: string;
  billingDay: number;
  windowStartIso: string;
  windowEndIso: string;
  skipMonth?: string | null;
  lastEmittedIsoDate?: string | null;
}): string[] {
  const {
    frequency,
    billingDay,
    windowStartIso,
    windowEndIso,
    skipMonth,
    lastEmittedIsoDate,
  } = params;

  if (!windowStartIso || !windowEndIso || windowEndIso < windowStartIso) {
    return [];
  }

  const dates: string[] = [];
  const freq = String(frequency || "monthly").toLowerCase();

  if (freq === "daily") {
    let cur = windowStartIso;
    while (cur <= windowEndIso) {
      if (!skipMonth || cur.slice(0, 7) !== skipMonth) {
        dates.push(cur);
      }
      cur = addDaysIso(cur, 1);
    }
    return dates;
  }

  if (freq === "weekly" || freq === "biweekly") {
    const targetDow = Math.min(7, Math.max(1, Number(billingDay) || 1));
    let cur = windowStartIso;
    while (cur <= windowEndIso && isoDayOfWeek1To7(cur) !== targetDow) {
      cur = addDaysIso(cur, 1);
    }
    const stepDays = freq === "biweekly" ? 14 : 7;
    while (cur <= windowEndIso) {
      if (!(skipMonth && cur === windowStartIso && cur.slice(0, 7) === skipMonth)) {
        dates.push(cur);
      }
      cur = addDaysIso(cur, stepDays);
    }
    return dates;
  }

  // Month-based frequencies: monthly, bimonthly, quarterly, semiannual, yearly
  const monthStep =
    freq === "bimonthly"
      ? 2
      : freq === "quarterly"
        ? 3
        : freq === "semiannual"
          ? 6
          : freq === "yearly"
            ? 12
            : 1;

  const [startY, startM] = windowStartIso.split("-").map((v) => parseInt(v, 10));
  const [endY, endM] = windowEndIso.split("-").map((v) => parseInt(v, 10));
  const clampedDay = Math.min(31, Math.max(1, Number(billingDay) || 1));

  let anchorIndex: number | null = null;
  if (monthStep > 1 && lastEmittedIsoDate && /^\d{4}-\d{2}/.test(lastEmittedIsoDate)) {
    const [ly, lm] = lastEmittedIsoDate.split("-").map((v) => parseInt(v, 10));
    anchorIndex = ly * 12 + (lm - 1);
  }

  const startMonthIdx = startY * 12 + (startM - 1);
  const endMonthIdx = endY * 12 + (endM - 1);

  for (let mIdx = startMonthIdx; mIdx <= endMonthIdx; mIdx++) {
    const y = Math.floor(mIdx / 12);
    const m1 = (mIdx % 12) + 1;
    const ym = `${y}-${String(m1).padStart(2, "0")}`;

    if (skipMonth && ym === skipMonth) {
      continue;
    }

    if (monthStep > 1 && anchorIndex !== null) {
      const diffM = mIdx - anchorIndex;
      if (diffM <= 0 || diffM % monthStep !== 0) {
        continue;
      }
    } else if (monthStep > 1 && anchorIndex === null) {
      if ((mIdx - startMonthIdx) % monthStep !== 0) {
        continue;
      }
    }

    const maxD = daysInUtcMonth(y, m1);
    const actualDay = Math.min(clampedDay, maxD);
    let candidateIso = `${ym}-${String(actualDay).padStart(2, "0")}`;

    // If current month's billingDay already passed (e.g. billingDay 7 and today is 9) and client was NOT billed yet this month,
    // project it conservatively at today + 2 days (if still within window) so expected subscription revenue isn't lost!
    if (ym === windowStartIso.slice(0, 7) && candidateIso < windowStartIso) {
      candidateIso = addDaysIso(windowStartIso, 2);
    }

    if (candidateIso >= windowStartIso && candidateIso <= windowEndIso) {
      dates.push(candidateIso);
    }
  }

  return dates;
}

const RO_SHORT_MONTHS = [
  "Ian",
  "Feb",
  "Mar",
  "Apr",
  "Mai",
  "Iun",
  "Iul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function formatShortRoChartDate(isoDate: string): string {
  const parts = isoDate.split("-");
  if (parts.length !== 3) return isoDate;
  const mIdx = parseInt(parts[1], 10) - 1;
  const d = parseInt(parts[2], 10);
  return `${d} ${RO_SHORT_MONTHS[mIdx] || parts[1]}`;
}

export function buildCashFlowProjection(params: {
  todayIso: string;
  startingAvailableRon: number;
  allEvents60d: RawCashFlowEvent[];
  horizonDays: 30 | 60;
  vatDueDate: string;
}): VatAndCashFlowRadarResult["cashFlow"] {
  const { todayIso, startingAvailableRon, allEvents60d, horizonDays, vatDueDate } =
    params;

  const end30Iso = addDaysIso(todayIso, 30);
  const end60Iso = addDaysIso(todayIso, 60);
  const endHorizonIso = horizonDays === 60 ? end60Iso : end30Iso;

  const isInflow = (k: CashFlowEventKind) =>
    k === "inflow_invoice" || k === "inflow_subscription";

  // Sort chronologically; on same day, inflows first so running balance reflects conservative intra-day order
  const sortedAll = [...allEvents60d].sort((a, b) => {
    const dCmp = a.date.localeCompare(b.date);
    if (dCmp !== 0) return dCmp;
    const aIn = isInflow(a.kind) ? 0 : 1;
    const bIn = isInflow(b.kind) ? 0 : 1;
    if (aIn !== bIn) return aIn - bIn;
    return b.amountRon - a.amountRon;
  });

  let net30 = 0;
  let net60 = 0;
  for (const ev of sortedAll) {
    const signed = isInflow(ev.kind) ? ev.amountRon : -ev.amountRon;
    if (ev.date >= todayIso && ev.date <= end30Iso) {
      net30 = round2(net30 + signed);
    }
    if (ev.date >= todayIso && ev.date <= end60Iso) {
      net60 = round2(net60 + signed);
    }
  }

  const projectedFreeCash30dRon = round2(startingAvailableRon + net30);
  const projectedFreeCash60dRon = round2(startingAvailableRon + net60);

  const horizonEventsRaw = sortedAll.filter(
    (ev) => ev.date >= todayIso && ev.date <= endHorizonIso
  );

  let runningBalance = round2(startingAvailableRon);
  let expectedInflowsInvoicesRon = 0;
  let expectedInflowsInvoicesCount = 0;
  let expectedInflowsSubscriptionsRon = 0;
  let expectedInflowsSubscriptionsCount = 0;
  let expectedOutflowsSuppliersRon = 0;
  let expectedOutflowsSuppliersCount = 0;
  let expectedOutflowsVatRon = 0;

  const dailyDeltaMap = new Map<string, { inflows: number; outflows: number }>();

  const upcomingEvents: ProjectedCashFlowEvent[] = horizonEventsRaw.map((ev) => {
    const inflow = isInflow(ev.kind);
    const signedImpactRon = inflow ? round2(ev.amountRon) : round2(-ev.amountRon);
    runningBalance = round2(runningBalance + signedImpactRon);

    if (ev.kind === "inflow_invoice") {
      expectedInflowsInvoicesRon = round2(expectedInflowsInvoicesRon + ev.amountRon);
      expectedInflowsInvoicesCount++;
    } else if (ev.kind === "inflow_subscription") {
      expectedInflowsSubscriptionsRon = round2(
        expectedInflowsSubscriptionsRon + ev.amountRon
      );
      expectedInflowsSubscriptionsCount++;
    } else if (ev.kind === "outflow_supplier") {
      expectedOutflowsSuppliersRon = round2(
        expectedOutflowsSuppliersRon + ev.amountRon
      );
      expectedOutflowsSuppliersCount++;
    } else if (ev.kind === "outflow_vat") {
      expectedOutflowsVatRon = round2(expectedOutflowsVatRon + ev.amountRon);
    }

    const dayAgg = dailyDeltaMap.get(ev.date) || { inflows: 0, outflows: 0 };
    if (inflow) {
      dayAgg.inflows = round2(dayAgg.inflows + ev.amountRon);
    } else {
      dayAgg.outflows = round2(dayAgg.outflows + ev.amountRon);
    }
    dailyDeltaMap.set(ev.date, dayAgg);

    return {
      ...ev,
      signedImpactRon,
      projectedBalanceAfterRon: runningBalance,
    };
  });

  const timeline: CashFlowTimelinePoint[] = [];
  let chartRunning = round2(startingAvailableRon);
  let lowestBalanceInHorizonRon = chartRunning;
  let lowestBalanceDate = todayIso;

  for (let dayOffset = 0; dayOffset <= horizonDays; dayOffset++) {
    const dIso = addDaysIso(todayIso, dayOffset);
    const agg = dailyDeltaMap.get(dIso) || { inflows: 0, outflows: 0 };
    chartRunning = round2(chartRunning + agg.inflows - agg.outflows);

    if (chartRunning < lowestBalanceInHorizonRon) {
      lowestBalanceInHorizonRon = chartRunning;
      lowestBalanceDate = dIso;
    }

    timeline.push({
      date: dIso,
      shortDate: formatShortRoChartDate(dIso),
      projectedBalanceRon: chartRunning,
      inflowsRon: agg.inflows,
      outflowsRon: agg.outflows,
      isVatDueDate: dIso === vatDueDate || dIso.endsWith("-25"),
    });
  }

  const expectedInflowsRon = round2(
    expectedInflowsInvoicesRon + expectedInflowsSubscriptionsRon
  );
  const expectedOutflowsRon = round2(
    expectedOutflowsSuppliersRon + expectedOutflowsVatRon
  );

  return {
    horizonDays,
    startingAvailableRon: round2(startingAvailableRon),
    expectedInflowsRon,
    expectedInflowsInvoicesRon,
    expectedInflowsInvoicesCount,
    expectedInflowsSubscriptionsRon,
    expectedInflowsSubscriptionsCount,
    expectedOutflowsRon,
    expectedOutflowsSuppliersRon,
    expectedOutflowsSuppliersCount,
    expectedOutflowsVatRon,
    projectedFreeCashHorizonRon:
      horizonDays === 60 ? projectedFreeCash60dRon : projectedFreeCash30dRon,
    projectedFreeCash30dRon,
    projectedFreeCash60dRon,
    lowestBalanceInHorizonRon,
    lowestBalanceDate,
    timeline,
    upcomingEvents,
  };
}

export async function computeTenantVatAndCashFlowRadar(
  db: any,
  tenantId: number,
  options?: { vatMonth?: string; horizonDays?: 30 | 60 }
): Promise<VatAndCashFlowRadarResult> {
  const todayIso = todayIsoBucharest();
  const currentMonth = todayIso.slice(0, 7);
  const horizonDays: 30 | 60 = options?.horizonDays === 60 ? 60 : 30;
  const requestedVatMonth =
    options?.vatMonth && /^\d{4}-\d{2}$/.test(options.vatMonth)
      ? options.vatMonth
      : currentMonth;

  if (!db || !tenantId) {
    const due = computeVatDueDateForMonth(requestedVatMonth);
    return {
      vatMonth: requestedVatMonth,
      availableVatMonths: [currentMonth],
      horizonDays,
      todayIso,
      bnrRates: { RON: 1, EUR: 5.2537, USD: 4.5164, GBP: 6.1178 },
      vatRadar: {
        vatMonth: requestedVatMonth,
        vatDueDate: due,
        collectedVatRon: 0,
        collectedBaseNetRon: 0,
        collectedGrossRon: 0,
        emittedInvoicesCount: 0,
        reInvoicesCount: 0,
        deductibleVatSpvRon: 0,
        deductibleBaseSpvRon: 0,
        spvInvoicesCount: 0,
        deductibleVatReceiptsRon: 0,
        deductibleReceiptsGrossRon: 0,
        deductibleReceiptsCount: 0,
        totalDeductibleVatRon: 0,
        netVatPayableRon: 0,
        direction: "zero",
      },
      availableBalances: {
        bankByCurrency: {},
        cashByCurrency: {},
        combinedByCurrency: {},
        accountsCount: 0,
        totalBankRon: 0,
        totalCashRon: 0,
        totalAvailableRon: 0,
      },
      cashFlow: buildCashFlowProjection({
        todayIso,
        startingAvailableRon: 0,
        allEvents60d: [],
        horizonDays,
        vatDueDate: due,
      }),
    };
  }

  await ensureBankStatementsTable(db);
  await ensureFiscalAndTransportTables(db);
  await ensureSubscriptionTariffsTables(db);
  await ensureBillingAutomationTables(db);

  // 1. Live BNR rates + cached date BNR helper
  const liveBnr = await fetchBnrExchangeRates().catch(() => null);
  const liveRates: Record<string, number> = {
    RON: 1,
    EUR: Number(liveBnr?.rates?.EUR) || 5.2537,
    USD: Number(liveBnr?.rates?.USD) || 4.5164,
    GBP: Number(liveBnr?.rates?.GBP) || 6.1178,
    CHF: Number(liveBnr?.rates?.CHF) || 5.5707,
  };
  const dateRateCache = new Map<string, number>();

  const getRateToRon = async (dateIso: string | null, currency: string): Promise<number> => {
    const cur = normalizeReconciliationCurrency(currency);
    if (cur === "RON") return 1;
    const dKey = (dateIso || "").slice(0, 10);
    const cacheKey = `${dKey}|${cur}`;
    const hit = dateRateCache.get(cacheKey);
    if (hit !== undefined) return hit;

    if (dKey && /^\d{4}-\d{2}-\d{2}$/.test(dKey)) {
      const res = await getBnrRateForDate(dKey, cur).catch(() => null);
      if (res && Number.isFinite(res.rate) && res.rate > 0) {
        dateRateCache.set(cacheKey, res.rate);
        return res.rate;
      }
    }
    const fb = liveRates[cur] || 1;
    dateRateCache.set(cacheKey, fb);
    return fb;
  };

  // 2. Tenant CUI for accurate incoming vs outgoing invoice distinction
  const [tenantRow] = await db
    .select({ cui: tenants.cui, name: tenants.name })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const tenantCuiNorm = normalizeFiscalCui(tenantRow?.cui);

  // 3. Load reconciliations + partial payments
  const { byInvoiceKey } = await getTenantBankReconciliationMaps(db, tenantId);

  const partialPaidMap = new Map<string, number>();
  try {
    const payExec = await db.execute(sql`
      SELECT targetType, targetId, COALESCE(SUM(amount), 0) AS paidTotal
      FROM invoicePayments
      WHERE tenantId = ${tenantId}
      GROUP BY targetType, targetId
    `);
    for (const r of unwrapSqlRows(payExec)) {
      const k = `${String(r.targetType)}:${Number(r.targetId)}`;
      partialPaidMap.set(k, round2(Number(r.paidTotal) || 0));
    }
  } catch {
    // invoicePayments optional
  }

  // 4. Load emittedInvoices, reInvoices, invoiceArchive, fiscalReceipts
  const [emittedRows, reInvoiceRows, archiveRows, receiptsExec] = await Promise.all([
    db.select().from(emittedInvoices).where(eq(emittedInvoices.tenantId, tenantId)),
    db.select().from(reInvoices).where(eq(reInvoices.tenantId, tenantId)),
    db.select().from(invoiceArchive).where(eq(invoiceArchive.tenantId, tenantId)),
    db.execute(sql`SELECT * FROM fiscalReceipts WHERE tenantId = ${tenantId}`),
  ]);
  const receiptRows = unwrapSqlRows(receiptsExec);

  const monthsSet = new Set<string>([currentMonth]);

  // ── 5. REAL-TIME VAT RADAR ──────────────────────────────────────────────────
  let collectedVatRon = 0;
  let collectedBaseNetRon = 0;
  let collectedGrossRon = 0;
  let emittedInvoicesCount = 0;
  let reInvoicesCount = 0;

  // Track clients already invoiced in currentMonth (for skipping current month's subscription occurrence)
  const emittedInCurrentMonthClients: Array<{
    clientId: number | null;
    clientCUI: string | null;
    clientName: string;
  }> = [];
  const latestEmittedDateByClientCui = new Map<string, string>();
  const latestEmittedDateByClientId = new Map<number, string>();

  for (const inv of emittedRows) {
    const isActuallySent =
      inv.status === "draft" &&
      (Boolean(inv.spvIndex) ||
        inv.spvStatus === "validat" ||
        inv.spvStatus === "in_procesare");
    const effectiveStatus = isActuallySent ? "sent" : String(inv.status || "sent");
    if (effectiveStatus === "draft" || effectiveStatus === "cancelled") {
      continue;
    }

    const issueIso = parseStrictDocIsoDate(inv.issueDate);
    const ym = issueIso ? issueIso.slice(0, 7) : "";
    if (ym && /^\d{4}-\d{2}$/.test(ym)) {
      monthsSet.add(ym);
    }

    if (ym === currentMonth) {
      emittedInCurrentMonthClients.push({
        clientId: inv.clientId ?? null,
        clientCUI: inv.clientCUI ?? null,
        clientName: inv.clientName || "",
      });
    }

    if (issueIso) {
      if (inv.clientId) {
        const prev = latestEmittedDateByClientId.get(inv.clientId);
        if (!prev || issueIso > prev) {
          latestEmittedDateByClientId.set(inv.clientId, issueIso);
        }
      }
      const cNorm = normalizeFiscalCui(inv.clientCUI);
      if (cNorm) {
        const prev = latestEmittedDateByClientCui.get(cNorm);
        if (!prev || issueIso > prev) {
          latestEmittedDateByClientCui.set(cNorm, issueIso);
        }
      }
    }

    if (ym === requestedVatMonth) {
      const cur = normalizeReconciliationCurrency(inv.currency);
      const bnrRate = await getRateToRon(issueIso, cur);
      const calc = computeInvoiceVatAndBaseRon(
        {
          subtotal: inv.subtotal,
          totalVAT: inv.totalVAT,
          total: inv.total,
          currency: cur,
          exchangeRate: (inv as any).exchangeRate,
          notes: inv.notes,
          rawXml: inv.rawXml,
        },
        bnrRate
      );
      collectedVatRon = round2(collectedVatRon + calc.vatRon);
      collectedBaseNetRon = round2(collectedBaseNetRon + calc.baseNetRon);
      collectedGrossRon = round2(collectedGrossRon + calc.grossRon);
      emittedInvoicesCount++;
    }
  }

  for (const rInv of reInvoiceRows) {
    const isActuallySent =
      rInv.status === "draft" &&
      (Boolean(rInv.spvIndex) ||
        rInv.spvStatus === "validat" ||
        rInv.spvStatus === "in_procesare");
    const effectiveStatus = isActuallySent ? "sent" : String(rInv.status || "sent");
    if (effectiveStatus === "draft" || effectiveStatus === "cancelled") {
      continue;
    }

    const issueIso = parseStrictDocIsoDate(rInv.issueDate);
    const ym = issueIso ? issueIso.slice(0, 7) : "";
    if (ym && /^\d{4}-\d{2}$/.test(ym)) {
      monthsSet.add(ym);
    }

    if (ym === requestedVatMonth) {
      const cur = normalizeReconciliationCurrency(rInv.currency);
      const bnrRate = await getRateToRon(issueIso, cur);
      const calc = computeInvoiceVatAndBaseRon(
        {
          subtotal: rInv.subtotal,
          totalVAT: rInv.totalVAT,
          total: rInv.total,
          currency: cur,
          exchangeRate: (rInv as any).exchangeRate,
          notes: rInv.notes,
          rawXml: rInv.rawXml,
        },
        bnrRate
      );
      collectedVatRon = round2(collectedVatRon + calc.vatRon);
      collectedBaseNetRon = round2(collectedBaseNetRon + calc.baseNetRon);
      collectedGrossRon = round2(collectedGrossRon + calc.grossRon);
      reInvoicesCount++;
    }
  }

  let deductibleVatSpvRon = 0;
  let deductibleBaseSpvRon = 0;
  let spvInvoicesCount = 0;

  for (const arch of archiveRows) {
    if (arch.direction === "out") continue;
    const supCuiNorm = normalizeFiscalCui(arch.supplierCUI);
    if (tenantCuiNorm && supCuiNorm && supCuiNorm === tenantCuiNorm) continue;

    const issueIso = parseStrictDocIsoDate(arch.issueDate);
    const ym = issueIso ? issueIso.slice(0, 7) : "";
    if (ym && /^\d{4}-\d{2}$/.test(ym)) {
      monthsSet.add(ym);
    }

    if (ym === requestedVatMonth) {
      const cur = normalizeReconciliationCurrency(arch.currency);
      const bnrRate = await getRateToRon(issueIso, cur);
      const calc = computeInvoiceVatAndBaseRon(
        {
          subtotal: (arch as any).subtotal ?? (arch as any).netAmount,
          totalVAT: arch.totalVAT ?? (arch as any).vatAmount,
          total: arch.total,
          currency: cur,
          exchangeRate: (arch as any).exchangeRate,
          notes: arch.notes,
          rawXml: arch.rawXml,
        },
        bnrRate
      );
      deductibleVatSpvRon = round2(deductibleVatSpvRon + calc.vatRon);
      deductibleBaseSpvRon = round2(deductibleBaseSpvRon + calc.baseNetRon);
      spvInvoicesCount++;
    }
  }

  let deductibleVatReceiptsRon = 0;
  let deductibleReceiptsGrossRon = 0;
  let deductibleReceiptsCount = 0;

  for (const rec of receiptRows) {
    const recIso = parseStrictDocIsoDate(rec.receiptDate);
    const ym =
      rec.receiptMonth && /^\d{4}-\d{2}$/.test(String(rec.receiptMonth))
        ? String(rec.receiptMonth)
        : recIso
          ? recIso.slice(0, 7)
          : "";
    if (ym && /^\d{4}-\d{2}$/.test(ym)) {
      monthsSet.add(ym);
    }

    if (ym === requestedVatMonth && Number(rec.hasBuyerCui) === 1) {
      const cur = normalizeReconciliationCurrency(rec.currency);
      const bnrRate = await getRateToRon(recIso, cur);
      const vatOrig = parseFloat(String(rec.vatAmount || "0")) || 0;
      const totOrig = parseFloat(String(rec.total || "0")) || 0;
      deductibleVatReceiptsRon = round2(deductibleVatReceiptsRon + vatOrig * bnrRate);
      deductibleReceiptsGrossRon = round2(
        deductibleReceiptsGrossRon + totOrig * bnrRate
      );
      deductibleReceiptsCount++;
    }
  }

  const totalDeductibleVatRon = round2(
    deductibleVatSpvRon + deductibleVatReceiptsRon
  );
  const netVatPayableRon = round2(collectedVatRon - totalDeductibleVatRon);
  const vatDueDate = computeVatDueDateForMonth(requestedVatMonth);
  const vatDirection: "payable" | "recoverable" | "zero" =
    netVatPayableRon > 0.01
      ? "payable"
      : netVatPayableRon < -0.01
        ? "recoverable"
        : "zero";

  // ── 6. AVAILABLE BANK & CASH BALANCES (DEDUPLICATED PER IBAN+CURRENCY) ──────
  const accountsMap = new Map<string, { currency: string; balance: number }>();

  try {
    const obExec = await db.execute(sql`
      SELECT
        a.id,
        a.iban,
        a.currency,
        a.aspspName,
        a.latestBalance,
        c.aspspName AS connBankName
      FROM openBankingAccounts a
      INNER JOIN openBankingConnections c
        ON c.id = a.connectionId AND c.tenantId = a.tenantId
      WHERE a.tenantId = ${tenantId}
        AND c.status = 'active'
      ORDER BY a.id ASC
    `);
    for (const a of unwrapSqlRows(obExec)) {
      if (a.latestBalance === null || a.latestBalance === undefined) continue;
      const bal = Number(a.latestBalance);
      if (!Number.isFinite(bal)) continue;
      const cleanIban = String(a.iban || "")
        .replace(/\s+/g, "")
        .toUpperCase();
      const cur = normalizeReconciliationCurrency(a.currency);
      const bankName =
        (cleanIban ? detectBankFromIban(cleanIban) : null) ||
        String(a.aspspName || a.connBankName || "Bancă").trim();
      const key = cleanIban
        ? `${cleanIban}|${cur}`
        : `${bankName.toUpperCase()}|${cur}|ob-${a.id}`;
      accountsMap.set(key, { currency: cur, balance: round2(bal) });
    }
  } catch {
    // openBanking tables optional
  }

  const stmtBalanceRows = await db
    .select({
      id: bankStatements.id,
      bankName: bankStatements.bankName,
      iban: bankStatements.iban,
      currency: bankStatements.currency,
      closingBalance: bankStatements.closingBalance,
      periodEnd: bankStatements.periodEnd,
      statementMonth: bankStatements.statementMonth,
    })
    .from(bankStatements)
    .where(
      and(
        eq(bankStatements.tenantId, tenantId),
        sql`${bankStatements.closingBalance} IS NOT NULL`
      )
    )
    .orderBy(
      desc(
        sql`COALESCE(${bankStatements.periodEnd}, CONCAT(${bankStatements.statementMonth}, '-01'))`
      ),
      desc(bankStatements.id)
    );

  for (const s of stmtBalanceRows) {
    if (s.closingBalance === null || s.closingBalance === undefined) continue;
    const bal = Number(s.closingBalance);
    if (!Number.isFinite(bal)) continue;
    const cleanIban = String(s.iban || "")
      .replace(/\s+/g, "")
      .toUpperCase();
    const cur = normalizeReconciliationCurrency(s.currency);
    const bankName =
      (cleanIban ? detectBankFromIban(cleanIban) : null) ||
      String(s.bankName || "Bancă").trim();
    const key = cleanIban
      ? `${cleanIban}|${cur}`
      : `${bankName.toUpperCase()}|${cur}`;
    if (accountsMap.has(key)) continue;
    accountsMap.set(key, { currency: cur, balance: round2(bal) });
  }

  const bankByCurrency: Record<string, number> = {};
  let totalBankRon = 0;
  for (const acc of Array.from(accountsMap.values())) {
    bankByCurrency[acc.currency] = round2(
      (bankByCurrency[acc.currency] || 0) + acc.balance
    );
    const r = liveRates[acc.currency] || (await getRateToRon(todayIso, acc.currency));
    totalBankRon = round2(totalBankRon + acc.balance * r);
  }

  const cashByCurrency: Record<string, number> = {};
  let totalCashRon = 0;
  try {
    const cashExec = await db.execute(sql`
      SELECT
        UPPER(COALESCE(currency, 'RON')) AS currency,
        COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END), 0) AS netCash
      FROM cashRegisterEntries
      WHERE tenantId = ${tenantId}
      GROUP BY UPPER(COALESCE(currency, 'RON'))
    `);
    for (const c of unwrapSqlRows(cashExec)) {
      const cur = normalizeReconciliationCurrency(c.currency);
      const bal = round2(Number(c.netCash) || 0);
      if (Math.abs(bal) > 0.004) {
        cashByCurrency[cur] = bal;
        const r = liveRates[cur] || (await getRateToRon(todayIso, cur));
        totalCashRon = round2(totalCashRon + bal * r);
      }
    }
  } catch {
    // cashRegisterEntries table optional
  }

  const combinedByCurrency: Record<string, number> = { ...bankByCurrency };
  for (const [cur, val] of Object.entries(cashByCurrency)) {
    combinedByCurrency[cur] = round2((combinedByCurrency[cur] || 0) + val);
  }
  const totalAvailableRon = round2(totalBankRon + totalCashRon);

  // ── 7. PREDICTIVE 30 / 60-DAY INFLOWS & OUTFLOWS ────────────────────────────
  const end60Iso = addDaysIso(todayIso, 60);
  const cutoff120DaysAgo = addDaysIso(todayIso, -120);
  const conservativeOverdueDate = addDaysIso(todayIso, 3);
  const allEvents60d: RawCashFlowEvent[] = [];

  // 7A. Expected Inflows — Unpaid Emitted Invoices (+ ReInvoices)
  for (const inv of emittedRows) {
    const isActuallySent =
      inv.status === "draft" &&
      (Boolean(inv.spvIndex) ||
        inv.spvStatus === "validat" ||
        inv.spvStatus === "in_procesare");
    const effectiveStatus = isActuallySent ? "sent" : String(inv.status || "sent");
    if (
      effectiveStatus === "paid" ||
      effectiveStatus === "cancelled" ||
      effectiveStatus === "draft"
    ) {
      continue;
    }
    if (byInvoiceKey.has(`emitted:${inv.id}`)) continue;

    const totalNum = parseFloat(String(inv.total || "0")) || 0;
    if (totalNum <= 0.01) continue;

    const alreadyPaid = partialPaidMap.get(`emitted:${inv.id}`) || 0;
    const remainingOrig = round2(totalNum - alreadyPaid);
    if (remainingOrig <= 0.01) continue;

    const rawDue = parseStrictDocIsoDate(inv.dueDate) || parseStrictDocIsoDate(inv.issueDate) || todayIso;
    const isOverdue = rawDue < todayIso;
    const scheduledDate = isOverdue ? conservativeOverdueDate : rawDue;
    if (scheduledDate > end60Iso) continue;

    const cur = normalizeReconciliationCurrency(inv.currency);
    const rate = liveRates[cur] || (await getRateToRon(todayIso, cur));
    const amountRon = round2(remainingOrig * rate);

    const seriesPrefix = inv.series ? `${inv.series} ` : "";
    const labelNum = String(inv.number || "").startsWith(String(inv.series || "___"))
      ? inv.number
      : `${seriesPrefix}${inv.number}`;

    allEvents60d.push({
      id: `emitted-${inv.id}`,
      date: scheduledDate,
      kind: "inflow_invoice",
      title: `Încasare factură ${labelNum}`,
      partnerName: String(inv.clientName || "Client"),
      amountOriginal: remainingOrig,
      currency: cur,
      amountRon,
      isOverdue,
      href: `/facturi-emise-nou/view/${inv.id}`,
    });
  }

  for (const rInv of reInvoiceRows) {
    const isActuallySent =
      rInv.status === "draft" &&
      (Boolean(rInv.spvIndex) ||
        rInv.spvStatus === "validat" ||
        rInv.spvStatus === "in_procesare");
    const effectiveStatus = isActuallySent ? "sent" : String(rInv.status || "sent");
    if (
      effectiveStatus === "paid" ||
      effectiveStatus === "cancelled" ||
      effectiveStatus === "draft"
    ) {
      continue;
    }
    if (byInvoiceKey.has(`reinvoice:${rInv.id}`)) continue;

    const totalNum = parseFloat(String(rInv.total || "0")) || 0;
    if (totalNum <= 0.01) continue;

    const rawDue = parseStrictDocIsoDate(rInv.dueDate) || parseStrictDocIsoDate(rInv.issueDate) || todayIso;
    const isOverdue = rawDue < todayIso;
    const scheduledDate = isOverdue ? conservativeOverdueDate : rawDue;
    if (scheduledDate > end60Iso) continue;

    const cur = normalizeReconciliationCurrency(rInv.currency);
    const rate = liveRates[cur] || (await getRateToRon(todayIso, cur));

    allEvents60d.push({
      id: `reinvoice-${rInv.id}`,
      date: scheduledDate,
      kind: "inflow_invoice",
      title: `Încasare refacturare ${rInv.number}`,
      partnerName: String(rInv.clientName || "Client"),
      amountOriginal: round2(totalNum),
      currency: cur,
      amountRon: round2(totalNum * rate),
      isOverdue,
      href: `/re-facturi/${rInv.id}`,
    });
  }

  // 7B. Expected Inflows — Active Client Subscription Tariffs
  const allTariffs: ClientSubscriptionTariffRow[] =
    await listTenantSubscriptionTariffs(db, tenantId);
  const activeTariffs = allTariffs.filter((t) => t.isActive);

  for (const tariff of activeTariffs) {
    const baseOrig = round2(
      (Number(tariff.quantity) || 1) * (Number(tariff.unitPrice) || 0)
    );
    if (baseOrig <= 0.01) continue;

    const alreadyInvoicedThisMonth = emittedInCurrentMonthClients.some((em) =>
      doesTariffMatchClient(tariff, em)
    );

    const cuiNorm = normalizeFiscalCui(tariff.clientCUI);
    const lastEmittedIso =
      (tariff.clientId ? latestEmittedDateByClientId.get(tariff.clientId) : null) ||
      (cuiNorm ? latestEmittedDateByClientCui.get(cuiNorm) : null) ||
      null;

    const projectedDates = projectSubscriptionBillingDates({
      frequency: tariff.frequency,
      billingDay: tariff.billingDay,
      windowStartIso: todayIso,
      windowEndIso: end60Iso,
      skipMonth: alreadyInvoicedThisMonth ? currentMonth : null,
      lastEmittedIsoDate: lastEmittedIso,
    });

    const vatMultiplier = 1 + Math.max(0, Number(tariff.vatRate) || 0) / 100;
    const grossInTariffCur = round2(baseOrig * vatMultiplier);
    const tCur = normalizeReconciliationCurrency(tariff.tariffCurrency);
    const rate = liveRates[tCur] || (await getRateToRon(todayIso, tCur));
    const grossRon = round2(grossInTariffCur * rate);

    for (const occDate of projectedDates) {
      allEvents60d.push({
        id: `sub-${tariff.id}-${occDate}`,
        date: occDate,
        kind: "inflow_subscription",
        title: `Abonament: ${tariff.serviceName}`,
        partnerName: tariff.clientName,
        amountOriginal: grossInTariffCur,
        currency: tCur,
        amountRon: grossRon,
        isOverdue: false,
        href: "/tarife-abonamente",
      });
    }
  }

  // 7C. Expected Outflows — Unpaid Supplier Invoices in `invoiceArchive` (last 120 days)
  for (const arch of archiveRows) {
    if (arch.direction === "out") continue;
    const supCuiNorm = normalizeFiscalCui(arch.supplierCUI);
    if (tenantCuiNorm && supCuiNorm && supCuiNorm === tenantCuiNorm) continue;

    // `processed` means reconciled/paid in archive; also check bank reconciliation & prepaid/card XML
    if (arch.status === "processed" || arch.status === "archived") continue;
    if (byInvoiceKey.has(`archive:${arch.id}`)) continue;
    if (
      isPrepaidOrCardPaidReceivedXml({
        rawXml: arch.rawXml,
        invoiceNumber: arch.invoiceNumber,
        supplierCui: arch.supplierCUI,
        issueDate: arch.issueDate,
        dueDate: arch.dueDate,
      })
    ) {
      continue;
    }

    const issueIso = parseStrictDocIsoDate(arch.issueDate);
    if (issueIso && issueIso < cutoff120DaysAgo) continue;

    const totalNum = parseFloat(String(arch.total || "0")) || 0;
    if (totalNum <= 0.01) continue;

    const alreadyPaid = partialPaidMap.get(`received:${arch.id}`) || 0;
    const remainingOrig = round2(totalNum - alreadyPaid);
    if (remainingOrig <= 0.01) continue;

    const rawDue =
      parseStrictDocIsoDate(arch.dueDate) || issueIso || todayIso;
    const isOverdue = rawDue < todayIso;
    const scheduledDate = isOverdue ? conservativeOverdueDate : rawDue;
    if (scheduledDate > end60Iso) continue;

    const cur = normalizeReconciliationCurrency(arch.currency);
    const rate = liveRates[cur] || (await getRateToRon(todayIso, cur));

    allEvents60d.push({
      id: `supplier-${arch.id}`,
      date: scheduledDate,
      kind: "outflow_supplier",
      title: `Plată furnizor factură ${arch.invoiceNumber || `#${arch.id}`}`,
      partnerName: String(arch.supplierName || "Furnizor"),
      amountOriginal: remainingOrig,
      currency: cur,
      amountRon: round2(remainingOrig * rate),
      isOverdue,
      href: `/facturi/${arch.id}`,
    });
  }

  // 7D. Expected Outflows — Statutory VAT Payment on the 25th
  if (
    netVatPayableRon > 0.01 &&
    vatDueDate >= todayIso &&
    vatDueDate <= end60Iso
  ) {
    allEvents60d.push({
      id: `vat-${requestedVatMonth}`,
      date: vatDueDate,
      kind: "outflow_vat",
      title: "Plată TVA estimat la bugetul de stat (scadență 25)",
      partnerName: "ANAF / Trezoreria Statului",
      amountOriginal: netVatPayableRon,
      currency: "RON",
      amountRon: netVatPayableRon,
      isOverdue: false,
      href: "/spv",
    });
  }

  const cashFlow = buildCashFlowProjection({
    todayIso,
    startingAvailableRon: totalAvailableRon,
    allEvents60d,
    horizonDays,
    vatDueDate,
  });

  const availableVatMonths = Array.from(monthsSet).sort((a, b) =>
    b.localeCompare(a)
  );

  return {
    vatMonth: requestedVatMonth,
    availableVatMonths,
    horizonDays,
    todayIso,
    bnrRates: liveRates,
    vatRadar: {
      vatMonth: requestedVatMonth,
      vatDueDate,
      collectedVatRon,
      collectedBaseNetRon,
      collectedGrossRon,
      emittedInvoicesCount,
      reInvoicesCount,
      deductibleVatSpvRon,
      deductibleBaseSpvRon,
      spvInvoicesCount,
      deductibleVatReceiptsRon,
      deductibleReceiptsGrossRon,
      deductibleReceiptsCount,
      totalDeductibleVatRon,
      netVatPayableRon,
      direction: vatDirection,
    },
    availableBalances: {
      bankByCurrency,
      cashByCurrency,
      combinedByCurrency,
      accountsCount: accountsMap.size,
      totalBankRon,
      totalCashRon,
      totalAvailableRon,
    },
    cashFlow,
  };
}
