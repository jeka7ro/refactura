import crypto from "crypto";
import cron from "node-cron";
import QRCode from "qrcode";
import { Resend } from "resend";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, like, or, sql } from "drizzle-orm";
import {
  accounts,
  clients,
  emailLogs,
  emittedInvoiceLines,
  emittedInvoices,
  invoiceArchive,
  reInvoices,
  tenants,
  userTenants,
} from "../drizzle/schema";
import {
  adaptRecurringDescriptionPeriod,
  type RecurringBillingFrequency,
} from "../shared/clientRecurringProducts";
import { generateUblXml } from "./anafXmlGenerator";
import {
  getTenantBankReconciliationMaps,
  isPrepaidOrCardPaidReceivedXml,
} from "./bankInvoiceReconciliation";
import { getBnrRateForDate } from "./bnrService";
import { getDb } from "./db";
import {
  escapeHtml,
  generateEmittedInvoicePdfBuffer,
  sendInvoiceEmail,
} from "./emailService";
import { parseSettingsJson } from "./tenant";

// ─── Types & Interfaces ───────────────────────────────────────────────────────

export type RecurringFrequency = RecurringBillingFrequency;
export type RecurringDocKind = "invoice" | "proforma";
export type PaymentTargetType = "emitted" | "received";
export type InvoicePaymentMethod =
  | "bank"
  | "cash"
  | "card"
  | "stripe"
  | "compensare";

export interface RecurringTemplateLine {
  tariffId?: number | null;
  description: string;
  quantity: number;
  unitPrice: number;
  unit: string;
  vatRate: number;
  baseForeignCurrency?: "EUR" | "USD" | "GBP" | null;
  baseForeignPrice?: number | null;
}

export interface InvoicePaymentProgress {
  paidAmount: number;
  remainingAmount: number;
  state: "unpaid" | "partial" | "paid";
  percent: number;
}

export interface TenantPaymentProgressEntry extends InvoicePaymentProgress {
  count: number;
}

export interface EpcQrParams {
  beneficiaryName: string;
  iban: string;
  amount: number;
  currency: string;
  invoiceNumber: string;
  bic?: string;
}

export interface Pain001PaymentItem {
  endToEndId: string;
  creditorName: string;
  creditorIban: string;
  amount: number;
  currency: string;
  remittanceInfo: string;
}

export interface Pain001BatchParams {
  messageId: string;
  executionDate: string;
  debtorName: string;
  debtorIban: string;
  debtorCui?: string;
  payments: Pain001PaymentItem[];
}

export interface SupplierBatchCsvItem {
  creditorName: string;
  creditorCui?: string;
  creditorIban: string;
  amount: number;
  currency: string;
  invoiceNumber: string;
}

export interface RecordInvoicePaymentInput {
  targetType: PaymentTargetType;
  targetId: number;
  paymentDate: string;
  amount: number;
  currency?: string;
  method?: InvoicePaymentMethod;
  reference?: string | null;
  bankTxId?: number | null;
  cashReceiptId?: number | null;
  stripeSessionId?: string | null;
  notes?: string | null;
}

// ─── Internal Helpers ─────────────────────────────────────────────────────────

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function unwrapSqlRows<T = any>(execResult: any): T[] {
  if (!execResult) return [];
  if (Array.isArray(execResult)) {
    if (Array.isArray(execResult[0])) return execResult[0] as T[];
    if (
      execResult.length > 0 &&
      typeof execResult[0] === "object" &&
      execResult[0] !== null &&
      !("affectedRows" in execResult[0] && "insertId" in execResult[0])
    ) {
      return execResult as T[];
    }
    return [];
  }
  if (Array.isArray(execResult.rows)) return execResult.rows as T[];
  return [];
}

export function unwrapSqlInsertId(execResult: any): number {
  if (!execResult) return 0;
  if (typeof execResult.insertId === "number") return execResult.insertId;
  if (
    Array.isArray(execResult) &&
    execResult[0] &&
    typeof execResult[0].insertId === "number"
  ) {
    return execResult[0].insertId;
  }
  return 0;
}

export function todayIsoBucharest(now = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Bucharest",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {}
  return now.toISOString().split("T")[0];
}

export function normalizeIsoDate(raw?: string | null, fallback?: string): string {
  const fb = fallback || todayIsoBucharest();
  if (!raw) return fb;
  const s = String(raw).trim().split("T")[0];
  const ymd = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (ymd) {
    return `${ymd[1]}-${ymd[2].padStart(2, "0")}-${ymd[3].padStart(2, "0")}`;
  }
  const dmy = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  }
  return fb;
}

export function addDaysIso(isoDate: string, days: number): string {
  const clean = normalizeIsoDate(isoDate);
  const [y, m, d] = clean.split("-").map((v) => parseInt(v, 10));
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + (Number(days) || 0)));
  return dt.toISOString().split("T")[0];
}

export function diffDaysIso(fromIso: string, toIso: string): number {
  const a = normalizeIsoDate(fromIso);
  const b = normalizeIsoDate(toIso);
  const [ay, am, ad] = a.split("-").map((v) => parseInt(v, 10));
  const [by, bm, bd] = b.split("-").map((v) => parseInt(v, 10));
  const msA = Date.UTC(ay, am - 1, ad);
  const msB = Date.UTC(by, bm - 1, bd);
  return Math.round((msB - msA) / 86_400_000);
}

function daysInUtcMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function escapeXml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function cleanBankingAsciiText(raw: string, maxLen: number): string {
  const normalized = String(raw || "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.slice(0, maxLen);
}

export function normalizeIban(raw?: string | null): string {
  return String(raw || "")
    .replace(/[\s-]+/g, "")
    .toUpperCase()
    .trim();
}

const RO_BANK_BIC_BY_CODE: Record<string, string> = {
  BTRL: "BTRLRO22", // Banca Transilvania
  INGB: "INGBROBU", // ING Bank
  BACX: "BACXROBU", // UniCredit Bank
  RNCB: "RNCBROBU", // BCR
  RZBR: "RZBRROBU", // Raiffeisen Bank
  BRDE: "BRDEROBU", // BRD
  CECE: "CECEROBU", // CEC Bank
  BREL: "BRELROBU", // Libra Internet Bank
  ROIN: "ROINROBU", // Salt Bank
  REVO: "REVOROBB", // Revolut Bank
  EGNA: "EGNAROBX", // Vista Bank
  UGBI: "UGBIROBU", // Garanti BBVA
  TREZ: "TREZROBU", // Trezoreria Statului
};

function inferBicFromIban(iban: string): string | null {
  const clean = normalizeIban(iban);
  if (clean.startsWith("RO") && clean.length === 24) {
    const code = clean.slice(4, 8);
    return RO_BANK_BIC_BY_CODE[code] || null;
  }
  return null;
}

// ─── 1. Schema Bootstrap ──────────────────────────────────────────────────────

export async function ensureBillingAutomationTables(db: any): Promise<void> {
  if (!db) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS recurringInvoiceTemplates (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      docKind VARCHAR(20) NOT NULL DEFAULT 'invoice',
      title VARCHAR(200) NOT NULL,
      series VARCHAR(20) NOT NULL DEFAULT 'FACT',
      clientId INT NULL,
      clientName VARCHAR(255) NOT NULL,
      clientCUI VARCHAR(32) NULL,
      clientRegCom VARCHAR(64) NULL,
      clientAddress TEXT NULL,
      clientCity VARCHAR(100) NULL,
      clientCountry VARCHAR(10) DEFAULT 'RO',
      clientEmail VARCHAR(320) NULL,
      currency VARCHAR(10) DEFAULT 'RON',
      billInRonAtBnr TINYINT(1) NOT NULL DEFAULT 0,
      linesJson LONGTEXT NOT NULL,
      frequency VARCHAR(20) NOT NULL DEFAULT 'monthly',
      dayOfMonth INT NOT NULL DEFAULT 1,
      dueDays INT NOT NULL DEFAULT 15,
      nextRunDate VARCHAR(10) NOT NULL,
      endDate VARCHAR(10) NULL,
      createAsDraft TINYINT(1) NOT NULL DEFAULT 0,
      autoSendEmail TINYINT(1) NOT NULL DEFAULT 0,
      isActive TINYINT(1) NOT NULL DEFAULT 1,
      lastRunAt TIMESTAMP NULL,
      lastGeneratedId INT NULL,
      lastGeneratedNumber VARCHAR(100) NULL,
      runsCount INT NOT NULL DEFAULT 0,
      notes TEXT NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_recurring_tenant_schedule (tenantId, isActive, nextRunDate)
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS invoicePayments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      targetType VARCHAR(20) NOT NULL,
      targetId INT NOT NULL,
      paymentDate VARCHAR(20) NOT NULL,
      amount DECIMAL(12,2) NOT NULL,
      currency VARCHAR(10) NOT NULL DEFAULT 'RON',
      method VARCHAR(24) NOT NULL DEFAULT 'bank',
      reference VARCHAR(200) NULL,
      bankTxId INT NULL,
      cashReceiptId INT NULL,
      stripeSessionId VARCHAR(160) NULL,
      notes VARCHAR(400) NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_inv_pay_target (tenantId, targetType, targetId),
      INDEX idx_inv_pay_stripe (tenantId, stripeSessionId)
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS paymentReminderConfigs (
      tenantId INT PRIMARY KEY,
      enabled TINYINT(1) NOT NULL DEFAULT 0,
      remindBeforeDays INT NOT NULL DEFAULT 2,
      overdueDaysCsv VARCHAR(60) NOT NULL DEFAULT '3,7,15',
      ccAccountant TINYINT(1) NOT NULL DEFAULT 0,
      customFooter VARCHAR(500) NULL,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS paymentReminderLogs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      emittedInvoiceId INT NOT NULL,
      stageKey VARCHAR(40) NOT NULL,
      recipientEmail VARCHAR(320) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'sent',
      sentAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_rem_logs_tenant (tenantId),
      UNIQUE KEY uniq_tenant_inv_stage (tenantId, emittedInvoiceId, stageKey)
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS tenantPaymentLinksConfig (
      tenantId INT PRIMARY KEY,
      enableQrOnPdf TINYINT(1) NOT NULL DEFAULT 1,
      enableStripe TINYINT(1) NOT NULL DEFAULT 0,
      stripeSecretKey VARCHAR(300) NULL,
      stripeWebhookSecret VARCHAR(300) NULL,
      defaultIbanRon VARCHAR(64) NULL,
      defaultIbanEur VARCHAR(64) NULL,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ownerOverdueAlertConfigs (
      tenantId INT PRIMARY KEY,
      emailEnabled TINYINT(1) NOT NULL DEFAULT 1,
      bellEnabled TINYINT(1) NOT NULL DEFAULT 1,
      recipientEmail VARCHAR(320) NULL,
      includeEmitted TINYINT(1) NOT NULL DEFAULT 1,
      includeReceivedSuppliers TINYINT(1) NOT NULL DEFAULT 1,
      remindBeforeDays INT NOT NULL DEFAULT 2,
      overdueDaysCsv VARCHAR(80) NOT NULL DEFAULT '1,3,7,15,30',
      sendDailyDigestWhenOverdue TINYINT(1) NOT NULL DEFAULT 0,
      notifyOnNewSpvImport TINYINT(1) NOT NULL DEFAULT 1,
      notifyOnInvoicePaid TINYINT(1) NOT NULL DEFAULT 1,
      notifyOnSyncError TINYINT(1) NOT NULL DEFAULT 1,
      lastEmailSentAt TIMESTAMP NULL,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ownerOverdueAlertLogs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      invoiceKey VARCHAR(64) NOT NULL,
      stageKey VARCHAR(48) NOT NULL,
      recipientEmail VARCHAR(320) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'sent',
      sentAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_owner_overdue_stage (tenantId, invoiceKey, stageKey),
      INDEX idx_owner_overdue_tenant (tenantId, sentAt)
    )
  `);
}

// ─── 2. Pure / Testable Domain Functions ──────────────────────────────────────

/**
 * Computes the next scheduled ISO date (YYYY-MM-DD) for a recurring billing template.
 * Handles month-end clamping (e.g. Jan 31 -> Feb 28 / Feb 29) deterministically in UTC.
 */
export function computeNextRecurringDate(
  currentDateIso: string,
  frequency: RecurringFrequency,
  dayOfMonth?: number
): string {
  const clean = normalizeIsoDate(currentDateIso);
  const [year, month, day] = clean.split("-").map((v) => parseInt(v, 10));

  if (frequency === "daily") {
    const dt = new Date(Date.UTC(year, month - 1, day + 1));
    return dt.toISOString().split("T")[0];
  }
  if (frequency === "weekly") {
    const dt = new Date(Date.UTC(year, month - 1, day + 7));
    return dt.toISOString().split("T")[0];
  }
  if (frequency === "biweekly") {
    const dt = new Date(Date.UTC(year, month - 1, day + 14));
    return dt.toISOString().split("T")[0];
  }

  const monthsToAdd =
    frequency === "monthly"
      ? 1
      : frequency === "bimonthly"
        ? 2
        : frequency === "quarterly"
          ? 3
          : frequency === "semiannual"
            ? 6
            : 12;

  const totalMonths = year * 12 + (month - 1) + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;

  const desiredDay =
    typeof dayOfMonth === "number" &&
    Number.isFinite(dayOfMonth) &&
    dayOfMonth >= 1 &&
    dayOfMonth <= 31
      ? Math.floor(dayOfMonth)
      : day;

  const clampedDay = Math.min(desiredDay, daysInUtcMonth(targetYear, targetMonth));
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

/**
 * Computes cumulative payment progress for an invoice with 0.05 rounding tolerance.
 */
export function computeInvoicePaymentProgress(
  invoiceTotal: number,
  payments: Array<{ amount: number }>
): InvoicePaymentProgress {
  const total = Math.max(0, round2(Number(invoiceTotal) || 0));
  const rawPaid = (payments || []).reduce(
    (sum, p) => sum + (Number(p?.amount) || 0),
    0
  );
  const paidAmount = Math.max(0, round2(rawPaid));

  if (total <= 0) {
    if (paidAmount > 0.05) {
      return {
        paidAmount,
        remainingAmount: 0,
        state: "paid",
        percent: 100,
      };
    }
    return {
      paidAmount: 0,
      remainingAmount: 0,
      state: "unpaid",
      percent: 0,
    };
  }

  if (paidAmount <= 0) {
    return {
      paidAmount: 0,
      remainingAmount: total,
      state: "unpaid",
      percent: 0,
    };
  }

  const diff = round2(total - paidAmount);
  if (diff <= 0.05) {
    return {
      paidAmount,
      remainingAmount: 0,
      state: "paid",
      percent: 100,
    };
  }

  const rawPct = Math.round((paidAmount / total) * 100);
  const percent = Math.min(99, Math.max(1, rawPct));

  return {
    paidAmount,
    remainingAmount: diff,
    state: "partial",
    percent,
  };
}

/**
 * Builds an EPC069-12 (BCD v002) Credit Transfer QR payload compatible with SEPA & Romanian mobile banking apps.
 */
export function buildEpcQrPayload(params: EpcQrParams): string {
  const cleanIban = normalizeIban(params.iban);
  if (!cleanIban) {
    throw new Error("IBAN-ul beneficiarului este obligatoriu pentru generarea codului QR.");
  }
  const cleanName =
    String(params.beneficiaryName || "Beneficiar")
      .replace(/[\r\n]+/g, " ")
      .trim()
      .slice(0, 70) || "Beneficiar";
  const curr =
    String(params.currency || "RON")
      .trim()
      .toUpperCase()
      .slice(0, 3) || "RON";
  const amt = Math.max(0, round2(Number(params.amount) || 0));
  const bic = String(params.bic || inferBicFromIban(cleanIban) || "")
    .trim()
    .toUpperCase();
  const invNum = String(params.invoiceNumber || "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  const remittance = (invNum ? `Plata factura ${invNum}` : "Plata factura").slice(
    0,
    140
  );

  return [
    "BCD",
    "002",
    "1",
    "SCT",
    bic,
    cleanName,
    cleanIban,
    `${curr}${amt.toFixed(2)}`,
    "",
    "",
    remittance,
    "",
  ].join("\n");
}

export async function generatePaymentQrDataUrl(
  params: EpcQrParams
): Promise<string> {
  const payload = buildEpcQrPayload(params);
  return QRCode.toDataURL(payload, {
    errorCorrectionLevel: "M",
    margin: 1,
    width: 280,
  });
}

export async function generatePaymentQrBuffer(
  params: EpcQrParams
): Promise<Buffer> {
  const payload = buildEpcQrPayload(params);
  return QRCode.toBuffer(payload, {
    errorCorrectionLevel: "M",
    margin: 1,
    width: 280,
  });
}

/**
 * Extracts the supplier's real IBAN from an ANAF SPV UBL 2.1 XML (<cac:PayeeFinancialAccount><cbc:ID>...).
 */
export function extractSupplierIbanFromUblXml(
  rawXml?: string | null
): string | null {
  if (!rawXml || typeof rawXml !== "string") return null;

  const accountBlockRe =
    /<(?:[A-Za-z0-9_]+:)?PayeeFinancialAccount\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?PayeeFinancialAccount>/gi;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = accountBlockRe.exec(rawXml)) !== null) {
    const inner = blockMatch[1] || "";
    const idRe =
      /<(?:[A-Za-z0-9_]+:)?ID\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?ID>/gi;
    let idMatch: RegExpExecArray | null;
    while ((idMatch = idRe.exec(inner)) !== null) {
      const candidate = normalizeIban(idMatch[1]);
      if (/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(candidate)) {
        return candidate;
      }
    }
  }

  // Secondary check: Romanian IBAN explicitly written inside UBL <cbc:Note>
  const noteRe =
    /<(?:[A-Za-z0-9_]+:)?Note\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?Note>/gi;
  let noteMatch: RegExpExecArray | null;
  while ((noteMatch = noteRe.exec(rawXml)) !== null) {
    const roIbanMatch = (noteMatch[1] || "").match(
      /\bRO\d{2}\s*[A-Z]{4}(?:\s*[A-Z0-9]{4}){4}\b/i
    );
    if (roIbanMatch) {
      const candidate = normalizeIban(roIbanMatch[0]);
      if (candidate.length === 24) return candidate;
    }
  }

  return null;
}

/**
 * Generates a valid ISO 20022 CustomerCreditTransferInitiation V03 (pain.001.001.03) XML file
 * accepted by UniCredit BusinessNet, Banca Transilvania, ING Business, BCR George, and Raiffeisen.
 */
export function generateIso20022Pain001Xml(params: Pain001BatchParams): string {
  const validPayments = (params.payments || []).filter(
    (p) => Number(p.amount) > 0 && normalizeIban(p.creditorIban).length >= 14
  );
  if (validPayments.length === 0) {
    throw new Error(
      "Lotul de plăți trebuie să conțină cel puțin o plată cu sumă pozitivă și IBAN valid."
    );
  }

  const cleanDebtorIban = normalizeIban(params.debtorIban);
  if (cleanDebtorIban.length < 14) {
    throw new Error("IBAN-ul plătitorului (contul firmei) este invalid sau lipsește.");
  }

  const msgId =
    cleanBankingAsciiText(params.messageId || `BATCH-${Date.now()}`, 35) ||
    `BATCH-${Date.now()}`;
  const execDate = normalizeIsoDate(params.executionDate);
  const createdDateTime = new Date().toISOString().replace(/\.\d{3}Z$/, "");
  const debtorName =
    cleanBankingAsciiText(params.debtorName || "Companie", 70) || "Companie";
  const debtorCui = cleanBankingAsciiText(
    String(params.debtorCui || "").replace(/\s+/g, ""),
    35
  );
  const debtorBic = inferBicFromIban(cleanDebtorIban);

  const nbOfTxs = validPayments.length;
  const ctrlSum = validPayments
    .reduce((acc, p) => acc + round2(Number(p.amount)), 0)
    .toFixed(2);

  const allEur = validPayments.every(
    (p) => String(p.currency || "RON").trim().toUpperCase() === "EUR"
  );

  const debtorOrgIdXml = debtorCui
    ? `\n        <Id>\n          <OrgId>\n            <Othr>\n              <Id>${escapeXml(debtorCui)}</Id>\n            </Othr>\n          </OrgId>\n        </Id>`
    : "";

  const debtorAgentXml = debtorBic
    ? `<FinInstnId><BIC>${escapeXml(debtorBic)}</BIC></FinInstnId>`
    : `<FinInstnId><Othr><Id>NOTPROVIDED</Id></Othr></FinInstnId>`;

  const pmtTpInfXml = allEur
    ? `<PmtTpInf><InstrPrty>NORM</InstrPrty><SvcLvl><Cd>SEPA</Cd></SvcLvl></PmtTpInf>`
    : `<PmtTpInf><InstrPrty>NORM</InstrPrty></PmtTpInf>`;

  const txsXml = validPayments
    .map((pmt, idx) => {
      const e2eId =
        cleanBankingAsciiText(pmt.endToEndId || `PMT-${idx + 1}`, 35) ||
        `PMT-${idx + 1}`;
      const credName =
        cleanBankingAsciiText(pmt.creditorName || "Furnizor", 70) || "Furnizor";
      const credIban = normalizeIban(pmt.creditorIban);
      const credBic = inferBicFromIban(credIban);
      const ccy =
        String(pmt.currency || "RON")
          .trim()
          .toUpperCase()
          .slice(0, 3) || "RON";
      const amt = round2(Number(pmt.amount)).toFixed(2);
      const rmt =
        cleanBankingAsciiText(
          pmt.remittanceInfo || `Plata factura ${e2eId}`,
          140
        ) || "Plata factura";

      const cdtrAgtXml = credBic
        ? `\n        <CdtrAgt>\n          <FinInstnId>\n            <BIC>${escapeXml(credBic)}</BIC>\n          </FinInstnId>\n        </CdtrAgt>`
        : "";

      return `      <CdtTrfTxInf>
        <PmtId>
          <EndToEndId>${escapeXml(e2eId)}</EndToEndId>
        </PmtId>
        <Amt>
          <InstdAmt Ccy="${escapeXml(ccy)}">${amt}</InstdAmt>
        </Amt>${cdtrAgtXml}
        <Cdtr>
          <Nm>${escapeXml(credName)}</Nm>
        </Cdtr>
        <CdtrAcct>
          <Id>
            <IBAN>${escapeXml(credIban)}</IBAN>
          </Id>
        </CdtrAcct>
        <RmtInf>
          <Ustrd>${escapeXml(rmt)}</Ustrd>
        </RmtInf>
      </CdtTrfTxInf>`;
    })
    .join("\n");

  const pmtInfId = cleanBankingAsciiText(`${msgId}-P1`, 35) || "PMT-1";

  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.03" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <CstmrCdtTrfInitn>
    <GrpHdr>
      <MsgId>${escapeXml(msgId)}</MsgId>
      <CreDtTm>${escapeXml(createdDateTime)}</CreDtTm>
      <NbOfTxs>${nbOfTxs}</NbOfTxs>
      <CtrlSum>${ctrlSum}</CtrlSum>
      <InitgPty>
        <Nm>${escapeXml(debtorName)}</Nm>${debtorOrgIdXml}
      </InitgPty>
    </GrpHdr>
    <PmtInf>
      <PmtInfId>${escapeXml(pmtInfId)}</PmtInfId>
      <PmtMtd>TRF</PmtMtd>
      <BtchBookg>true</BtchBookg>
      <NbOfTxs>${nbOfTxs}</NbOfTxs>
      <CtrlSum>${ctrlSum}</CtrlSum>
      ${pmtTpInfXml}
      <ReqdExctnDt>${escapeXml(execDate)}</ReqdExctnDt>
      <Dbtr>
        <Nm>${escapeXml(debtorName)}</Nm>
      </Dbtr>
      <DbtrAcct>
        <Id>
          <IBAN>${escapeXml(cleanDebtorIban)}</IBAN>
        </Id>
      </DbtrAcct>
      <DbtrAgt>
        ${debtorAgentXml}
      </DbtrAgt>
      <ChrgBr>SLEV</ChrgBr>
${txsXml}
    </PmtInf>
  </CstmrCdtTrfInitn>
</Document>`;
}

function escapeCsvCell(val: string): string {
  const clean = String(val ?? "").replace(/\r?\n/g, " ").trim();
  if (/[",;]/.test(clean)) {
    return `"${clean.replace(/"/g, '""')}"`;
  }
  return clean;
}

/**
 * Generates a UTF-8 CSV batch payment file for Romanian corporate banking portals.
 */
export function generateSupplierBatchCsv(
  payments: SupplierBatchCsvItem[]
): string {
  const header =
    "Beneficiar,CUI,IBAN Beneficiar,Suma,Moneda,Detalii Plata";
  const rows = (payments || []).map((p) => {
    const name = escapeCsvCell(p.creditorName || "Furnizor");
    const cui = escapeCsvCell(p.creditorCui || "");
    const iban = escapeCsvCell(normalizeIban(p.creditorIban));
    const amount = round2(Number(p.amount) || 0).toFixed(2);
    const currency = escapeCsvCell(
      String(p.currency || "RON")
        .trim()
        .toUpperCase()
    );
    const details = escapeCsvCell(
      p.invoiceNumber
        ? `Plata factura ${p.invoiceNumber}`
        : "Plata factura furnizor"
    );
    return `${name},${cui},${iban},${amount},${currency},${details}`;
  });
  return [header, ...rows].join("\n");
}

/**
 * Verifies a Stripe Webhook HMAC-SHA256 signature ("t=...,v1=...") using timing-safe comparison.
 */
export function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string,
  webhookSecret: string,
  toleranceSec: number = 300
): boolean {
  if (!signatureHeader || !webhookSecret || typeof rawBody !== "string") {
    return false;
  }

  const parts = signatureHeader.split(",").map((s) => s.trim());
  let timestampStr = "";
  const v1Signatures: string[] = [];

  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (k === "t" && !timestampStr) {
      timestampStr = v;
    } else if (k === "v1" && /^[0-9a-fA-F]{64}$/.test(v)) {
      v1Signatures.push(v.toLowerCase());
    }
  }

  if (!timestampStr || !/^\d+$/.test(timestampStr) || v1Signatures.length === 0) {
    return false;
  }

  const timestamp = parseInt(timestampStr, 10);
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return false;
  }

  if (toleranceSec > 0) {
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - timestamp) > toleranceSec) {
      return false;
    }
  }

  const signedPayload = `${timestamp}.${rawBody}`;
  const expectedHex = crypto
    .createHmac("sha256", webhookSecret)
    .update(signedPayload, "utf8")
    .digest("hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  for (const candidateHex of v1Signatures) {
    const candidateBuf = Buffer.from(candidateHex, "hex");
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, candidateBuf)
    ) {
      return true;
    }
  }

  return false;
}

// ─── 3. Database Workflow Functions ───────────────────────────────────────────

async function loadOwnedPaymentTarget(
  db: any,
  tenantId: number,
  targetType: PaymentTargetType,
  targetId: number
): Promise<{
  id: number;
  total: number;
  currency: string;
  status: string;
  dueDate: string | null;
  number: string;
}> {
  if (targetType === "emitted") {
    const [inv] = await db
      .select({
        id: emittedInvoices.id,
        total: emittedInvoices.total,
        currency: emittedInvoices.currency,
        status: emittedInvoices.status,
        dueDate: emittedInvoices.dueDate,
        number: emittedInvoices.number,
      })
      .from(emittedInvoices)
      .where(
        and(
          eq(emittedInvoices.id, targetId),
          eq(emittedInvoices.tenantId, tenantId)
        )
      )
      .limit(1);

    if (!inv) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Factura emisă nu a fost găsită pentru firma curentă.",
      });
    }

    return {
      id: inv.id,
      total: Math.abs(parseFloat(String(inv.total || "0")) || 0),
      currency: String(inv.currency || "RON").toUpperCase(),
      status: String(inv.status || "sent"),
      dueDate: inv.dueDate || null,
      number: inv.number || `FACT-${inv.id}`,
    };
  }

  const [arch] = await db
    .select({
      id: invoiceArchive.id,
      total: invoiceArchive.total,
      currency: invoiceArchive.currency,
      status: invoiceArchive.status,
      dueDate: invoiceArchive.dueDate,
      invoiceNumber: invoiceArchive.invoiceNumber,
    })
    .from(invoiceArchive)
    .where(
      and(
        eq(invoiceArchive.id, targetId),
        eq(invoiceArchive.tenantId, tenantId)
      )
    )
    .limit(1);

  if (!arch) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Factura de furnizor nu a fost găsită pentru firma curentă.",
    });
  }

  return {
    id: arch.id,
    total: Math.abs(parseFloat(String(arch.total || "0")) || 0),
    currency: String(arch.currency || "RON").toUpperCase(),
    status: String(arch.status || "pending"),
    dueDate: arch.dueDate || null,
    number: arch.invoiceNumber || `FURN-${arch.id}`,
  };
}

async function syncTargetStatusFromPayments(
  db: any,
  tenantId: number,
  targetType: PaymentTargetType,
  target: {
    id: number;
    total: number;
    status: string;
    dueDate: string | null;
  }
): Promise<{
  payments: any[];
  progress: InvoicePaymentProgress;
}> {
  const execRes = await db.execute(sql`
    SELECT id, tenantId, targetType, targetId, paymentDate, amount, currency,
           method, reference, bankTxId, cashReceiptId, stripeSessionId, notes, createdAt
    FROM invoicePayments
    WHERE tenantId = ${tenantId}
      AND targetType = ${targetType}
      AND targetId = ${target.id}
    ORDER BY paymentDate DESC, id DESC
  `);
  const payments = unwrapSqlRows<any>(execRes).map((r) => ({
    ...r,
    id: Number(r.id),
    targetId: Number(r.targetId),
    amount: round2(parseFloat(String(r.amount || "0")) || 0),
  }));

  const progress = computeInvoicePaymentProgress(target.total, payments);

  if (targetType === "emitted") {
    if (progress.state === "paid" && target.status !== "paid" && target.status !== "cancelled") {
      await db
        .update(emittedInvoices)
        .set({ status: "paid" })
        .where(
          and(
            eq(emittedInvoices.id, target.id),
            eq(emittedInvoices.tenantId, tenantId)
          )
        );
    } else if (progress.state !== "paid" && target.status === "paid") {
      const today = todayIsoBucharest();
      const nextStatus =
        target.dueDate && normalizeIsoDate(target.dueDate) < today
          ? "overdue"
          : "sent";
      await db
        .update(emittedInvoices)
        .set({ status: nextStatus })
        .where(
          and(
            eq(emittedInvoices.id, target.id),
            eq(emittedInvoices.tenantId, tenantId)
          )
        );
    }
  } else {
    if (
      progress.state === "paid" &&
      target.status !== "processed" &&
      target.status !== "refactured"
    ) {
      await db
        .update(invoiceArchive)
        .set({ status: "processed" })
        .where(
          and(
            eq(invoiceArchive.id, target.id),
            eq(invoiceArchive.tenantId, tenantId)
          )
        );
    } else if (progress.state !== "paid" && target.status === "processed") {
      await db
        .update(invoiceArchive)
        .set({ status: "pending" })
        .where(
          and(
            eq(invoiceArchive.id, target.id),
            eq(invoiceArchive.tenantId, tenantId)
          )
        );
    }
  }

  return { payments, progress };
}

export async function getInvoicePaymentsForTarget(
  db: any,
  tenantId: number,
  targetType: PaymentTargetType,
  targetId: number
) {
  await ensureBillingAutomationTables(db);
  const target = await loadOwnedPaymentTarget(db, tenantId, targetType, targetId);

  const execRes = await db.execute(sql`
    SELECT id, tenantId, targetType, targetId, paymentDate, amount, currency,
           method, reference, bankTxId, cashReceiptId, stripeSessionId, notes, createdAt
    FROM invoicePayments
    WHERE tenantId = ${tenantId}
      AND targetType = ${targetType}
      AND targetId = ${targetId}
    ORDER BY paymentDate DESC, id DESC
  `);
  const payments = unwrapSqlRows<any>(execRes).map((r) => ({
    ...r,
    id: Number(r.id),
    targetId: Number(r.targetId),
    amount: round2(parseFloat(String(r.amount || "0")) || 0),
  }));

  let progress = computeInvoicePaymentProgress(target.total, payments);
  if (
    payments.length === 0 &&
    ((targetType === "emitted" && target.status === "paid") ||
      (targetType === "received" &&
        (target.status === "processed" || target.status === "refactured")))
  ) {
    progress = {
      paidAmount: target.total,
      remainingAmount: 0,
      state: "paid",
      percent: 100,
    };
  }

  return {
    targetId: target.id,
    targetType,
    invoiceNumber: target.number,
    invoiceTotal: target.total,
    currency: target.currency,
    invoiceStatus: target.status,
    payments,
    progress,
  };
}

export async function recordPartialOrFullInvoicePayment(
  db: any,
  tenantId: number,
  input: RecordInvoicePaymentInput
) {
  await ensureBillingAutomationTables(db);
  const amount = round2(Number(input.amount) || 0);
  if (amount <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Suma încasării / plății trebuie să fie mai mare decât 0.",
    });
  }

  const target = await loadOwnedPaymentTarget(
    db,
    tenantId,
    input.targetType,
    input.targetId
  );

  if (input.stripeSessionId) {
    const existingRes = await db.execute(sql`
      SELECT id FROM invoicePayments
      WHERE tenantId = ${tenantId}
        AND stripeSessionId = ${input.stripeSessionId}
      LIMIT 1
    `);
    const existingRows = unwrapSqlRows<any>(existingRes);
    if (existingRows.length > 0) {
      const synced = await syncTargetStatusFromPayments(
        db,
        tenantId,
        input.targetType,
        target
      );
      return {
        paymentId: Number(existingRows[0].id),
        duplicate: true,
        ...synced,
      };
    }
  }

  const paymentDate = normalizeIsoDate(input.paymentDate);
  const currency = String(input.currency || target.currency || "RON")
    .trim()
    .toUpperCase()
    .slice(0, 10);
  const method = input.method || "bank";
  const reference = input.reference ? String(input.reference).trim().slice(0, 200) : null;
  const notes = input.notes ? String(input.notes).trim().slice(0, 400) : null;

  const insertRes = await db.execute(sql`
    INSERT INTO invoicePayments (
      tenantId, targetType, targetId, paymentDate, amount, currency,
      method, reference, bankTxId, cashReceiptId, stripeSessionId, notes
    ) VALUES (
      ${tenantId},
      ${input.targetType},
      ${target.id},
      ${paymentDate},
      ${amount.toFixed(2)},
      ${currency},
      ${method},
      ${reference},
      ${input.bankTxId ?? null},
      ${input.cashReceiptId ?? null},
      ${input.stripeSessionId ?? null},
      ${notes}
    )
  `);

  const paymentId = unwrapSqlInsertId(insertRes);
  const synced = await syncTargetStatusFromPayments(
    db,
    tenantId,
    input.targetType,
    target
  );

  return {
    paymentId,
    duplicate: false,
    ...synced,
  };
}

export async function deleteInvoicePayment(
  db: any,
  tenantId: number,
  paymentId: number
) {
  await ensureBillingAutomationTables(db);
  const findRes = await db.execute(sql`
    SELECT id, targetType, targetId
    FROM invoicePayments
    WHERE id = ${paymentId} AND tenantId = ${tenantId}
    LIMIT 1
  `);
  const rows = unwrapSqlRows<any>(findRes);
  if (rows.length === 0) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Tranșa de plată nu a fost găsită pentru firma curentă.",
    });
  }

  const row = rows[0];
  const targetType = String(row.targetType) as PaymentTargetType;
  const targetId = Number(row.targetId);

  await db.execute(sql`
    DELETE FROM invoicePayments
    WHERE id = ${paymentId} AND tenantId = ${tenantId}
  `);

  const target = await loadOwnedPaymentTarget(db, tenantId, targetType, targetId);
  const synced = await syncTargetStatusFromPayments(
    db,
    tenantId,
    targetType,
    target
  );

  return {
    deleted: true,
    targetType,
    targetId,
    ...synced,
  };
}

export async function getTenantPaymentProgressMap(
  db: any,
  tenantId: number
): Promise<Record<string, TenantPaymentProgressEntry>> {
  await ensureBillingAutomationTables(db);

  const [emittedRows, receivedRows, paymentRowsRes, bankReconMaps] =
    await Promise.all([
      db
        .select({
          id: emittedInvoices.id,
          total: emittedInvoices.total,
          status: emittedInvoices.status,
        })
        .from(emittedInvoices)
        .where(eq(emittedInvoices.tenantId, tenantId)),
      db
        .select({
          id: invoiceArchive.id,
          total: invoiceArchive.total,
          status: invoiceArchive.status,
        })
        .from(invoiceArchive)
        .where(
          and(
            eq(invoiceArchive.tenantId, tenantId),
            eq(invoiceArchive.direction, "in")
          )
        ),
      db.execute(sql`
        SELECT targetType, targetId, amount
        FROM invoicePayments
        WHERE tenantId = ${tenantId}
      `),
      getTenantBankReconciliationMaps(db, tenantId).catch(() => ({
        byInvoiceKey: new Map<string, any>(),
      })),
    ]);

  const byBankInvoiceKey = bankReconMaps.byInvoiceKey;
  const paymentRows = unwrapSqlRows<any>(paymentRowsRes);
  const grouped = new Map<string, Array<{ amount: number }>>();

  for (const p of paymentRows) {
    const key = `${p.targetType}:${Number(p.targetId)}`;
    const arr = grouped.get(key) || [];
    arr.push({ amount: parseFloat(String(p.amount || "0")) || 0 });
    grouped.set(key, arr);
  }

  const result: Record<string, TenantPaymentProgressEntry> = {};

  for (const inv of emittedRows) {
    const key = `emitted:${inv.id}`;
    const total = Math.abs(parseFloat(String(inv.total || "0")) || 0);
    const list = grouped.get(key) || [];
    if (inv.status === "paid" || byBankInvoiceKey.has(`emitted:${inv.id}`)) {
      result[key] = {
        paidAmount: total,
        remainingAmount: 0,
        state: "paid",
        percent: 100,
        count: list.length,
      };
    } else if (list.length > 0) {
      const prog = computeInvoicePaymentProgress(total, list);
      result[key] = { ...prog, count: list.length };
    } else {
      result[key] = {
        paidAmount: 0,
        remainingAmount: total,
        state: "unpaid",
        percent: 0,
        count: 0,
      };
    }
  }

  for (const arch of receivedRows) {
    const key = `received:${arch.id}`;
    const total = Math.abs(parseFloat(String(arch.total || "0")) || 0);
    const list = grouped.get(key) || [];
    if (
      arch.status === "processed" ||
      arch.status === "refactured" ||
      byBankInvoiceKey.has(`archive:${arch.id}`)
    ) {
      result[key] = {
        paidAmount: total,
        remainingAmount: 0,
        state: "paid",
        percent: 100,
        count: list.length,
      };
    } else if (list.length > 0) {
      const prog = computeInvoicePaymentProgress(total, list);
      result[key] = { ...prog, count: list.length };
    } else {
      result[key] = {
        paidAmount: 0,
        remainingAmount: total,
        state: "unpaid",
        percent: 0,
        count: 0,
      };
    }
  }

  return result;
}

// ─── 4. Tenant IBAN Resolution & Sequential Invoice Numbering ─────────────────

export async function resolveTenantDefaultIban(
  db: any,
  tenantId: number,
  currency: string = "RON"
): Promise<{ iban: string; bank: string; tenantName: string; tenant: any }> {
  await ensureBillingAutomationTables(db);
  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const settings = parseSettingsJson(tenant?.settings);
  const cfgRes = await db.execute(sql`
    SELECT defaultIbanRon, defaultIbanEur
    FROM tenantPaymentLinksConfig
    WHERE tenantId = ${tenantId}
    LIMIT 1
  `);
  const cfg = unwrapSqlRows<any>(cfgRes)[0];

  const curr = String(currency || "RON").trim().toUpperCase();
  let iban = "";
  let bank = "";

  if (curr === "EUR" && cfg?.defaultIbanEur) {
    iban = normalizeIban(cfg.defaultIbanEur);
  } else if (curr === "RON" && cfg?.defaultIbanRon) {
    iban = normalizeIban(cfg.defaultIbanRon);
  }

  if (!iban && Array.isArray(settings.bankAccounts)) {
    const matching = settings.bankAccounts.find(
      (a: any) =>
        String(a?.currency || "RON").toUpperCase() === curr && a?.iban
    );
    if (matching) {
      iban = normalizeIban(matching.iban);
      bank = String(matching.bank || "").trim();
    }
  }

  if (!iban && curr === "EUR" && settings.ibanEur) {
    iban = normalizeIban(settings.ibanEur);
    bank = String(settings.bankEur || "").trim();
  }

  if (!iban && settings.iban) {
    iban = normalizeIban(settings.iban);
    bank = String(settings.bank || "").trim();
  }

  if (!iban && cfg?.defaultIbanRon) {
    iban = normalizeIban(cfg.defaultIbanRon);
  }

  return {
    iban,
    bank,
    tenantName: String(tenant?.name || "Companie"),
    tenant,
  };
}

async function computeNextTenantDocumentNumber(
  db: any,
  tenantId: number,
  rawSeries: string
): Promise<{ series: string; number: string }> {
  const cleanSeries = (rawSeries || "FACT").trim().toUpperCase() || "FACT";

  const [emittedMatches, archiveMatches] = await Promise.all([
    db
      .select({ number: emittedInvoices.number })
      .from(emittedInvoices)
      .where(
        and(
          eq(emittedInvoices.tenantId, tenantId),
          or(
            sql`UPPER(${emittedInvoices.series}) = ${cleanSeries}`,
            like(emittedInvoices.number, `${cleanSeries}%`)
          )
        )
      ),
    db
      .select({ invoiceNumber: invoiceArchive.invoiceNumber })
      .from(invoiceArchive)
      .where(
        and(
          eq(invoiceArchive.tenantId, tenantId),
          eq(invoiceArchive.direction, "out"),
          like(invoiceArchive.invoiceNumber, `${cleanSeries}%`)
        )
      ),
  ]);

  let maxNum = 0;
  let sampleNum = "";

  for (const row of emittedMatches) {
    const m = String(row.number || "").match(/(\d+)$/);
    if (m) {
      const val = parseInt(m[1], 10);
      if (val > maxNum) {
        maxNum = val;
        sampleNum = m[1];
      }
    }
  }
  for (const row of archiveMatches) {
    const m = String(row.invoiceNumber || "").match(/(\d+)$/);
    if (m) {
      const val = parseInt(m[1], 10);
      if (val > maxNum) {
        maxNum = val;
        sampleNum = m[1];
      }
    }
  }

  if (tenantId === 4) {
    if (cleanSeries === "WOODE" && maxNum < 903) maxNum = 903;
    if (cleanSeries === "WOODR" && maxNum < 741) maxNum = 741;
  }

  const nextNum = maxNum > 0 ? maxNum + 1 : 1;
  if ((sampleNum && !sampleNum.startsWith("0")) || cleanSeries.startsWith("WOOD")) {
    return { series: cleanSeries, number: `${cleanSeries}-${nextNum}` };
  }
  return {
    series: cleanSeries,
    number: `${cleanSeries}-${String(nextNum).padStart(4, "0")}`,
  };
}

// ─── 5. Recurring Template Execution ──────────────────────────────────────────

export function parseRecurringTemplateLines(rawJson: unknown): RecurringTemplateLine[] {
  if (!rawJson) return [];
  try {
    const parsed = typeof rawJson === "string" ? JSON.parse(rawJson) : rawJson;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item: any) => {
        const rawCur = String(item?.baseForeignCurrency || "")
          .trim()
          .toUpperCase();
        const baseForeignCurrency: "EUR" | "USD" | "GBP" | null =
          rawCur === "EUR" || rawCur === "USD" || rawCur === "GBP"
            ? rawCur
            : null;
        const rawBasePrice = Number(item?.baseForeignPrice ?? 0);
        const baseForeignPrice =
          baseForeignCurrency && Number.isFinite(rawBasePrice) && rawBasePrice > 0
            ? rawBasePrice
            : null;
        const rawTariffId = Number(item?.tariffId ?? 0);
        return {
          tariffId:
            Number.isFinite(rawTariffId) && rawTariffId > 0
              ? Math.floor(rawTariffId)
              : null,
          description: String(item?.description || "").trim(),
          quantity: Number(item?.quantity ?? 1) || 1,
          unitPrice: Number(item?.unitPrice ?? 0) || 0,
          unit: String(item?.unit || "buc").trim() || "buc",
          vatRate:
            item?.vatRate !== undefined && item?.vatRate !== null
              ? Number(item.vatRate)
              : 21,
          baseForeignCurrency,
          baseForeignPrice,
        };
      })
      .filter((l) => l.description.length > 0);
  } catch {
    return [];
  }
}

async function tryInsertProformaIntoCommercialDocuments(
  db: any,
  tenantId: number,
  docData: {
    series: string;
    issueDate: string;
    dueDate: string;
    clientId: number | null;
    clientName: string;
    clientCUI: string | null;
    clientRegCom: string | null;
    clientAddress: string | null;
    clientCity: string | null;
    clientCountry: string;
    clientEmail: string | null;
    currency: string;
    subtotal: number;
    totalVAT: number;
    total: number;
    notes: string | null;
    companyIBAN: string | null;
    companyBank: string | null;
    lines: Array<{
      description: string;
      quantity: number;
      unitPrice: number;
      unit: string;
      vatRate: number;
      total: number;
    }>;
  }
): Promise<{ id: number; number: string } | null> {
  try {
    const colsRes = await db.execute(sql`SHOW COLUMNS FROM commercialDocuments`);
    const cols = unwrapSqlRows<any>(colsRes).map((c) => String(c.Field));
    if (!cols.includes("tenantId")) return null;

    const lineColsRes = await db.execute(
      sql`SHOW COLUMNS FROM commercialDocumentLines`
    );
    const lineCols = unwrapSqlRows<any>(lineColsRes).map((c) => String(c.Field));
    if (lineCols.length === 0) return null;

    const cleanSeries = (docData.series || "PROF").trim().toUpperCase();
    const numCol = cols.includes("number")
      ? "number"
      : cols.includes("docNumber")
        ? "docNumber"
        : null;
    if (!numCol) return null;

    const existingRes = await db.execute(
      sql.raw(
        `SELECT \`${numCol}\` AS num FROM commercialDocuments WHERE tenantId = ${Number(tenantId)}`
      )
    );
    let maxSeq = 0;
    for (const r of unwrapSqlRows<any>(existingRes)) {
      const s = String(r.num || "");
      if (s.toUpperCase().startsWith(cleanSeries)) {
        const m = s.match(/(\d+)$/);
        if (m) maxSeq = Math.max(maxSeq, parseInt(m[1], 10));
      }
    }
    const generatedNum = `${cleanSeries}-${String(maxSeq + 1).padStart(4, "0")}`;

    const candidateMap: Record<string, any> = {
      tenantId,
      docType: "proforma",
      type: "proforma",
      kind: "proforma",
      [numCol]: generatedNum,
      series: cleanSeries,
      clientId: docData.clientId,
      clientName: docData.clientName,
      clientCUI: docData.clientCUI,
      clientRegCom: docData.clientRegCom,
      clientAddress: docData.clientAddress,
      clientCity: docData.clientCity,
      clientCountry: docData.clientCountry,
      clientEmail: docData.clientEmail,
      issueDate: docData.issueDate,
      dueDate: docData.dueDate,
      validUntil: docData.dueDate,
      subtotal: docData.subtotal.toFixed(2),
      totalVAT: docData.totalVAT.toFixed(2),
      vat: docData.totalVAT.toFixed(2),
      total: docData.total.toFixed(2),
      currency: docData.currency,
      status: "sent",
      notes: docData.notes,
      companyIBAN: docData.companyIBAN,
      companyBank: docData.companyBank,
    };

    const insertCols: string[] = [];
    const insertVals: any[] = [];
    for (const [col, val] of Object.entries(candidateMap)) {
      if (cols.includes(col) && val !== undefined) {
        insertCols.push(`\`${col}\``);
        insertVals.push(val);
      }
    }

    const headerValuesSql = sql.join(
      insertVals.map((v) => sql`${v}`),
      sql`, `
    );
    const headerQuery = sql`INSERT INTO commercialDocuments (${sql.raw(insertCols.join(", "))}) VALUES (${headerValuesSql})`;
    const insertHeaderRes = await db.execute(headerQuery);
    const docId = unwrapSqlInsertId(insertHeaderRes);
    if (!docId) return null;

    const fkCol = lineCols.includes("commercialDocumentId")
      ? "commercialDocumentId"
      : lineCols.includes("documentId")
        ? "documentId"
        : null;

    if (fkCol) {
      for (let i = 0; i < docData.lines.length; i++) {
        const l = docData.lines[i];
        const lineCandidates: Record<string, any> = {
          tenantId,
          [fkCol]: docId,
          description: l.description,
          quantity: l.quantity.toFixed(2),
          unitPrice: l.unitPrice.toFixed(2),
          unit: l.unit,
          vatRate: l.vatRate.toFixed(2),
          total: l.total.toFixed(2),
          lineOrder: i,
        };
        const lCols: string[] = [];
        const lVals: any[] = [];
        for (const [col, val] of Object.entries(lineCandidates)) {
          if (lineCols.includes(col)) {
            lCols.push(`\`${col}\``);
            lVals.push(val);
          }
        }
        const lValsSql = sql.join(
          lVals.map((v) => sql`${v}`),
          sql`, `
        );
        await db.execute(
          sql`INSERT INTO commercialDocumentLines (${sql.raw(lCols.join(", "))}) VALUES (${lValsSql})`
        );
      }
    }

    return { id: docId, number: generatedNum };
  } catch {
    return null;
  }
}

export async function executeRecurringTemplateNow(
  db: any,
  tenantId: number,
  templateId: number,
  options?: { issueDateIso?: string }
) {
  await ensureBillingAutomationTables(db);

  const tplRes = await db.execute(sql`
    SELECT *
    FROM recurringInvoiceTemplates
    WHERE id = ${templateId} AND tenantId = ${tenantId}
    LIMIT 1
  `);
  const tpl = unwrapSqlRows<any>(tplRes)[0];
  if (!tpl) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Abonamentul recurent nu a fost găsit pentru firma curentă.",
    });
  }

  const rawBaseLines = parseRecurringTemplateLines(tpl.linesJson);
  if (rawBaseLines.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Abonamentul recurent nu conține nicio linie de produs sau serviciu.",
    });
  }

  const issueDate = normalizeIsoDate(options?.issueDateIso || todayIsoBucharest());
  const dueDate = addDaysIso(issueDate, Number(tpl.dueDays ?? 15));
  const tplCurrency = String(tpl.currency || "RON").trim().toUpperCase();
  const billInRonAtBnr = Number(tpl.billInRonAtBnr) === 1;
  const tplFrequency = (String(tpl.frequency || "monthly")
    .trim()
    .toLowerCase() || "monthly") as RecurringFrequency;

  // Resolve live tariffs from `clientSubscriptionTariffs` (Single Source of Truth per client)
  let baseLines = rawBaseLines;
  try {
    const {
      decomposeInvoiceDescriptionToTariff,
      doesTariffMatchClient,
      formatTariffInvoiceDescription,
      listTenantSubscriptionTariffs,
    } = await import("./subscriptionTariffsService");
    const tenantTariffs = await listTenantSubscriptionTariffs(db, tenantId);
    const clientTariffs = tenantTariffs.filter(
      (t) =>
        t.isActive &&
        doesTariffMatchClient(t, {
          clientId: tpl.clientId ? Number(tpl.clientId) : null,
          clientCUI: tpl.clientCUI || null,
          clientName: tpl.clientName || "",
        })
    );
    if (clientTariffs.length > 0) {
      baseLines = rawBaseLines.map((line) => {
        const lineKey = decomposeInvoiceDescriptionToTariff(
          line.description
        ).normalizedServiceKey;
        const liveTariff =
          (line.tariffId
            ? clientTariffs.find((t) => t.id === line.tariffId)
            : undefined) ||
          (lineKey
            ? clientTariffs.find(
                (t) =>
                  decomposeInvoiceDescriptionToTariff(t.serviceName)
                    .normalizedServiceKey === lineKey
              )
            : undefined);
        if (!liveTariff) return line;
        const isForeign =
          liveTariff.tariffCurrency === "EUR" ||
          liveTariff.tariffCurrency === "USD" ||
          liveTariff.tariffCurrency === "GBP";
        return {
          ...line,
          tariffId: liveTariff.id,
          description: formatTariffInvoiceDescription(
            liveTariff,
            issueDate,
            tplFrequency
          ),
          quantity: liveTariff.quantity,
          unit: liveTariff.unit,
          vatRate: liveTariff.vatRate,
          unitPrice:
            isForeign && tplCurrency === liveTariff.tariffCurrency
              ? liveTariff.unitPrice
              : !isForeign
                ? liveTariff.unitPrice
                : line.unitPrice,
          baseForeignCurrency:
            isForeign && tplCurrency === "RON"
              ? (liveTariff.tariffCurrency as "EUR" | "USD" | "GBP")
              : null,
          baseForeignPrice:
            isForeign && tplCurrency === "RON" ? liveTariff.unitPrice : null,
        };
      });
    }
  } catch {
    // Fallback cleanly to stored template lines if tariff sync fails
  }

  let bnrRate = 1;
  let bnrRateDate = issueDate;
  let effectiveCurrency = tplCurrency;

  if (billInRonAtBnr && tplCurrency !== "RON") {
    const bnrInfo = await getBnrRateForDate(issueDate, tplCurrency);
    bnrRate = Number(bnrInfo.rate) > 0 ? Number(bnrInfo.rate) : 1;
    bnrRateDate = bnrInfo.date || issueDate;
    effectiveCurrency = "RON";
  }

  // Pre-load live BNR rates for any RON recurring lines backed by a foreign contractual base price (e.g. 200 EUR)
  const foreignLineRates = new Map<string, { rate: number; date: string }>();
  if (effectiveCurrency === "RON") {
    const distinctForeign = Array.from(
      new Set(
        baseLines
          .map((l) =>
            l.baseForeignCurrency && l.baseForeignPrice && l.baseForeignPrice > 0
              ? l.baseForeignCurrency
              : null
          )
          .filter(Boolean) as Array<"EUR" | "USD" | "GBP">
      )
    );
    for (const fCur of distinctForeign) {
      const info = await getBnrRateForDate(issueDate, fCur);
      const r = Number(info.rate) > 0 ? Number(info.rate) : 0;
      if (r > 0) {
        foreignLineRates.set(fCur, { rate: r, date: info.date || issueDate });
      }
    }
  }

  let subtotal = 0;
  let totalVAT = 0;
  let appliedLineForeignNote: { cur: string; rate: number; date: string } | null =
    null;

  const computedLines = baseLines.map((line, index) => {
    const { updatedDescription } = adaptRecurringDescriptionPeriod(
      line.description,
      issueDate,
      tplFrequency
    );
    const qty = Number(line.quantity) || 1;
    let unitPrice = round2(Number(line.unitPrice) || 0);
    if (billInRonAtBnr && tplCurrency !== "RON") {
      unitPrice = round2((Number(line.unitPrice) || 0) * bnrRate);
    } else if (
      effectiveCurrency === "RON" &&
      line.baseForeignCurrency &&
      line.baseForeignPrice &&
      line.baseForeignPrice > 0
    ) {
      const fRateInfo = foreignLineRates.get(line.baseForeignCurrency);
      if (fRateInfo && fRateInfo.rate > 0) {
        unitPrice = round2(line.baseForeignPrice * fRateInfo.rate);
        if (!appliedLineForeignNote) {
          appliedLineForeignNote = {
            cur: line.baseForeignCurrency,
            rate: fRateInfo.rate,
            date: fRateInfo.date,
          };
        }
      }
    }
    const lineNet = round2(qty * unitPrice);
    const vatRate = Number(line.vatRate ?? 21);
    const lineVat = round2(lineNet * (vatRate / 100));
    subtotal = round2(subtotal + lineNet);
    totalVAT = round2(totalVAT + lineVat);
    return {
      description: updatedDescription,
      quantity: qty,
      unitPrice,
      unit: line.unit || "buc",
      vatRate,
      total: lineNet,
      lineOrder: index,
    };
  });

  const total = round2(subtotal + totalVAT);
  const noteParts: string[] = [];
  if (tpl.notes && String(tpl.notes).trim()) {
    noteParts.push(String(tpl.notes).trim());
  }
  if (billInRonAtBnr && tplCurrency !== "RON") {
    noteParts.push(
      `Facturat în RON la cursul BNR din ${bnrRateDate}: 1 ${tplCurrency} = ${bnrRate.toFixed(4)} RON`
    );
  } else if (appliedLineForeignNote) {
    const fNote = appliedLineForeignNote as {
      cur: string;
      rate: number;
      date: string;
    };
    const alreadyHasBnrNote = noteParts.some((p) => /curs(?:ul)?\s+bnr/i.test(p));
    if (!alreadyHasBnrNote) {
      const parts = fNote.date.split("-");
      const roDate =
        parts.length === 3 ? `${parts[2]}.${parts[1]}.${parts[0]}` : fNote.date;
      noteParts.push(
        `Factură emisă la cursul BNR la data de ${roDate}: 1 ${fNote.cur} = ${fNote.rate.toFixed(4)} RON.`
      );
    }
  }

  const { iban: companyIBAN, bank: companyBank, tenant } =
    await resolveTenantDefaultIban(db, tenantId, effectiveCurrency);

  const clientCountry = String(tpl.clientCountry || "RO")
    .trim()
    .slice(0, 2)
    .toUpperCase() || "RO";
  const clientCUI = tpl.clientCUI ? String(tpl.clientCUI).trim() : null;
  const docKind: RecurringDocKind =
    tpl.docKind === "proforma" ? "proforma" : "invoice";

  let generatedId = 0;
  let generatedNumber = "";
  let emailSent = false;

  if (docKind === "proforma") {
    const proformaInserted = await tryInsertProformaIntoCommercialDocuments(
      db,
      tenantId,
      {
        series: tpl.series || "PROF",
        issueDate,
        dueDate,
        clientId: tpl.clientId ? Number(tpl.clientId) : null,
        clientName: String(tpl.clientName || "Client"),
        clientCUI,
        clientRegCom: tpl.clientRegCom ? String(tpl.clientRegCom).trim() : null,
        clientAddress: tpl.clientAddress ? String(tpl.clientAddress).trim() : null,
        clientCity: tpl.clientCity ? String(tpl.clientCity).trim() : null,
        clientCountry,
        clientEmail: tpl.clientEmail ? String(tpl.clientEmail).trim() : null,
        currency: effectiveCurrency,
        subtotal,
        totalVAT,
        total,
        notes: noteParts.join(" · ") || null,
        companyIBAN: companyIBAN || null,
        companyBank: companyBank || null,
        lines: computedLines,
      }
    );

    if (proformaInserted) {
      generatedId = proformaInserted.id;
      generatedNumber = proformaInserted.number;
    }
  }

  if (!generatedId) {
    const seriesForEmit =
      docKind === "proforma"
        ? String(tpl.series || "PROF").trim().toUpperCase()
        : String(tpl.series || "FACT").trim().toUpperCase();
    const { series, number } = await computeNextTenantDocumentNumber(
      db,
      tenantId,
      seriesForEmit
    );

    const isExternal =
      clientCountry !== "RO" ||
      (effectiveCurrency !== "RON" && clientCountry !== "RO") ||
      Boolean(clientCUI && /^[A-Za-z]{2}/.test(clientCUI) && !/^RO/i.test(clientCUI));

    const createAsDraft =
      docKind === "proforma" || Number(tpl.createAsDraft) === 1;
    const finalNotes =
      docKind === "proforma"
        ? ["[PROFORMĂ]", ...noteParts].filter(Boolean).join(" · ")
        : noteParts.join(" · ") || null;

    const [inserted] = await db
      .insert(emittedInvoices)
      .values({
        tenantId,
        number,
        series,
        clientId: tpl.clientId ? Number(tpl.clientId) : null,
        clientName: String(tpl.clientName || "Client").trim(),
        clientCUI,
        clientRegCom: tpl.clientRegCom ? String(tpl.clientRegCom).trim() : null,
        clientAddress: tpl.clientAddress ? String(tpl.clientAddress).trim() : null,
        clientCity: tpl.clientCity ? String(tpl.clientCity).trim() : null,
        clientCountry,
        clientEmail: tpl.clientEmail ? String(tpl.clientEmail).trim() : null,
        issueDate,
        dueDate,
        subtotal: subtotal.toFixed(2),
        totalVAT: totalVAT.toFixed(2),
        total: total.toFixed(2),
        currency: effectiveCurrency,
        companyIBAN: companyIBAN || null,
        companyBank: companyBank || null,
        status: createAsDraft ? "draft" : "sent",
        notes: finalNotes,
        spvStatus: isExternal ? "extern" : "nesincronizat",
      } as any)
      .$returningId();

    generatedId = inserted.id;
    generatedNumber = number;

    await db.insert(emittedInvoiceLines).values(
      computedLines.map((l) => ({
        emittedInvoiceId: generatedId,
        description: l.description,
        quantity: String(l.quantity),
        unitPrice: l.unitPrice.toFixed(2),
        unit: l.unit,
        vatRate: l.vatRate.toFixed(2),
        total: l.total.toFixed(2),
        lineOrder: l.lineOrder,
      })) as any
    );

    if (tenant && docKind === "invoice") {
      try {
        const xml = generateUblXml(
          {
            id: generatedId,
            tenantId,
            number,
            clientName: String(tpl.clientName || "Client"),
            clientCUI,
            clientAddress: tpl.clientAddress || null,
            clientCity: tpl.clientCity || null,
            clientCountry,
            clientEmail: tpl.clientEmail || null,
            issueDate,
            dueDate,
            subtotal: subtotal.toFixed(2),
            totalVAT: totalVAT.toFixed(2),
            total: total.toFixed(2),
            currency: effectiveCurrency,
            companyIBAN: companyIBAN || null,
            companyBank: companyBank || null,
          } as any,
          computedLines.map((l) => ({
            description: l.description,
            quantity: String(l.quantity),
            unitPrice: l.unitPrice.toFixed(2),
            unit: l.unit,
            vatRate: l.vatRate.toFixed(2),
            total: l.total.toFixed(2),
            lineOrder: l.lineOrder,
          })) as any,
          tenant,
          billInRonAtBnr ? 1 : bnrRate
        );
        await db
          .update(emittedInvoices)
          .set({ rawXml: xml })
          .where(
            and(
              eq(emittedInvoices.id, generatedId),
              eq(emittedInvoices.tenantId, tenantId)
            )
          );
      } catch (xmlErr) {
        console.warn("[BillingAutomation] UBL XML generation skipped:", xmlErr);
      }
    }

    if (
      !createAsDraft &&
      Number(tpl.autoSendEmail) === 1 &&
      tpl.clientEmail &&
      String(tpl.clientEmail).includes("@")
    ) {
      try {
        const pdfPkg = await generateEmittedInvoicePdfBuffer(generatedId, tenantId);
        const emailRes = await sendInvoiceEmail({
          invoiceStatus: "sent",
          apiKey: pdfPkg.tenantBrevoApiKey,
          toEmail: String(tpl.clientEmail).trim(),
          toName: String(tpl.clientName || "").trim(),
          representativeName: pdfPkg.representativeName,
          invoiceNumber: generatedNumber,
          invoiceDate: issueDate,
          dueDate,
          total,
          currency: effectiveCurrency,
          pdfBuffer: pdfPkg.buffer,
          filename: pdfPkg.filename,
          companyName: pdfPkg.tenant?.name,
          companyEmail: pdfPkg.tenant?.email,
          companyIBAN: companyIBAN || undefined,
          companyBank: companyBank || undefined,
          tenantLogoBase64: pdfPkg.tenantLogoBase64,
          isForeign: pdfPkg.isForeign,
          clientCountry,
        });
        emailSent = emailRes.success;

        await db.insert(emailLogs).values({
          tenantId,
          invoiceId: generatedId,
          invoiceNumber: generatedNumber,
          recipientEmail: String(tpl.clientEmail).trim(),
          recipientName: String(tpl.clientName || "").trim(),
          subject: `Factura fiscală ${generatedNumber} - ${pdfPkg.tenant?.name || "Companie"}`,
          status: emailRes.success ? "trimis" : "eroare",
          messageId: emailRes.messageId || null,
          error: emailRes.error || null,
          htmlContent: emailRes.htmlContent || null,
          sentAt: new Date(),
        });
      } catch (mailErr) {
        console.warn("[BillingAutomation] Auto-send email error:", mailErr);
      }
    }
  }

  const baseForNext =
    tpl.nextRunDate && String(tpl.nextRunDate) > issueDate
      ? String(tpl.nextRunDate)
      : issueDate;
  const nextRunDate = computeNextRecurringDate(
    baseForNext,
    (tpl.frequency || "monthly") as RecurringFrequency,
    Number(tpl.dayOfMonth || 1)
  );
  const endDate = tpl.endDate ? String(tpl.endDate).trim() : "";
  const nextActive =
    endDate && /^\d{4}-\d{2}-\d{2}$/.test(endDate) && nextRunDate > endDate
      ? 0
      : Number(tpl.isActive ?? 1);

  await db.execute(sql`
    UPDATE recurringInvoiceTemplates
    SET nextRunDate = ${nextRunDate},
        lastRunAt = CURRENT_TIMESTAMP,
        lastGeneratedId = ${generatedId},
        lastGeneratedNumber = ${generatedNumber},
        runsCount = COALESCE(runsCount, 0) + 1,
        isActive = ${nextActive}
    WHERE id = ${templateId} AND tenantId = ${tenantId}
  `);

  return {
    templateId,
    generatedId,
    generatedNumber,
    docKind,
    issueDate,
    dueDate,
    total,
    currency: effectiveCurrency,
    bnrRate: billInRonAtBnr && tplCurrency !== "RON" ? bnrRate : null,
    nextRunDate,
    emailSent,
  };
}

// ─── 6. Polite Romanian Payment Reminders & Scheduled Runner ──────────────────

async function dispatchPolitePaymentReminderEmail(params: {
  db: any;
  tenantId: number;
  emittedInvoiceId: number;
  stageKey: string;
  remainingAmount: number;
  paidAmount: number;
  daysDelta: number; // positive = overdue days, negative/0 = days before due
  ccAccountant?: boolean;
  customFooter?: string | null;
}): Promise<{ success: boolean; recipientEmail: string; error?: string }> {
  const {
    db,
    tenantId,
    emittedInvoiceId,
    stageKey,
    remainingAmount,
    paidAmount,
    daysDelta,
    ccAccountant,
    customFooter,
  } = params;

  const pdfPkg = await generateEmittedInvoicePdfBuffer(emittedInvoiceId, tenantId);
  const inv = pdfPkg.invoice;

  let recipientEmail = String(inv.clientEmail || "").trim();
  if (!recipientEmail && inv.clientId) {
    const [cl] = await db
      .select({ email: clients.email })
      .from(clients)
      .where(and(eq(clients.id, inv.clientId), eq(clients.tenantId, tenantId)))
      .limit(1);
    if (cl?.email) recipientEmail = String(cl.email).trim();
  }

  if (!recipientEmail || !recipientEmail.includes("@")) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Clientul nu are o adresă de email configurată. Completează emailul pe factură sau în fișa clientului.",
    });
  }

  const settings = parseSettingsJson(pdfPkg.tenant?.settings);
  const accountantEmail =
    ccAccountant && settings.accountantEmail && String(settings.accountantEmail).includes("@")
      ? String(settings.accountantEmail).trim()
      : undefined;

  const { iban } = await resolveTenantDefaultIban(
    db,
    tenantId,
    inv.currency || "RON"
  );
  const companyName = String(pdfPkg.tenant?.name || "Companie");
  const currency = String(inv.currency || "RON").toUpperCase();
  const invNumber = String(inv.number || `FACT-${inv.id}`);
  const dueDate = String(inv.dueDate || inv.issueDate || "");

  const isOverdue = daysDelta > 0;
  const subject = isOverdue
    ? `Memento plată scadentă: Factura ${invNumber} — ${companyName}`
    : `Reamintire scadență apropiată: Factura ${invNumber} — ${companyName}`;

  const introLine = isOverdue
    ? `Vă transmitem o reamintire politicoasă privind factura ${invNumber}, a cărei scadență (${dueDate}) a fost depășită cu ${daysDelta} ${daysDelta === 1 ? "zi" : "zile"}.`
    : daysDelta === 0
      ? `Vă reamintim cu amabilitate că factura ${invNumber} are scadența astăzi (${dueDate}).`
      : `Vă reamintim cu amabilitate că factura ${invNumber} devine scadentă la data de ${dueDate}.`;

  const partialNote =
    paidAmount > 0.01
      ? ` Până în prezent am înregistrat încasări în valoare de ${paidAmount.toFixed(2)} ${currency}, restul rămas de achitat fiind ${remainingAmount.toFixed(2)} ${currency}.`
      : ` Suma de plată este ${remainingAmount.toFixed(2)} ${currency}.`;

  const footerNote = customFooter
    ? `\n\n${String(customFooter).trim()}`
    : "\n\nDacă ați efectuat deja plata în ultimele ore, vă mulțumim și vă rugăm să ignorați acest mesaj.";

  const customMessage = `${introLine}${partialNote}${footerNote}`;

  const htmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', sans-serif; max-width: 600px; margin: 0 auto; padding: 28px; background: #ffffff; border: 1px solid #e5e5ea; border-radius: 16px; color: #1d1d1f;">
      <div style="font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.06em; color: ${isOverdue ? "#d70015" : "#0066cc"}; margin-bottom: 6px;">
        ${isOverdue ? "Memento plată restantă" : "Reamintire scadență"}
      </div>
      <h2 style="margin: 0 0 14px 0; font-size: 20px; font-weight: 700; color: #1d1d1f;">
        Factura ${escapeHtml(invNumber)}
      </h2>
      <p style="font-size: 14px; line-height: 1.55; color: #3a3a3c; margin: 0 0 18px 0;">
        Stimate partener <strong>${escapeHtml(inv.clientName || "")}</strong>,<br/><br/>
        ${escapeHtml(introLine)}${escapeHtml(partialNote)}
      </p>
      <div style="background: #f5f5f7; border-radius: 12px; padding: 16px; margin-bottom: 18px; font-size: 13.5px;">
        <div style="display: flex; justify-content: space-between; margin-bottom: 6px;">
          <span style="color: #636366;">Număr factură:</span>
          <strong>${escapeHtml(invNumber)}</strong>
        </div>
        <div style="display: flex; justify-content: space-between; margin-bottom: 6px;">
          <span style="color: #636366;">Scadență:</span>
          <strong>${escapeHtml(dueDate)}</strong>
        </div>
        <div style="display: flex; justify-content: space-between; margin-bottom: 6px;">
          <span style="color: #636366;">Rest de plată:</span>
          <strong style="color: #1d1d1f; font-size: 15px;">${remainingAmount.toFixed(2)} ${escapeHtml(currency)}</strong>
        </div>
        ${
          iban
            ? `<div style="display: flex; justify-content: space-between; margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(0,0,0,0.07);">
                <span style="color: #636366;">IBAN ${escapeHtml(companyName)}:</span>
                <strong>${escapeHtml(iban)}</strong>
              </div>`
            : ""
        }
      </div>
      <p style="font-size: 13px; line-height: 1.5; color: #636366; margin: 0;">
        Factura în format PDF este atașată acestui email.${escapeHtml(footerNote)}
      </p>
      <div style="margin-top: 22px; padding-top: 14px; border-top: 1px solid #e5e5ea; font-size: 12.5px; color: #8e8e93;">
        Cu stimă,<br/>
        <strong style="color: #1d1d1f;">${escapeHtml(companyName)}</strong>
      </div>
    </div>
  `;

  let sentOk = false;
  let messageId: string | undefined;
  let sendErr: string | undefined;

  const resendKey = String(process.env.RESEND_API_KEY || "").trim();
  if (resendKey) {
    try {
      const resend = new Resend(resendKey);
      const fromAddr =
        String(process.env.EMAIL_FROM || "").trim() ||
        `${companyName} <onboarding@resend.dev>`;
      const res = await resend.emails.send({
        from: fromAddr,
        to: [recipientEmail],
        cc: accountantEmail ? [accountantEmail] : undefined,
        replyTo: pdfPkg.tenant?.email || undefined,
        subject,
        html: htmlBody,
        attachments: [
          {
            filename: pdfPkg.filename,
            content: pdfPkg.buffer,
          },
        ],
      });
      if ((res as any)?.error) {
        sendErr = String((res as any).error?.message || "Eroare Resend");
      } else {
        sentOk = true;
        messageId = (res as any)?.data?.id;
      }
    } catch (e: any) {
      sendErr = e?.message || "Eroare Resend";
    }
  }

  if (!sentOk) {
    const brevoRes = await sendInvoiceEmail({
      invoiceStatus: "sent",
      apiKey: pdfPkg.tenantBrevoApiKey,
      toEmail: recipientEmail,
      toName: String(inv.clientName || "").trim(),
      representativeName: pdfPkg.representativeName,
      invoiceNumber: invNumber,
      invoiceDate: String(inv.issueDate || ""),
      dueDate,
      total: remainingAmount,
      currency,
      pdfBuffer: pdfPkg.buffer,
      filename: pdfPkg.filename,
      companyName,
      companyEmail: pdfPkg.tenant?.email,
      companyIBAN: iban || undefined,
      tenantLogoBase64: pdfPkg.tenantLogoBase64,
      customMessage,
      badgeText: isOverdue ? "MEMENTO PLATĂ" : "SCADENȚĂ APROPIATĂ",
      isForeign: pdfPkg.isForeign,
      clientCountry: pdfPkg.clientCountry,
    });
    sentOk = brevoRes.success;
    messageId = brevoRes.messageId || messageId;
    sendErr = brevoRes.success ? undefined : brevoRes.error || sendErr;
  }

  try {
    await db.insert(emailLogs).values({
      tenantId,
      invoiceId: emittedInvoiceId,
      invoiceNumber: invNumber,
      recipientEmail,
      recipientName: String(inv.clientName || ""),
      subject,
      status: sentOk ? "trimis" : "eroare",
      messageId: messageId || null,
      error: sendErr || null,
      htmlContent: htmlBody,
      sentAt: new Date(),
    });
  } catch {}

  const logStatus = sentOk ? "sent" : "failed";
  await db.execute(sql`
    INSERT INTO paymentReminderLogs (tenantId, emittedInvoiceId, stageKey, recipientEmail, status)
    VALUES (${tenantId}, ${emittedInvoiceId}, ${stageKey}, ${recipientEmail}, ${logStatus})
    ON DUPLICATE KEY UPDATE
      status = VALUES(status),
      recipientEmail = VALUES(recipientEmail),
      sentAt = CURRENT_TIMESTAMP
  `);

  return { success: sentOk, recipientEmail, error: sendErr };
}

export async function sendManualPaymentReminder(
  db: any,
  tenantId: number,
  emittedInvoiceId: number
) {
  await ensureBillingAutomationTables(db);
  const paymentState = await getInvoicePaymentsForTarget(
    db,
    tenantId,
    "emitted",
    emittedInvoiceId
  );

  if (paymentState.progress.state === "paid") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Factura este deja încasată integral.",
    });
  }

  const [inv] = await db
    .select({
      dueDate: emittedInvoices.dueDate,
      issueDate: emittedInvoices.issueDate,
    })
    .from(emittedInvoices)
    .where(
      and(
        eq(emittedInvoices.id, emittedInvoiceId),
        eq(emittedInvoices.tenantId, tenantId)
      )
    )
    .limit(1);

  const cfgRes = await db.execute(sql`
    SELECT ccAccountant, customFooter
    FROM paymentReminderConfigs
    WHERE tenantId = ${tenantId}
    LIMIT 1
  `);
  const cfg = unwrapSqlRows<any>(cfgRes)[0];

  const today = todayIsoBucharest();
  const due = normalizeIsoDate(inv?.dueDate || inv?.issueDate || today, today);
  const daysDelta = diffDaysIso(due, today);
  const stageKey = `manual_${today}`;

  const res = await dispatchPolitePaymentReminderEmail({
    db,
    tenantId,
    emittedInvoiceId,
    stageKey,
    remainingAmount: paymentState.progress.remainingAmount,
    paidAmount: paymentState.progress.paidAmount,
    daysDelta,
    ccAccountant: Number(cfg?.ccAccountant || 0) === 1,
    customFooter: cfg?.customFooter || null,
  });

  if (!res.success) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: res.error || "Eroare la trimiterea mementoului de plată.",
    });
  }

  return res;
}

export async function runDueRecurringTemplatesForAllTenants(): Promise<{
  processed: number;
  generated: number;
  errors: number;
}> {
  const db = await getDb();
  if (!db) return { processed: 0, generated: 0, errors: 0 };
  await ensureBillingAutomationTables(db);

  const today = todayIsoBucharest();
  const dueRes = await db.execute(sql`
    SELECT id, tenantId
    FROM recurringInvoiceTemplates
    WHERE isActive = 1
      AND nextRunDate <= ${today}
      AND (endDate IS NULL OR endDate = '' OR nextRunDate <= endDate)
    ORDER BY nextRunDate ASC, id ASC
  `);
  const dueTemplates = unwrapSqlRows<{ id: number; tenantId: number }>(dueRes);

  let generated = 0;
  let errors = 0;
  for (const row of dueTemplates) {
    try {
      await executeRecurringTemplateNow(
        db,
        Number(row.tenantId),
        Number(row.id)
      );
      generated++;
    } catch (err) {
      errors++;
      console.warn(
        `[BillingAutomation] Failed recurring template #${row.id} (tenant ${row.tenantId}):`,
        err
      );
    }
  }

  return { processed: dueTemplates.length, generated, errors };
}

export async function runDuePaymentRemindersForAllTenants(): Promise<{
  checkedTenants: number;
  sent: number;
}> {
  const db = await getDb();
  if (!db) return { checkedTenants: 0, sent: 0 };
  await ensureBillingAutomationTables(db);

  const cfgRes = await db.execute(sql`
    SELECT tenantId, remindBeforeDays, overdueDaysCsv, ccAccountant, customFooter
    FROM paymentReminderConfigs
    WHERE enabled = 1
  `);
  const configs = unwrapSqlRows<any>(cfgRes);
  const today = todayIsoBucharest();
  let sent = 0;

  for (const cfg of configs) {
    const tenantId = Number(cfg.tenantId);
    if (!tenantId) continue;

    const beforeDays = Math.max(0, Number(cfg.remindBeforeDays ?? 2));
    const overdueList = String(cfg.overdueDaysCsv || "3,7,15")
      .split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0);

    const progressMap = await getTenantPaymentProgressMap(db, tenantId);
    const openInvoices = await db
      .select()
      .from(emittedInvoices)
      .where(eq(emittedInvoices.tenantId, tenantId));

    const existingLogsRes = await db.execute(sql`
      SELECT emittedInvoiceId, stageKey
      FROM paymentReminderLogs
      WHERE tenantId = ${tenantId} AND status = 'sent'
    `);
    const sentStageSet = new Set<string>(
      unwrapSqlRows<any>(existingLogsRes).map(
        (l) => `${Number(l.emittedInvoiceId)}:${String(l.stageKey)}`
      )
    );

    for (const inv of openInvoices) {
      if (
        inv.status === "draft" ||
        inv.status === "cancelled" ||
        inv.status === "paid"
      ) {
        continue;
      }
      if (!inv.dueDate || parseFloat(String(inv.total || "0")) <= 0) continue;

      const prog = progressMap[`emitted:${inv.id}`];
      if (!prog || prog.state === "paid" || prog.remainingAmount <= 0.05) {
        continue;
      }

      const due = normalizeIsoDate(inv.dueDate, today);
      const daysDelta = diffDaysIso(due, today); // >0 overdue, <0 before due

      let matchingStage: string | null = null;
      if (beforeDays > 0 && daysDelta === -beforeDays) {
        matchingStage = `before_${beforeDays}`;
      } else if (daysDelta > 0 && overdueList.includes(daysDelta)) {
        matchingStage = `overdue_${daysDelta}`;
      }

      if (!matchingStage) continue;
      if (sentStageSet.has(`${inv.id}:${matchingStage}`)) continue;

      try {
        const res = await dispatchPolitePaymentReminderEmail({
          db,
          tenantId,
          emittedInvoiceId: inv.id,
          stageKey: matchingStage,
          remainingAmount: prog.remainingAmount,
          paidAmount: prog.paidAmount,
          daysDelta,
          ccAccountant: Number(cfg.ccAccountant || 0) === 1,
          customFooter: cfg.customFooter || null,
        });
        if (res.success) {
          sent++;
          sentStageSet.add(`${inv.id}:${matchingStage}`);
        }
      } catch {}
    }
  }

  return { checkedTenants: configs.length, sent };
}

// ─── 7. Stripe Checkout Link per Tenant ───────────────────────────────────────

export async function createStripeCheckoutLinkForInvoice(
  db: any,
  tenantId: number,
  emittedInvoiceId: number,
  originUrl: string
): Promise<{
  url: string;
  sessionId: string;
  amount: number;
  currency: string;
}> {
  await ensureBillingAutomationTables(db);

  const cfgRes = await db.execute(sql`
    SELECT enableStripe, stripeSecretKey
    FROM tenantPaymentLinksConfig
    WHERE tenantId = ${tenantId}
    LIMIT 1
  `);
  const cfg = unwrapSqlRows<any>(cfgRes)[0];
  const secretKey = String(cfg?.stripeSecretKey || "").trim();

  if (!secretKey) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Cheia secretă Stripe nu este configurată pentru firma curentă. Deschide «Configurare QR & Stripe» pentru a adăuga Stripe Secret Key.",
    });
  }

  const paymentData = await getInvoicePaymentsForTarget(
    db,
    tenantId,
    "emitted",
    emittedInvoiceId
  );

  if (
    paymentData.progress.state === "paid" ||
    paymentData.progress.remainingAmount <= 0.05
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Factura este deja încasată integral.",
    });
  }

  const [inv] = await db
    .select()
    .from(emittedInvoices)
    .where(
      and(
        eq(emittedInvoices.id, emittedInvoiceId),
        eq(emittedInvoices.tenantId, tenantId)
      )
    )
    .limit(1);

  if (!inv) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Factura emisă nu a fost găsită pentru firma curentă.",
    });
  }

  const [tenant] = await db
    .select({ name: tenants.name })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const cleanOrigin =
    String(originUrl || "https://facturaspv.ro")
      .trim()
      .replace(/\/+$/, "") || "https://facturaspv.ro";
  const remaining = round2(paymentData.progress.remainingAmount);
  const unitAmountCents = Math.round(remaining * 100);
  const currency = String(inv.currency || "RON").trim().toLowerCase();

  const body = new URLSearchParams();
  body.set("mode", "payment");
  body.set(
    "success_url",
    `${cleanOrigin}/facturi-emise-nou?stripe=success&invoiceId=${emittedInvoiceId}`
  );
  body.set(
    "cancel_url",
    `${cleanOrigin}/facturi-emise-nou?stripe=cancel&invoiceId=${emittedInvoiceId}`
  );
  body.set("client_reference_id", `${tenantId}:${emittedInvoiceId}`);
  if (inv.clientEmail && String(inv.clientEmail).includes("@")) {
    body.set("customer_email", String(inv.clientEmail).trim());
  }
  body.set("line_items[0][quantity]", "1");
  body.set("line_items[0][price_data][currency]", currency);
  body.set("line_items[0][price_data][unit_amount]", String(unitAmountCents));
  body.set(
    "line_items[0][price_data][product_data][name]",
    `Factura ${inv.number} — ${tenant?.name || "Companie"}`
  );
  body.set("metadata[tenantId]", String(tenantId));
  body.set("metadata[emittedInvoiceId]", String(emittedInvoiceId));
  body.set("metadata[invoiceNumber]", String(inv.number || ""));

  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });

  const data: any = await res.json().catch(() => null);
  if (!res.ok || !data?.url || !data?.id) {
    const errMsg =
      data?.error?.message ||
      `Stripe API a returnat eroarea HTTP ${res.status}. Verifică cheia secretă Stripe.`;
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: errMsg,
    });
  }

  return {
    url: String(data.url),
    sessionId: String(data.id),
    amount: remaining,
    currency: currency.toUpperCase(),
  };
}

// ─── 7B. Owner Overdue Invoice Email Notifications & Bell Alerts ──────────────

export interface OwnerOverdueAlertConfigState {
  configured: boolean;
  emailEnabled: boolean;
  bellEnabled: boolean;
  recipientEmail: string;
  includeEmitted: boolean;
  includeReceivedSuppliers: boolean;
  remindBeforeDays: number;
  overdueDaysCsv: string;
  sendDailyDigestWhenOverdue: boolean;
  notifyOnNewSpvImport: boolean;
  notifyOnInvoicePaid: boolean;
  notifyOnSyncError: boolean;
  lastEmailSentAt: string | null;
  totalEmailsSentCount: number;
}

export interface UnpaidDueInvoiceAlertItem {
  invoiceKey: string;
  kind: "emitted" | "supplier";
  id: number;
  invoiceNumber: string;
  partnerName: string;
  issueDate: string;
  dueDate: string;
  daysDelta: number; // >0 = days overdue after dueDate, 0 = due today, <0 = days until dueDate
  total: number;
  remainingAmount: number;
  currency: string;
  href: string;
}

export interface TenantOverdueScanSnapshot {
  overdueEmitted: UnpaidDueInvoiceAlertItem[];
  overdueSuppliers: UnpaidDueInvoiceAlertItem[];
  dueSoonEmitted: UnpaidDueInvoiceAlertItem[];
  dueSoonSuppliers: UnpaidDueInvoiceAlertItem[];
  overdueEmittedCount: number;
  overdueSuppliersCount: number;
  dueSoonCount: number;
}

export function parseOverdueDaysThresholdList(
  csv: string | null | undefined,
  fallback: number[] = [1, 3, 7, 15, 30]
): number[] {
  const nums = String(csv || "")
    .split(/[,\s;]+/)
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0 && n <= 365);
  const uniqueSorted = Array.from(new Set(nums)).sort((a, b) => a - b);
  return uniqueSorted.length > 0 ? uniqueSorted : [...fallback];
}

export function normalizeOverdueDaysCsv(
  csv: string | null | undefined,
  fallback = "1,3,7,15,30"
): string {
  const list = parseOverdueDaysThresholdList(
    csv,
    fallback.split(",").map((n) => parseInt(n, 10))
  );
  return list.join(",");
}

async function resolveDefaultOwnerEmailForTenant(
  db: any,
  tenantId: number,
  fallbackUserEmail?: string | null
): Promise<string> {
  if (fallbackUserEmail && String(fallbackUserEmail).includes("@")) {
    return String(fallbackUserEmail).trim();
  }
  try {
    const [tRow] = await db
      .select({ email: tenants.email })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);
    if (tRow?.email && String(tRow.email).includes("@")) {
      return String(tRow.email).trim();
    }
  } catch {}
  try {
    const accRes = await db.execute(sql`
      SELECT a.email AS email
      FROM userTenants ut
      INNER JOIN accounts a ON a.id = ut.userId
      WHERE ut.tenantId = ${tenantId}
        AND ut.isActive = 1
        AND a.isActive = 1
      ORDER BY FIELD(ut.role, 'superadmin', 'admin', 'user', 'viewer'), ut.id ASC
      LIMIT 1
    `);
    const row = unwrapSqlRows<any>(accRes)[0];
    if (row?.email && String(row.email).includes("@")) {
      return String(row.email).trim();
    }
  } catch {}
  return "";
}

export async function getOwnerOverdueAlertConfig(
  db: any,
  tenantId: number,
  fallbackUserEmail?: string | null
): Promise<OwnerOverdueAlertConfigState> {
  await ensureBillingAutomationTables(db);

  const [cfgRes, cntRes, defaultEmail] = await Promise.all([
    db.execute(sql`
      SELECT *
      FROM ownerOverdueAlertConfigs
      WHERE tenantId = ${tenantId}
      LIMIT 1
    `),
    db.execute(sql`
      SELECT COUNT(DISTINCT DATE_FORMAT(sentAt, '%Y-%m-%d %H:%i')) AS cnt
      FROM ownerOverdueAlertLogs
      WHERE tenantId = ${tenantId} AND status = 'sent'
    `),
    resolveDefaultOwnerEmailForTenant(db, tenantId, fallbackUserEmail),
  ]);

  const cfg = unwrapSqlRows<any>(cfgRes)[0];
  const cntRow = unwrapSqlRows<any>(cntRes)[0];

  if (!cfg) {
    return {
      configured: false,
      emailEnabled: false,
      bellEnabled: true,
      recipientEmail: defaultEmail,
      includeEmitted: true,
      includeReceivedSuppliers: true,
      remindBeforeDays: 2,
      overdueDaysCsv: "1,3,7,15,30",
      sendDailyDigestWhenOverdue: false,
      notifyOnNewSpvImport: true,
      notifyOnInvoicePaid: true,
      notifyOnSyncError: true,
      lastEmailSentAt: null,
      totalEmailsSentCount: Number(cntRow?.cnt || 0),
    };
  }

  return {
    configured: true,
    emailEnabled: Number(cfg.emailEnabled ?? 1) === 1,
    bellEnabled: Number(cfg.bellEnabled ?? 1) === 1,
    recipientEmail:
      cfg.recipientEmail && String(cfg.recipientEmail).includes("@")
        ? String(cfg.recipientEmail).trim()
        : defaultEmail,
    includeEmitted: Number(cfg.includeEmitted ?? 1) === 1,
    includeReceivedSuppliers: Number(cfg.includeReceivedSuppliers ?? 1) === 1,
    remindBeforeDays: Math.max(0, Math.min(60, Number(cfg.remindBeforeDays ?? 2))),
    overdueDaysCsv: normalizeOverdueDaysCsv(cfg.overdueDaysCsv),
    sendDailyDigestWhenOverdue: Number(cfg.sendDailyDigestWhenOverdue ?? 0) === 1,
    notifyOnNewSpvImport: Number(cfg.notifyOnNewSpvImport ?? 1) === 1,
    notifyOnInvoicePaid: Number(cfg.notifyOnInvoicePaid ?? 1) === 1,
    notifyOnSyncError: Number(cfg.notifyOnSyncError ?? 1) === 1,
    lastEmailSentAt: cfg.lastEmailSentAt
      ? new Date(cfg.lastEmailSentAt).toISOString()
      : null,
    totalEmailsSentCount: Number(cntRow?.cnt || 0),
  };
}

export async function scanTenantUnpaidOverdueAndUpcomingInvoices(
  db: any,
  tenantId: number,
  opts?: {
    includeEmitted?: boolean;
    includeReceivedSuppliers?: boolean;
    remindBeforeDays?: number;
    todayOverride?: string;
  }
): Promise<TenantOverdueScanSnapshot> {
  await ensureBillingAutomationTables(db);
  const includeEmitted = opts?.includeEmitted !== false;
  const includeReceivedSuppliers = opts?.includeReceivedSuppliers !== false;
  const remindBeforeDays = Math.max(0, Number(opts?.remindBeforeDays ?? 2));
  const todayIso = opts?.todayOverride || todayIsoBucharest();
  const cutoff120Iso = addDaysIso(todayIso, -120);

  const [
    tenantRows,
    emittedRows,
    reInvRows,
    archiveRows,
    progressMap,
    bankMaps,
  ] = await Promise.all([
    db
      .select({ cui: tenants.cui })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1),
    includeEmitted
      ? db
          .select()
          .from(emittedInvoices)
          .where(eq(emittedInvoices.tenantId, tenantId))
      : Promise.resolve([]),
    includeEmitted
      ? db
          .select()
          .from(reInvoices)
          .where(eq(reInvoices.tenantId, tenantId))
      : Promise.resolve([]),
    includeReceivedSuppliers
      ? db
          .select()
          .from(invoiceArchive)
          .where(eq(invoiceArchive.tenantId, tenantId))
      : Promise.resolve([]),
    getTenantPaymentProgressMap(db, tenantId),
    getTenantBankReconciliationMaps(db, tenantId).catch(() => ({
      byInvoiceKey: new Map<string, any>(),
    })),
  ]);

  const byInvoiceKey = bankMaps.byInvoiceKey;
  const tenantCuiNorm = String(tenantRows[0]?.cui || "")
    .replace(/^RO/i, "")
    .replace(/\D/g, "");

  const overdueEmitted: UnpaidDueInvoiceAlertItem[] = [];
  const overdueSuppliers: UnpaidDueInvoiceAlertItem[] = [];
  const dueSoonEmitted: UnpaidDueInvoiceAlertItem[] = [];
  const dueSoonSuppliers: UnpaidDueInvoiceAlertItem[] = [];

  for (const inv of emittedRows as any[]) {
    const isActuallySent =
      inv.status === "draft" &&
      (Boolean(inv.spvIndex) ||
        inv.spvStatus === "validat" ||
        inv.spvStatus === "in_procesare");
    const effectiveStatus = isActuallySent
      ? "sent"
      : String(inv.status || "sent");
    if (
      effectiveStatus === "draft" ||
      effectiveStatus === "cancelled" ||
      effectiveStatus === "paid"
    ) {
      continue;
    }
    if (byInvoiceKey.has(`emitted:${inv.id}`)) continue;

    const total = Math.abs(parseFloat(String(inv.total || "0")) || 0);
    if (total <= 0.05) continue;

    const prog = progressMap[`emitted:${inv.id}`];
    if (prog && (prog.state === "paid" || prog.remainingAmount <= 0.05)) {
      continue;
    }
    const remainingAmount = round2(prog ? prog.remainingAmount : total);
    if (!inv.dueDate) continue;

    const issueIso = normalizeIsoDate(inv.issueDate, todayIso);
    const dueIso = normalizeIsoDate(inv.dueDate, issueIso);
    const daysDelta = diffDaysIso(dueIso, todayIso);

    const seriesPrefix = inv.series ? `${inv.series} ` : "";
    const invoiceNumber = String(inv.number || "").startsWith(
      String(inv.series || "___")
    )
      ? String(inv.number)
      : `${seriesPrefix}${inv.number || inv.id}`.trim();

    const item: UnpaidDueInvoiceAlertItem = {
      invoiceKey: `emitted:${inv.id}`,
      kind: "emitted",
      id: Number(inv.id),
      invoiceNumber,
      partnerName: String(inv.clientName || "Client").trim(),
      issueDate: issueIso,
      dueDate: dueIso,
      daysDelta,
      total,
      remainingAmount,
      currency: String(inv.currency || "RON").trim().toUpperCase(),
      href: `/facturi-emise-nou/view/${inv.id}`,
    };

    if (daysDelta > 0) {
      overdueEmitted.push(item);
    } else if (daysDelta <= 0 && Math.abs(daysDelta) <= remindBeforeDays) {
      dueSoonEmitted.push(item);
    }
  }

  for (const rInv of reInvRows as any[]) {
    const isActuallySent =
      rInv.status === "draft" &&
      (Boolean(rInv.spvIndex) ||
        rInv.spvStatus === "validat" ||
        rInv.spvStatus === "in_procesare");
    const effectiveStatus = isActuallySent
      ? "sent"
      : String(rInv.status || "sent");
    if (
      effectiveStatus === "draft" ||
      effectiveStatus === "cancelled" ||
      effectiveStatus === "paid"
    ) {
      continue;
    }
    if (byInvoiceKey.has(`reinvoice:${rInv.id}`)) continue;

    const total = Math.abs(parseFloat(String(rInv.total || "0")) || 0);
    if (total <= 0.05 || !rInv.dueDate) continue;

    const issueIso = normalizeIsoDate(rInv.issueDate, todayIso);
    const dueIso = normalizeIsoDate(rInv.dueDate, issueIso);
    const daysDelta = diffDaysIso(dueIso, todayIso);

    const item: UnpaidDueInvoiceAlertItem = {
      invoiceKey: `reinvoice:${rInv.id}`,
      kind: "emitted",
      id: Number(rInv.id),
      invoiceNumber: String(rInv.number || `REF-${rInv.id}`),
      partnerName: String(rInv.clientName || "Client").trim(),
      issueDate: issueIso,
      dueDate: dueIso,
      daysDelta,
      total,
      remainingAmount: total,
      currency: String(rInv.currency || "RON").trim().toUpperCase(),
      href: `/re-facturi/${rInv.id}`,
    };

    if (daysDelta > 0) {
      overdueEmitted.push(item);
    } else if (daysDelta <= 0 && Math.abs(daysDelta) <= remindBeforeDays) {
      dueSoonEmitted.push(item);
    }
  }

  for (const arch of archiveRows as any[]) {
    if (arch.direction === "out") continue;
    const supCuiNorm = String(arch.supplierCUI || "")
      .replace(/^RO/i, "")
      .replace(/\D/g, "");
    if (tenantCuiNorm && supCuiNorm && supCuiNorm === tenantCuiNorm) continue;

    if (
      arch.status === "processed" ||
      arch.status === "archived" ||
      arch.status === "refactured"
    ) {
      continue;
    }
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

    const total = Math.abs(parseFloat(String(arch.total || "0")) || 0);
    if (total <= 0.05 || !arch.dueDate) continue;

    const issueIso = normalizeIsoDate(arch.issueDate, todayIso);
    if (issueIso < cutoff120Iso) continue;
    const dueIso = normalizeIsoDate(arch.dueDate, issueIso);
    // Skip supplier docs where dueDate equals issueDate unless strictly greater or valid invoice term
    const daysDelta = diffDaysIso(dueIso, todayIso);

    const prog = progressMap[`received:${arch.id}`];
    if (prog && (prog.state === "paid" || prog.remainingAmount <= 0.05)) {
      continue;
    }
    const remainingAmount = round2(prog ? prog.remainingAmount : total);

    const item: UnpaidDueInvoiceAlertItem = {
      invoiceKey: `archive:${arch.id}`,
      kind: "supplier",
      id: Number(arch.id),
      invoiceNumber: String(arch.invoiceNumber || `FURN-${arch.id}`),
      partnerName: String(arch.supplierName || "Furnizor").trim(),
      issueDate: issueIso,
      dueDate: dueIso,
      daysDelta,
      total,
      remainingAmount,
      currency: String(arch.currency || "RON").trim().toUpperCase(),
      href: `/facturi?tab=received`,
    };

    if (daysDelta > 0) {
      overdueSuppliers.push(item);
    } else if (daysDelta <= 0 && Math.abs(daysDelta) <= remindBeforeDays) {
      dueSoonSuppliers.push(item);
    }
  }

  overdueEmitted.sort((a, b) => b.daysDelta - a.daysDelta || b.remainingAmount - a.remainingAmount);
  overdueSuppliers.sort((a, b) => b.daysDelta - a.daysDelta || b.remainingAmount - a.remainingAmount);
  dueSoonEmitted.sort((a, b) => b.daysDelta - a.daysDelta);
  dueSoonSuppliers.sort((a, b) => b.daysDelta - a.daysDelta);

  return {
    overdueEmitted,
    overdueSuppliers,
    dueSoonEmitted,
    dueSoonSuppliers,
    overdueEmittedCount: overdueEmitted.length,
    overdueSuppliersCount: overdueSuppliers.length,
    dueSoonCount: dueSoonEmitted.length + dueSoonSuppliers.length,
  };
}

export async function syncTenantOverdueSmartAlerts(
  db: any,
  tenantId: number,
  cfg?: OwnerOverdueAlertConfigState,
  scan?: TenantOverdueScanSnapshot
): Promise<void> {
  if (!db || !tenantId) return;
  const resolvedCfg = cfg || (await getOwnerOverdueAlertConfig(db, tenantId));

  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS tenantSmartAlerts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenantId INT NOT NULL,
        alertKey VARCHAR(160) NOT NULL,
        category VARCHAR(32) NOT NULL,
        severity VARCHAR(16) NOT NULL DEFAULT 'warning',
        title VARCHAR(255) NOT NULL,
        summary VARCHAR(500) NOT NULL,
        targetHref VARCHAR(255) NOT NULL,
        isRead TINYINT(1) NOT NULL DEFAULT 0,
        createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_tenant_smart_alert (tenantId, alertKey),
        INDEX idx_tenant_smart_unread (tenantId, isRead)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
  } catch {}

  const alertKey = "overdue_invoices_digest";
  if (!resolvedCfg.bellEnabled) {
    try {
      await db.execute(sql`
        DELETE FROM tenantSmartAlerts
        WHERE tenantId = ${tenantId} AND alertKey = ${alertKey}
      `);
    } catch {}
    return;
  }

  const snapshot =
    scan ||
    (await scanTenantUnpaidOverdueAndUpcomingInvoices(db, tenantId, {
      includeEmitted: resolvedCfg.includeEmitted,
      includeReceivedSuppliers: resolvedCfg.includeReceivedSuppliers,
      remindBeforeDays: resolvedCfg.remindBeforeDays,
    }));

  const totalOverdue =
    snapshot.overdueEmittedCount + snapshot.overdueSuppliersCount;
  if (totalOverdue === 0) {
    try {
      await db.execute(sql`
        DELETE FROM tenantSmartAlerts
        WHERE tenantId = ${tenantId} AND alertKey = ${alertKey}
      `);
    } catch {}
    return;
  }

  const parts: string[] = [];
  if (snapshot.overdueEmittedCount > 0) {
    parts.push(
      `${snapshot.overdueEmittedCount} ${snapshot.overdueEmittedCount === 1 ? "factură emisă neîncasată" : "facturi emise neîncasate"}`
    );
  }
  if (snapshot.overdueSuppliersCount > 0) {
    parts.push(
      `${snapshot.overdueSuppliersCount} ${snapshot.overdueSuppliersCount === 1 ? "factură furnizor scadentă" : "facturi furnizori scadente"}`
    );
  }
  const topSample = [
    ...snapshot.overdueEmitted.slice(0, 2),
    ...snapshot.overdueSuppliers.slice(0, 2),
  ]
    .slice(0, 2)
    .map(
      (it) =>
        `${it.invoiceNumber} (${it.partnerName}, +${it.daysDelta}z, ${it.remainingAmount.toFixed(2)} ${it.currency})`
    )
    .join(" · ");

  const maxOverdue = Math.max(
    snapshot.overdueEmitted[0]?.daysDelta || 0,
    snapshot.overdueSuppliers[0]?.daysDelta || 0
  );
  const severity = maxOverdue >= 15 ? "critical" : "warning";
  const title = `Scadențe depășite: ${parts.join(" + ")}`;
  const summary = topSample
    ? `${topSample}. Verifică încasările sau trimite memento.`
    : "Există facturi care au depășit termenul de scadență și nu figurează achitate.";
  const targetHref =
    snapshot.overdueEmittedCount > 0
      ? "/pnl-si-creante?tab=receivables"
      : "/facturi";

  try {
    await db.execute(sql`
      INSERT INTO tenantSmartAlerts (tenantId, alertKey, category, severity, title, summary, targetHref, isRead)
      VALUES (${tenantId}, ${alertKey}, 'overdue_invoice', ${severity}, ${title.slice(0, 250)}, ${summary.slice(0, 490)}, ${targetHref}, 0)
      ON DUPLICATE KEY UPDATE
        isRead = IF(summary = VALUES(summary), isRead, 0),
        severity = VALUES(severity),
        title = VALUES(title),
        summary = VALUES(summary),
        targetHref = VALUES(targetHref),
        updatedAt = CURRENT_TIMESTAMP
    `);
  } catch {}
}

function formatRoDateShort(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  if (!m) return String(iso || "");
  return `${m[3]}.${m[2]}.${m[1]}`;
}

function formatRoMoney(val: number, cur: string): string {
  return `${Number(val || 0).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} ${cur}`;
}

async function sendRawSystemHtmlEmail(params: {
  toEmail: string;
  subject: string;
  htmlBody: string;
  senderName: string;
  replyTo?: string | null;
  tenantBrevoApiKey?: string | null;
}): Promise<{ success: boolean; messageId?: string; error?: string }> {
  const resendKey = String(process.env.RESEND_API_KEY || "").trim();
  let lastError: string | undefined;

  if (resendKey && !resendKey.startsWith("re_dummy")) {
    try {
      const resend = new Resend(resendKey);
      const envFrom = String(process.env.EMAIL_FROM || "").trim();
      const fromAddr = envFrom
        ? envFrom.includes("<")
          ? envFrom
          : `${params.senderName} <${envFrom}>`
        : `${params.senderName} <no-reply@facturaspv.ro>`;

      const res = await resend.emails.send({
        from: fromAddr,
        to: [params.toEmail],
        replyTo: params.replyTo || undefined,
        subject: params.subject,
        html: params.htmlBody,
      });

      if ((res as any)?.error) {
        lastError = String((res as any).error?.message || "Eroare Resend");
      } else {
        return {
          success: true,
          messageId: (res as any)?.data?.id,
        };
      }
    } catch (err: any) {
      lastError = err?.message || "Eroare Resend";
    }
  }

  const brevoKey =
    String(params.tenantBrevoApiKey || "").trim() ||
    String(process.env.BREVO_API_KEY || "").trim();
  if (brevoKey) {
    try {
      const senderEmail =
        String(process.env.BREVO_SENDER_EMAIL || "").trim() ||
        String(process.env.EMAIL_FROM || "").trim() ||
        "no-reply@facturaspv.ro";
      const res = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          "api-key": brevoKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          sender: { name: params.senderName, email: senderEmail },
          to: [{ email: params.toEmail }],
          ...(params.replyTo ? { replyTo: { email: params.replyTo } } : {}),
          subject: params.subject,
          htmlContent: params.htmlBody,
        }),
      });
      const data: any = await res.json().catch(() => null);
      if (res.ok) {
        return { success: true, messageId: data?.messageId };
      }
      lastError = data?.message || `Brevo HTTP ${res.status}`;
    } catch (err: any) {
      lastError = err?.message || lastError;
    }
  }

  return {
    success: false,
    error: lastError || "Niciun serviciu email (Resend / Brevo) disponibil.",
  };
}

function buildOwnerOverdueDigestHtml(params: {
  companyName: string;
  appOrigin: string;
  overdueEmitted: UnpaidDueInvoiceAlertItem[];
  overdueSuppliers: UnpaidDueInvoiceAlertItem[];
  dueSoon: UnpaidDueInvoiceAlertItem[];
  isManualTest: boolean;
}): { subject: string; htmlBody: string } {
  const totalOverdue =
    params.overdueEmitted.length + params.overdueSuppliers.length;
  const subject =
    totalOverdue > 0
      ? `Alertă scadențe depășite (${totalOverdue} ${totalOverdue === 1 ? "factură neachitată" : "facturi neachitate"}) — ${params.companyName}`
      : params.dueSoon.length > 0
        ? `Reamintire scadențe apropiate (${params.dueSoon.length}) — ${params.companyName}`
        : `Raport scadențe facturi: 0 restanțe — ${params.companyName}`;

  const renderRows = (items: UnpaidDueInvoiceAlertItem[], accentHex: string) =>
    items
      .slice(0, 25)
      .map((it) => {
        const badge =
          it.daysDelta > 0
            ? `+${it.daysDelta} ${it.daysDelta === 1 ? "zi" : "zile"}`
            : it.daysDelta === 0
              ? "Scadentă azi"
              : `în ${Math.abs(it.daysDelta)} zile`;
        const link = `${params.appOrigin}${it.href}`;
        return `
          <tr>
            <td style="padding: 10px 10px; border-bottom: 1px solid #ececf0; font-size: 13px;">
              <a href="${escapeHtml(link)}" style="color: #0071e3; font-weight: 700; text-decoration: none;">${escapeHtml(it.invoiceNumber)}</a>
              <div style="color: #6e6e73; font-size: 12px; margin-top: 2px;">${escapeHtml(it.partnerName)}</div>
            </td>
            <td style="padding: 10px 8px; border-bottom: 1px solid #ececf0; font-size: 12.5px; color: #3a3a3c; white-space: nowrap;">
              ${escapeHtml(formatRoDateShort(it.dueDate))}
            </td>
            <td style="padding: 10px 8px; border-bottom: 1px solid #ececf0; font-size: 12px; font-weight: 700; color: ${accentHex}; white-space: nowrap;">
              ${escapeHtml(badge)}
            </td>
            <td style="padding: 10px 10px; border-bottom: 1px solid #ececf0; font-size: 13px; font-weight: 700; color: #1d1d1f; text-align: right; white-space: nowrap;">
              ${escapeHtml(formatRoMoney(it.remainingAmount, it.currency))}
            </td>
          </tr>
        `;
      })
      .join("");

  const renderSection = (
    heading: string,
    items: UnpaidDueInvoiceAlertItem[],
    accentHex: string
  ) => {
    if (items.length === 0) return "";
    return `
      <div style="margin-top: 20px;">
        <div style="font-size: 13px; font-weight: 700; color: ${accentHex}; text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 8px;">
          ${escapeHtml(heading)} (${items.length})
        </div>
        <table style="width: 100%; border-collapse: collapse; background: #fbfbfd; border: 1px solid #e5e5ea; border-radius: 12px; overflow: hidden;">
          <thead>
            <tr style="background: #f2f2f7; text-align: left; font-size: 11.5px; color: #6e6e73;">
              <th style="padding: 8px 10px;">Factură / Partener</th>
              <th style="padding: 8px 8px;">Scadență</th>
              <th style="padding: 8px 8px;">Stare</th>
              <th style="padding: 8px 10px; text-align: right;">Rest de plată</th>
            </tr>
          </thead>
          <tbody>
            ${renderRows(items, accentHex)}
          </tbody>
        </table>
      </div>
    `;
  };

  const emptyBlock =
    totalOverdue === 0 && params.dueSoon.length === 0
      ? `<div style="margin-top: 16px; padding: 16px; border-radius: 12px; background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; font-size: 13.5px; font-weight: 600;">
          Toate facturile scadente ale firmei ${escapeHtml(params.companyName)} figurează achitate la zi.
        </div>`
      : "";

  const htmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', sans-serif; max-width: 640px; margin: 0 auto; padding: 26px; background: #ffffff; border: 1px solid #e5e5ea; border-radius: 18px; color: #1d1d1f;">
      <div style="font-size: 11.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; color: ${totalOverdue > 0 ? "#d70015" : "#0071e3"}; margin-bottom: 4px;">
        Factura / SPV · Monitorizare Scadențe
      </div>
      <h2 style="margin: 0 0 8px 0; font-size: 20px; font-weight: 700; color: #1d1d1f;">
        ${escapeHtml(params.companyName)}
      </h2>
      <p style="margin: 0; font-size: 13.5px; color: #525255; line-height: 1.5;">
        ${
          totalOverdue > 0
            ? `Următoarele facturi au depășit termenul de scadență și nu figurează încă încasate / achitate în extrasele bancare:`
            : `Situația la zi a scadențelor pentru ${escapeHtml(params.companyName)}:`
        }
      </p>

      ${emptyBlock}
      ${renderSection("Facturi emise către clienți — Neîncasate după scadență", params.overdueEmitted, "#d70015")}
      ${renderSection("Facturi furnizori — Scadență depășită", params.overdueSuppliers, "#c2410c")}
      ${renderSection("Scadențe apropiate", params.dueSoon, "#0071e3")}

      <div style="margin-top: 24px; display: flex; gap: 12px;">
        <a href="${escapeHtml(params.appOrigin)}/pnl-si-creante?tab=receivables" style="display: inline-block; padding: 10px 18px; border-radius: 999px; background: #0071e3; color: #ffffff; font-size: 13px; font-weight: 600; text-decoration: none;">
          Vezi Creanțe & Facturi Restante
        </a>
      </div>

      <div style="margin-top: 22px; padding-top: 12px; border-top: 1px solid #ececf0; font-size: 11.5px; color: #8e8e93;">
        Poți modifica pragurile sau adresa de notificare oricând din <a href="${escapeHtml(params.appOrigin)}/setari?tab=notifications" style="color: #0071e3; text-decoration: none;">Setări → Notificări</a>.
      </div>
    </div>
  `;

  return { subject, htmlBody };
}

export async function sendOwnerOverdueDigestNow(
  db: any,
  tenantId: number,
  opts?: {
    recipientEmailOverride?: string | null;
    fallbackUserEmail?: string | null;
    appOrigin?: string;
  }
): Promise<{
  success: boolean;
  recipientEmail: string;
  overdueEmittedCount: number;
  overdueSuppliersCount: number;
  dueSoonCount: number;
}> {
  await ensureBillingAutomationTables(db);
  const cfg = await getOwnerOverdueAlertConfig(
    db,
    tenantId,
    opts?.fallbackUserEmail
  );

  const recipientEmail = String(
    opts?.recipientEmailOverride?.trim() || cfg.recipientEmail || ""
  ).trim();

  if (!recipientEmail || !recipientEmail.includes("@")) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Introdu o adresă de email validă pentru primirea notificărilor de scadență.",
    });
  }

  const [tenantRow] = await db
    .select({
      name: tenants.name,
      email: tenants.email,
      settings: tenants.settings,
    })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const companyName = String(tenantRow?.name || "Companie");
  const tenantSettings = parseSettingsJson(tenantRow?.settings);

  const scan = await scanTenantUnpaidOverdueAndUpcomingInvoices(db, tenantId, {
    includeEmitted: cfg.includeEmitted,
    includeReceivedSuppliers: cfg.includeReceivedSuppliers,
    remindBeforeDays: cfg.remindBeforeDays,
  });

  await syncTenantOverdueSmartAlerts(db, tenantId, cfg, scan);

  const dueSoonAll = [...scan.dueSoonEmitted, ...scan.dueSoonSuppliers];
  const appOrigin =
    String(
      opts?.appOrigin || process.env.APP_URL || "https://facturaspv.ro"
    )
      .trim()
      .replace(/\/+$/, "") || "https://facturaspv.ro";

  const { subject, htmlBody } = buildOwnerOverdueDigestHtml({
    companyName,
    appOrigin,
    overdueEmitted: scan.overdueEmitted,
    overdueSuppliers: scan.overdueSuppliers,
    dueSoon: dueSoonAll,
    isManualTest: true,
  });

  const mailRes = await sendRawSystemHtmlEmail({
    toEmail: recipientEmail,
    subject,
    htmlBody,
    senderName: `${companyName} · Factura/SPV`,
    replyTo: tenantRow?.email || undefined,
    tenantBrevoApiKey: tenantSettings?.brevoApiKey || null,
  });

  try {
    await db.insert(emailLogs).values({
      tenantId,
      invoiceId: null,
      invoiceNumber: "SUMAR-SCADENTE",
      recipientEmail,
      recipientName: companyName,
      subject,
      status: mailRes.success ? "trimis" : "eroare",
      messageId: mailRes.messageId || null,
      error: mailRes.error || null,
      htmlContent: htmlBody,
      sentAt: new Date(),
    });
  } catch {}

  if (!mailRes.success) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message:
        mailRes.error || "Nu s-a putut expedia emailul de notificare scadențe.",
    });
  }

  await db.execute(sql`
    INSERT INTO ownerOverdueAlertConfigs (
      tenantId, emailEnabled, bellEnabled, recipientEmail, includeEmitted,
      includeReceivedSuppliers, remindBeforeDays, overdueDaysCsv,
      sendDailyDigestWhenOverdue, lastEmailSentAt
    ) VALUES (
      ${tenantId},
      ${cfg.configured ? (cfg.emailEnabled ? 1 : 0) : 1},
      ${cfg.bellEnabled ? 1 : 0},
      ${recipientEmail},
      ${cfg.includeEmitted ? 1 : 0},
      ${cfg.includeReceivedSuppliers ? 1 : 0},
      ${cfg.remindBeforeDays},
      ${cfg.overdueDaysCsv},
      ${cfg.sendDailyDigestWhenOverdue ? 1 : 0},
      CURRENT_TIMESTAMP
    )
    ON DUPLICATE KEY UPDATE
      recipientEmail = VALUES(recipientEmail),
      lastEmailSentAt = CURRENT_TIMESTAMP
  `);

  const today = todayIsoBucharest();
  await db.execute(sql`
    INSERT INTO ownerOverdueAlertLogs (tenantId, invoiceKey, stageKey, recipientEmail, status)
    VALUES (${tenantId}, 'manual_digest', ${`manual_${today}_${Date.now()}`.slice(0, 48)}, ${recipientEmail}, 'sent')
  `);

  return {
    success: true,
    recipientEmail,
    overdueEmittedCount: scan.overdueEmittedCount,
    overdueSuppliersCount: scan.overdueSuppliersCount,
    dueSoonCount: scan.dueSoonCount,
  };
}

export async function runOwnerOverdueAlertsForAllTenants(): Promise<{
  checkedTenants: number;
  emailsSent: number;
}> {
  const db = await getDb();
  if (!db) return { checkedTenants: 0, emailsSent: 0 };
  await ensureBillingAutomationTables(db);

  const cfgRes = await db.execute(sql`
    SELECT *
    FROM ownerOverdueAlertConfigs
    WHERE emailEnabled = 1 OR bellEnabled = 1
  `);
  const configs = unwrapSqlRows<any>(cfgRes);
  const today = todayIsoBucharest();
  const appOrigin =
    String(process.env.APP_URL || "https://facturaspv.ro")
      .trim()
      .replace(/\/+$/, "") || "https://facturaspv.ro";

  let emailsSent = 0;

  for (const rawCfg of configs) {
    const tenantId = Number(rawCfg.tenantId);
    if (!tenantId) continue;

    try {
      const cfg = await getOwnerOverdueAlertConfig(db, tenantId);
      const scan = await scanTenantUnpaidOverdueAndUpcomingInvoices(
        db,
        tenantId,
        {
          includeEmitted: cfg.includeEmitted,
          includeReceivedSuppliers: cfg.includeReceivedSuppliers,
          remindBeforeDays: cfg.remindBeforeDays,
          todayOverride: today,
        }
      );

      await syncTenantOverdueSmartAlerts(db, tenantId, cfg, scan);

      if (!cfg.emailEnabled || !cfg.recipientEmail.includes("@")) {
        continue;
      }

      const thresholds = parseOverdueDaysThresholdList(cfg.overdueDaysCsv);
      const beforeDays = cfg.remindBeforeDays;

      const logsRes = await db.execute(sql`
        SELECT invoiceKey, stageKey
        FROM ownerOverdueAlertLogs
        WHERE tenantId = ${tenantId} AND status = 'sent'
      `);
      const sentSet = new Set<string>(
        unwrapSqlRows<any>(logsRes).map(
          (r) => `${String(r.invoiceKey)}|${String(r.stageKey)}`
        )
      );

      const triggeredOverdueEmitted: Array<{
        item: UnpaidDueInvoiceAlertItem;
        stageKey: string;
      }> = [];
      const triggeredOverdueSuppliers: Array<{
        item: UnpaidDueInvoiceAlertItem;
        stageKey: string;
      }> = [];
      const triggeredDueSoon: Array<{
        item: UnpaidDueInvoiceAlertItem;
        stageKey: string;
      }> = [];

      const evaluateCandidate = (
        item: UnpaidDueInvoiceAlertItem
      ): string | null => {
        if (item.daysDelta > 0) {
          if (cfg.sendDailyDigestWhenOverdue) {
            return `daily_${today}`;
          }
          if (thresholds.includes(item.daysDelta)) {
            return `overdue_${item.daysDelta}`;
          }
          return null;
        }
        if (beforeDays > 0 && item.daysDelta === -beforeDays) {
          return `before_${beforeDays}`;
        }
        if (item.daysDelta === 0) {
          return "due_today";
        }
        return null;
      };

      for (const it of scan.overdueEmitted) {
        const stg = evaluateCandidate(it);
        if (stg && !sentSet.has(`${it.invoiceKey}|${stg}`)) {
          triggeredOverdueEmitted.push({ item: it, stageKey: stg });
        }
      }
      for (const it of scan.overdueSuppliers) {
        const stg = evaluateCandidate(it);
        if (stg && !sentSet.has(`${it.invoiceKey}|${stg}`)) {
          triggeredOverdueSuppliers.push({ item: it, stageKey: stg });
        }
      }
      for (const it of [...scan.dueSoonEmitted, ...scan.dueSoonSuppliers]) {
        const stg = evaluateCandidate(it);
        if (stg && !sentSet.has(`${it.invoiceKey}|${stg}`)) {
          triggeredDueSoon.push({ item: it, stageKey: stg });
        }
      }

      const totalTriggered =
        triggeredOverdueEmitted.length +
        triggeredOverdueSuppliers.length +
        triggeredDueSoon.length;
      if (totalTriggered === 0) continue;

      const [tenantRow] = await db
        .select({
          name: tenants.name,
          email: tenants.email,
          settings: tenants.settings,
        })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      const companyName = String(tenantRow?.name || "Companie");
      const tenantSettings = parseSettingsJson(tenantRow?.settings);

      const { subject, htmlBody } = buildOwnerOverdueDigestHtml({
        companyName,
        appOrigin,
        overdueEmitted: triggeredOverdueEmitted.map((x) => x.item),
        overdueSuppliers: triggeredOverdueSuppliers.map((x) => x.item),
        dueSoon: triggeredDueSoon.map((x) => x.item),
        isManualTest: false,
      });

      const mailRes = await sendRawSystemHtmlEmail({
        toEmail: cfg.recipientEmail,
        subject,
        htmlBody,
        senderName: `${companyName} · Factura/SPV`,
        replyTo: tenantRow?.email || undefined,
        tenantBrevoApiKey: tenantSettings?.brevoApiKey || null,
      });

      if (mailRes.success) {
        emailsSent++;
        await db.execute(sql`
          UPDATE ownerOverdueAlertConfigs
          SET lastEmailSentAt = CURRENT_TIMESTAMP
          WHERE tenantId = ${tenantId}
        `);
        const allTriggered = [
          ...triggeredOverdueEmitted,
          ...triggeredOverdueSuppliers,
          ...triggeredDueSoon,
        ];
        for (const trig of allTriggered) {
          await db.execute(sql`
            INSERT INTO ownerOverdueAlertLogs (tenantId, invoiceKey, stageKey, recipientEmail, status)
            VALUES (${tenantId}, ${trig.item.invoiceKey}, ${trig.stageKey}, ${cfg.recipientEmail}, 'sent')
            ON DUPLICATE KEY UPDATE sentAt = CURRENT_TIMESTAMP, status = 'sent'
          `);
        }
        try {
          await db.insert(emailLogs).values({
            tenantId,
            invoiceId: null,
            invoiceNumber: "ALERTA-SCADENTE",
            recipientEmail: cfg.recipientEmail,
            recipientName: companyName,
            subject,
            status: "trimis",
            messageId: mailRes.messageId || null,
            error: null,
            htmlContent: htmlBody,
            sentAt: new Date(),
          });
        } catch {}
      }
    } catch (err) {
      console.warn(
        `[BillingAutomation] Owner overdue alert failed for tenant ${tenantId}:`,
        err
      );
    }
  }

  return { checkedTenants: configs.length, emailsSent };
}

// ─── 8. Background Cron Scheduler (Europe/Bucharest) ──────────────────────────

let _billingAutomationCronStarted = false;

export function startBillingAutomationCron(): void {
  if (_billingAutomationCronStarted) return;
  _billingAutomationCronStarted = true;

  cron.schedule(
    "15 8 * * *",
    () => {
      runDueRecurringTemplatesForAllTenants()
        .then((res) => {
          if (res.processed > 0) {
            console.log(
              `[BillingAutomation Cron] Recurring templates executed: generated=${res.generated}/${res.processed}, errors=${res.errors}`
            );
          }
        })
        .catch((err) => {
          console.warn(
            "[BillingAutomation Cron] Recurring templates error:",
            err?.message || err
          );
        });
    },
    { timezone: "Europe/Bucharest" }
  );

  cron.schedule(
    "0 9 * * *",
    () => {
      runOwnerOverdueAlertsForAllTenants()
        .then((res) => {
          if (res.emailsSent > 0) {
            console.log(
              `[BillingAutomation Cron] Owner overdue alerts sent=${res.emailsSent} across ${res.checkedTenants} tenants`
            );
          }
        })
        .catch((err) => {
          console.warn(
            "[BillingAutomation Cron] Owner overdue alerts error:",
            err?.message || err
          );
        });
    },
    { timezone: "Europe/Bucharest" }
  );

  cron.schedule(
    "30 9 * * *",
    () => {
      runDuePaymentRemindersForAllTenants()
        .then((res) => {
          if (res.sent > 0) {
            console.log(
              `[BillingAutomation Cron] Payment reminders sent=${res.sent} across ${res.checkedTenants} configured tenants`
            );
          }
        })
        .catch((err) => {
          console.warn(
            "[BillingAutomation Cron] Payment reminders error:",
            err?.message || err
          );
        });
    },
    { timezone: "Europe/Bucharest" }
  );
}
