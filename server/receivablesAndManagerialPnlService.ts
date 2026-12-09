import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import {
  clients,
  contracts,
  emailLogs,
  emittedInvoices,
  invoiceArchive,
  reInvoices,
  tenants,
} from "../drizzle/schema";
import { ensurePartnerRiskTables } from "./anafPartnerRiskService";
import { getTenantBankReconciliationMaps } from "./bankInvoiceReconciliation";
import { ensureBankStatementsTable } from "./bankStatementsRouter";
import { ensureBankStatementTransactionsTable } from "./bankStatementTransactions";
import {
  buildEpcQrPayload,
  diffDaysIso,
  ensureBillingAutomationTables,
  getTenantPaymentProgressMap,
  normalizeIban,
  normalizeIsoDate,
  resolveTenantDefaultIban,
  todayIsoBucharest,
  unwrapSqlInsertId,
  unwrapSqlRows,
} from "./billingAutomationService";
import { getBnrRateForDate } from "./bnrService";
import { escapeHtml, sendInvoiceEmail } from "./emailService";
import { ensureFiscalAndTransportTables } from "./fiscalReceiptsAndETransportService";
import { attachSafeRobotoFonts } from "./pdf";
import {
  ensureSubscriptionTariffsTables,
  mapRawTariffRow,
} from "./subscriptionTariffsService";
import { parseSettingsJson } from "./tenant";

// ─── Types & Domain Interfaces ────────────────────────────────────────────────

export type ReceivableEscalationStage =
  | "upcoming"
  | "reminder"
  | "balance_confirm"
  | "late_notice"
  | "summons";

export type ReceivablePdfMode = "balance_statement" | "payment_summons";

export interface CurrencyAmountItem {
  currency: string;
  amount: number;
}

export interface ReceivableOpenInvoiceItem {
  id: number;
  number: string;
  issueDate: string;
  dueDate: string;
  currency: string;
  total: number;
  paidAmount: number;
  remainingAmount: number;
  remainingRon: number;
  daysOverdue: number;
}

export interface ClientReceivableEscalationRow {
  clientKey: string;
  clientId: number | null;
  clientName: string;
  clientCui: string | null;
  clientRegCom: string | null;
  clientAddress: string | null;
  clientCity: string | null;
  clientEmail: string | null;
  clientPhone: string | null;
  activeContractId: number | null;
  activeContractNumber: string | null;
  activeContractDate: string | null;
  openInvoices: ReceivableOpenInvoiceItem[];
  invoiceCount: number;
  maxDaysOverdue: number;
  totalOpenRon: number;
  openByCurrency: CurrencyAmountItem[];
  escalationStage: ReceivableEscalationStage;
  escalationLabel: string;
  lastNoticeAt: string | null;
  lastNoticeStage: string | null;
  lastNoticeChannel: string | null;
  noticesCount: number;
  whatsappText: string;
  whatsappUrl: string | null;
  emailSubject: string;
  emailBody: string;
}

export interface TenantReceivablesEscalationResult {
  todayIso: string;
  tenantName: string;
  defaultIbanRon: string;
  defaultIbanEur: string;
  rows: ClientReceivableEscalationRow[];
  summary: {
    clientsCount: number;
    openInvoicesCount: number;
    totalOpenRon: number;
    openByCurrency: CurrencyAmountItem[];
    overdueClientsCount: number;
    overdueOpenRon: number;
    summonsClientsCount: number;
    summonsOpenRon: number;
    stageCounts: Record<ReceivableEscalationStage, number>;
  };
}

export interface RecordReceivableCollectionInput {
  clientKey: string;
  clientId?: number | null;
  clientName: string;
  clientCui?: string | null;
  stage: ReceivableEscalationStage | string;
  channel: "email" | "whatsapp" | "pdf" | "manual";
  docType: "reminder" | "balance_statement" | "payment_summons" | string;
  invoiceCount?: number;
  totalOpenRon?: number;
  recipient?: string | null;
  notes?: string | null;
}

export interface MonthlyManagerialPnlRow {
  monthIndex: number; // 1..12
  monthKey: string; // YYYY-MM
  monthLabel: string;
  monthShort: string;
  revenueNetRon: number;
  revenueVatRon: number;
  revenueGrossRon: number;
  revenueDocsCount: number;
  supplierNetRon: number;
  supplierVatRon: number;
  supplierGrossRon: number;
  supplierDocsCount: number;
  receiptsNetRon: number;
  receiptsVatRon: number;
  receiptsGrossRon: number;
  receiptsCount: number;
  bankFeesRon: number;
  bankFeesCount: number;
  totalExpensesNetRon: number;
  totalExpensesGrossRon: number;
  operatingProfitNetRon: number;
  profitMarginPct: number;
}

export type ClientPaymentSpeedTier = "fast" | "normal" | "slow";

export interface ClientPaymentSpeedRow {
  clientKey: string;
  clientId: number | null;
  clientName: string;
  clientCui: string | null;
  avgDaysToPay: number;
  hasPaidHistory: boolean;
  onTimeRatePct: number;
  paidInvoicesCount: number;
  openInvoicesCount: number;
  overdueInvoicesCount: number;
  totalBilledRon: number;
  openBalanceRon: number;
  speedTier: ClientPaymentSpeedTier;
}

export interface SupplierPriceHikeRow {
  supplierKey: string;
  supplierName: string;
  supplierCui: string | null;
  currency: string;
  previousMonth: string;
  previousAmount: number;
  prior3MonthAvgAmount: number;
  latestMonth: string;
  latestAmount: number;
  deltaAmount: number;
  deltaPct: number;
  deltaRon: number;
  latestInvoiceId: number;
  latestInvoiceNumber: string;
}

export interface LiveManagerialPnlResult {
  selectedYear: number;
  availableYears: number[];
  todayIso: string;
  mrr: {
    mrrNetRon: number;
    arrNetRon: number;
    mrrByCurrency: CurrencyAmountItem[];
    activeSubscriptionsCount: number;
    subscribedClientsCount: number;
  };
  totals: {
    revenueNetRon: number;
    revenueVatRon: number;
    revenueGrossRon: number;
    revenueDocsCount: number;
    supplierNetRon: number;
    supplierVatRon: number;
    supplierGrossRon: number;
    receiptsNetRon: number;
    receiptsVatRon: number;
    bankFeesRon: number;
    totalExpensesNetRon: number;
    operatingProfitNetRon: number;
    profitMarginPct: number;
  };
  months: MonthlyManagerialPnlRow[];
  clientPaymentScores: ClientPaymentSpeedRow[];
  supplierPriceHikes: SupplierPriceHikeRow[];
}

// ─── Constants & Pure Helpers ─────────────────────────────────────────────────

const RO_MONTH_NAMES = [
  "Ianuarie",
  "Februarie",
  "Martie",
  "Aprilie",
  "Mai",
  "Iunie",
  "Iulie",
  "August",
  "Septembrie",
  "Octombrie",
  "Noiembrie",
  "Decembrie",
];

const RO_MONTH_SHORT = [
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

const CURRENCY_ORDER = ["RON", "EUR", "USD", "GBP", "CHF"];

const ESCALATION_STAGE_LABELS: Record<ReceivableEscalationStage, string> = {
  upcoming: "În termen / Scadență apropiată",
  reminder: "Reamintire amiabilă (1–7 zile)",
  balance_confirm: "Fișă Confirmare Sold (8–15 zile)",
  late_notice: "Notificare Întârziere (16–29 zile)",
  summons: "Somație de Plată (≥ 30 zile)",
};

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function round1(val: number): number {
  return Math.round((Number(val) || 0) * 10) / 10;
}

function normalizeCurrencyCode(raw?: string | null): string {
  const c = String(raw || "RON")
    .trim()
    .toUpperCase();
  if (!c || c === "LEI") return "RON";
  return c.slice(0, 3);
}

function sortCurrencyMapToArray(map: Map<string, number>): CurrencyAmountItem[] {
  return Array.from(map.entries())
    .map(([currency, amount]) => ({ currency, amount: round2(amount) }))
    .filter((item) => Math.abs(item.amount) >= 0.01)
    .sort((a, b) => {
      const ia = CURRENCY_ORDER.indexOf(a.currency);
      const ib = CURRENCY_ORDER.indexOf(b.currency);
      if (ia !== -1 || ib !== -1) {
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      }
      return a.currency.localeCompare(b.currency);
    });
}

export function normalizePartnerEntityKey(params: {
  cui?: string | null;
  name?: string | null;
}): { normalizedCui: string; normalizedName: string; key: string } {
  const rawCui = String(params.cui || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
  const normalizedCui = rawCui
    .replace(/^RO(?=\d)/i, "")
    .replace(/[^A-Z0-9]/g, "");

  const normalizedName = String(params.name || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/^s\.?c\.?\s+/i, "")
    .replace(
      /\s+(?:s\.?r\.?l\.?(?:-d)?|s\.?a\.?|p\.?f\.?a\.?|i\.?i\.?|i\.?f\.?)$/i,
      ""
    )
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  const key = (normalizedCui || normalizedName || "partener").slice(0, 110);
  return { normalizedCui, normalizedName, key };
}

export function classifyReceivableEscalationStage(
  maxDaysOverdue: number
): ReceivableEscalationStage {
  if (maxDaysOverdue <= 0) return "upcoming";
  if (maxDaysOverdue <= 7) return "reminder";
  if (maxDaysOverdue <= 15) return "balance_confirm";
  if (maxDaysOverdue <= 29) return "late_notice";
  return "summons";
}

function formatDateRoDisplay(isoOrRaw?: string | null): string {
  const raw = String(isoOrRaw || "").trim();
  if (!raw) return "—";
  const iso = normalizeIsoDate(raw, "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [y, m, d] = iso.split("-");
    return `${d}.${m}.${y}`;
  }
  return raw;
}

function formatMoneyRo(amount: number, currency?: string): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const formatted = safe.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency ? `${formatted} ${currency}` : formatted;
}

function formatDisplayInvoiceNumber(
  series?: string | null,
  number?: string | null,
  fallbackId?: number
): string {
  const num = String(number || "").trim();
  const ser = String(series || "").trim();
  if (!num) {
    return ser
      ? `${ser}-${fallbackId || ""}`
      : `FACT-${fallbackId || ""}`;
  }
  if (!ser) return num;
  if (num.toUpperCase().startsWith(ser.toUpperCase())) return num;
  return `${ser}-${num}`;
}

function normalizeWaPhone(raw?: string | null): string | null {
  if (!raw) return null;
  let cleaned = String(raw)
    .trim()
    .replace(/[\s\-().\u00A0]+/g, "");
  if (!cleaned) return null;
  const hadIntl = cleaned.startsWith("+") || cleaned.startsWith("00");
  if (cleaned.startsWith("+")) cleaned = cleaned.slice(1);
  else if (cleaned.startsWith("00")) cleaned = cleaned.slice(2);
  const digits = cleaned.replace(/\D/g, "");
  if (digits.length < 8) return null;
  if (/^400[237]\d{8}$/.test(digits)) return `40${digits.slice(3)}`;
  if (!hadIntl && /^0[237]\d{8}$/.test(digits)) return `40${digits.slice(1)}`;
  if (!hadIntl && /^7\d{8}$/.test(digits)) return `40${digits}`;
  return digits;
}

function normalizeFrequencyMonthlyFactor(freqRaw?: string | null): number {
  const f = String(freqRaw || "monthly")
    .trim()
    .toLowerCase();
  switch (f) {
    case "daily":
      return 365 / 12;
    case "weekly":
      return 52 / 12;
    case "biweekly":
      return 26 / 12;
    case "bimonthly":
      return 0.5;
    case "quarterly":
      return 1 / 3;
    case "semiannual":
      return 1 / 6;
    case "yearly":
    case "annual":
      return 1 / 12;
    case "monthly":
    default:
      return 1;
  }
}

function buildMemoizedBnrConverter() {
  const cache = new Map<string, number>();
  return async (
    amount: number,
    currencyRaw?: string | null,
    dateRaw?: string | null
  ): Promise<{ ron: number; rate: number }> => {
    const amt = Number(amount) || 0;
    const cur = normalizeCurrencyCode(currencyRaw);
    if (cur === "RON" || Math.abs(amt) < 0.0001) {
      return { ron: round2(amt), rate: 1 };
    }
    const cleanDate = normalizeIsoDate(dateRaw);
    const cacheKey = `${cleanDate}:${cur}`;
    let rate = cache.get(cacheKey);
    if (!rate) {
      try {
        const bnr = await getBnrRateForDate(cleanDate, cur);
        rate = Number(bnr?.rate) > 0 ? Number(bnr.rate) : 1;
      } catch {
        rate = cur === "EUR" ? 4.977 : cur === "USD" ? 4.55 : 1;
      }
      cache.set(cacheKey, rate);
    }
    return { ron: round2(amt * rate), rate };
  };
}

function buildInvoiceTokenCandidates(
  series?: string | null,
  number?: string | null
): string[] {
  const tokens = new Set<string>();
  const rawNum = String(number || "")
    .trim()
    .toUpperCase();
  const rawSer = String(series || "")
    .trim()
    .toUpperCase();

  const pushCandidate = (val: string) => {
    const compact = val.replace(/[^A-Z0-9]/g, "");
    // Require either letters+digits of length >= 4 (e.g. FACT0012) or digits of length >= 4
    if (compact.length >= 4 && /\d/.test(compact)) {
      tokens.add(compact);
    }
  };

  if (rawNum) pushCandidate(rawNum);
  if (rawSer && rawNum && !rawNum.startsWith(rawSer)) {
    pushCandidate(`${rawSer}${rawNum}`);
  }
  return Array.from(tokens);
}

function doesBankCreditMentionInvoice(
  txTextUpper: string,
  txCompactAlphaNum: string,
  candidates: string[]
): boolean {
  if (!candidates.length) return false;
  for (const cand of candidates) {
    const hasLetter = /[A-Z]/.test(cand);
    if (hasLetter) {
      if (txCompactAlphaNum.includes(cand)) return true;
    } else {
      // Purely numeric invoice number (>= 4 digits): require invoice keyword in text and non-digit boundary
      if (
        /\b(?:FACT|FCT|INV|FF)\w*/i.test(txTextUpper) &&
        new RegExp(`(?:^|\\D)0*${cand}(?:\\D|$)`).test(txTextUpper)
      ) {
        return true;
      }
    }
  }
  return false;
}

// ─── 1. Schema Bootstrap ──────────────────────────────────────────────────────

const _ensuredReceivablesDbs = new WeakSet<object>();

export async function ensureReceivablesAndPnlTables(db: any): Promise<void> {
  if (!db) return;

  await Promise.all([
    ensureBillingAutomationTables(db),
    ensureSubscriptionTariffsTables(db),
    ensureFiscalAndTransportTables(db),
    ensureBankStatementsTable(db),
    ensureBankStatementTransactionsTable(db),
    ensurePartnerRiskTables(db),
  ]);

  if (typeof db === "object" && _ensuredReceivablesDbs.has(db)) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS receivableCollectionLogs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      clientKey VARCHAR(120) NOT NULL,
      clientId INT NULL,
      clientName VARCHAR(255) NOT NULL,
      clientCui VARCHAR(32) NULL,
      stage VARCHAR(32) NOT NULL,
      channel VARCHAR(24) NOT NULL,
      docType VARCHAR(32) NOT NULL,
      invoiceCount INT NOT NULL DEFAULT 0,
      totalOpenRon DECIMAL(14,2) NOT NULL DEFAULT 0.00,
      recipient VARCHAR(320) NULL,
      notes TEXT NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant_rec_logs (tenantId, clientKey)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  if (typeof db === "object") {
    _ensuredReceivablesDbs.add(db);
  }
}

// ─── Internal Payment & Bank Statement Cross-Check Engine ─────────────────────

interface ResolvedEmittedSettlement {
  invoiceId: number;
  total: number;
  paidAmount: number;
  remainingAmount: number;
  isPaid: boolean;
  latestPaymentDate: string | null;
}

async function resolveEmittedInvoicesSettlementMap(
  db: any,
  tenantId: number,
  emittedList: Array<{
    id: number;
    series: string | null;
    number: string;
    clientName: string;
    clientCUI: string | null;
    issueDate: string;
    dueDate: string | null;
    total: string | number;
    currency: string | null;
    status: string | null;
    updatedAt?: Date | string | null;
  }>
): Promise<Map<number, ResolvedEmittedSettlement>> {
  const [progressMap, reconMaps, invPayRes, bankCreditRes] = await Promise.all([
    getTenantPaymentProgressMap(db, tenantId),
    getTenantBankReconciliationMaps(db, tenantId).catch(() => ({
      byInvoiceKey: new Map(),
      byTransactionId: new Map(),
      countByStatementId: new Map(),
    })),
    db.execute(sql`
      SELECT targetId, paymentDate, amount, bankTxId
      FROM invoicePayments
      WHERE tenantId = ${tenantId}
        AND targetType = 'emitted'
      ORDER BY paymentDate ASC, id ASC
    `),
    db.execute(sql`
      SELECT id, txDate, currency, amount, credit, counterparty, counterpartyCui, reference, rawDescription
      FROM bankStatementTransactions
      WHERE tenantId = ${tenantId}
        AND direction = 'credit'
      ORDER BY txDate ASC, id ASC
    `),
  ]);

  const rawPayments = unwrapSqlRows<any>(invPayRes);
  const linkedBankTxIds = new Set<number>();
  const latestPayDateByInvId = new Map<number, string>();

  for (const p of rawPayments) {
    const invId = Number(p.targetId);
    if (p.bankTxId) linkedBankTxIds.add(Number(p.bankTxId));
    if (p.paymentDate) {
      const iso = normalizeIsoDate(String(p.paymentDate));
      const prev = latestPayDateByInvId.get(invId);
      if (!prev || iso > prev) latestPayDateByInvId.set(invId, iso);
    }
  }

  const rawCredits = unwrapSqlRows<any>(bankCreditRes).map((tx) => {
    const amt = Math.abs(
      parseFloat(String(tx.amount ?? tx.credit ?? "0")) || 0
    );
    const combinedText = `${tx.reference || ""} ${tx.rawDescription || ""}`
      .trim()
      .toUpperCase();
    const compactAlphaNum = combinedText.replace(/[^A-Z0-9]/g, "");
    const partnerKeys = normalizePartnerEntityKey({
      cui: tx.counterpartyCui,
      name: tx.counterparty,
    });
    return {
      id: Number(tx.id),
      txDate: normalizeIsoDate(tx.txDate),
      currency: normalizeCurrencyCode(tx.currency),
      amount: round2(amt),
      combinedText,
      compactAlphaNum,
      normalizedCui: partnerKeys.normalizedCui,
      normalizedName: partnerKeys.normalizedName,
    };
  });

  const consumedCreditTxIds = new Set<number>(linkedBankTxIds);
  for (const [txId] of Array.from(reconMaps.byTransactionId.entries())) {
    consumedCreditTxIds.add(Number(txId));
  }

  const settlementMap = new Map<number, ResolvedEmittedSettlement>();

  // Sort oldest invoices first so unlinked credit transactions settle oldest matching invoice deterministically
  const chronologicalInvoices = [...emittedList].sort((a, b) =>
    normalizeIsoDate(a.issueDate).localeCompare(normalizeIsoDate(b.issueDate))
  );

  for (const inv of chronologicalInvoices) {
    const total = round2(parseFloat(String(inv.total || "0")) || 0);
    if (total <= 0.05) {
      settlementMap.set(inv.id, {
        invoiceId: inv.id,
        total,
        paidAmount: total,
        remainingAmount: 0,
        isPaid: true,
        latestPaymentDate: normalizeIsoDate(inv.issueDate),
      });
      continue;
    }

    const prog = progressMap[`emitted:${inv.id}`];
    let paidAmount = prog ? round2(prog.paidAmount) : 0;
    let remainingAmount = prog ? round2(prog.remainingAmount) : total;
    let isPaid =
      inv.status === "paid" ||
      prog?.state === "paid" ||
      remainingAmount <= 0.05;
    let latestPaymentDate: string | null =
      latestPayDateByInvId.get(inv.id) || null;

    if (isPaid) {
      paidAmount = Math.max(paidAmount, total);
      remainingAmount = 0;
    }

    // Cross-check 1: Official bankInvoiceReconciliations map
    const reconHit = reconMaps.byInvoiceKey.get(`emitted:${inv.id}`);
    if (reconHit) {
      const reconDate = reconHit.txDate
        ? normalizeIsoDate(reconHit.txDate)
        : null;
      if (
        reconDate &&
        (!latestPaymentDate || reconDate > latestPaymentDate)
      ) {
        latestPaymentDate = reconDate;
      }
      if (!isPaid && !linkedBankTxIds.has(Number(reconHit.transactionId))) {
        const invCur = normalizeCurrencyCode(inv.currency);
        const txCur = normalizeCurrencyCode(reconHit.currency);
        if (reconHit.autoMarkedPaid) {
          isPaid = true;
          paidAmount = total;
          remainingAmount = 0;
        } else if (invCur === txCur && reconHit.amount > 0) {
          paidAmount = round2(Math.min(total, paidAmount + reconHit.amount));
          remainingAmount = round2(Math.max(0, total - paidAmount));
          if (remainingAmount <= 0.05) {
            isPaid = true;
            remainingAmount = 0;
          }
        }
      }
    }

    // Cross-check 2: Direct unlinked incoming PSD2 / bankStatementTransactions (direction = 'credit')
    if (!isPaid && remainingAmount > 0.05) {
      const invCur = normalizeCurrencyCode(inv.currency);
      const invIssueIso = normalizeIsoDate(inv.issueDate);
      const tokenCandidates = buildInvoiceTokenCandidates(
        inv.series,
        inv.number
      );
      const invPartner = normalizePartnerEntityKey({
        cui: inv.clientCUI,
        name: inv.clientName,
      });

      for (const tx of rawCredits) {
        if (consumedCreditTxIds.has(tx.id)) continue;
        if (tx.currency !== invCur || tx.amount <= 0) continue;

        const explicitRefMatch = doesBankCreditMentionInvoice(
          tx.combinedText,
          tx.compactAlphaNum,
          tokenCandidates
        );

        const samePartner =
          (Boolean(invPartner.normalizedCui) &&
            invPartner.normalizedCui === tx.normalizedCui) ||
          (invPartner.normalizedName.length >= 4 &&
            tx.normalizedName.length >= 4 &&
            (invPartner.normalizedName === tx.normalizedName ||
              tx.normalizedName.includes(invPartner.normalizedName) ||
              invPartner.normalizedName.includes(tx.normalizedName)));

        const exactAmountPartnerMatch =
          samePartner &&
          tx.txDate >= invIssueIso &&
          Math.abs(tx.amount - remainingAmount) <= 0.05;

        if (explicitRefMatch || exactAmountPartnerMatch) {
          consumedCreditTxIds.add(tx.id);
          paidAmount = round2(Math.min(total, paidAmount + tx.amount));
          remainingAmount = round2(Math.max(0, total - paidAmount));
          if (!latestPaymentDate || tx.txDate > latestPaymentDate) {
            latestPaymentDate = tx.txDate;
          }
          if (remainingAmount <= 0.05) {
            isPaid = true;
            remainingAmount = 0;
            break;
          }
        }
      }
    }

    // If paid directly by status without an explicit payment row, try matching date from bank or fallback cleanly
    if (isPaid && !latestPaymentDate) {
      const invPartner = normalizePartnerEntityKey({
        cui: inv.clientCUI,
        name: inv.clientName,
      });
      const tokenCandidates = buildInvoiceTokenCandidates(
        inv.series,
        inv.number
      );
      const matchingCredit = rawCredits.find(
        (tx) =>
          doesBankCreditMentionInvoice(
            tx.combinedText,
            tx.compactAlphaNum,
            tokenCandidates
          ) ||
          ((Boolean(invPartner.normalizedCui) &&
            invPartner.normalizedCui === tx.normalizedCui) &&
            Math.abs(tx.amount - total) <= 0.05)
      );
      if (matchingCredit?.txDate) {
        latestPaymentDate = matchingCredit.txDate;
      } else if (inv.dueDate) {
        latestPaymentDate = normalizeIsoDate(inv.dueDate, inv.issueDate);
      } else if (inv.updatedAt) {
        const updIso =
          inv.updatedAt instanceof Date
            ? inv.updatedAt.toISOString().slice(0, 10)
            : String(inv.updatedAt).slice(0, 10);
        latestPaymentDate = normalizeIsoDate(updIso, inv.issueDate);
      } else {
        latestPaymentDate = normalizeIsoDate(inv.issueDate);
      }
    }

    settlementMap.set(inv.id, {
      invoiceId: inv.id,
      total,
      paidAmount,
      remainingAmount: isPaid ? 0 : remainingAmount,
      isPaid,
      latestPaymentDate,
    });
  }

  return settlementMap;
}

// ─── 2. Module 3 — Receivables Escalation, Logs & Commercial B2B PDFs ─────────

function buildClientReminderMessages(params: {
  companyName: string;
  ibanRon: string;
  ibanEur: string;
  clientName: string;
  stage: ReceivableEscalationStage;
  maxDaysOverdue: number;
  activeContractNumber: string | null;
  activeContractDate: string | null;
  openInvoices: ReceivableOpenInvoiceItem[];
  openByCurrency: CurrencyAmountItem[];
}): {
  whatsappText: string;
  emailSubject: string;
  emailBody: string;
} {
  const {
    companyName,
    ibanRon,
    ibanEur,
    clientName,
    stage,
    maxDaysOverdue,
    activeContractNumber,
    activeContractDate,
    openInvoices,
    openByCurrency,
  } = params;

  const totalsLine = openByCurrency
    .map((c) => formatMoneyRo(c.amount, c.currency))
    .join(" / ");
  const invSummaryLines = openInvoices
    .slice(0, 6)
    .map(
      (i) =>
        `• Factura ${i.number} (${formatDateRoDisplay(i.issueDate)}, scadentă ${formatDateRoDisplay(i.dueDate)}) — rest: ${formatMoneyRo(i.remainingAmount, i.currency)}`
    )
    .join("\n");
  const extraCount =
    openInvoices.length > 6
      ? `\n• + încă ${openInvoices.length - 6} facturi deschise`
      : "";

  const contractClause = activeContractNumber
    ? ` (conform Contractului nr. ${activeContractNumber}${activeContractDate ? ` din ${formatDateRoDisplay(activeContractDate)}` : ""})`
    : "";

  const ibanParts: string[] = [];
  if (ibanRon) ibanParts.push(`RON: ${ibanRon}`);
  if (ibanEur && ibanEur !== ibanRon) ibanParts.push(`EUR: ${ibanEur}`);
  const ibanFooter =
    ibanParts.length > 0 ? `\nCont bancar ${companyName}: ${ibanParts.join(" | ")}` : "";

  let subjectPrefix = "Informare sold facturi";
  let openingParagraph = `Vă transmitem situația actualizată a facturilor emise${contractClause}, aflate în termenul de scadență:`;

  if (stage === "reminder") {
    subjectPrefix = "Reamintire amiabilă de plată";
    openingParagraph = `Vă transmitem o reamintire amiabilă privind soldul comercial scadent (${maxDaysOverdue} ${maxDaysOverdue === 1 ? "zi" : "zile"} depășire)${contractClause}:`;
  } else if (stage === "balance_confirm") {
    subjectPrefix = "Confirmare de sold comercial";
    openingParagraph = `Vă rugăm să verificați și să confirmați soldul comercial înregistrat în evidențele noastre (${maxDaysOverdue} zile peste scadență)${contractClause}:`;
  } else if (stage === "late_notice") {
    subjectPrefix = "Notificare întârziere la plată";
    openingParagraph = `Vă aducem la cunoștință că soldul de mai jos înregistrează o întârziere de ${maxDaysOverdue} zile față de scadența agreată${contractClause}:`;
  } else if (stage === "summons") {
    subjectPrefix = "Notificare / Somație comercială de plată";
    openingParagraph = `Având în vedere depășirea scadenței cu ${maxDaysOverdue} zile${contractClause}, vă rugăm să dispuneți achitarea debitului comercial restant în termen de 5 zile lucrătoare:`;
  }

  const emailSubject = `${subjectPrefix} — ${clientName} (${totalsLine}) | ${companyName}`;

  const whatsappText = [
    `Bună ziua, ${clientName},`,
    openingParagraph,
    invSummaryLines + extraCount,
    `Total rest de plată: ${totalsLine}.${ibanFooter}`,
    `Dacă plata a fost deja ordonată recent, vă mulțumim!`,
    `Cu stimă, ${companyName}`,
  ].join("\n\n");

  const emailBody = [
    `Stimate partener ${clientName},`,
    openingParagraph,
    invSummaryLines + extraCount,
    `Sold total deschis: ${totalsLine}.${ibanFooter}`,
    `Atașat regăsiți documentul PDF detaliat cu cod QR bancar (EPC / RoPay) pentru plată rapidă. Dacă ați efectuat deja plata în ultimele ore, vă mulțumim și vă rugăm să ignorați acest mesaj.`,
    `Cu stimă,\n${companyName}`,
  ].join("\n\n");

  return { whatsappText, emailSubject, emailBody };
}

export async function listTenantReceivablesEscalation(
  db: any,
  tenantId: number
): Promise<TenantReceivablesEscalationResult> {
  await ensureReceivablesAndPnlTables(db);
  const todayIso = todayIsoBucharest();
  const convertToRon = buildMemoizedBnrConverter();

  const [
    emittedList,
    clientRows,
    contractRows,
    logsRes,
    ronIbanMeta,
    eurIbanMeta,
  ] = await Promise.all([
    db
      .select()
      .from(emittedInvoices)
      .where(
        and(
          eq(emittedInvoices.tenantId, tenantId),
          ne(emittedInvoices.status, "draft"),
          ne(emittedInvoices.status, "cancelled")
        )
      )
      .orderBy(desc(emittedInvoices.issueDate), desc(emittedInvoices.id)),
    db.select().from(clients).where(eq(clients.tenantId, tenantId)),
    db
      .select()
      .from(contracts)
      .where(eq(contracts.tenantId, tenantId))
      .orderBy(desc(contracts.date), desc(contracts.id)),
    db.execute(sql`
      SELECT clientKey, stage, channel, docType, createdAt
      FROM receivableCollectionLogs
      WHERE tenantId = ${tenantId}
      ORDER BY createdAt DESC, id DESC
    `),
    resolveTenantDefaultIban(db, tenantId, "RON"),
    resolveTenantDefaultIban(db, tenantId, "EUR"),
  ]);

  const tenantName = ronIbanMeta.tenantName || "Companie";
  const defaultIbanRon = ronIbanMeta.iban || "";
  const defaultIbanEur = eurIbanMeta.iban || "";

  const settlementMap = await resolveEmittedInvoicesSettlementMap(
    db,
    tenantId,
    emittedList
  );

  // Index clients by ID and normalized key
  const clientById = new Map<number, any>();
  const clientByNormKey = new Map<string, any>();
  for (const cl of clientRows) {
    clientById.set(Number(cl.id), cl);
    const nk = normalizePartnerEntityKey({ cui: cl.cui, name: cl.name });
    if (nk.normalizedCui) clientByNormKey.set(nk.normalizedCui, cl);
    if (nk.normalizedName) clientByNormKey.set(nk.normalizedName, cl);
  }

  // Index active base contracts by partnerId and normalized partner CUI/name
  const baseContracts = contractRows.filter(
    (c: any) =>
      c.type === "contract" &&
      c.status !== "reziliat" &&
      c.status !== "expirat" &&
      c.status !== "draft"
  );
  const findActiveContractForClient = (params: {
    clientId: number | null;
    normalizedCui: string;
    normalizedName: string;
  }) => {
    for (const c of baseContracts) {
      if (
        params.clientId &&
        c.partnerId &&
        Number(c.partnerId) === Number(params.clientId)
      ) {
        return c;
      }
      const partnerRec = c.partnerId
        ? clientById.get(Number(c.partnerId))
        : null;
      const pk = normalizePartnerEntityKey({
        cui: partnerRec?.cui,
        name: partnerRec?.name || c.title,
      });
      if (
        params.normalizedCui &&
        pk.normalizedCui &&
        params.normalizedCui === pk.normalizedCui
      ) {
        return c;
      }
      if (
        params.normalizedName &&
        pk.normalizedName &&
        (params.normalizedName === pk.normalizedName ||
          pk.normalizedName.includes(params.normalizedName))
      ) {
        return c;
      }
    }
    return null;
  };

  // Index collection logs by clientKey
  const logStatsByKey = new Map<
    string,
    {
      count: number;
      lastAt: string | null;
      lastStage: string | null;
      lastChannel: string | null;
    }
  >();
  for (const row of unwrapSqlRows<any>(logsRes)) {
    const k = String(row.clientKey || "").trim();
    if (!k) continue;
    const existing = logStatsByKey.get(k);
    const createdIso = row.createdAt
      ? row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : String(row.createdAt)
      : null;
    if (!existing) {
      logStatsByKey.set(k, {
        count: 1,
        lastAt: createdIso,
        lastStage: row.stage ? String(row.stage) : null,
        lastChannel: row.channel ? String(row.channel) : null,
      });
    } else {
      existing.count += 1;
    }
  }

  interface MutableClientGroup {
    clientKey: string;
    normalizedCui: string;
    normalizedName: string;
    clientId: number | null;
    clientName: string;
    clientCui: string | null;
    clientRegCom: string | null;
    clientAddress: string | null;
    clientCity: string | null;
    clientEmail: string | null;
    clientPhone: string | null;
    invoices: ReceivableOpenInvoiceItem[];
    currencyTotals: Map<string, number>;
    totalOpenRon: number;
  }

  const groups = new Map<string, MutableClientGroup>();

  for (const inv of emittedList) {
    const settlement = settlementMap.get(inv.id);
    if (!settlement || settlement.isPaid || settlement.remainingAmount <= 0.05) {
      continue;
    }

    const linkedClient = inv.clientId
      ? clientById.get(Number(inv.clientId))
      : null;
    const rawCui = inv.clientCUI || linkedClient?.cui || null;
    const rawName = inv.clientName || linkedClient?.name || "Client";
    const norm = normalizePartnerEntityKey({ cui: rawCui, name: rawName });
    const matchedClient =
      linkedClient ||
      (norm.normalizedCui ? clientByNormKey.get(norm.normalizedCui) : null) ||
      (norm.normalizedName ? clientByNormKey.get(norm.normalizedName) : null) ||
      null;

    const issueDate = normalizeIsoDate(inv.issueDate, todayIso);
    const dueDate = normalizeIsoDate(inv.dueDate || inv.issueDate, issueDate);
    const daysOverdue = diffDaysIso(dueDate, todayIso);
    const currency = normalizeCurrencyCode(inv.currency);
    const { ron: remainingRon } = await convertToRon(
      settlement.remainingAmount,
      currency,
      issueDate
    );

    let grp = groups.get(norm.key);
    if (!grp) {
      grp = {
        clientKey: norm.key,
        normalizedCui: norm.normalizedCui,
        normalizedName: norm.normalizedName,
        clientId: inv.clientId || matchedClient?.id || null,
        clientName: String(rawName).trim(),
        clientCui: rawCui ? String(rawCui).trim() : null,
        clientRegCom:
          inv.clientRegCom || matchedClient?.regCom
            ? String(inv.clientRegCom || matchedClient?.regCom).trim()
            : null,
        clientAddress:
          inv.clientAddress || matchedClient?.address
            ? String(inv.clientAddress || matchedClient?.address).trim()
            : null,
        clientCity:
          inv.clientCity || matchedClient?.city
            ? String(inv.clientCity || matchedClient?.city).trim()
            : null,
        clientEmail:
          inv.clientEmail || matchedClient?.email
            ? String(inv.clientEmail || matchedClient?.email).trim()
            : null,
        clientPhone:
          inv.clientPhone || matchedClient?.phone
            ? String(inv.clientPhone || matchedClient?.phone).trim()
            : null,
        invoices: [],
        currencyTotals: new Map<string, number>(),
        totalOpenRon: 0,
      };
      groups.set(norm.key, grp);
    } else {
      if (!grp.clientId && (inv.clientId || matchedClient?.id)) {
        grp.clientId = inv.clientId || matchedClient?.id || null;
      }
      if (!grp.clientCui && rawCui) grp.clientCui = String(rawCui).trim();
      if (!grp.clientEmail && (inv.clientEmail || matchedClient?.email)) {
        grp.clientEmail = String(inv.clientEmail || matchedClient?.email).trim();
      }
      if (!grp.clientPhone && (inv.clientPhone || matchedClient?.phone)) {
        grp.clientPhone = String(inv.clientPhone || matchedClient?.phone).trim();
      }
      if (!grp.clientAddress && (inv.clientAddress || matchedClient?.address)) {
        grp.clientAddress = String(
          inv.clientAddress || matchedClient?.address
        ).trim();
      }
      if (!grp.clientRegCom && (inv.clientRegCom || matchedClient?.regCom)) {
        grp.clientRegCom = String(
          inv.clientRegCom || matchedClient?.regCom
        ).trim();
      }
    }

    grp.invoices.push({
      id: inv.id,
      number: formatDisplayInvoiceNumber(inv.series, inv.number, inv.id),
      issueDate,
      dueDate,
      currency,
      total: settlement.total,
      paidAmount: settlement.paidAmount,
      remainingAmount: settlement.remainingAmount,
      remainingRon,
      daysOverdue,
    });

    grp.currencyTotals.set(
      currency,
      round2((grp.currencyTotals.get(currency) || 0) + settlement.remainingAmount)
    );
    grp.totalOpenRon = round2(grp.totalOpenRon + remainingRon);
  }

  const globalCurrencyTotals = new Map<string, number>();
  let totalOpenRon = 0;
  let openInvoicesCount = 0;
  let overdueClientsCount = 0;
  let overdueOpenRon = 0;
  let summonsClientsCount = 0;
  let summonsOpenRon = 0;

  const stageCounts: Record<ReceivableEscalationStage, number> = {
    upcoming: 0,
    reminder: 0,
    balance_confirm: 0,
    late_notice: 0,
    summons: 0,
  };

  const rows: ClientReceivableEscalationRow[] = [];

  for (const grp of Array.from(groups.values())) {
    // Sort open invoices oldest due first
    grp.invoices.sort(
      (a, b) =>
        b.daysOverdue - a.daysOverdue ||
        a.dueDate.localeCompare(b.dueDate) ||
        a.id - b.id
    );

    const maxDaysOverdue = grp.invoices.reduce(
      (acc, i) => (i.daysOverdue > acc ? i.daysOverdue : acc),
      grp.invoices[0]?.daysOverdue ?? 0
    );
    const escalationStage = classifyReceivableEscalationStage(maxDaysOverdue);
    const openByCurrency = sortCurrencyMapToArray(grp.currencyTotals);
    const activeContract = findActiveContractForClient({
      clientId: grp.clientId,
      normalizedCui: grp.normalizedCui,
      normalizedName: grp.normalizedName,
    });
    const logInfo = logStatsByKey.get(grp.clientKey);

    const msg = buildClientReminderMessages({
      companyName: tenantName,
      ibanRon: defaultIbanRon,
      ibanEur: defaultIbanEur,
      clientName: grp.clientName,
      stage: escalationStage,
      maxDaysOverdue,
      activeContractNumber: activeContract?.number
        ? String(activeContract.number)
        : null,
      activeContractDate: activeContract?.date
        ? String(activeContract.date)
        : null,
      openInvoices: grp.invoices,
      openByCurrency,
    });

    const waPhone = normalizeWaPhone(grp.clientPhone);
    const whatsappUrl = waPhone
      ? `https://wa.me/${waPhone}?text=${encodeURIComponent(msg.whatsappText)}`
      : null;

    rows.push({
      clientKey: grp.clientKey,
      clientId: grp.clientId,
      clientName: grp.clientName,
      clientCui: grp.clientCui,
      clientRegCom: grp.clientRegCom,
      clientAddress: grp.clientAddress,
      clientCity: grp.clientCity,
      clientEmail: grp.clientEmail,
      clientPhone: grp.clientPhone,
      activeContractId: activeContract?.id ? Number(activeContract.id) : null,
      activeContractNumber: activeContract?.number
        ? String(activeContract.number)
        : null,
      activeContractDate: activeContract?.date
        ? String(activeContract.date)
        : null,
      openInvoices: grp.invoices,
      invoiceCount: grp.invoices.length,
      maxDaysOverdue,
      totalOpenRon: grp.totalOpenRon,
      openByCurrency,
      escalationStage,
      escalationLabel: ESCALATION_STAGE_LABELS[escalationStage],
      lastNoticeAt: logInfo?.lastAt || null,
      lastNoticeStage: logInfo?.lastStage || null,
      lastNoticeChannel: logInfo?.lastChannel || null,
      noticesCount: logInfo?.count || 0,
      whatsappText: msg.whatsappText,
      whatsappUrl,
      emailSubject: msg.emailSubject,
      emailBody: msg.emailBody,
    });

    stageCounts[escalationStage] += 1;
    totalOpenRon = round2(totalOpenRon + grp.totalOpenRon);
    openInvoicesCount += grp.invoices.length;
    for (const c of openByCurrency) {
      globalCurrencyTotals.set(
        c.currency,
        round2((globalCurrencyTotals.get(c.currency) || 0) + c.amount)
      );
    }
    if (maxDaysOverdue > 0) {
      overdueClientsCount += 1;
      overdueOpenRon = round2(overdueOpenRon + grp.totalOpenRon);
    }
    if (escalationStage === "summons") {
      summonsClientsCount += 1;
      summonsOpenRon = round2(summonsOpenRon + grp.totalOpenRon);
    }
  }

  // Sort most overdue first, then highest RON open balance
  rows.sort(
    (a, b) =>
      b.maxDaysOverdue - a.maxDaysOverdue || b.totalOpenRon - a.totalOpenRon
  );

  return {
    todayIso,
    tenantName,
    defaultIbanRon,
    defaultIbanEur,
    rows,
    summary: {
      clientsCount: rows.length,
      openInvoicesCount,
      totalOpenRon,
      openByCurrency: sortCurrencyMapToArray(globalCurrencyTotals),
      overdueClientsCount,
      overdueOpenRon,
      summonsClientsCount,
      summonsOpenRon,
      stageCounts,
    },
  };
}

export async function recordReceivableCollectionAction(
  db: any,
  tenantId: number,
  input: RecordReceivableCollectionInput
): Promise<{ id: number; loggedAt: string }> {
  await ensureReceivablesAndPnlTables(db);
  const cleanKey = String(input.clientKey || "").trim().slice(0, 120);
  if (!cleanKey) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Cheia clientului este obligatorie pentru jurnalizare.",
    });
  }

  const res = await db.execute(sql`
    INSERT INTO receivableCollectionLogs (
      tenantId, clientKey, clientId, clientName, clientCui,
      stage, channel, docType, invoiceCount, totalOpenRon, recipient, notes
    ) VALUES (
      ${tenantId},
      ${cleanKey},
      ${input.clientId ?? null},
      ${String(input.clientName || "Client").trim().slice(0, 255)},
      ${input.clientCui ? String(input.clientCui).trim().slice(0, 32) : null},
      ${String(input.stage || "reminder").trim().slice(0, 32)},
      ${String(input.channel || "manual").trim().slice(0, 24)},
      ${String(input.docType || "reminder").trim().slice(0, 32)},
      ${Math.max(0, Math.floor(Number(input.invoiceCount) || 0))},
      ${round2(Number(input.totalOpenRon) || 0).toFixed(2)},
      ${input.recipient ? String(input.recipient).trim().slice(0, 320) : null},
      ${input.notes ? String(input.notes).trim().slice(0, 2000) : null}
    )
  `);

  return {
    id: unwrapSqlInsertId(res),
    loggedAt: new Date().toISOString(),
  };
}

function parseLogoDataUrlToBuffer(raw?: string | null): Buffer | null {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  const m = trimmed.match(/^data:image\/(?:png|jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (m) {
    try {
      return Buffer.from(m[1].replace(/\s+/g, ""), "base64");
    } catch {
      return null;
    }
  }
  return null;
}

export async function generateClientReceivablePdfBuffer(
  db: any,
  tenantId: number,
  clientKey: string,
  mode: ReceivablePdfMode
): Promise<{
  buffer: Buffer;
  filename: string;
  clientRow: ClientReceivableEscalationRow;
}> {
  const cleanReqKey = String(clientKey || "").trim();
  if (!cleanReqKey) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Selectează un client valid pentru generarea documentului PDF.",
    });
  }

  const receivables = await listTenantReceivablesEscalation(db, tenantId);
  const normCandidate = normalizePartnerEntityKey({
    cui: cleanReqKey,
    name: cleanReqKey,
  }).key;

  const clientRow =
    receivables.rows.find(
      (r) =>
        r.clientKey === cleanReqKey ||
        r.clientKey.toLowerCase() === cleanReqKey.toLowerCase() ||
        r.clientKey === normCandidate
    ) || null;

  if (!clientRow) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message:
        "Clientul nu a fost găsit sau nu mai figurează cu facturi deschise de încasat.",
    });
  }

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const settings = parseSettingsJson(tenant?.settings);
  const companyName = String(tenant?.name || "Companie").trim();
  const companyCui = String(tenant?.cui || settings.cui || "").trim();
  const companyRegCom = String(settings.regCom || "").trim();
  const companyAddress = [tenant?.address, settings.city, settings.county]
    .filter(Boolean)
    .join(", ");
  const companyEmail = String(tenant?.email || "").trim();
  const companyPhone = String(tenant?.phone || "").trim();

  const primaryCurrencyItem = clientRow.openByCurrency[0] || {
    currency: "RON",
    amount: clientRow.totalOpenRon,
  };
  const primaryBankMeta = await resolveTenantDefaultIban(
    db,
    tenantId,
    primaryCurrencyItem.currency
  );
  const paymentIban = normalizeIban(
    primaryBankMeta.iban ||
      receivables.defaultIbanRon ||
      receivables.defaultIbanEur
  );
  const paymentBank =
    primaryBankMeta.bank || String(settings.bank || "").trim();

  // Build EPC / RoPay QR image buffer if IBAN is configured
  let qrPngBuffer: Buffer | null = null;
  if (paymentIban) {
    try {
      const refNumbers = clientRow.openInvoices
        .slice(0, 3)
        .map((i) => i.number)
        .join(", ");
      const epcPayload = buildEpcQrPayload({
        beneficiaryName: companyName,
        iban: paymentIban,
        amount: primaryCurrencyItem.amount,
        currency: primaryCurrencyItem.currency,
        invoiceNumber: refNumbers,
      });
      qrPngBuffer = await QRCode.toBuffer(epcPayload, {
        type: "png",
        width: 220,
        margin: 1,
        errorCorrectionLevel: "M",
        color: {
          dark: "#0f172a",
          light: "#ffffff",
        },
      });
    } catch (err) {
      console.warn("[ReceivablesPDF] EPC QR code skipped:", err);
    }
  }

  const doc = new PDFDocument({
    size: "A4",
    margin: 40,
    bufferPages: true,
    info: {
      Title:
        mode === "payment_summons"
          ? `Notificare Comerciala de Plata - ${clientRow.clientName}`
          : `Confirmare de Sold Client - ${clientRow.clientName}`,
      Author: companyName,
    },
  });

  const fonts = attachSafeRobotoFonts(doc);

  const chunks: Buffer[] = [];
  const bufferPromise = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk) =>
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    );
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const leftX = 40;
  const pageW = doc.page.width - 80; // 515.28 pt
  const pageBottom = doc.page.height - 50;
  const ACCENT = mode === "payment_summons" ? "#991b1b" : "#0f172a";
  const ACCENT_SOFT = mode === "payment_summons" ? "#fef2f2" : "#f1f5f9";
  const TEXT_DARK = "#0f172a";
  const TEXT_MUTED = "#475569";
  const BORDER = "#cbd5e1";
  const todayFormatted = formatDateRoDisplay(receivables.todayIso);

  let curY = 38;

  // 1. Commercial B2B Company Header
  const logoBuf = parseLogoDataUrlToBuffer(settings.logoBase64);
  let headerTextX = leftX;
  if (logoBuf) {
    try {
      doc.image(logoBuf, leftX, curY, { fit: [64, 38] });
      headerTextX = leftX + 74;
    } catch {
      headerTextX = leftX;
    }
  }

  doc
    .font(fonts.bold)
    .fontSize(12)
    .fillColor(TEXT_DARK)
    .text(companyName, headerTextX, curY, { width: 280 });

  const companyMetaLines = [
    [
      companyCui ? `CIF: ${companyCui}` : "",
      companyRegCom ? `Reg. Com.: ${companyRegCom}` : "",
    ]
      .filter(Boolean)
      .join("  •  "),
    companyAddress,
    [companyEmail, companyPhone].filter(Boolean).join("  •  "),
  ].filter(Boolean);

  let compY = doc.y + 2;
  for (const line of companyMetaLines) {
    doc
      .font(fonts.reg)
      .fontSize(8)
      .fillColor(TEXT_MUTED)
      .text(line, headerTextX, compY, { width: 290 });
    compY = doc.y + 1;
  }

  // Top-right Commercial Document Badge
  const docBadgeTitle =
    mode === "payment_summons"
      ? "DOCUMENT COMERCIAL B2B"
      : "FIȘĂ COMERCIALĂ PARTENER";
  doc
    .font(fonts.bold)
    .fontSize(8)
    .fillColor(ACCENT)
    .text(docBadgeTitle, leftX + pageW - 180, 40, {
      width: 180,
      align: "right",
    });
  doc
    .font(fonts.reg)
    .fontSize(8.5)
    .fillColor(TEXT_MUTED)
    .text(`Data emiterii: ${todayFormatted}`, leftX + pageW - 180, 53, {
      width: 180,
      align: "right",
    });

  curY = Math.max(compY + 12, 84);

  // Title Banner
  doc.roundedRect(leftX, curY, pageW, 44, 6).fill(ACCENT_SOFT);
  doc
    .roundedRect(leftX, curY, pageW, 44, 6)
    .lineWidth(0.8)
    .strokeColor(mode === "payment_summons" ? "#fecaca" : BORDER)
    .stroke();

  const mainTitle =
    mode === "payment_summons"
      ? "NOTIFICARE / SOMAȚIE COMERCIALĂ DE PLATĂ"
      : "EXTRAS DE CONT / CONFIRMARE DE SOLD CLIENT";
  const subTitle =
    mode === "payment_summons"
      ? `Privind achitarea debitelor comerciale scadente la data de ${todayFormatted}`
      : `Situația facturilor fiscale emise și neîncasate la data de ${todayFormatted}`;

  doc
    .font(fonts.bold)
    .fontSize(12.5)
    .fillColor(ACCENT)
    .text(mainTitle, leftX + 12, curY + 8, { width: pageW - 24, align: "center" });
  doc
    .font(fonts.reg)
    .fontSize(8.5)
    .fillColor(TEXT_MUTED)
    .text(subTitle, leftX + 12, curY + 26, { width: pageW - 24, align: "center" });

  curY += 56;

  // 2. Two-Column Creditor / Client Identification Box
  const colGap = 14;
  const colW = Math.floor((pageW - colGap) / 2);
  const rightColX = leftX + colW + colGap;

  const clientDetailsLines = [
    clientRow.clientCui ? `CIF / CUI: ${clientRow.clientCui}` : null,
    clientRow.clientRegCom ? `Reg. Com.: ${clientRow.clientRegCom}` : null,
    [clientRow.clientAddress, clientRow.clientCity].filter(Boolean).join(", ") ||
      null,
    [clientRow.clientEmail, clientRow.clientPhone].filter(Boolean).join(" • ") ||
      null,
    clientRow.activeContractNumber
      ? `Contract comercial activ: nr. ${clientRow.activeContractNumber}${clientRow.activeContractDate ? ` / ${formatDateRoDisplay(clientRow.activeContractDate)}` : ""}`
      : null,
  ].filter(Boolean) as string[];

  const supplierBankLines = [
    companyCui ? `CIF / CUI: ${companyCui}` : null,
    paymentIban ? `Cont IBAN (${primaryCurrencyItem.currency}): ${paymentIban}` : null,
    receivables.defaultIbanRon &&
    receivables.defaultIbanRon !== paymentIban
      ? `Cont IBAN (RON): ${receivables.defaultIbanRon}`
      : null,
    receivables.defaultIbanEur &&
    receivables.defaultIbanEur !== paymentIban
      ? `Cont IBAN (EUR): ${receivables.defaultIbanEur}`
      : null,
    paymentBank ? `Banca: ${paymentBank}` : null,
  ].filter(Boolean) as string[];

  const boxH = Math.max(
    86,
    36 + Math.max(clientDetailsLines.length, supplierBankLines.length) * 12
  );

  doc.roundedRect(leftX, curY, colW, boxH, 5).fill("#f8fafc");
  doc
    .roundedRect(leftX, curY, colW, boxH, 5)
    .lineWidth(0.5)
    .strokeColor(BORDER)
    .stroke();

  doc.roundedRect(rightColX, curY, colW, boxH, 5).fill("#f8fafc");
  doc
    .roundedRect(rightColX, curY, colW, boxH, 5)
    .lineWidth(0.5)
    .strokeColor(BORDER)
    .stroke();

  doc
    .font(fonts.bold)
    .fontSize(7.8)
    .fillColor(TEXT_MUTED)
    .text("FURNIZOR / CREDITOR COMERCIAL", leftX + 10, curY + 8, {
      width: colW - 20,
    })
    .text("CLIENT / PARTENER DEBITOR", rightColX + 10, curY + 8, {
      width: colW - 20,
    });

  doc
    .font(fonts.bold)
    .fontSize(9.5)
    .fillColor(TEXT_DARK)
    .text(companyName, leftX + 10, curY + 20, {
      width: colW - 20,
      ellipsis: true,
    })
    .text(clientRow.clientName, rightColX + 10, curY + 20, {
      width: colW - 20,
      ellipsis: true,
    });

  let sy = curY + 35;
  for (const l of supplierBankLines) {
    doc
      .font(fonts.reg)
      .fontSize(8)
      .fillColor(TEXT_DARK)
      .text(l, leftX + 10, sy, { width: colW - 20, ellipsis: true });
    sy += 11.5;
  }

  let cy = curY + 35;
  for (const l of clientDetailsLines) {
    const isContractLine = l.startsWith("Contract comercial activ:");
    doc
      .font(isContractLine ? fonts.bold : fonts.reg)
      .fontSize(8)
      .fillColor(isContractLine ? ACCENT : TEXT_DARK)
      .text(l, rightColX + 10, cy, { width: colW - 20, ellipsis: true });
    cy += 11.5;
  }

  curY += boxH + 14;

  // 3. Formal Intro Paragraph for Payment Summons OR Balance Confirmation
  const contractMention = clientRow.activeContractNumber
    ? `în temeiul raporturilor comerciale desfășurate conform Contractului nr. ${clientRow.activeContractNumber}${clientRow.activeContractDate ? ` din data de ${formatDateRoDisplay(clientRow.activeContractDate)}` : ""} și al facturilor fiscale emise`
    : "în temeiul raporturilor comerciale B2B desfășurate între societățile noastre și al facturilor fiscale emise și acceptate";

  const introParagraph =
    mode === "payment_summons"
      ? `Către conducerea societății ${clientRow.clientName}: Subscrisa ${companyName}, ${contractMention}, vă notificăm pe această cale cu privire la figurarea în evidențele noastre contabile la data de ${todayFormatted} a următoarelor debite comerciale restante:`
      : `Stimate partener ${clientRow.clientName}, în vederea reconcilierii periodice a evidențelor comerciale și contabile (${contractMention}), vă prezentăm mai jos situația detaliată a facturilor aflate în sold la data de ${todayFormatted}:`;

  doc
    .font(fonts.reg)
    .fontSize(8.8)
    .fillColor(TEXT_DARK)
    .text(introParagraph, leftX, curY, {
      width: pageW,
      lineGap: 2,
      align: "justify",
    });
  curY = doc.y + 10;

  // 4. Open Invoices Table
  // Columns: Nr. Factură (95) | Emitere (62) | Scadență (62) | Zile întârziere (66) | Total (76) | Achitat (72) | Rest de plată (82.28)
  const cols = [
    { label: "Nr. Factură", width: 95, align: "left" as const },
    { label: "Dată emitere", width: 62, align: "center" as const },
    { label: "Scadență", width: 62, align: "center" as const },
    { label: "Întârziere", width: 64, align: "center" as const },
    { label: "Total factură", width: 76, align: "right" as const },
    { label: "Achitat", width: 72, align: "right" as const },
    { label: "Rest de plată", width: pageW - 431, align: "right" as const },
  ];

  const drawTableHeader = (yPos: number): number => {
    const h = 22;
    doc.rect(leftX, yPos, pageW, h).fill(ACCENT);
    let x = leftX;
    for (const c of cols) {
      doc
        .font(fonts.bold)
        .fontSize(7.8)
        .fillColor("#ffffff")
        .text(c.label, x + 5, yPos + 6.5, {
          width: c.width - 10,
          align: c.align,
          lineBreak: false,
        });
      x += c.width;
    }
    return yPos + h;
  };

  curY = drawTableHeader(curY);

  for (let idx = 0; idx < clientRow.openInvoices.length; idx++) {
    const inv = clientRow.openInvoices[idx];
    const rowH = 20;
    if (curY + rowH > pageBottom) {
      doc.addPage();
      curY = drawTableHeader(40);
    }

    if (idx % 2 === 1) {
      doc.rect(leftX, curY, pageW, rowH).fill("#f8fafc");
    }
    doc
      .rect(leftX, curY, pageW, rowH)
      .lineWidth(0.4)
      .strokeColor("#e2e8f0")
      .stroke();

    const overdueText =
      inv.daysOverdue > 0
        ? `+${inv.daysOverdue} ${inv.daysOverdue === 1 ? "zi" : "zile"}`
        : inv.daysOverdue === 0
          ? "Scadent azi"
          : `în ${Math.abs(inv.daysOverdue)} z`;

    const rowValues = [
      inv.number,
      formatDateRoDisplay(inv.issueDate),
      formatDateRoDisplay(inv.dueDate),
      overdueText,
      formatMoneyRo(inv.total, inv.currency),
      formatMoneyRo(inv.paidAmount, inv.currency),
      formatMoneyRo(inv.remainingAmount, inv.currency),
    ];

    let x = leftX;
    for (let cIdx = 0; cIdx < cols.length; cIdx++) {
      const col = cols[cIdx];
      const isBold = cIdx === 0 || cIdx === 6;
      const cellColor =
        cIdx === 3 && inv.daysOverdue > 0
          ? "#b91c1c"
          : cIdx === 6
            ? TEXT_DARK
            : "#1e293b";

      doc
        .font(isBold ? fonts.bold : fonts.reg)
        .fontSize(8)
        .fillColor(cellColor)
        .text(rowValues[cIdx], x + 5, curY + 5.5, {
          width: col.width - 10,
          align: col.align,
          lineBreak: false,
          ellipsis: true,
        });
      x += col.width;
    }

    curY += rowH;
  }

  curY += 12;

  // 5. Totals & Instant EPC / RoPay QR Payment Box
  const paymentSectionH = 108;
  if (curY + paymentSectionH > pageBottom) {
    doc.addPage();
    curY = 42;
  }

  doc.roundedRect(leftX, curY, pageW, paymentSectionH, 6).fill("#f8fafc");
  doc
    .roundedRect(leftX, curY, pageW, paymentSectionH, 6)
    .lineWidth(0.7)
    .strokeColor(BORDER)
    .stroke();

  const qrAreaW = qrPngBuffer ? 104 : 0;
  const infoW = pageW - qrAreaW - 24;

  doc
    .font(fonts.bold)
    .fontSize(9)
    .fillColor(ACCENT)
    .text("SOLD TOTAL DE PLATĂ & INSTRUCȚIUNI BANCARE", leftX + 12, curY + 10, {
      width: infoW,
    });

  let ty = curY + 25;
  for (const item of clientRow.openByCurrency) {
    doc
      .font(fonts.bold)
      .fontSize(10.5)
      .fillColor(TEXT_DARK)
      .text(
        `Sold deschis (${item.currency}): ${formatMoneyRo(item.amount, item.currency)}`,
        leftX + 12,
        ty,
        { width: infoW }
      );
    ty += 14;
  }

  if (
    clientRow.openByCurrency.length > 1 ||
    clientRow.openByCurrency[0]?.currency !== "RON"
  ) {
    doc
      .font(fonts.reg)
      .fontSize(8.2)
      .fillColor(TEXT_MUTED)
      .text(
        `Echivalent total contabil (curs BNR): ${formatMoneyRo(clientRow.totalOpenRon, "RON")} (${clientRow.invoiceCount} ${clientRow.invoiceCount === 1 ? "factură" : "facturi"})`,
        leftX + 12,
        ty,
        { width: infoW }
      );
    ty += 12;
  }

  const bankInstruction = paymentIban
    ? `Cont IBAN beneficiar (${companyName}): ${paymentIban}${paymentBank ? ` — ${paymentBank}` : ""}`
    : `Beneficiar: ${companyName} — vă rugăm să menționați numărul facturii pe ordinul de plată.`;

  doc
    .font(fonts.bold)
    .fontSize(8.2)
    .fillColor(TEXT_DARK)
    .text(bankInstruction, leftX + 12, Math.max(ty + 2, curY + 72), {
      width: infoW,
    });
  doc
    .font(fonts.reg)
    .fontSize(7.6)
    .fillColor(TEXT_MUTED)
    .text(
      "Menționați pe ordinul de plată numerele facturilor achitate pentru reconciliere bancară automată.",
      leftX + 12,
      curY + 87,
      { width: infoW }
    );

  if (qrPngBuffer) {
    const qrX = leftX + pageW - 96;
    doc.roundedRect(qrX - 4, curY + 8, 90, 92, 4).fill("#ffffff");
    doc
      .roundedRect(qrX - 4, curY + 8, 90, 92, 4)
      .lineWidth(0.4)
      .strokeColor(BORDER)
      .stroke();
    doc.image(qrPngBuffer, qrX + 2, curY + 12, { width: 78, height: 78 });
    doc
      .font(fonts.bold)
      .fontSize(6.5)
      .fillColor(TEXT_MUTED)
      .text("Plată QR EPC / RoPay", qrX - 4, curY + 90, {
        width: 90,
        align: "center",
        lineBreak: false,
      });
  }

  curY += paymentSectionH + 14;

  // 6. Commercial Legal / Confirmation Clause + Signature Boxes
  const closingParagraph =
    mode === "payment_summons"
      ? `Termen comercial de plată: Vă rugăm să dispuneți achitarea integrală a sumei restante în termen de maximum 5 (cinci) zile lucrătoare de la primirea prezentei notificări comerciale, în contul bancar indicat mai sus, și să ne transmiteți dovada plății la adresa ${companyEmail || "de contact a societății"}. Achitarea debitului în termenul menționat previne calcularea penalităților contractuale de întârziere sau suspendarea livrărilor/serviciilor curente. În situația în care plata a fost deja efectuată, vă mulțumim și vă rugăm să ne transmiteți ordinul de plată pentru operare.`
      : `Confirmare comercială de sold: Vă rugăm să verificați concordanța sumelor de mai sus cu evidența dumneavoastră contabilă și să ne returnați prezentul extras confirmat în termen de 5 zile lucrătoare (sau să ne comunicați în scris eventualele obiecțiuni ori ordine de plată recente în curs de decontare).`;

  const closingH = doc
    .font(fonts.reg)
    .fontSize(8.5)
    .heightOfString(closingParagraph, { width: pageW, lineGap: 2 });

  const sigH = 84;
  if (curY + closingH + sigH + 20 > pageBottom) {
    doc.addPage();
    curY = 42;
  }

  doc
    .font(fonts.reg)
    .fontSize(8.5)
    .fillColor(TEXT_DARK)
    .text(closingParagraph, leftX, curY, {
      width: pageW,
      lineGap: 2,
      align: "justify",
    });
  curY = doc.y + 14;

  if (mode === "balance_statement") {
    // Dual signature boxes for Balance Statement
    doc.roundedRect(leftX, curY, colW, sigH, 5).fill("#f8fafc");
    doc
      .roundedRect(leftX, curY, colW, sigH, 5)
      .lineWidth(0.5)
      .strokeColor(BORDER)
      .stroke();

    doc.roundedRect(rightColX, curY, colW, sigH, 5).fill("#f8fafc");
    doc
      .roundedRect(rightColX, curY, colW, sigH, 5)
      .lineWidth(0.5)
      .strokeColor(BORDER)
      .stroke();

    doc
      .font(fonts.bold)
      .fontSize(8)
      .fillColor(ACCENT)
      .text("EMITENT / CREDITOR", leftX + 12, curY + 10, { width: colW - 24 })
      .text("CONFIRMARE CLIENT / DEBITOR", rightColX + 12, curY + 10, {
        width: colW - 24,
      });

    doc
      .font(fonts.bold)
      .fontSize(8.5)
      .fillColor(TEXT_DARK)
      .text(companyName, leftX + 12, curY + 23, {
        width: colW - 24,
        ellipsis: true,
      })
      .text(clientRow.clientName, rightColX + 12, curY + 23, {
        width: colW - 24,
        ellipsis: true,
      });

    doc
      .moveTo(leftX + 12, curY + 62)
      .lineTo(leftX + colW - 24, curY + 62)
      .lineWidth(0.4)
      .strokeColor("#94a3b8")
      .stroke();
    doc
      .moveTo(rightColX + 12, curY + 62)
      .lineTo(rightColX + colW - 24, curY + 62)
      .lineWidth(0.4)
      .strokeColor("#94a3b8")
      .stroke();

    doc
      .font(fonts.reg)
      .fontSize(7.2)
      .fillColor(TEXT_MUTED)
      .text("Reprezentant autorizat • Semnătură", leftX + 12, curY + 66, {
        width: colW - 24,
      })
      .text(
        "Confirmăm soldul • Semnătură / Data",
        rightColX + 12,
        curY + 66,
        { width: colW - 24 }
      );
  } else {
    // Company signature block for Commercial Payment Summons
    doc.roundedRect(leftX, curY, colW, sigH, 5).fill("#f8fafc");
    doc
      .roundedRect(leftX, curY, colW, sigH, 5)
      .lineWidth(0.5)
      .strokeColor(BORDER)
      .stroke();

    doc
      .font(fonts.bold)
      .fontSize(8)
      .fillColor(ACCENT)
      .text("EMITENT CREDITOR", leftX + 12, curY + 10, { width: colW - 24 });
    doc
      .font(fonts.bold)
      .fontSize(8.8)
      .fillColor(TEXT_DARK)
      .text(companyName, leftX + 12, curY + 23, {
        width: colW - 24,
        ellipsis: true,
      });
    doc
      .moveTo(leftX + 12, curY + 62)
      .lineTo(leftX + colW - 24, curY + 62)
      .lineWidth(0.4)
      .strokeColor("#94a3b8")
      .stroke();
    doc
      .font(fonts.reg)
      .fontSize(7.2)
      .fillColor(TEXT_MUTED)
      .text(
        `Reprezentant legal / Departament Financiar • ${todayFormatted}`,
        leftX + 12,
        curY + 66,
        { width: colW - 24 }
      );
  }

  // 7. Page Footers (zero bottom margin temporarily so PDFKit never spawns an extra blank page)
  const range = doc.bufferedPageRange();
  for (let p = 0; p < range.count; p++) {
    doc.switchToPage(range.start + p);
    const prevBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc
      .font(fonts.reg)
      .fontSize(7.2)
      .fillColor("#94a3b8")
      .text(
        `Document comercial B2B emis de ${companyName}  •  ${clientRow.clientName}  •  Pagina ${p + 1} / ${range.count}`,
        leftX,
        doc.page.height - 26,
        { width: pageW, align: "center", lineBreak: false }
      );
    doc.page.margins.bottom = prevBottom;
  }

  doc.end();
  const buffer = await bufferPromise;

  const safeClientSlug = clientRow.clientName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40);
  const prefix =
    mode === "payment_summons" ? "Somatie_Comerciala" : "Confirmare_Sold";
  const filename = `${prefix}_${safeClientSlug || "Client"}_${receivables.todayIso}.pdf`;

  return { buffer, filename, clientRow };
}

export async function sendReceivableEmailNotice(
  db: any,
  tenantId: number,
  input: {
    clientKey: string;
    toEmail?: string | null;
    docType?: "reminder" | "balance_statement" | "payment_summons";
    customNotes?: string | null;
  }
): Promise<{
  sent: boolean;
  logged: boolean;
  recipientEmail: string;
  docType: string;
  providerError?: string;
}> {
  const pdfMode: ReceivablePdfMode =
    input.docType === "payment_summons"
      ? "payment_summons"
      : "balance_statement";

  const { buffer, filename, clientRow } =
    await generateClientReceivablePdfBuffer(
      db,
      tenantId,
      input.clientKey,
      pdfMode
    );

  const recipientEmail = String(
    input.toEmail || clientRow.clientEmail || ""
  ).trim();
  if (!recipientEmail || !recipientEmail.includes("@")) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Completează o adresă de email validă pentru acest client înainte de expediere.",
    });
  }

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const settings = parseSettingsJson(tenant?.settings);
  const companyName = String(tenant?.name || "Companie");
  const primaryCur = clientRow.openByCurrency[0] || {
    currency: "RON",
    amount: clientRow.totalOpenRon,
  };
  const { iban, bank } = await resolveTenantDefaultIban(
    db,
    tenantId,
    primaryCur.currency
  );

  const customMessage = input.customNotes?.trim()
    ? `${clientRow.emailBody}\n\nNotă suplimentară: ${input.customNotes.trim()}`
    : clientRow.emailBody;

  let sentOk = false;
  let sendErr: string | undefined;
  let messageId: string | undefined;

  // Try Resend if configured
  const resendKey = String(process.env.RESEND_API_KEY || "").trim();
  if (resendKey) {
    try {
      const { Resend } = await import("resend");
      const resend = new Resend(resendKey);
      const fromAddr =
        String(process.env.EMAIL_FROM || "").trim() ||
        `${companyName} <onboarding@resend.dev>`;
      const htmlBody = `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 620px; margin: 0 auto; padding: 24px; background: #ffffff; border: 1px solid #e5e5ea; border-radius: 14px; color: #1d1d1f;">
          <h2 style="margin: 0 0 14px 0; font-size: 18px; color: #1d1d1f;">${escapeHtml(clientRow.emailSubject)}</h2>
          <div style="font-size: 14px; line-height: 1.55; white-space: pre-line; color: #3a3a3c;">${escapeHtml(customMessage)}</div>
        </div>
      `;
      const res = await resend.emails.send({
        from: fromAddr,
        to: [recipientEmail],
        replyTo: tenant?.email || undefined,
        subject: clientRow.emailSubject,
        html: htmlBody,
        attachments: [{ filename, content: buffer }],
      });
      if ((res as any)?.error) {
        sendErr = String((res as any).error?.message || "Eroare Resend");
      } else {
        sentOk = true;
        messageId = (res as any)?.data?.id;
      }
    } catch (err: any) {
      sendErr = err?.message || "Eroare Resend";
    }
  }

  // Fallback to Brevo / sendInvoiceEmail if Resend didn't send
  if (!sentOk) {
    const firstInv = clientRow.openInvoices[0];
    const brevoRes = await sendInvoiceEmail({
      invoiceStatus: "sent",
      apiKey: settings.brevoApiKey || undefined,
      toEmail: recipientEmail,
      toName: clientRow.clientName,
      invoiceNumber:
        clientRow.openInvoices.length === 1
          ? firstInv.number
          : `${clientRow.openInvoices.length} facturi (${firstInv?.number || ""})`,
      invoiceDate: firstInv?.issueDate || todayIsoBucharest(),
      dueDate: firstInv?.dueDate || todayIsoBucharest(),
      total: primaryCur.amount,
      currency: primaryCur.currency,
      pdfBuffer: buffer,
      filename,
      companyName,
      companyEmail: tenant?.email || undefined,
      companyIBAN: iban || undefined,
      companyBank: bank || undefined,
      tenantLogoBase64: settings.logoBase64 || undefined,
      customMessage,
      badgeText:
        pdfMode === "payment_summons"
          ? "NOTIFICARE PLATĂ"
          : "CONFIRMARE SOLD",
    });
    sentOk = brevoRes.success;
    messageId = brevoRes.messageId || messageId;
    sendErr = brevoRes.success ? undefined : brevoRes.error || sendErr;
  }

  try {
    await db.insert(emailLogs).values({
      tenantId,
      invoiceId: clientRow.openInvoices[0]?.id ?? null,
      invoiceNumber: clientRow.openInvoices[0]?.number ?? null,
      recipientEmail,
      recipientName: clientRow.clientName,
      subject: clientRow.emailSubject.slice(0, 255),
      status: sentOk ? "trimis" : "eroare",
      messageId: messageId || null,
      error: sendErr || null,
      htmlContent: customMessage,
      sentAt: new Date(),
    });
  } catch {}

  await recordReceivableCollectionAction(db, tenantId, {
    clientKey: clientRow.clientKey,
    clientId: clientRow.clientId,
    clientName: clientRow.clientName,
    clientCui: clientRow.clientCui,
    stage: clientRow.escalationStage,
    channel: "email",
    docType: input.docType || pdfMode,
    invoiceCount: clientRow.invoiceCount,
    totalOpenRon: clientRow.totalOpenRon,
    recipient: recipientEmail,
    notes: sentOk
      ? input.customNotes || `Expediat email cu PDF (${filename})`
      : `${input.customNotes ? `${input.customNotes} — ` : ""}[Jurnalizat; expediere SMTP indisponibilă: ${sendErr || "neconfigurat"}]`,
  });

  return {
    sent: sentOk,
    logged: true,
    recipientEmail,
    docType: input.docType || pdfMode,
    providerError: sentOk ? undefined : sendErr,
  };
}

// ─── 3. Module 4 — Live Managerial P&L, Client Payment Speed & Supplier Hikes ─

async function detectSupplierPriceHikesForTenant(
  db: any,
  tenantId: number,
  incomingArchiveRows?: Array<{
    id: number;
    invoiceNumber: string | null;
    supplierName: string | null;
    supplierCUI: string | null;
    issueDate: string | null;
    total: string | number | null;
    currency: string | null;
  }>,
  bnrConverter?: (
    amount: number,
    currencyRaw?: string | null,
    dateRaw?: string | null
  ) => Promise<{ ron: number; rate: number }>
): Promise<SupplierPriceHikeRow[]> {
  const convertToRon = bnrConverter || buildMemoizedBnrConverter();
  const rows =
    incomingArchiveRows ||
    (await db
      .select({
        id: invoiceArchive.id,
        invoiceNumber: invoiceArchive.invoiceNumber,
        supplierName: invoiceArchive.supplierName,
        supplierCUI: invoiceArchive.supplierCUI,
        issueDate: invoiceArchive.issueDate,
        total: invoiceArchive.total,
        currency: invoiceArchive.currency,
      })
      .from(invoiceArchive)
      .where(
        and(
          eq(invoiceArchive.tenantId, tenantId),
          eq(invoiceArchive.direction, "in")
        )
      ));

  interface SupplierMonthBucket {
    monthKey: string;
    totalAmount: number;
    count: number;
    latestIssueDate: string;
    latestInvoiceId: number;
    latestInvoiceNumber: string;
  }

  interface SupplierCurrencySeries {
    supplierKey: string;
    supplierName: string;
    supplierCui: string | null;
    currency: string;
    monthsMap: Map<string, SupplierMonthBucket>;
  }

  const seriesMap = new Map<string, SupplierCurrencySeries>();

  for (const r of rows) {
    const total = round2(parseFloat(String(r.total || "0")) || 0);
    if (total <= 0) continue;
    const rawDate = String(r.issueDate || "").trim();
    if (!rawDate) continue;
    const isoDate = normalizeIsoDate(rawDate, "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) continue;

    const monthKey = isoDate.slice(0, 7);
    const currency = normalizeCurrencyCode(r.currency);
    const supplierName = String(r.supplierName || "Furnizor").trim();
    const supplierCui = r.supplierCUI ? String(r.supplierCUI).trim() : null;
    const norm = normalizePartnerEntityKey({
      cui: supplierCui,
      name: supplierName,
    });
    if (!norm.normalizedCui && !norm.normalizedName) continue;

    const groupKey = `${norm.key}::${currency}`;
    let series = seriesMap.get(groupKey);
    if (!series) {
      series = {
        supplierKey: norm.key,
        supplierName,
        supplierCui,
        currency,
        monthsMap: new Map(),
      };
      seriesMap.set(groupKey, series);
    } else {
      if (!series.supplierCui && supplierCui) series.supplierCui = supplierCui;
      if (
        supplierName.length > series.supplierName.length &&
        series.supplierName === "Furnizor"
      ) {
        series.supplierName = supplierName;
      }
    }

    let bucket = series.monthsMap.get(monthKey);
    const invNum = String(r.invoiceNumber || `FURN-${r.id}`).trim();
    if (!bucket) {
      bucket = {
        monthKey,
        totalAmount: total,
        count: 1,
        latestIssueDate: isoDate,
        latestInvoiceId: Number(r.id),
        latestInvoiceNumber: invNum,
      };
      series.monthsMap.set(monthKey, bucket);
    } else {
      bucket.totalAmount = round2(bucket.totalAmount + total);
      bucket.count += 1;
      if (
        isoDate > bucket.latestIssueDate ||
        (isoDate === bucket.latestIssueDate && Number(r.id) > bucket.latestInvoiceId)
      ) {
        bucket.latestIssueDate = isoDate;
        bucket.latestInvoiceId = Number(r.id);
        bucket.latestInvoiceNumber = invNum;
      }
    }
  }

  const hikes: SupplierPriceHikeRow[] = [];

  for (const series of Array.from(seriesMap.values())) {
    if (series.monthsMap.size < 2) continue;
    const orderedMonths = Array.from(series.monthsMap.values()).sort((a, b) =>
      a.monthKey.localeCompare(b.monthKey)
    );
    const latest = orderedMonths[orderedMonths.length - 1];
    const prev = orderedMonths[orderedMonths.length - 2];
    const priorUpTo3 = orderedMonths.slice(
      Math.max(0, orderedMonths.length - 4),
      orderedMonths.length - 1
    );
    const prior3Avg = round2(
      priorUpTo3.reduce((sum, m) => sum + m.totalAmount, 0) /
        Math.max(1, priorUpTo3.length)
    );

    // Compare latest month total & average invoice amount against previous billed month and prior 3-month average
    let baselineAmount = prev.totalAmount;
    let deltaAmount = round2(latest.totalAmount - prev.totalAmount);
    let deltaPct =
      prev.totalAmount > 0.01
        ? round2((deltaAmount / prev.totalAmount) * 100)
        : 0;

    // If previous month had a spike/anomaly, also check against prior 3-month average
    if ((deltaPct < 8 || deltaAmount < 15) && prior3Avg > 0.01) {
      const altDelta = round2(latest.totalAmount - prior3Avg);
      const altPct = round2((altDelta / prior3Avg) * 100);
      if (altPct >= 8 && altDelta >= 15) {
        baselineAmount = prior3Avg;
        deltaAmount = altDelta;
        deltaPct = altPct;
      }
    }

    // Also check average per-invoice hike if latest month had fewer invoices than previous month
    if (deltaPct < 8 || deltaAmount < 15) {
      const prevAvgInv = round2(prev.totalAmount / Math.max(1, prev.count));
      const latestAvgInv = round2(latest.totalAmount / Math.max(1, latest.count));
      const avgDelta = round2(latestAvgInv - prevAvgInv);
      const avgPct =
        prevAvgInv > 0.01 ? round2((avgDelta / prevAvgInv) * 100) : 0;
      if (avgPct >= 8 && avgDelta >= 15) {
        baselineAmount = prevAvgInv;
        deltaAmount = avgDelta;
        deltaPct = avgPct;
      }
    }

    if (deltaPct >= 8 && deltaAmount >= 15) {
      const { ron: deltaRon } = await convertToRon(
        deltaAmount,
        series.currency,
        latest.latestIssueDate
      );
      hikes.push({
        supplierKey: series.supplierKey,
        supplierName: series.supplierName,
        supplierCui: series.supplierCui,
        currency: series.currency,
        previousMonth: prev.monthKey,
        previousAmount: round2(baselineAmount),
        prior3MonthAvgAmount: prior3Avg,
        latestMonth: latest.monthKey,
        latestAmount: round2(
          baselineAmount === prev.totalAmount || baselineAmount === prior3Avg
            ? latest.totalAmount
            : latest.totalAmount / Math.max(1, latest.count)
        ),
        deltaAmount,
        deltaPct,
        deltaRon,
        latestInvoiceId: latest.latestInvoiceId,
        latestInvoiceNumber: latest.latestInvoiceNumber,
      });
    }
  }

  hikes.sort((a, b) => b.deltaRon - a.deltaRon || b.deltaPct - a.deltaPct);
  return hikes;
}

export async function syncSupplierPriceHikeSmartAlerts(
  db: any,
  tenantId: number
): Promise<{ syncedCount: number }> {
  await ensureReceivablesAndPnlTables(db);
  const hikes = await detectSupplierPriceHikesForTenant(db, tenantId);
  const significantHikes = hikes.filter((h) => h.deltaPct >= 15).slice(0, 20);

  let syncedCount = 0;
  for (const h of significantHikes) {
    const alertKey = `supplier_hike:${h.supplierKey}:${h.latestMonth}`.slice(
      0,
      160
    );
    const title = `Scumpire furnizor: ${h.supplierName} (+${h.deltaPct.toFixed(1)}%)`.slice(
      0,
      255
    );
    const summary = `Facturare în ${h.latestMonth}: ${formatMoneyRo(h.latestAmount, h.currency)} față de ${formatMoneyRo(h.previousAmount, h.currency)} anterior (+${formatMoneyRo(h.deltaAmount, h.currency)}, factura ${h.latestInvoiceNumber}).`.slice(
      0,
      500
    );
    const targetHref = "/pnl-si-creante?tab=hikes";

    await db.execute(sql`
      INSERT INTO tenantSmartAlerts (
        tenantId, alertKey, category, severity, title, summary, targetHref, isRead
      ) VALUES (
        ${tenantId},
        ${alertKey},
        'supplier_hike',
        'warning',
        ${title},
        ${summary},
        ${targetHref},
        0
      )
      ON DUPLICATE KEY UPDATE
        severity = 'warning',
        title = VALUES(title),
        summary = VALUES(summary),
        targetHref = VALUES(targetHref)
    `);
    syncedCount += 1;
  }

  return { syncedCount };
}

export async function getLiveManagerialPnl(
  db: any,
  tenantId: number,
  options?: { year?: number }
): Promise<LiveManagerialPnlResult> {
  await ensureReceivablesAndPnlTables(db);
  const todayIso = todayIsoBucharest();
  const currentYear = parseInt(todayIso.slice(0, 4), 10) || new Date().getFullYear();
  const convertToRon = buildMemoizedBnrConverter();

  const [
    emittedList,
    reInvoicesList,
    incomingArchiveList,
    tariffsRes,
    receiptsRes,
    bankFeesRes,
    clientRows,
  ] = await Promise.all([
    db
      .select()
      .from(emittedInvoices)
      .where(
        and(
          eq(emittedInvoices.tenantId, tenantId),
          ne(emittedInvoices.status, "draft"),
          ne(emittedInvoices.status, "cancelled")
        )
      ),
    db
      .select()
      .from(reInvoices)
      .where(
        and(
          eq(reInvoices.tenantId, tenantId),
          ne(reInvoices.status, "draft"),
          ne(reInvoices.status, "cancelled")
        )
      ),
    db
      .select({
        id: invoiceArchive.id,
        invoiceNumber: invoiceArchive.invoiceNumber,
        supplierName: invoiceArchive.supplierName,
        supplierCUI: invoiceArchive.supplierCUI,
        issueDate: invoiceArchive.issueDate,
        total: invoiceArchive.total,
        totalVAT: invoiceArchive.totalVAT,
        currency: invoiceArchive.currency,
      })
      .from(invoiceArchive)
      .where(
        and(
          eq(invoiceArchive.tenantId, tenantId),
          eq(invoiceArchive.direction, "in")
        )
      ),
    db.execute(sql`
      SELECT *
      FROM clientSubscriptionTariffs
      WHERE tenantId = ${tenantId}
        AND isActive = 1
    `),
    db.execute(sql`
      SELECT id, receiptDate, receiptMonth, total, vatAmount, currency
      FROM fiscalReceipts
      WHERE tenantId = ${tenantId}
    `),
    db.execute(sql`
      SELECT id, txDate, currency, amount, debit
      FROM bankStatementTransactions
      WHERE tenantId = ${tenantId}
        AND operationType = 'comision'
    `),
    db.select().from(clients).where(eq(clients.tenantId, tenantId)),
  ]);

  const rawTariffs = unwrapSqlRows<any>(tariffsRes).map(mapRawTariffRow);
  const rawReceipts = unwrapSqlRows<any>(receiptsRes);
  const rawBankFees = unwrapSqlRows<any>(bankFeesRes);

  // Collect all years with real financial data
  const dataYearsSet = new Set<number>();
  const recordYearFromIso = (raw?: string | null) => {
    if (!raw) return;
    const iso = normalizeIsoDate(raw, "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
      const y = parseInt(iso.slice(0, 4), 10);
      if (y >= 2018 && y <= currentYear + 2) {
        dataYearsSet.add(y);
      }
    }
  };

  for (const inv of emittedList) recordYearFromIso(inv.issueDate);
  for (const ri of reInvoicesList) recordYearFromIso(ri.issueDate);
  for (const arch of incomingArchiveList) recordYearFromIso(arch.issueDate);
  for (const rec of rawReceipts) recordYearFromIso(rec.receiptDate);
  for (const fee of rawBankFees) recordYearFromIso(fee.txDate);

  const latestDataYear =
    dataYearsSet.size > 0
      ? Math.max(...Array.from(dataYearsSet))
      : currentYear;
  dataYearsSet.add(currentYear);

  const availableYears = Array.from(dataYearsSet).sort((a, b) => b - a);
  const selectedYear =
    options?.year &&
    Number.isFinite(options.year) &&
    options.year >= 2018 &&
    options.year <= currentYear + 2
      ? Math.floor(options.year)
      : latestDataYear;

  if (!availableYears.includes(selectedYear)) {
    availableYears.push(selectedYear);
    availableYears.sort((a, b) => b - a);
  }

  // Initialize 12 monthly buckets for selectedYear
  const months: MonthlyManagerialPnlRow[] = Array.from(
    { length: 12 },
    (_, i) => {
      const mIdx = i + 1;
      const mStr = String(mIdx).padStart(2, "0");
      return {
        monthIndex: mIdx,
        monthKey: `${selectedYear}-${mStr}`,
        monthLabel: `${RO_MONTH_NAMES[i]} ${selectedYear}`,
        monthShort: RO_MONTH_SHORT[i],
        revenueNetRon: 0,
        revenueVatRon: 0,
        revenueGrossRon: 0,
        revenueDocsCount: 0,
        supplierNetRon: 0,
        supplierVatRon: 0,
        supplierGrossRon: 0,
        supplierDocsCount: 0,
        receiptsNetRon: 0,
        receiptsVatRon: 0,
        receiptsGrossRon: 0,
        receiptsCount: 0,
        bankFeesRon: 0,
        bankFeesCount: 0,
        totalExpensesNetRon: 0,
        totalExpensesGrossRon: 0,
        operatingProfitNetRon: 0,
        profitMarginPct: 0,
      };
    }
  );

  const getMonthBucket = (rawDate?: string | null): MonthlyManagerialPnlRow | null => {
    if (!rawDate) return null;
    const iso = normalizeIsoDate(rawDate, "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
    const y = parseInt(iso.slice(0, 4), 10);
    if (y !== selectedYear) return null;
    const m = parseInt(iso.slice(5, 7), 10);
    if (m < 1 || m > 12) return null;
    return months[m - 1];
  };

  // 1. Revenue: emittedInvoices + reInvoices
  for (const inv of emittedList) {
    const bucket = getMonthBucket(inv.issueDate);
    if (!bucket) continue;
    const gross = parseFloat(String(inv.total || "0")) || 0;
    const vat = parseFloat(String(inv.totalVAT || "0")) || 0;
    const rawSub = parseFloat(String(inv.subtotal || "0"));
    const net =
      Number.isFinite(rawSub) && Math.abs(rawSub) > 0.001
        ? rawSub
        : round2(gross - vat);

    const [{ ron: netRon }, { ron: vatRon }, { ron: grossRon }] =
      await Promise.all([
        convertToRon(net, inv.currency, inv.issueDate),
        convertToRon(vat, inv.currency, inv.issueDate),
        convertToRon(gross, inv.currency, inv.issueDate),
      ]);

    bucket.revenueNetRon = round2(bucket.revenueNetRon + netRon);
    bucket.revenueVatRon = round2(bucket.revenueVatRon + vatRon);
    bucket.revenueGrossRon = round2(bucket.revenueGrossRon + grossRon);
    bucket.revenueDocsCount += 1;
  }

  for (const ri of reInvoicesList) {
    const bucket = getMonthBucket(ri.issueDate);
    if (!bucket) continue;
    const gross = parseFloat(String(ri.total || "0")) || 0;
    const vat = parseFloat(String(ri.totalVAT || "0")) || 0;
    const rawSub = parseFloat(String(ri.subtotal || "0"));
    const net =
      Number.isFinite(rawSub) && Math.abs(rawSub) > 0.001
        ? rawSub
        : round2(gross - vat);

    const [{ ron: netRon }, { ron: vatRon }, { ron: grossRon }] =
      await Promise.all([
        convertToRon(net, ri.currency, ri.issueDate),
        convertToRon(vat, ri.currency, ri.issueDate),
        convertToRon(gross, ri.currency, ri.issueDate),
      ]);

    bucket.revenueNetRon = round2(bucket.revenueNetRon + netRon);
    bucket.revenueVatRon = round2(bucket.revenueVatRon + vatRon);
    bucket.revenueGrossRon = round2(bucket.revenueGrossRon + grossRon);
    bucket.revenueDocsCount += 1;
  }

  // 2. Expenses A: Supplier invoices from invoiceArchive (direction = 'in')
  for (const arch of incomingArchiveList) {
    const bucket = getMonthBucket(arch.issueDate);
    if (!bucket) continue;
    const gross = parseFloat(String(arch.total || "0")) || 0;
    const vat = parseFloat(String(arch.totalVAT || "0")) || 0;
    const net = round2(gross - vat);

    const [{ ron: netRon }, { ron: vatRon }, { ron: grossRon }] =
      await Promise.all([
        convertToRon(net, arch.currency, arch.issueDate),
        convertToRon(vat, arch.currency, arch.issueDate),
        convertToRon(gross, arch.currency, arch.issueDate),
      ]);

    bucket.supplierNetRon = round2(bucket.supplierNetRon + netRon);
    bucket.supplierVatRon = round2(bucket.supplierVatRon + vatRon);
    bucket.supplierGrossRon = round2(bucket.supplierGrossRon + grossRon);
    bucket.supplierDocsCount += 1;
  }

  // 3. Expenses B: Fiscal receipts
  for (const rec of rawReceipts) {
    const dateOrMonth =
      rec.receiptDate ||
      (rec.receiptMonth ? `${rec.receiptMonth}-01` : null);
    const bucket = getMonthBucket(dateOrMonth);
    if (!bucket) continue;
    const gross = parseFloat(String(rec.total || "0")) || 0;
    const vat = parseFloat(String(rec.vatAmount || "0")) || 0;
    const net = round2(gross - vat);

    const [{ ron: netRon }, { ron: vatRon }, { ron: grossRon }] =
      await Promise.all([
        convertToRon(net, rec.currency, dateOrMonth),
        convertToRon(vat, rec.currency, dateOrMonth),
        convertToRon(gross, rec.currency, dateOrMonth),
      ]);

    bucket.receiptsNetRon = round2(bucket.receiptsNetRon + netRon);
    bucket.receiptsVatRon = round2(bucket.receiptsVatRon + vatRon);
    bucket.receiptsGrossRon = round2(bucket.receiptsGrossRon + grossRon);
    bucket.receiptsCount += 1;
  }

  // 4. Expenses C: Bank fees (operationType = 'comision')
  for (const fee of rawBankFees) {
    const bucket = getMonthBucket(fee.txDate);
    if (!bucket) continue;
    const rawAmt = Math.abs(
      parseFloat(String(fee.amount ?? fee.debit ?? "0")) || 0
    );
    if (rawAmt <= 0) continue;
    const { ron: feeRon } = await convertToRon(rawAmt, fee.currency, fee.txDate);
    bucket.bankFeesRon = round2(bucket.bankFeesRon + feeRon);
    bucket.bankFeesCount += 1;
  }

  // Finalize monthly profitability & annual totals
  const totals = {
    revenueNetRon: 0,
    revenueVatRon: 0,
    revenueGrossRon: 0,
    revenueDocsCount: 0,
    supplierNetRon: 0,
    supplierVatRon: 0,
    supplierGrossRon: 0,
    receiptsNetRon: 0,
    receiptsVatRon: 0,
    bankFeesRon: 0,
    totalExpensesNetRon: 0,
    operatingProfitNetRon: 0,
    profitMarginPct: 0,
  };

  for (const m of months) {
    m.totalExpensesNetRon = round2(
      m.supplierNetRon + m.receiptsNetRon + m.bankFeesRon
    );
    m.totalExpensesGrossRon = round2(
      m.supplierGrossRon + m.receiptsGrossRon + m.bankFeesRon
    );
    m.operatingProfitNetRon = round2(m.revenueNetRon - m.totalExpensesNetRon);
    m.profitMarginPct =
      m.revenueNetRon > 0.01
        ? round1((m.operatingProfitNetRon / m.revenueNetRon) * 100)
        : m.totalExpensesNetRon > 0.01
          ? -100
          : 0;

    totals.revenueNetRon = round2(totals.revenueNetRon + m.revenueNetRon);
    totals.revenueVatRon = round2(totals.revenueVatRon + m.revenueVatRon);
    totals.revenueGrossRon = round2(totals.revenueGrossRon + m.revenueGrossRon);
    totals.revenueDocsCount += m.revenueDocsCount;
    totals.supplierNetRon = round2(totals.supplierNetRon + m.supplierNetRon);
    totals.supplierVatRon = round2(totals.supplierVatRon + m.supplierVatRon);
    totals.supplierGrossRon = round2(
      totals.supplierGrossRon + m.supplierGrossRon
    );
    totals.receiptsNetRon = round2(totals.receiptsNetRon + m.receiptsNetRon);
    totals.receiptsVatRon = round2(totals.receiptsVatRon + m.receiptsVatRon);
    totals.bankFeesRon = round2(totals.bankFeesRon + m.bankFeesRon);
    totals.totalExpensesNetRon = round2(
      totals.totalExpensesNetRon + m.totalExpensesNetRon
    );
  }

  totals.operatingProfitNetRon = round2(
    totals.revenueNetRon - totals.totalExpensesNetRon
  );
  totals.profitMarginPct =
    totals.revenueNetRon > 0.01
      ? round1((totals.operatingProfitNetRon / totals.revenueNetRon) * 100)
      : totals.totalExpensesNetRon > 0.01
        ? -100
        : 0;

  // 5. MRR & ARR Live from active clientSubscriptionTariffs
  let mrrNetRon = 0;
  const mrrByCurrencyMap = new Map<string, number>();
  const subscribedClientKeys = new Set<string>();

  for (const t of rawTariffs) {
    if (!t.isActive) continue;
    const baseNet = (Number(t.quantity) || 0) * (Number(t.unitPrice) || 0);
    if (baseNet <= 0) continue;
    const factor = normalizeFrequencyMonthlyFactor(t.frequency);
    const monthlyOriginal = round2(baseNet * factor);
    const cur = normalizeCurrencyCode(t.tariffCurrency);

    mrrByCurrencyMap.set(
      cur,
      round2((mrrByCurrencyMap.get(cur) || 0) + monthlyOriginal)
    );
    const { ron } = await convertToRon(monthlyOriginal, cur, todayIso);
    mrrNetRon = round2(mrrNetRon + ron);

    const ck = normalizePartnerEntityKey({
      cui: t.clientCUI,
      name: t.clientName,
    });
    subscribedClientKeys.add(ck.key);
  }

  // 6. Client Payment Speed Ranking
  const settlementMap = await resolveEmittedInvoicesSettlementMap(
    db,
    tenantId,
    emittedList
  );

  const clientById = new Map<number, any>();
  for (const cl of clientRows) clientById.set(Number(cl.id), cl);

  interface MutableClientSpeed {
    clientKey: string;
    clientId: number | null;
    clientName: string;
    clientCui: string | null;
    paidDaysSum: number;
    paidCount: number;
    onTimePaidCount: number;
    openCount: number;
    overdueOpenCount: number;
    maxOpenAgeDays: number;
    totalBilledRon: number;
    openBalanceRon: number;
  }

  const speedGroups = new Map<string, MutableClientSpeed>();

  for (const inv of emittedList) {
    const total = round2(parseFloat(String(inv.total || "0")) || 0);
    if (total <= 0.05) continue;

    const linkedClient = inv.clientId
      ? clientById.get(Number(inv.clientId))
      : null;
    const rawCui = inv.clientCUI || linkedClient?.cui || null;
    const rawName = inv.clientName || linkedClient?.name || "Client";
    const norm = normalizePartnerEntityKey({ cui: rawCui, name: rawName });

    let grp = speedGroups.get(norm.key);
    if (!grp) {
      grp = {
        clientKey: norm.key,
        clientId: inv.clientId || linkedClient?.id || null,
        clientName: String(rawName).trim(),
        clientCui: rawCui ? String(rawCui).trim() : null,
        paidDaysSum: 0,
        paidCount: 0,
        onTimePaidCount: 0,
        openCount: 0,
        overdueOpenCount: 0,
        maxOpenAgeDays: 0,
        totalBilledRon: 0,
        openBalanceRon: 0,
      };
      speedGroups.set(norm.key, grp);
    }

    const issueIso = normalizeIsoDate(inv.issueDate, todayIso);
    const dueIso = normalizeIsoDate(inv.dueDate || inv.issueDate, issueIso);
    const { ron: billedRon } = await convertToRon(total, inv.currency, issueIso);
    grp.totalBilledRon = round2(grp.totalBilledRon + billedRon);

    const settlement = settlementMap.get(inv.id);
    if (settlement?.isPaid) {
      const payIso = normalizeIsoDate(
        settlement.latestPaymentDate || dueIso,
        issueIso
      );
      const daysToPay = Math.max(0, diffDaysIso(issueIso, payIso));
      const isOnTime = inv.dueDate
        ? diffDaysIso(dueIso, payIso) <= 0
        : daysToPay <= 15;

      grp.paidCount += 1;
      grp.paidDaysSum += daysToPay;
      if (isOnTime) grp.onTimePaidCount += 1;
    } else {
      const rem = settlement ? settlement.remainingAmount : total;
      const { ron: remRon } = await convertToRon(rem, inv.currency, issueIso);
      grp.openCount += 1;
      grp.openBalanceRon = round2(grp.openBalanceRon + remRon);
      const ageDays = Math.max(0, diffDaysIso(issueIso, todayIso));
      if (ageDays > grp.maxOpenAgeDays) grp.maxOpenAgeDays = ageDays;
      if (diffDaysIso(dueIso, todayIso) > 0) {
        grp.overdueOpenCount += 1;
      }
    }
  }

  const clientPaymentScores: ClientPaymentSpeedRow[] = Array.from(
    speedGroups.values()
  ).map((g) => {
    const hasPaidHistory = g.paidCount > 0;
    const avgDaysToPay = hasPaidHistory
      ? round1(g.paidDaysSum / g.paidCount)
      : round1(g.maxOpenAgeDays);

    const denom = g.paidCount + g.overdueOpenCount;
    const onTimeRatePct =
      denom > 0 ? round1((g.onTimePaidCount / denom) * 100) : 100;

    let speedTier: ClientPaymentSpeedTier = "normal";
    if (hasPaidHistory) {
      if (avgDaysToPay <= 7) speedTier = "fast";
      else if (avgDaysToPay <= 21) speedTier = "normal";
      else speedTier = "slow";
    } else if (g.overdueOpenCount > 0 || g.maxOpenAgeDays > 21) {
      speedTier = "slow";
    }

    return {
      clientKey: g.clientKey,
      clientId: g.clientId,
      clientName: g.clientName,
      clientCui: g.clientCui,
      avgDaysToPay,
      hasPaidHistory,
      onTimeRatePct,
      paidInvoicesCount: g.paidCount,
      openInvoicesCount: g.openCount,
      overdueInvoicesCount: g.overdueOpenCount,
      totalBilledRon: g.totalBilledRon,
      openBalanceRon: g.openBalanceRon,
      speedTier,
    };
  });

  clientPaymentScores.sort(
    (a, b) =>
      b.totalBilledRon - a.totalBilledRon || a.avgDaysToPay - b.avgDaysToPay
  );

  // 7. Supplier Price Hikes + Smart Alerts Sync
  const supplierPriceHikes = await detectSupplierPriceHikesForTenant(
    db,
    tenantId,
    incomingArchiveList,
    convertToRon
  );

  if (supplierPriceHikes.some((h) => h.deltaPct >= 15)) {
    syncSupplierPriceHikeSmartAlerts(db, tenantId).catch((err) => {
      console.warn("[PnlService] Smart alerts sync skipped:", err);
    });
  }

  return {
    selectedYear,
    availableYears,
    todayIso,
    mrr: {
      mrrNetRon,
      arrNetRon: round2(mrrNetRon * 12),
      mrrByCurrency: sortCurrencyMapToArray(mrrByCurrencyMap),
      activeSubscriptionsCount: rawTariffs.filter((t) => t.isActive).length,
      subscribedClientsCount: subscribedClientKeys.size,
    },
    totals,
    months,
    clientPaymentScores,
    supplierPriceHikes,
  };
}
