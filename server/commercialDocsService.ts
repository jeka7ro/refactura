import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import * as XLSX from "xlsx";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  emittedInvoiceLines,
  emittedInvoices,
  tenants,
} from "../drizzle/schema";
import { generateUblXml, normalizeUblDate } from "./anafXmlGenerator";
import { parseSettingsJson } from "./tenant";
import { attachSafeRobotoFonts } from "./pdf";
import { ensureBankStatementTransactionsTable } from "./bankStatementTransactions";

export type CommercialDocType = "proforma" | "aviz";
export type CommercialDocStatus =
  | "draft"
  | "sent"
  | "converted"
  | "cancelled"
  | "expired";

export type CashRegisterDirection = "in" | "out";
export type CashRegisterDocType =
  | "chitanta"
  | "bon_fiscal"
  | "dispozitie_plata"
  | "dispozitie_incasare"
  | "depunere_banca"
  | "ridicare_banca";

export interface CommercialDocLineInput {
  description: string;
  quantity: number;
  unit?: string;
  unitPrice: number;
  vatRate?: number;
  lineOrder?: number;
}

export interface CommercialDocUpsertInput {
  docType: CommercialDocType;
  series?: string;
  number?: string;
  clientId?: number | null;
  clientName: string;
  clientCUI?: string | null;
  clientRegCom?: string | null;
  clientAddress?: string | null;
  clientCity?: string | null;
  clientCountry?: string | null;
  clientEmail?: string | null;
  issueDate: string;
  dueDate?: string | null;
  validUntil?: string | null;
  currency?: string;
  exchangeRate?: number;
  companyIBAN?: string | null;
  companyBank?: string | null;
  showPrices?: boolean;
  autoConvertOnPsd2?: boolean;
  delegateName?: string | null;
  delegateIdCard?: string | null;
  vehicleNumber?: string | null;
  status?: CommercialDocStatus;
  notes?: string | null;
  lines: CommercialDocLineInput[];
}

export interface CommercialDocumentRecord {
  id: number;
  tenantId: number;
  docType: CommercialDocType;
  series: string;
  number: string;
  clientId: number | null;
  clientName: string;
  clientCUI: string | null;
  clientRegCom: string | null;
  clientAddress: string | null;
  clientCity: string | null;
  clientCountry: string;
  clientEmail: string | null;
  issueDate: string;
  dueDate: string | null;
  validUntil: string | null;
  currency: string;
  exchangeRate: number;
  subtotal: number;
  totalVAT: number;
  total: number;
  companyIBAN: string | null;
  companyBank: string | null;
  showPrices: boolean;
  autoConvertOnPsd2: boolean;
  delegateName: string | null;
  delegateIdCard: string | null;
  vehicleNumber: string | null;
  status: CommercialDocStatus;
  convertedEmittedInvoiceId: number | null;
  convertedInvoiceNumber?: string | null;
  notes: string | null;
  createdAt?: string | Date;
  updatedAt?: string | Date;
  lines?: Array<{
    id: number;
    tenantId: number;
    documentId: number;
    description: string;
    quantity: number;
    unit: string;
    unitPrice: number;
    vatRate: number;
    total: number;
    lineOrder: number;
  }>;
}

export interface CashReceiptRecord {
  id: number;
  tenantId: number;
  series: string;
  number: string;
  emittedInvoiceId: number | null;
  invoiceNumber: string | null;
  clientId: number | null;
  clientName: string;
  clientCUI: string | null;
  clientAddress: string | null;
  receiptDate: string;
  amount: number;
  currency: string;
  description: string;
  status: "valid" | "cancelled";
  createdAt?: string | Date;
}

export interface CashRegisterEntryRecord {
  id: number;
  tenantId: number;
  entryDate: string;
  direction: CashRegisterDirection;
  docType: CashRegisterDocType;
  docNumber: string;
  partnerName: string | null;
  partnerCui: string | null;
  description: string;
  amount: number;
  currency: string;
  cashReceiptId: number | null;
  emittedInvoiceId: number | null;
  receivedInvoiceId: number | null;
  runningBalance: number;
  createdAt?: string | Date;
}

const _ensuredDbs = new WeakSet<object>();

function extractRows<T = any>(execRes: any): T[] {
  if (!execRes) return [];
  if (Array.isArray(execRes)) {
    if (Array.isArray(execRes[0])) return execRes[0] as T[];
    if (
      execRes.length === 2 &&
      execRes[0] &&
      typeof execRes[0] === "object" &&
      "affectedRows" in execRes[0]
    ) {
      return [];
    }
    return execRes as T[];
  }
  if (Array.isArray(execRes.rows)) return execRes.rows as T[];
  return [];
}

function extractInsertId(execRes: any): number {
  if (!execRes) return 0;
  if (Array.isArray(execRes) && execRes[0] && typeof execRes[0] === "object") {
    return Number(execRes[0].insertId || 0);
  }
  return Number(execRes.insertId || 0);
}

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function escapeXmlValue(unsafe: string): string {
  if (!unsafe) return "";
  return String(unsafe).replace(/[<>&'"]/g, (c) => {
    switch (c) {
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case "&":
        return "&amp;";
      case "'":
        return "&apos;";
      case '"':
        return "&quot;";
      default:
        return c;
    }
  });
}

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function addDaysToIsoDate(isoDate: string, days: number): string {
  const clean = normalizeUblDate(isoDate);
  const [y, m, d] = clean.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  dt.setUTCDate(dt.getUTCDate() + (Number(days) || 0));
  return dt.toISOString().split("T")[0];
}

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const norm = normalizeUblDate(iso, "");
  const m = norm.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatMoneyRo(val: number | string | null | undefined): string {
  const num = Number(val ?? 0);
  if (!Number.isFinite(num)) return "0,00";
  return num.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function isExternalBuyer(clientCountry?: string | null, clientCUI?: string | null): boolean {
  const country = String(clientCountry || "").trim().toUpperCase();
  if (country && country !== "RO") return true;
  const cui = String(clientCUI || "").trim().toUpperCase();
  if (cui && /^[A-Z]{2}/.test(cui) && !cui.startsWith("RO")) return true;
  return false;
}

// ─── 1. Idempotent Table Migrations ──────────────────────────────────────────

export async function ensureCommercialDocsTables(db: any): Promise<void> {
  if (!db) return;
  if (typeof db === "object" && _ensuredDbs.has(db)) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS commercialDocuments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      docType VARCHAR(20) NOT NULL,
      series VARCHAR(20) NOT NULL,
      number VARCHAR(100) NOT NULL,
      clientId INT NULL,
      clientName VARCHAR(255) NOT NULL,
      clientCUI VARCHAR(32) NULL,
      clientRegCom VARCHAR(64) NULL,
      clientAddress TEXT NULL,
      clientCity VARCHAR(100) NULL,
      clientCountry VARCHAR(10) DEFAULT 'RO',
      clientEmail VARCHAR(320) NULL,
      issueDate VARCHAR(20) NOT NULL,
      dueDate VARCHAR(20) NULL,
      validUntil VARCHAR(20) NULL,
      currency VARCHAR(10) DEFAULT 'RON',
      exchangeRate DECIMAL(12,4) DEFAULT 1.0000,
      subtotal DECIMAL(12,2) NOT NULL DEFAULT 0,
      totalVAT DECIMAL(12,2) NOT NULL DEFAULT 0,
      total DECIMAL(12,2) NOT NULL DEFAULT 0,
      companyIBAN VARCHAR(64) NULL,
      companyBank VARCHAR(120) NULL,
      showPrices TINYINT(1) NOT NULL DEFAULT 1,
      autoConvertOnPsd2 TINYINT(1) NOT NULL DEFAULT 1,
      delegateName VARCHAR(160) NULL,
      delegateIdCard VARCHAR(80) NULL,
      vehicleNumber VARCHAR(60) NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'sent',
      convertedEmittedInvoiceId INT NULL,
      notes TEXT NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_comm_docs_tenant_type_status (tenantId, docType, status),
      INDEX idx_comm_docs_tenant_series (tenantId, series)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS commercialDocumentLines (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      documentId INT NOT NULL,
      description VARCHAR(500) NOT NULL,
      quantity DECIMAL(10,2) NOT NULL,
      unit VARCHAR(20) DEFAULT 'buc',
      unitPrice DECIMAL(12,2) NOT NULL,
      vatRate DECIMAL(5,2) DEFAULT 21.00,
      total DECIMAL(12,2) NOT NULL,
      lineOrder INT DEFAULT 0,
      INDEX idx_comm_doc_lines_tenant_doc (tenantId, documentId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS cashReceipts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      series VARCHAR(20) NOT NULL DEFAULT 'CHIT',
      number VARCHAR(100) NOT NULL,
      emittedInvoiceId INT NULL,
      invoiceNumber VARCHAR(100) NULL,
      clientId INT NULL,
      clientName VARCHAR(255) NOT NULL,
      clientCUI VARCHAR(32) NULL,
      clientAddress TEXT NULL,
      receiptDate VARCHAR(20) NOT NULL,
      amount DECIMAL(12,2) NOT NULL,
      currency VARCHAR(10) DEFAULT 'RON',
      description VARCHAR(500) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'valid',
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_cash_receipts_tenant_date (tenantId, receiptDate),
      INDEX idx_cash_receipts_tenant_inv (tenantId, emittedInvoiceId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS cashRegisterEntries (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      entryDate VARCHAR(20) NOT NULL,
      direction VARCHAR(10) NOT NULL,
      docType VARCHAR(40) NOT NULL,
      docNumber VARCHAR(100) NOT NULL,
      partnerName VARCHAR(255) NULL,
      partnerCui VARCHAR(32) NULL,
      description VARCHAR(500) NOT NULL,
      amount DECIMAL(12,2) NOT NULL,
      currency VARCHAR(10) DEFAULT 'RON',
      cashReceiptId INT NULL,
      emittedInvoiceId INT NULL,
      receivedInvoiceId INT NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_cash_reg_tenant_date_curr (tenantId, entryDate, currency)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  if (typeof db === "object") {
    _ensuredDbs.add(db);
  }
}

// ─── 2. Pure / Testable Domain Functions ─────────────────────────────────────

/**
 * Allocates the next 4-digit padded document number for a tenant's series (e.g. PROF-0001, AVZ-0001, CHIT-0001).
 * Ignores numbers from unrelated series.
 */
export function allocateNextSeriesNumber(
  existingNumbers: string[],
  series: string
): string {
  const cleanSeries =
    String(series || "DOC")
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "") || "DOC";
  const escaped = escapeRegex(cleanSeries);
  const prefixedRe = new RegExp(`^${escaped}(?:[-/\\s_]+|\\b)?0*(\\d+)$`, "i");
  const bareNumericRe = /^0*(\d+)$/;

  let maxSeq = 0;
  for (const raw of existingNumbers || []) {
    const val = String(raw || "").trim();
    if (!val) continue;

    const prefixedMatch = val.match(prefixedRe);
    if (prefixedMatch) {
      const n = parseInt(prefixedMatch[1], 10);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
      continue;
    }

    const bareMatch = val.match(bareNumericRe);
    if (bareMatch) {
      const n = parseInt(bareMatch[1], 10);
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
  }

  const nextSeq = maxSeq + 1;
  return `${cleanSeries}-${String(nextSeq).padStart(4, "0")}`;
}

/**
 * Injects valid UBL 2.1 <cac:BillingReference> right before <cac:AccountingSupplierParty>
 * so ANAF e-Factura CIUS-RO accepts storno invoices (380 with negative lines + BillingReference).
 */
export function buildStornoUblBillingReferenceXml(
  baseUblXml: string,
  originalInvoiceNumber: string,
  originalIssueDate: string
): string {
  const cleanNum = escapeXmlValue(String(originalInvoiceNumber || "").trim());
  const cleanDate = escapeXmlValue(normalizeUblDate(originalIssueDate));

  const billingReferenceXml = `<cac:BillingReference>
        <cac:InvoiceDocumentReference>
            <cbc:ID>${cleanNum}</cbc:ID>
            <cbc:IssueDate>${cleanDate}</cbc:IssueDate>
        </cac:InvoiceDocumentReference>
    </cac:BillingReference>`;

  // Avoid duplicate BillingReference if re-run
  const withoutExisting = String(baseUblXml || "").replace(
    /\s*<cac:BillingReference>[\s\S]*?<\/cac:BillingReference>/g,
    ""
  );

  const supplierTag = "<cac:AccountingSupplierParty>";
  const idx = withoutExisting.indexOf(supplierTag);
  if (idx === -1) {
    throw new Error(
      "Invalid UBL 2.1 XML: missing <cac:AccountingSupplierParty> anchor for <cac:BillingReference>."
    );
  }

  return `${withoutExisting.slice(0, idx)}${billingReferenceXml}\n\n    ${withoutExisting.slice(idx)}`;
}

/**
 * Builds an EPC069-12 BCD Instant Payment QR payload string compatible with European & Romanian banking apps.
 */
export function buildEpcPaymentQrString(params: {
  beneficiaryName: string;
  iban: string;
  amount: number;
  currency: string;
  reference: string;
}): string {
  const cleanName = String(params.beneficiaryName || "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 70);
  const cleanIban = String(params.iban || "")
    .replace(/\s+/g, "")
    .toUpperCase();
  const cleanCurrency =
    String(params.currency || "RON")
      .trim()
      .toUpperCase() || "RON";
  const cleanAmount = Math.max(0, Number(params.amount) || 0).toFixed(2);
  const cleanReference = String(params.reference || "")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, 140);

  return [
    "BCD",
    "002",
    "1",
    "SCT",
    "",
    cleanName,
    cleanIban,
    `${cleanCurrency}${cleanAmount}`,
    "",
    "",
    cleanReference,
  ].join("\n");
}

const RO_ONES_M = [
  "",
  "unu",
  "doi",
  "trei",
  "patru",
  "cinci",
  "șase",
  "șapte",
  "opt",
  "nouă",
];
const RO_ONES_F = [
  "",
  "una",
  "două",
  "trei",
  "patru",
  "cinci",
  "șase",
  "șapte",
  "opt",
  "nouă",
];
const RO_TEENS = [
  "zece",
  "unsprezece",
  "doisprezece",
  "treisprezece",
  "paisprezece",
  "cincisprezece",
  "șaisprezece",
  "șaptesprezece",
  "optsprezece",
  "nouăsprezece",
];
const RO_TENS = [
  "",
  "zece",
  "douăzeci",
  "treizeci",
  "patruzeci",
  "cincizeci",
  "șaizeci",
  "șaptezeci",
  "optzeci",
  "nouăzeci",
];

function tripletToRoWords(n: number, feminine = false): string {
  const parts: string[] = [];
  const h = Math.floor(n / 100);
  const rem = n % 100;

  if (h === 1) parts.push("o sută");
  else if (h === 2) parts.push("două sute");
  else if (h > 2) parts.push(`${RO_ONES_F[h]} sute`);

  if (rem >= 10 && rem <= 19) {
    parts.push(RO_TEENS[rem - 10]);
  } else {
    const t = Math.floor(rem / 10);
    const u = rem % 10;
    if (t >= 2) {
      if (u > 0) {
        parts.push(`${RO_TENS[t]} și ${(feminine ? RO_ONES_F : RO_ONES_M)[u]}`);
      } else {
        parts.push(RO_TENS[t]);
      }
    } else if (u > 0) {
      parts.push((feminine ? RO_ONES_F : RO_ONES_M)[u]);
    }
  }
  return parts.join(" ").trim();
}

export function amountToRomanianWords(
  amount: number,
  currency = "RON"
): string {
  const cur = String(currency || "RON").trim().toUpperCase();
  const abs = Math.abs(round2(amount));
  const whole = Math.floor(abs);
  const cents = Math.round((abs - whole) * 100);

  const mainUnit =
    cur === "RON"
      ? whole === 1
        ? "leu"
        : "lei"
      : cur === "EUR"
        ? "euro"
        : cur === "USD"
          ? whole === 1
            ? "dolar"
            : "dolari"
          : cur;
  const subUnit =
    cur === "RON"
      ? cents === 1
        ? "ban"
        : "bani"
      : cur === "EUR"
        ? cents === 1
          ? "eurocent"
          : "eurocenți"
        : "subunități";

  if (whole === 0) {
    return `zero ${mainUnit} și ${String(cents).padStart(2, "0")} ${subUnit}`;
  }

  const chunks: string[] = [];
  const millions = Math.floor(whole / 1_000_000);
  const thousands = Math.floor((whole % 1_000_000) / 1000);
  const hundreds = whole % 1000;

  if (millions > 0) {
    if (millions === 1) chunks.push("un milion");
    else if (millions === 2) chunks.push("două milioane");
    else {
      const prep = millions % 100 >= 20 || millions % 100 === 0 ? " de" : "";
      chunks.push(`${tripletToRoWords(millions, true)}${prep} milioane`);
    }
  }

  if (thousands > 0) {
    if (thousands === 1) chunks.push("o mie");
    else if (thousands === 2) chunks.push("două mii");
    else {
      const prep =
        thousands % 100 >= 20 || thousands % 100 === 0 ? " de" : "";
      chunks.push(`${tripletToRoWords(thousands, true)}${prep} mii`);
    }
  }

  if (hundreds > 0) {
    chunks.push(tripletToRoWords(hundreds, false));
  }

  return `${chunks.join(" ")} ${mainUnit} și ${String(cents).padStart(2, "0")} ${subUnit}`;
}

// ─── Internal Math & Tenant Helpers ──────────────────────────────────────────

function computeDocumentTotalsFromLines(
  lines: Array<{
    description: string;
    quantity: number;
    unit?: string;
    unitPrice: number;
    vatRate?: number;
    lineOrder?: number;
  }>,
  isSellerVatPayer = true
) {
  const taxGroups = new Map<number, number>();
  let subtotal = 0;

  const normalizedLines = lines.map((line, idx) => {
    const qty = round2(Number(line.quantity) || 0);
    const unitPrice = round2(Number(line.unitPrice) || 0);
    const lineTotal = round2(qty * unitPrice);
    const vatRate = isSellerVatPayer
      ? round2(line.vatRate !== undefined ? Number(line.vatRate) : 21)
      : 0;

    subtotal = round2(subtotal + lineTotal);
    taxGroups.set(vatRate, round2((taxGroups.get(vatRate) || 0) + lineTotal));

    return {
      description: String(line.description || "").trim() || "Produs / Serviciu",
      quantity: qty,
      unit: String(line.unit || "buc").trim() || "buc",
      unitPrice,
      vatRate,
      total: lineTotal,
      lineOrder: line.lineOrder ?? idx,
    };
  });

  let totalVAT = 0;
  for (const [rate, groupTaxable] of Array.from(taxGroups.entries())) {
    if (rate !== 0 && isSellerVatPayer) {
      totalVAT = round2(totalVAT + round2(groupTaxable * (rate / 100)));
    }
  }

  const total = round2(subtotal + totalVAT);
  return { normalizedLines, subtotal, totalVAT, total };
}

function detectSellerVatPayer(tenant: any, hasPositiveVatLines: boolean): boolean {
  const settings = parseSettingsJson(tenant?.settings);
  const rawCui = String(tenant?.cui || "").trim().toUpperCase();
  const cleanDigits = rawCui.replace(/[^0-9]/g, "");
  const isPf =
    settings.entityType === "pf" ||
    (cleanDigits.length === 13 && /^[1-9]\d{12}$/.test(cleanDigits));
  if (isPf) return false;
  if (settings.isVatPayer === false || settings.tva === false) return false;
  if (
    rawCui.startsWith("RO") ||
    settings.isVatPayer === true ||
    settings.tva === true
  ) {
    return true;
  }
  return hasPositiveVatLines;
}

function resolveTenantBankForCurrency(
  tenant: any,
  currency: string,
  explicitIban?: string | null,
  explicitBank?: string | null
): { iban: string; bank: string } {
  const cur = String(currency || "RON").trim().toUpperCase();
  let iban = String(explicitIban || "").trim();
  let bank = String(explicitBank || "").trim();
  const s = parseSettingsJson(tenant?.settings);

  if (!iban && Array.isArray(s.bankAccounts) && s.bankAccounts.length > 0) {
    const match = s.bankAccounts.find(
      (a: any) =>
        String(a?.currency || "RON").trim().toUpperCase() === cur && a?.iban
    );
    if (match) {
      iban = String(match.iban).trim();
      bank = bank || String(match.bank || "").trim();
    }
  }
  if (!iban && cur === "EUR" && s.ibanEur) {
    iban = String(s.ibanEur).trim();
    bank = bank || String(s.bankEur || "").trim();
  }
  if (!iban && s.iban) {
    iban = String(s.iban).trim();
    bank = bank || String(s.bank || "").trim();
  }
  return { iban, bank };
}

async function resolveExchangeRateForCurrency(
  currency: string,
  issueDate: string,
  explicitRate?: number | null,
  fallbackNotes?: string | null
): Promise<number> {
  const cur = String(currency || "RON").trim().toUpperCase();
  if (cur === "RON") return 1;
  if (explicitRate && Number(explicitRate) > 0 && Number(explicitRate) !== 1) {
    return Number(explicitRate);
  }
  if (fallbackNotes) {
    const m = String(fallbackNotes).match(/curs\s+([0-9]+[.,][0-9]+)/i);
    if (m) {
      const parsed = parseFloat(m[1].replace(",", "."));
      if (parsed > 0) return parsed;
    }
  }
  try {
    const { getBnrRateForDate } = await import("./bnrService");
    const bnr = await getBnrRateForDate(normalizeUblDate(issueDate), cur);
    if (bnr && bnr.rate > 0) return bnr.rate;
  } catch {
    /* offline fallback */
  }
  if (cur === "EUR") return 4.9765;
  if (cur === "USD") return 4.585;
  return 1;
}

async function allocateNextEmittedInvoiceNumber(
  db: any,
  tenantId: number,
  series: string
): Promise<string> {
  const cleanSeries =
    String(series || "FACT")
      .trim()
      .toUpperCase() || "FACT";
  const rows = await db
    .select({ number: emittedInvoices.number, series: emittedInvoices.series })
    .from(emittedInvoices)
    .where(eq(emittedInvoices.tenantId, tenantId));

  const matchingNumbers = rows
    .filter((r: any) => {
      const rowSeries = String(r.series || "").trim().toUpperCase();
      const rowNum = String(r.number || "").trim().toUpperCase();
      return (
        rowSeries === cleanSeries ||
        rowNum.startsWith(`${cleanSeries}-`) ||
        rowNum.startsWith(cleanSeries)
      );
    })
    .map((r: any) => String(r.number || ""));

  return allocateNextSeriesNumber(matchingNumbers, cleanSeries);
}

function mapCommercialDocRow(row: any): CommercialDocumentRecord {
  return {
    id: Number(row.id),
    tenantId: Number(row.tenantId),
    docType: (row.docType === "aviz" ? "aviz" : "proforma") as CommercialDocType,
    series: String(row.series || ""),
    number: String(row.number || ""),
    clientId: row.clientId !== null && row.clientId !== undefined ? Number(row.clientId) : null,
    clientName: String(row.clientName || ""),
    clientCUI: row.clientCUI ? String(row.clientCUI) : null,
    clientRegCom: row.clientRegCom ? String(row.clientRegCom) : null,
    clientAddress: row.clientAddress ? String(row.clientAddress) : null,
    clientCity: row.clientCity ? String(row.clientCity) : null,
    clientCountry: String(row.clientCountry || "RO"),
    clientEmail: row.clientEmail ? String(row.clientEmail) : null,
    issueDate: String(row.issueDate || ""),
    dueDate: row.dueDate ? String(row.dueDate) : null,
    validUntil: row.validUntil ? String(row.validUntil) : null,
    currency: String(row.currency || "RON").toUpperCase(),
    exchangeRate: Number(row.exchangeRate ?? 1) || 1,
    subtotal: Number(row.subtotal ?? 0) || 0,
    totalVAT: Number(row.totalVAT ?? 0) || 0,
    total: Number(row.total ?? 0) || 0,
    companyIBAN: row.companyIBAN ? String(row.companyIBAN) : null,
    companyBank: row.companyBank ? String(row.companyBank) : null,
    showPrices: Boolean(Number(row.showPrices ?? 1)),
    autoConvertOnPsd2: Boolean(Number(row.autoConvertOnPsd2 ?? 1)),
    delegateName: row.delegateName ? String(row.delegateName) : null,
    delegateIdCard: row.delegateIdCard ? String(row.delegateIdCard) : null,
    vehicleNumber: row.vehicleNumber ? String(row.vehicleNumber) : null,
    status: (row.status || "sent") as CommercialDocStatus,
    convertedEmittedInvoiceId:
      row.convertedEmittedInvoiceId !== null &&
      row.convertedEmittedInvoiceId !== undefined
        ? Number(row.convertedEmittedInvoiceId)
        : null,
    convertedInvoiceNumber: row.convertedInvoiceNumber
      ? String(row.convertedInvoiceNumber)
      : null,
    notes: row.notes ? String(row.notes) : null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// ─── 3. Commercial Documents CRUD ────────────────────────────────────────────

export async function getNextCommercialDocNumber(
  db: any,
  tenantId: number,
  docType: CommercialDocType,
  series?: string
): Promise<{ series: string; number: string }> {
  await ensureCommercialDocsTables(db);
  const defaultSeries = docType === "aviz" ? "AVZ" : "PROF";
  const cleanSeries =
    String(series || defaultSeries)
      .trim()
      .toUpperCase() || defaultSeries;

  const execRes = await db.execute(
    sql`SELECT number FROM commercialDocuments WHERE tenantId = ${tenantId} AND series = ${cleanSeries}`
  );
  const existing = extractRows<{ number: string }>(execRes).map((r) =>
    String(r.number || "")
  );
  return {
    series: cleanSeries,
    number: allocateNextSeriesNumber(existing, cleanSeries),
  };
}

export async function listCommercialDocs(
  db: any,
  tenantId: number,
  docType?: CommercialDocType
): Promise<CommercialDocumentRecord[]> {
  await ensureCommercialDocsTables(db);

  const execRes = docType
    ? await db.execute(sql`
        SELECT cd.*, ei.number AS convertedInvoiceNumber
        FROM commercialDocuments cd
        LEFT JOIN emittedInvoices ei
          ON ei.id = cd.convertedEmittedInvoiceId AND ei.tenantId = cd.tenantId
        WHERE cd.tenantId = ${tenantId} AND cd.docType = ${docType}
        ORDER BY cd.issueDate DESC, cd.id DESC
      `)
    : await db.execute(sql`
        SELECT cd.*, ei.number AS convertedInvoiceNumber
        FROM commercialDocuments cd
        LEFT JOIN emittedInvoices ei
          ON ei.id = cd.convertedEmittedInvoiceId AND ei.tenantId = cd.tenantId
        WHERE cd.tenantId = ${tenantId}
        ORDER BY cd.issueDate DESC, cd.id DESC
      `);

  const docs = extractRows(execRes).map(mapCommercialDocRow);
  if (docs.length === 0) return [];

  const linesRes = await db.execute(sql`
    SELECT * FROM commercialDocumentLines
    WHERE tenantId = ${tenantId}
    ORDER BY documentId ASC, lineOrder ASC, id ASC
  `);
  const allLines = extractRows(linesRes);
  const byDoc = new Map<number, CommercialDocumentRecord["lines"]>();
  for (const l of allLines) {
    const dId = Number(l.documentId);
    if (!byDoc.has(dId)) byDoc.set(dId, []);
    byDoc.get(dId)!.push({
      id: Number(l.id),
      tenantId: Number(l.tenantId),
      documentId: dId,
      description: String(l.description || ""),
      quantity: Number(l.quantity ?? 0),
      unit: String(l.unit || "buc"),
      unitPrice: Number(l.unitPrice ?? 0),
      vatRate: Number(l.vatRate ?? 21),
      total: Number(l.total ?? 0),
      lineOrder: Number(l.lineOrder ?? 0),
    });
  }

  for (const doc of docs) {
    doc.lines = byDoc.get(doc.id) || [];
  }
  return docs;
}

export async function getCommercialDocById(
  db: any,
  tenantId: number,
  docId: number
): Promise<CommercialDocumentRecord> {
  await ensureCommercialDocsTables(db);
  const execRes = await db.execute(sql`
    SELECT cd.*, ei.number AS convertedInvoiceNumber
    FROM commercialDocuments cd
    LEFT JOIN emittedInvoices ei
      ON ei.id = cd.convertedEmittedInvoiceId AND ei.tenantId = cd.tenantId
    WHERE cd.tenantId = ${tenantId} AND cd.id = ${docId}
    LIMIT 1
  `);
  const row = extractRows(execRes)[0];
  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Documentul comercial nu a fost găsit.",
    });
  }

  const linesRes = await db.execute(sql`
    SELECT * FROM commercialDocumentLines
    WHERE tenantId = ${tenantId} AND documentId = ${docId}
    ORDER BY lineOrder ASC, id ASC
  `);
  const doc = mapCommercialDocRow(row);
  doc.lines = extractRows(linesRes).map((l: any) => ({
    id: Number(l.id),
    tenantId: Number(l.tenantId),
    documentId: Number(l.documentId),
    description: String(l.description || ""),
    quantity: Number(l.quantity ?? 0),
    unit: String(l.unit || "buc"),
    unitPrice: Number(l.unitPrice ?? 0),
    vatRate: Number(l.vatRate ?? 21),
    total: Number(l.total ?? 0),
    lineOrder: Number(l.lineOrder ?? 0),
  }));
  return doc;
}

export async function createCommercialDoc(
  db: any,
  tenantId: number,
  input: CommercialDocUpsertInput
): Promise<CommercialDocumentRecord> {
  await ensureCommercialDocsTables(db);
  if (!input.lines || input.lines.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Adaugă cel puțin o linie pe document.",
    });
  }

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const defaultSeries = input.docType === "aviz" ? "AVZ" : "PROF";
  const cleanSeries =
    String(input.series || defaultSeries)
      .trim()
      .toUpperCase() || defaultSeries;
  const allocated = input.number?.trim()
    ? { series: cleanSeries, number: input.number.trim() }
    : await getNextCommercialDocNumber(db, tenantId, input.docType, cleanSeries);

  const hasVatLines = input.lines.some((l) => Number(l.vatRate ?? 21) > 0);
  const isVatPayer = detectSellerVatPayer(tenant, hasVatLines);
  const { normalizedLines, subtotal, totalVAT, total } =
    computeDocumentTotalsFromLines(input.lines, isVatPayer);

  const currency = String(input.currency || "RON").trim().toUpperCase() || "RON";
  const issueDate = normalizeUblDate(input.issueDate);
  const exchangeRate = await resolveExchangeRateForCurrency(
    currency,
    issueDate,
    input.exchangeRate
  );
  const bankInfo = resolveTenantBankForCurrency(
    tenant,
    currency,
    input.companyIBAN,
    input.companyBank
  );

  const showPrices = input.showPrices === false ? 0 : 1;
  const autoConvertOnPsd2 = input.autoConvertOnPsd2 === false ? 0 : 1;
  const status: CommercialDocStatus = input.status || "sent";

  const insertRes = await db.execute(sql`
    INSERT INTO commercialDocuments (
      tenantId, docType, series, number, clientId, clientName, clientCUI, clientRegCom,
      clientAddress, clientCity, clientCountry, clientEmail, issueDate, dueDate, validUntil,
      currency, exchangeRate, subtotal, totalVAT, total, companyIBAN, companyBank,
      showPrices, autoConvertOnPsd2, delegateName, delegateIdCard, vehicleNumber, status, notes
    ) VALUES (
      ${tenantId},
      ${input.docType},
      ${allocated.series},
      ${allocated.number},
      ${input.clientId ?? null},
      ${input.clientName.trim()},
      ${input.clientCUI?.trim() || null},
      ${input.clientRegCom?.trim() || null},
      ${input.clientAddress?.trim() || null},
      ${input.clientCity?.trim() || null},
      ${(input.clientCountry || "RO").trim().toUpperCase()},
      ${input.clientEmail?.trim() || null},
      ${issueDate},
      ${input.dueDate ? normalizeUblDate(input.dueDate) : null},
      ${input.validUntil ? normalizeUblDate(input.validUntil) : null},
      ${currency},
      ${exchangeRate.toFixed(4)},
      ${subtotal.toFixed(2)},
      ${totalVAT.toFixed(2)},
      ${total.toFixed(2)},
      ${bankInfo.iban || null},
      ${bankInfo.bank || null},
      ${showPrices},
      ${autoConvertOnPsd2},
      ${input.delegateName?.trim() || null},
      ${input.delegateIdCard?.trim() || null},
      ${input.vehicleNumber?.trim() || null},
      ${status},
      ${input.notes?.trim() || null}
    )
  `);

  const docId = extractInsertId(insertRes);
  for (const line of normalizedLines) {
    await db.execute(sql`
      INSERT INTO commercialDocumentLines (
        tenantId, documentId, description, quantity, unit, unitPrice, vatRate, total, lineOrder
      ) VALUES (
        ${tenantId},
        ${docId},
        ${line.description},
        ${line.quantity.toFixed(2)},
        ${line.unit},
        ${line.unitPrice.toFixed(2)},
        ${line.vatRate.toFixed(2)},
        ${line.total.toFixed(2)},
        ${line.lineOrder}
      )
    `);
  }

  return getCommercialDocById(db, tenantId, docId);
}

export async function updateCommercialDoc(
  db: any,
  tenantId: number,
  docId: number,
  input: CommercialDocUpsertInput
): Promise<CommercialDocumentRecord> {
  const existing = await getCommercialDocById(db, tenantId, docId);
  if (existing.status === "converted") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Documentul a fost deja transformat în factură fiscală și nu mai poate fi modificat.",
    });
  }
  if (!input.lines || input.lines.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Adaugă cel puțin o linie pe document.",
    });
  }

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const hasVatLines = input.lines.some((l) => Number(l.vatRate ?? 21) > 0);
  const isVatPayer = detectSellerVatPayer(tenant, hasVatLines);
  const { normalizedLines, subtotal, totalVAT, total } =
    computeDocumentTotalsFromLines(input.lines, isVatPayer);

  const currency =
    String(input.currency || existing.currency || "RON")
      .trim()
      .toUpperCase() || "RON";
  const issueDate = normalizeUblDate(input.issueDate || existing.issueDate);
  const exchangeRate = await resolveExchangeRateForCurrency(
    currency,
    issueDate,
    input.exchangeRate ?? existing.exchangeRate
  );
  const bankInfo = resolveTenantBankForCurrency(
    tenant,
    currency,
    input.companyIBAN ?? existing.companyIBAN,
    input.companyBank ?? existing.companyBank
  );

  const cleanSeries =
    String(input.series || existing.series)
      .trim()
      .toUpperCase() || existing.series;
  const cleanNumber = String(input.number || existing.number).trim() || existing.number;
  const showPrices = input.showPrices === false ? 0 : 1;
  const autoConvertOnPsd2 = input.autoConvertOnPsd2 === false ? 0 : 1;
  const status: CommercialDocStatus = input.status || existing.status;

  await db.execute(sql`
    UPDATE commercialDocuments
    SET
      docType = ${input.docType || existing.docType},
      series = ${cleanSeries},
      number = ${cleanNumber},
      clientId = ${input.clientId ?? null},
      clientName = ${input.clientName.trim()},
      clientCUI = ${input.clientCUI?.trim() || null},
      clientRegCom = ${input.clientRegCom?.trim() || null},
      clientAddress = ${input.clientAddress?.trim() || null},
      clientCity = ${input.clientCity?.trim() || null},
      clientCountry = ${(input.clientCountry || "RO").trim().toUpperCase()},
      clientEmail = ${input.clientEmail?.trim() || null},
      issueDate = ${issueDate},
      dueDate = ${input.dueDate ? normalizeUblDate(input.dueDate) : null},
      validUntil = ${input.validUntil ? normalizeUblDate(input.validUntil) : null},
      currency = ${currency},
      exchangeRate = ${exchangeRate.toFixed(4)},
      subtotal = ${subtotal.toFixed(2)},
      totalVAT = ${totalVAT.toFixed(2)},
      total = ${total.toFixed(2)},
      companyIBAN = ${bankInfo.iban || null},
      companyBank = ${bankInfo.bank || null},
      showPrices = ${showPrices},
      autoConvertOnPsd2 = ${autoConvertOnPsd2},
      delegateName = ${input.delegateName?.trim() || null},
      delegateIdCard = ${input.delegateIdCard?.trim() || null},
      vehicleNumber = ${input.vehicleNumber?.trim() || null},
      status = ${status},
      notes = ${input.notes?.trim() || null}
    WHERE tenantId = ${tenantId} AND id = ${docId}
  `);

  await db.execute(
    sql`DELETE FROM commercialDocumentLines WHERE tenantId = ${tenantId} AND documentId = ${docId}`
  );
  for (const line of normalizedLines) {
    await db.execute(sql`
      INSERT INTO commercialDocumentLines (
        tenantId, documentId, description, quantity, unit, unitPrice, vatRate, total, lineOrder
      ) VALUES (
        ${tenantId},
        ${docId},
        ${line.description},
        ${line.quantity.toFixed(2)},
        ${line.unit},
        ${line.unitPrice.toFixed(2)},
        ${line.vatRate.toFixed(2)},
        ${line.total.toFixed(2)},
        ${line.lineOrder}
      )
    `);
  }

  return getCommercialDocById(db, tenantId, docId);
}

export async function updateCommercialDocStatus(
  db: any,
  tenantId: number,
  docId: number,
  status: CommercialDocStatus
): Promise<{ success: true }> {
  const existing = await getCommercialDocById(db, tenantId, docId);
  if (existing.status === "converted" && status !== "converted") {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Un document deja facturat nu poate fi readus în starea anterioară.",
    });
  }
  await db.execute(
    sql`UPDATE commercialDocuments SET status = ${status} WHERE tenantId = ${tenantId} AND id = ${docId}`
  );
  return { success: true };
}

export async function deleteCommercialDoc(
  db: any,
  tenantId: number,
  docId: number
): Promise<{ success: true }> {
  await getCommercialDocById(db, tenantId, docId);
  await db.execute(
    sql`DELETE FROM commercialDocumentLines WHERE tenantId = ${tenantId} AND documentId = ${docId}`
  );
  await db.execute(
    sql`DELETE FROM commercialDocuments WHERE tenantId = ${tenantId} AND id = ${docId}`
  );
  return { success: true };
}

// ─── 4. Database Workflow Functions ──────────────────────────────────────────

/**
 * Creates a full or partial storno emitted invoice with negative quantities and
 * valid UBL 2.1 <cac:BillingReference> referencing the original invoice.
 */
export async function createStornoEmittedInvoice(
  db: any,
  tenantId: number,
  params: {
    emittedInvoiceId: number;
    series?: string;
    issueDate?: string;
    partialLines?: Array<{ lineId: number; quantityToStorno: number }>;
    reason?: string;
  }
): Promise<{ id: number; number: string; total: number; currency: string }> {
  const [original] = await db
    .select()
    .from(emittedInvoices)
    .where(
      and(
        eq(emittedInvoices.id, params.emittedInvoiceId),
        eq(emittedInvoices.tenantId, tenantId)
      )
    )
    .limit(1);

  if (!original) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Factura originală nu a fost găsită în firma activă.",
    });
  }

  const origLines = await db
    .select()
    .from(emittedInvoiceLines)
    .where(eq(emittedInvoiceLines.emittedInvoiceId, original.id))
    .orderBy(asc(emittedInvoiceLines.lineOrder), asc(emittedInvoiceLines.id));

  if (origLines.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Factura originală nu conține linii pentru stornare.",
    });
  }

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  if (!tenant) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Datele firmei emitente nu au fost găsite.",
    });
  }

  const selectedSourceLines: Array<{
    orig: (typeof origLines)[number];
    qtyToStorno: number;
  }> = [];

  if (params.partialLines && params.partialLines.length > 0) {
    const byId = new Map(origLines.map((l: any) => [Number(l.id), l]));
    for (const req of params.partialLines) {
      const qty = Math.abs(Number(req.quantityToStorno) || 0);
      if (qty <= 0) continue;
      const found = byId.get(Number(req.lineId));
      if (!found) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Linia #${req.lineId} nu aparține facturii selectate.`,
        });
      }
      selectedSourceLines.push({ orig: found, qtyToStorno: qty });
    }
  } else {
    for (const l of origLines) {
      const qty = Math.abs(Number(l.quantity) || 0);
      if (qty > 0) {
        selectedSourceLines.push({ orig: l, qtyToStorno: qty });
      }
    }
  }

  if (selectedSourceLines.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Selectează cel puțin o linie cu cantitate pozitivă de stornat.",
    });
  }

  const stornoLineInputs = selectedSourceLines.map((item, idx) => ({
    description: item.orig.description,
    quantity: -Math.abs(round2(item.qtyToStorno)),
    unit: item.orig.unit || "buc",
    unitPrice: Math.abs(round2(Number(item.orig.unitPrice) || 0)),
    vatRate: Number(item.orig.vatRate ?? 21),
    lineOrder: idx,
  }));

  const hasVatLines = stornoLineInputs.some((l) => Number(l.vatRate) > 0);
  const isVatPayer = detectSellerVatPayer(tenant, hasVatLines);
  const { normalizedLines, subtotal, totalVAT, total } =
    computeDocumentTotalsFromLines(stornoLineInputs, isVatPayer);

  const targetSeries =
    String(params.series || original.series || "FACT")
      .trim()
      .toUpperCase() || "FACT";
  const nextNumber = await allocateNextEmittedInvoiceNumber(
    db,
    tenantId,
    targetSeries
  );
  const stornoIssueDate = normalizeUblDate(params.issueDate);
  const origIssueDateNorm = normalizeUblDate(original.issueDate);
  const currency = String(original.currency || "RON").toUpperCase();

  const stornoNotes =
    `Stornare factură ${original.number} din ${origIssueDateNorm}` +
    (params.reason?.trim() ? ` — ${params.reason.trim()}` : "");

  const exchangeRate = await resolveExchangeRateForCurrency(
    currency,
    stornoIssueDate,
    undefined,
    original.notes
  );

  const invoicePayloadForUbl: any = {
    number: nextNumber,
    issueDate: stornoIssueDate,
    dueDate: stornoIssueDate,
    clientName: original.clientName,
    clientCUI: original.clientCUI,
    clientAddress: original.clientAddress,
    clientCity: original.clientCity,
    clientCountry: original.clientCountry || "RO",
    currency,
    subtotal: subtotal.toFixed(2),
    totalVAT: totalVAT.toFixed(2),
    total: total.toFixed(2),
    companyIBAN: original.companyIBAN,
    companyBank: original.companyBank,
    notes: stornoNotes,
  };

  const ublLines: any[] = normalizedLines.map((l, idx) => ({
    id: idx + 1,
    reInvoiceId: 0,
    description: l.description,
    quantity: l.quantity.toFixed(2),
    unitPrice: l.unitPrice.toFixed(2),
    unit: l.unit,
    vatRate: l.vatRate.toFixed(2),
    total: l.total.toFixed(2),
    lineOrder: idx,
  }));

  const baseXml = generateUblXml(
    invoicePayloadForUbl,
    ublLines,
    tenant,
    exchangeRate
  );
  const stornoXml = buildStornoUblBillingReferenceXml(
    baseXml,
    original.number,
    origIssueDateNorm
  );

  const spvStatus = isExternalBuyer(original.clientCountry, original.clientCUI)
    ? "extern"
    : "nesincronizat";

  const insertRes = await db.insert(emittedInvoices).values({
    tenantId,
    number: nextNumber,
    series: targetSeries,
    clientId: original.clientId,
    clientName: original.clientName,
    clientCode: original.clientCode,
    clientCUI: original.clientCUI,
    clientRegCom: original.clientRegCom,
    clientAddress: original.clientAddress,
    clientCity: original.clientCity,
    clientCountry: original.clientCountry || "RO",
    clientEmail: original.clientEmail,
    clientPhone: original.clientPhone,
    issueDate: stornoIssueDate,
    dueDate: stornoIssueDate,
    subtotal: subtotal.toFixed(2),
    totalVAT: totalVAT.toFixed(2),
    total: total.toFixed(2),
    currency,
    companyIBAN: original.companyIBAN,
    companyBank: original.companyBank,
    status: "sent",
    spvStatus,
    notes: stornoNotes,
    rawXml: stornoXml,
  });

  const newInvoiceId = extractInsertId(insertRes);

  for (const line of normalizedLines) {
    await db.insert(emittedInvoiceLines).values({
      emittedInvoiceId: newInvoiceId,
      description: line.description,
      quantity: line.quantity.toFixed(2),
      unitPrice: line.unitPrice.toFixed(2),
      unit: line.unit,
      vatRate: line.vatRate.toFixed(2),
      total: line.total.toFixed(2),
      lineOrder: line.lineOrder,
    });
  }

  return {
    id: newInvoiceId,
    number: nextNumber,
    total,
    currency,
  };
}

function normalizePartnerIdentity(
  clientId?: number | null,
  cui?: string | null,
  name?: string | null
): string {
  if (clientId && Number(clientId) > 0) return `ID:${Number(clientId)}`;
  const cleanCui = String(cui || "")
    .replace(/^RO/i, "")
    .replace(/[^A-Z0-9]/gi, "")
    .toUpperCase();
  if (cleanCui && cleanCui !== "0000000000000") return `CUI:${cleanCui}`;
  const cleanName = String(name || "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^A-Z0-9]/gi, "")
    .toUpperCase();
  return `NAME:${cleanName}`;
}

/**
 * Converts 1 Proforma OR 1..N Avize from the same client (strictly verified for tenantId)
 * into an emittedInvoice + emittedInvoiceLines with UBL 2.1 XML, marking the source documents as 'converted'.
 */
export async function convertCommercialDocsToEmittedInvoice(
  db: any,
  tenantId: number,
  params: {
    documentIds: number[];
    series?: string;
    issueDate?: string;
    dueDays?: number;
    markPaid?: boolean;
  }
): Promise<{
  id: number;
  invoiceId: number;
  number: string;
  invoiceNumber: string;
  total: number;
  currency: string;
  convertedDocumentIds: number[];
}> {
  await ensureCommercialDocsTables(db);

  const uniqueIds = Array.from(
    new Set(
      (params.documentIds || [])
        .map((id) => Number(id))
        .filter((id) => Number.isFinite(id) && id > 0)
    )
  );
  if (uniqueIds.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Selectează cel puțin un document pentru facturare.",
    });
  }

  const docs: CommercialDocumentRecord[] = [];
  for (const id of uniqueIds) {
    const doc = await getCommercialDocById(db, tenantId, id);
    if (doc.status === "converted") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Documentul ${doc.number} a fost deja transformat în factură fiscală.`,
      });
    }
    if (doc.status === "cancelled") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Documentul ${doc.number} este anulat și nu poate fi facturat.`,
      });
    }
    docs.push(doc);
  }

  const firstDoc = docs[0];
  if (docs.length > 1) {
    const firstClientKey = normalizePartnerIdentity(
      firstDoc.clientId,
      firstDoc.clientCUI,
      firstDoc.clientName
    );
    for (const d of docs.slice(1)) {
      if (d.docType !== "aviz" || firstDoc.docType !== "aviz") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Facturarea cumulată este permisă doar pentru mai multe avize de însoțire.",
        });
      }
      const key = normalizePartnerIdentity(
        d.clientId,
        d.clientCUI,
        d.clientName
      );
      if (key !== firstClientKey) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Avizele selectate pentru facturare cumulată trebuie să aparțină aceluiași client.",
        });
      }
      if (d.currency !== firstDoc.currency) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Avizele selectate trebuie să aibă aceeași monedă.",
        });
      }
    }
  }

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  if (!tenant) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Firma activă nu a fost găsită.",
    });
  }

  const tenantSettings = parseSettingsJson(tenant.settings);
  const targetSeries =
    String(
      params.series || tenantSettings.invoiceSeries || "FACT"
    )
      .trim()
      .toUpperCase() || "FACT";
  const nextNumber = await allocateNextEmittedInvoiceNumber(
    db,
    tenantId,
    targetSeries
  );

  const issueDate = normalizeUblDate(params.issueDate);
  const dueDate =
    params.dueDays !== undefined
      ? addDaysToIsoDate(issueDate, params.dueDays)
      : firstDoc.dueDate
        ? normalizeUblDate(firstDoc.dueDate, issueDate)
        : addDaysToIsoDate(issueDate, 15);

  const mergedLineInputs: CommercialDocLineInput[] = [];
  for (const d of docs) {
    for (const line of d.lines || []) {
      const desc =
        docs.length > 1
          ? `${line.description} (Aviz ${d.number})`
          : line.description;
      mergedLineInputs.push({
        description: desc,
        quantity: Number(line.quantity),
        unit: line.unit || "buc",
        unitPrice: Number(line.unitPrice),
        vatRate: Number(line.vatRate ?? 21),
        lineOrder: mergedLineInputs.length,
      });
    }
  }

  if (mergedLineInputs.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Documentele selectate nu conțin linii facturabile.",
    });
  }

  const hasVatLines = mergedLineInputs.some((l) => Number(l.vatRate ?? 21) > 0);
  const isVatPayer = detectSellerVatPayer(tenant, hasVatLines);
  const { normalizedLines, subtotal, totalVAT, total } =
    computeDocumentTotalsFromLines(mergedLineInputs, isVatPayer);

  const currency = firstDoc.currency || "RON";
  const exchangeRate = await resolveExchangeRateForCurrency(
    currency,
    issueDate,
    firstDoc.exchangeRate
  );
  const bankInfo = resolveTenantBankForCurrency(
    tenant,
    currency,
    firstDoc.companyIBAN,
    firstDoc.companyBank
  );

  const sourceSummary =
    firstDoc.docType === "proforma"
      ? `Factură emisă conform proformei ${firstDoc.number} din ${normalizeUblDate(firstDoc.issueDate)}`
      : `Factură emisă conform ${docs.length === 1 ? "avizului" : "avizelor"} ${docs.map((d) => d.number).join(", ")}`;
  const currencyRateSuffix =
    currency !== "RON" ? ` (curs ${exchangeRate.toFixed(4)} RON/${currency})` : "";
  const extraNotes = docs
    .map((d) => d.notes?.trim())
    .filter(Boolean)
    .join("; ");
  const finalNotes = `${sourceSummary}${currencyRateSuffix}${extraNotes ? ` — ${extraNotes}` : ""}`;

  const invoiceForUbl: any = {
    number: nextNumber,
    issueDate,
    dueDate,
    clientName: firstDoc.clientName,
    clientCUI: firstDoc.clientCUI,
    clientAddress: firstDoc.clientAddress,
    clientCity: firstDoc.clientCity,
    clientCountry: firstDoc.clientCountry || "RO",
    currency,
    subtotal: subtotal.toFixed(2),
    totalVAT: totalVAT.toFixed(2),
    total: total.toFixed(2),
    companyIBAN: bankInfo.iban || null,
    companyBank: bankInfo.bank || null,
    notes: finalNotes,
  };

  const ublLines: any[] = normalizedLines.map((l, idx) => ({
    id: idx + 1,
    reInvoiceId: 0,
    description: l.description,
    quantity: l.quantity.toFixed(2),
    unitPrice: l.unitPrice.toFixed(2),
    unit: l.unit,
    vatRate: l.vatRate.toFixed(2),
    total: l.total.toFixed(2),
    lineOrder: idx,
  }));

  const rawXml = generateUblXml(invoiceForUbl, ublLines, tenant, exchangeRate);
  const spvStatus = isExternalBuyer(firstDoc.clientCountry, firstDoc.clientCUI)
    ? "extern"
    : "nesincronizat";

  const insertRes = await db.insert(emittedInvoices).values({
    tenantId,
    number: nextNumber,
    series: targetSeries,
    clientId: firstDoc.clientId,
    clientName: firstDoc.clientName,
    clientCUI: firstDoc.clientCUI ? firstDoc.clientCUI.slice(0, 20) : null,
    clientRegCom: firstDoc.clientRegCom
      ? firstDoc.clientRegCom.slice(0, 50)
      : null,
    clientAddress: firstDoc.clientAddress,
    clientCity: firstDoc.clientCity,
    clientCountry: (firstDoc.clientCountry || "RO").slice(0, 2).toUpperCase(),
    clientEmail: firstDoc.clientEmail,
    issueDate,
    dueDate,
    subtotal: subtotal.toFixed(2),
    totalVAT: totalVAT.toFixed(2),
    total: total.toFixed(2),
    currency: currency.slice(0, 3),
    companyIBAN: bankInfo.iban ? bankInfo.iban.slice(0, 50) : null,
    companyBank: bankInfo.bank ? bankInfo.bank.slice(0, 100) : null,
    status: params.markPaid ? "paid" : "sent",
    spvStatus,
    notes: finalNotes,
    rawXml,
  });

  const newInvoiceId = extractInsertId(insertRes);

  for (const line of normalizedLines) {
    await db.insert(emittedInvoiceLines).values({
      emittedInvoiceId: newInvoiceId,
      description: line.description.slice(0, 500),
      quantity: line.quantity.toFixed(2),
      unitPrice: line.unitPrice.toFixed(2),
      unit: line.unit.slice(0, 20),
      vatRate: line.vatRate.toFixed(2),
      total: line.total.toFixed(2),
      lineOrder: line.lineOrder,
    });
  }

  for (const docId of uniqueIds) {
    await db.execute(sql`
      UPDATE commercialDocuments
      SET status = 'converted', convertedEmittedInvoiceId = ${newInvoiceId}
      WHERE tenantId = ${tenantId} AND id = ${docId}
    `);
  }

  return {
    id: newInvoiceId,
    invoiceId: newInvoiceId,
    number: nextNumber,
    invoiceNumber: nextNumber,
    total,
    currency,
    convertedDocumentIds: uniqueIds,
  };
}

const LEGAL_SUFFIX_STOPWORDS = new Set([
  "SC",
  "SRL",
  "SA",
  "SRLD",
  "PFA",
  "II",
  "IF",
  "SNC",
  "SCS",
  "SOCIETATEA",
  "COMERCIALA",
  "LTD",
  "LIMITED",
  "GMBH",
  "INC",
  "CORP",
]);

function normalizeCounterpartyNameForMatch(raw?: string | null): string {
  if (!raw) return "";
  const tokens = String(raw)
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 0 && !LEGAL_SUFFIX_STOPWORDS.has(t));
  return tokens.join(" ");
}

function normalizeBareCui(raw?: string | null): string {
  const digits = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/^RO/, "")
    .replace(/[^0-9]/g, "");
  if (!digits || digits === "0000000000000" || digits.length < 4) return "";
  return digits;
}

/**
 * Automatically converts active PSD2-enabled Proformas (`autoConvertOnPsd2 = 1`) into paid
 * `emittedInvoices` whenever a matching incoming bank transaction (`direction = 'credit'`)
 * arrives within the last 45 days.
 */
export async function autoConvertPaidProformasFromBank(
  db: any,
  tenantId: number
): Promise<{ convertedCount: number; createdInvoiceIds: number[] }> {
  await ensureCommercialDocsTables(db);
  await ensureBankStatementTransactionsTable(db);

  const proformaRes = await db.execute(sql`
    SELECT *
    FROM commercialDocuments
    WHERE tenantId = ${tenantId}
      AND docType = 'proforma'
      AND status = 'sent'
      AND autoConvertOnPsd2 = 1
      AND convertedEmittedInvoiceId IS NULL
    ORDER BY issueDate ASC, id ASC
  `);
  const proformas = extractRows(proformaRes).map(mapCommercialDocRow);
  if (proformas.length === 0) {
    return { convertedCount: 0, createdInvoiceIds: [] };
  }

  const cutoffDate = addDaysToIsoDate(
    new Date().toISOString().split("T")[0],
    -45
  );
  const txRes = await db.execute(sql`
    SELECT id, txDate, currency, amount, counterparty, counterpartyCui, reference, rawDescription
    FROM bankStatementTransactions
    WHERE tenantId = ${tenantId}
      AND direction = 'credit'
      AND txDate >= ${cutoffDate}
    ORDER BY txDate DESC, id DESC
  `);
  const creditTxs = extractRows(txRes);
  if (creditTxs.length === 0) {
    return { convertedCount: 0, createdInvoiceIds: [] };
  }

  const usedTxIds = new Set<number>();
  const createdInvoiceIds: number[] = [];

  for (const prof of proformas) {
    const profCur = String(prof.currency || "RON").trim().toUpperCase();
    const profTotal = Number(prof.total || 0);
    if (profTotal <= 0) continue;

    const profNumClean = prof.number
      .replace(/[^A-Z0-9]/gi, "")
      .toUpperCase();
    const profCui = normalizeBareCui(prof.clientCUI);
    const profName = normalizeCounterpartyNameForMatch(prof.clientName);

    const matchedTx = creditTxs.find((tx: any) => {
      const txId = Number(tx.id);
      if (usedTxIds.has(txId)) return false;

      const txCur = String(tx.currency || "RON").trim().toUpperCase();
      if (txCur !== profCur) return false;

      const txAmt = Math.abs(Number(tx.amount || 0));
      if (Math.abs(txAmt - profTotal) > 0.05) return false;

      const combinedRef =
        `${tx.reference || ""} ${tx.rawDescription || ""}`
          .replace(/[^A-Z0-9]/gi, "")
          .toUpperCase();
      const mentionsProformaNumber =
        profNumClean.length >= 4 && combinedRef.includes(profNumClean);

      const txCui = normalizeBareCui(tx.counterpartyCui);
      const cuiMatches = Boolean(profCui && txCui && profCui === txCui);

      const txPartner = normalizeCounterpartyNameForMatch(
        tx.counterparty || tx.rawDescription
      );
      const nameMatches = Boolean(
        profName.length >= 4 &&
          txPartner.length >= 4 &&
          (txPartner === profName ||
            txPartner.includes(profName) ||
            profName.includes(txPartner))
      );

      return mentionsProformaNumber || cuiMatches || nameMatches;
    });

    if (!matchedTx) continue;

    usedTxIds.add(Number(matchedTx.id));
    const converted = await convertCommercialDocsToEmittedInvoice(
      db,
      tenantId,
      {
        documentIds: [prof.id],
        issueDate: matchedTx.txDate
          ? normalizeUblDate(matchedTx.txDate)
          : undefined,
        markPaid: true,
      }
    );
    createdInvoiceIds.push(converted.invoiceId);
  }

  return {
    convertedCount: createdInvoiceIds.length,
    createdInvoiceIds,
  };
}

// ─── 5. Cash Receipts (Chitanțier) & Cash Register (Registru de Casă) ────────

export async function getNextCashReceiptNumber(
  db: any,
  tenantId: number,
  series = "CHIT"
): Promise<{ series: string; number: string }> {
  await ensureCommercialDocsTables(db);
  const cleanSeries =
    String(series || "CHIT")
      .trim()
      .toUpperCase() || "CHIT";
  const execRes = await db.execute(
    sql`SELECT number FROM cashReceipts WHERE tenantId = ${tenantId} AND series = ${cleanSeries}`
  );
  const existing = extractRows<{ number: string }>(execRes).map((r) =>
    String(r.number || "")
  );
  return {
    series: cleanSeries,
    number: allocateNextSeriesNumber(existing, cleanSeries),
  };
}

export async function listTenantCashReceipts(
  db: any,
  tenantId: number
): Promise<CashReceiptRecord[]> {
  await ensureCommercialDocsTables(db);
  const execRes = await db.execute(sql`
    SELECT *
    FROM cashReceipts
    WHERE tenantId = ${tenantId}
    ORDER BY receiptDate DESC, id DESC
  `);
  return extractRows(execRes).map((r: any) => ({
    id: Number(r.id),
    tenantId: Number(r.tenantId),
    series: String(r.series || "CHIT"),
    number: String(r.number || ""),
    emittedInvoiceId:
      r.emittedInvoiceId !== null && r.emittedInvoiceId !== undefined
        ? Number(r.emittedInvoiceId)
        : null,
    invoiceNumber: r.invoiceNumber ? String(r.invoiceNumber) : null,
    clientId:
      r.clientId !== null && r.clientId !== undefined
        ? Number(r.clientId)
        : null,
    clientName: String(r.clientName || ""),
    clientCUI: r.clientCUI ? String(r.clientCUI) : null,
    clientAddress: r.clientAddress ? String(r.clientAddress) : null,
    receiptDate: String(r.receiptDate || ""),
    amount: Number(r.amount ?? 0) || 0,
    currency: String(r.currency || "RON").toUpperCase(),
    description: String(r.description || ""),
    status: r.status === "cancelled" ? "cancelled" : "valid",
    createdAt: r.createdAt,
  }));
}

async function trySyncInvoicePaymentsForCashReceipt(
  db: any,
  params: {
    tenantId: number;
    emittedInvoiceId: number;
    cashReceiptId: number;
    receiptNumber: string;
    receiptDate: string;
    amount: number;
    currency: string;
    description: string;
  }
): Promise<boolean> {
  try {
    const colsRes = await db.execute(sql`SHOW COLUMNS FROM invoicePayments`);
    const cols = new Set(
      extractRows<{ Field?: string; field?: string }>(colsRes)
        .map((c) => String(c.Field || c.field || ""))
        .filter(Boolean)
    );
    if (cols.size === 0) return false;

    const colNames: string[] = [];
    const colValues: any[] = [];
    const pushIf = (col: string, val: any) => {
      if (cols.has(col)) {
        colNames.push(col);
        colValues.push(val);
      }
    };

    pushIf("tenantId", params.tenantId);
    pushIf("targetType", "emitted");
    pushIf("targetId", params.emittedInvoiceId);
    pushIf("invoiceId", params.emittedInvoiceId);
    pushIf("emittedInvoiceId", params.emittedInvoiceId);
    pushIf("paymentDate", params.receiptDate);
    pushIf("amount", params.amount.toFixed(2));
    pushIf("currency", params.currency);
    pushIf("method", "cash");
    pushIf("paymentMethod", "cash");
    pushIf("reference", params.receiptNumber);
    pushIf("cashReceiptId", params.cashReceiptId);
    pushIf("notes", params.description);

    if (!colNames.includes("tenantId") || !colNames.includes("amount")) {
      return false;
    }

    const identifiersSql = sql.raw(colNames.map((c) => `\`${c}\``).join(", "));
    const valuesParts = colValues.map((v) => sql`${v}`);
    const valuesSql = sql.join(valuesParts, sql`, `);
    await db.execute(
      sql`INSERT INTO invoicePayments (${identifiersSql}) VALUES (${valuesSql})`
    );
    return true;
  } catch {
    return false;
  }
}

async function computeEmittedInvoicePaidTotal(
  db: any,
  tenantId: number,
  emittedInvoiceId: number
): Promise<number> {
  const cashRes = await db.execute(sql`
    SELECT COALESCE(SUM(amount), 0) AS cashPaid
    FROM cashReceipts
    WHERE tenantId = ${tenantId}
      AND emittedInvoiceId = ${emittedInvoiceId}
      AND status = 'valid'
  `);
  let totalPaid = Number(extractRows(cashRes)[0]?.cashPaid ?? 0) || 0;

  // Also include non-cash payments from invoicePayments if table exists
  try {
    const colsRes = await db.execute(sql`SHOW COLUMNS FROM invoicePayments`);
    const cols = new Set(
      extractRows<{ Field?: string; field?: string }>(colsRes).map((c) =>
        String(c.Field || c.field || "")
      )
    );
    if (cols.has("tenantId") && cols.has("amount")) {
      const idCol = cols.has("targetId")
        ? "targetId"
        : cols.has("emittedInvoiceId")
          ? "emittedInvoiceId"
          : cols.has("invoiceId")
            ? "invoiceId"
            : null;
      if (idCol) {
        const hasTargetType = cols.has("targetType");
        const hasCashReceiptId = cols.has("cashReceiptId");
        const hasMethod = cols.has("method");

        const whereClauses: any[] = [
          sql`tenantId = ${tenantId}`,
          sql`${sql.raw(`\`${idCol}\``)} = ${emittedInvoiceId}`,
        ];
        if (hasTargetType) whereClauses.push(sql`targetType = 'emitted'`);
        if (hasCashReceiptId) {
          whereClauses.push(sql`cashReceiptId IS NULL`);
        } else if (hasMethod) {
          whereClauses.push(sql`method != 'cash'`);
        }

        const otherRes = await db.execute(
          sql`SELECT COALESCE(SUM(amount), 0) AS otherPaid FROM invoicePayments WHERE ${sql.join(
            whereClauses,
            sql` AND `
          )}`
        );
        totalPaid += Number(extractRows(otherRes)[0]?.otherPaid ?? 0) || 0;
      }
    }
  } catch {
    /* invoicePayments table may not exist yet */
  }

  return round2(totalPaid);
}

/**
 * Emits an official Chitanță Fiscală, records the corresponding 'in' entry in Registru de Casă,
 * optionally syncs `invoicePayments`, and marks `emittedInvoices.status = 'paid'` when settled.
 */
export async function createCashReceiptWithRegisterEntry(
  db: any,
  tenantId: number,
  params: {
    series?: string;
    number?: string;
    emittedInvoiceId?: number | null;
    invoiceNumber?: string | null;
    clientId?: number | null;
    clientName: string;
    clientCUI?: string | null;
    clientAddress?: string | null;
    receiptDate: string;
    amount: number;
    currency?: string;
    description?: string;
  }
): Promise<{
  id: number;
  receiptId: number;
  registerEntryId: number;
  series: string;
  number: string;
  amount: number;
  currency: string;
  markedInvoicePaid: boolean;
}> {
  await ensureCommercialDocsTables(db);

  const cleanAmount = round2(Number(params.amount) || 0);
  if (cleanAmount <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Suma chitanței trebuie să fie strict pozitivă.",
    });
  }

  let linkedInvoice: any = null;
  if (params.emittedInvoiceId) {
    const [inv] = await db
      .select()
      .from(emittedInvoices)
      .where(
        and(
          eq(emittedInvoices.id, params.emittedInvoiceId),
          eq(emittedInvoices.tenantId, tenantId)
        )
      )
      .limit(1);
    if (!inv) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Factura selectată nu aparține firmei active.",
      });
    }
    linkedInvoice = inv;
  }

  const cleanSeries =
    String(params.series || "CHIT")
      .trim()
      .toUpperCase() || "CHIT";
  const allocated = params.number?.trim()
    ? { series: cleanSeries, number: params.number.trim() }
    : await getNextCashReceiptNumber(db, tenantId, cleanSeries);

  const receiptDate = normalizeUblDate(params.receiptDate);
  const cleanCurrency =
    String(params.currency || linkedInvoice?.currency || "RON")
      .trim()
      .toUpperCase() || "RON";
  const clientName =
    String(params.clientName || linkedInvoice?.clientName || "").trim();
  if (!clientName) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Numele clientului este obligatoriu pe chitanță.",
    });
  }

  const clientCUI =
    params.clientCUI?.trim() || linkedInvoice?.clientCUI || null;
  const clientAddress =
    params.clientAddress?.trim() || linkedInvoice?.clientAddress || null;
  const clientId = params.clientId ?? linkedInvoice?.clientId ?? null;
  const invoiceNumber =
    params.invoiceNumber?.trim() || linkedInvoice?.number || null;
  const description =
    params.description?.trim() ||
    (invoiceNumber
      ? `Contravaloare factură ${invoiceNumber}`
      : `Încasare numerar de la ${clientName}`);

  const receiptInsert = await db.execute(sql`
    INSERT INTO cashReceipts (
      tenantId, series, number, emittedInvoiceId, invoiceNumber,
      clientId, clientName, clientCUI, clientAddress,
      receiptDate, amount, currency, description, status
    ) VALUES (
      ${tenantId},
      ${allocated.series},
      ${allocated.number},
      ${linkedInvoice ? linkedInvoice.id : null},
      ${invoiceNumber},
      ${clientId},
      ${clientName},
      ${clientCUI},
      ${clientAddress},
      ${receiptDate},
      ${cleanAmount.toFixed(2)},
      ${cleanCurrency},
      ${description.slice(0, 500)},
      'valid'
    )
  `);
  const receiptId = extractInsertId(receiptInsert);

  const regInsert = await db.execute(sql`
    INSERT INTO cashRegisterEntries (
      tenantId, entryDate, direction, docType, docNumber,
      partnerName, partnerCui, description, amount, currency,
      cashReceiptId, emittedInvoiceId, receivedInvoiceId
    ) VALUES (
      ${tenantId},
      ${receiptDate},
      'in',
      'chitanta',
      ${allocated.number},
      ${clientName},
      ${clientCUI},
      ${description.slice(0, 500)},
      ${cleanAmount.toFixed(2)},
      ${cleanCurrency},
      ${receiptId},
      ${linkedInvoice ? linkedInvoice.id : null},
      ${null}
    )
  `);
  const registerEntryId = extractInsertId(regInsert);

  let markedInvoicePaid = false;
  if (linkedInvoice) {
    await trySyncInvoicePaymentsForCashReceipt(db, {
      tenantId,
      emittedInvoiceId: linkedInvoice.id,
      cashReceiptId: receiptId,
      receiptNumber: allocated.number,
      receiptDate,
      amount: cleanAmount,
      currency: cleanCurrency,
      description,
    });

    const paidTotal = await computeEmittedInvoicePaidTotal(
      db,
      tenantId,
      linkedInvoice.id
    );
    const invTotal = Number(linkedInvoice.total || 0);
    if (invTotal > 0 && paidTotal >= invTotal - 0.05) {
      await db
        .update(emittedInvoices)
        .set({ status: "paid" })
        .where(
          and(
            eq(emittedInvoices.id, linkedInvoice.id),
            eq(emittedInvoices.tenantId, tenantId)
          )
        );
      markedInvoicePaid = true;
    }
  }

  return {
    id: receiptId,
    receiptId,
    registerEntryId,
    series: allocated.series,
    number: allocated.number,
    amount: cleanAmount,
    currency: cleanCurrency,
    markedInvoicePaid,
  };
}

export async function cancelCashReceiptWithRegisterRollback(
  db: any,
  tenantId: number,
  receiptId: number
): Promise<{ success: true }> {
  await ensureCommercialDocsTables(db);
  const res = await db.execute(
    sql`SELECT * FROM cashReceipts WHERE tenantId = ${tenantId} AND id = ${receiptId} LIMIT 1`
  );
  const row = extractRows(res)[0];
  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Chitanța nu a fost găsită.",
    });
  }

  await db.execute(
    sql`UPDATE cashReceipts SET status = 'cancelled' WHERE tenantId = ${tenantId} AND id = ${receiptId}`
  );
  await db.execute(
    sql`DELETE FROM cashRegisterEntries WHERE tenantId = ${tenantId} AND cashReceiptId = ${receiptId}`
  );

  try {
    await db.execute(
      sql`DELETE FROM invoicePayments WHERE tenantId = ${tenantId} AND cashReceiptId = ${receiptId}`
    );
  } catch {
    /* invoicePayments table may not exist */
  }

  if (row.emittedInvoiceId) {
    const invId = Number(row.emittedInvoiceId);
    const [inv] = await db
      .select()
      .from(emittedInvoices)
      .where(
        and(
          eq(emittedInvoices.id, invId),
          eq(emittedInvoices.tenantId, tenantId)
        )
      )
      .limit(1);
    if (inv && inv.status === "paid") {
      const paidTotal = await computeEmittedInvoicePaidTotal(
        db,
        tenantId,
        invId
      );
      if (paidTotal < Number(inv.total || 0) - 0.05) {
        await db
          .update(emittedInvoices)
          .set({ status: "sent" })
          .where(
            and(
              eq(emittedInvoices.id, invId),
              eq(emittedInvoices.tenantId, tenantId)
            )
          );
      }
    }
  }

  return { success: true };
}

export async function createManualCashRegisterEntry(
  db: any,
  tenantId: number,
  params: {
    entryDate: string;
    direction?: CashRegisterDirection;
    docType: CashRegisterDocType;
    docNumber: string;
    partnerName?: string | null;
    partnerCui?: string | null;
    description: string;
    amount: number;
    currency?: string;
    emittedInvoiceId?: number | null;
    receivedInvoiceId?: number | null;
  }
): Promise<{ id: number }> {
  await ensureCommercialDocsTables(db);
  const cleanAmount = round2(Number(params.amount) || 0);
  if (cleanAmount <= 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Suma operațiunii de casă trebuie să fie strict pozitivă.",
    });
  }

  // Enforce accounting direction semantics when docType implies direction
  let direction: CashRegisterDirection = params.direction || "in";
  if (
    params.docType === "dispozitie_plata" ||
    params.docType === "depunere_banca"
  ) {
    direction = "out";
  } else if (
    params.docType === "dispozitie_incasare" ||
    params.docType === "ridicare_banca" ||
    params.docType === "chitanta" ||
    params.docType === "bon_fiscal"
  ) {
    direction = params.direction || "in";
  }

  const entryDate = normalizeUblDate(params.entryDate);
  const cleanCurrency =
    String(params.currency || "RON")
      .trim()
      .toUpperCase() || "RON";

  const ins = await db.execute(sql`
    INSERT INTO cashRegisterEntries (
      tenantId, entryDate, direction, docType, docNumber,
      partnerName, partnerCui, description, amount, currency,
      cashReceiptId, emittedInvoiceId, receivedInvoiceId
    ) VALUES (
      ${tenantId},
      ${entryDate},
      ${direction},
      ${params.docType},
      ${params.docNumber.trim()},
      ${params.partnerName?.trim() || null},
      ${params.partnerCui?.trim() || null},
      ${params.description.trim().slice(0, 500)},
      ${cleanAmount.toFixed(2)},
      ${cleanCurrency},
      ${null},
      ${params.emittedInvoiceId ?? null},
      ${params.receivedInvoiceId ?? null}
    )
  `);
  return { id: extractInsertId(ins) };
}

export async function deleteManualCashRegisterEntry(
  db: any,
  tenantId: number,
  entryId: number
): Promise<{ success: true }> {
  await ensureCommercialDocsTables(db);
  const res = await db.execute(
    sql`SELECT * FROM cashRegisterEntries WHERE tenantId = ${tenantId} AND id = ${entryId} LIMIT 1`
  );
  const row = extractRows(res)[0];
  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Operațiunea de casă nu a fost găsită.",
    });
  }
  if (row.cashReceiptId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Această înregistrare provine dintr-o chitanță fiscală. Anulează chitanța din tab-ul Chitanțe.",
    });
  }
  await db.execute(
    sql`DELETE FROM cashRegisterEntries WHERE tenantId = ${tenantId} AND id = ${entryId}`
  );
  return { success: true };
}

export async function getCashRegisterReport(
  db: any,
  tenantId: number,
  params?: { month?: string; currency?: string }
): Promise<{
  month: string;
  currency: string;
  openingBalance: number;
  totalIn: number;
  totalOut: number;
  closingBalance: number;
  entries: CashRegisterEntryRecord[];
}> {
  await ensureCommercialDocsTables(db);
  const nowMonth = new Date().toISOString().slice(0, 7);
  const rawMonth = String(params?.month || "all").trim();
  const isSpecificMonth = /^\d{4}-\d{2}$/.test(rawMonth);
  const currency =
    String(params?.currency || "RON")
      .trim()
      .toUpperCase() || "RON";

  let openingBalance = 0;
  let rows: any[] = [];

  if (isSpecificMonth) {
    const monthStart = `${rawMonth}-01`;
    const monthEnd = `${rawMonth}-31`;

    const openRes = await db.execute(sql`
      SELECT
        COALESCE(SUM(CASE WHEN direction = 'in' THEN amount ELSE -amount END), 0) AS openingBal
      FROM cashRegisterEntries
      WHERE tenantId = ${tenantId}
        AND UPPER(COALESCE(currency, 'RON')) = ${currency}
        AND entryDate < ${monthStart}
    `);
    openingBalance = round2(Number(extractRows(openRes)[0]?.openingBal ?? 0));

    const entriesRes = await db.execute(sql`
      SELECT *
      FROM cashRegisterEntries
      WHERE tenantId = ${tenantId}
        AND UPPER(COALESCE(currency, 'RON')) = ${currency}
        AND entryDate >= ${monthStart}
        AND entryDate <= ${monthEnd}
      ORDER BY entryDate ASC, id ASC
    `);
    rows = extractRows(entriesRes);
  } else {
    openingBalance = 0;
    const entriesRes = await db.execute(sql`
      SELECT *
      FROM cashRegisterEntries
      WHERE tenantId = ${tenantId}
        AND UPPER(COALESCE(currency, 'RON')) = ${currency}
      ORDER BY entryDate ASC, id ASC
    `);
    rows = extractRows(entriesRes);
  }

  let running = openingBalance;
  let totalIn = 0;
  let totalOut = 0;

  const entries: CashRegisterEntryRecord[] = rows.map((r: any) => {
    const amt = round2(Number(r.amount ?? 0));
    const dir: CashRegisterDirection = r.direction === "out" ? "out" : "in";
    if (dir === "in") {
      totalIn = round2(totalIn + amt);
      running = round2(running + amt);
    } else {
      totalOut = round2(totalOut + amt);
      running = round2(running - amt);
    }

    return {
      id: Number(r.id),
      tenantId: Number(r.tenantId),
      entryDate: String(r.entryDate || ""),
      direction: dir,
      docType: (r.docType || "chitanta") as CashRegisterDocType,
      docNumber: String(r.docNumber || ""),
      partnerName: r.partnerName ? String(r.partnerName) : null,
      partnerCui: r.partnerCui ? String(r.partnerCui) : null,
      description: String(r.description || ""),
      amount: amt,
      currency: String(r.currency || currency).toUpperCase(),
      cashReceiptId:
        r.cashReceiptId !== null && r.cashReceiptId !== undefined
          ? Number(r.cashReceiptId)
          : null,
      emittedInvoiceId:
        r.emittedInvoiceId !== null && r.emittedInvoiceId !== undefined
          ? Number(r.emittedInvoiceId)
          : null,
      receivedInvoiceId:
        r.receivedInvoiceId !== null && r.receivedInvoiceId !== undefined
          ? Number(r.receivedInvoiceId)
          : null,
      runningBalance: running,
      createdAt: r.createdAt,
    };
  });

  return {
    month: isSpecificMonth ? rawMonth : nowMonth,
    currency,
    openingBalance,
    totalIn,
    totalOut,
    closingBalance: round2(openingBalance + totalIn - totalOut),
    entries,
  };
}

// ─── 6. PDF & XLSX Generators ────────────────────────────────────────────────

const DOC_TYPE_LABELS_RO: Record<string, string> = {
  chitanta: "Chitanță",
  bon_fiscal: "Bon fiscal",
  dispozitie_plata: "Dispoziție de plată",
  dispozitie_incasare: "Dispoziție de încasare",
  depunere_banca: "Depunere la bancă",
  ridicare_banca: "Ridicare numerar bancă",
};

function pdfToBuffer(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) =>
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    );
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
}

/**
 * Generates an Apple-clean A4 PDF for FACTURĂ PROFORMĂ (with EPC Instant Payment QR code)
 * or AVIZ DE ÎNSOȚIRE A MĂRFII (respecting showPrices = 0/1, delegat, CI, nr. auto, signatures).
 */
export async function generateCommercialDocPdfBuffer(
  db: any,
  tenantId: number,
  docId: number
): Promise<Buffer> {
  const commDoc = await getCommercialDocById(db, tenantId, docId);
  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const settings = parseSettingsJson(tenant?.settings);
  const accent = String(settings.themeColor || "#0f172a").startsWith("#")
    ? String(settings.themeColor || "#0f172a")
    : "#0f172a";

  const bankInfo = resolveTenantBankForCurrency(
    tenant,
    commDoc.currency,
    commDoc.companyIBAN,
    commDoc.companyBank
  );

  let qrBuffer: Buffer | null = null;
  if (
    commDoc.docType === "proforma" &&
    bankInfo.iban &&
    commDoc.total > 0 &&
    tenant?.name
  ) {
    try {
      const epcPayload = buildEpcPaymentQrString({
        beneficiaryName: tenant.name,
        iban: bankInfo.iban,
        amount: commDoc.total,
        currency: commDoc.currency,
        reference: `Proforma ${commDoc.number}`,
      });
      qrBuffer = await QRCode.toBuffer(epcPayload, {
        type: "png",
        errorCorrectionLevel: "M",
        margin: 1,
        width: 140,
      });
    } catch {
      qrBuffer = null;
    }
  }

  const pdf = new PDFDocument({ size: "A4", margin: 40 });
  const bufferPromise = pdfToBuffer(pdf);
  const fonts = attachSafeRobotoFonts(pdf);

  const leftX = 40;
  const pageW = pdf.page.width - 80;
  const isProforma = commDoc.docType === "proforma";
  const showPrices = isProforma ? true : commDoc.showPrices;

  // Top Accent Bar
  pdf.rect(leftX, 34, pageW, 3.5).fill(accent);

  // Header Title & Document Metadata
  pdf
    .fillColor("#0f172a")
    .font(fonts.bold)
    .fontSize(18)
    .text(
      isProforma ? "FACTURĂ PROFORMĂ" : "AVIZ DE ÎNSOȚIRE A MĂRFII",
      leftX,
      48,
      { width: 320 }
    );

  pdf
    .fillColor("#64748b")
    .font(fonts.reg)
    .fontSize(8.5)
    .text(
      isProforma
        ? "Document comercial fără valoare fiscală — nu ține loc de factură fiscală"
        : "Document justificativ de însoțire a mărfurilor pe timpul transportului (OMFP 2634/2015)",
      leftX,
      71,
      { width: 330 }
    );

  // Right Metadata Pill Box
  const metaX = leftX + pageW - 185;
  pdf
    .roundedRect(metaX, 46, 185, isProforma ? 66 : 52, 6)
    .fillAndStroke("#f8fafc", "#e2e8f0");

  pdf
    .fillColor("#0f172a")
    .font(fonts.bold)
    .fontSize(10.5)
    .text(`Seria ${commDoc.series}   Nr. ${commDoc.number}`, metaX + 10, 54, {
      width: 165,
      align: "right",
    });

  pdf
    .fillColor("#334155")
    .font(fonts.reg)
    .fontSize(8.5)
    .text(`Data emiterii: ${formatDateRo(commDoc.issueDate)}`, metaX + 10, 70, {
      width: 165,
      align: "right",
    });

  if (isProforma) {
    const validLabel = commDoc.validUntil
      ? `Valabilă până la: ${formatDateRo(commDoc.validUntil)}`
      : commDoc.dueDate
        ? `Scadență: ${formatDateRo(commDoc.dueDate)}`
        : `Monedă: ${commDoc.currency}`;
    pdf.text(validLabel, metaX + 10, 83, { width: 165, align: "right" });
    if (commDoc.currency !== "RON" && commDoc.exchangeRate > 0) {
      pdf.text(
        `Curs BNR: ${commDoc.exchangeRate.toFixed(4)} RON/${commDoc.currency}`,
        metaX + 10,
        96,
        { width: 165, align: "right" }
      );
    }
  } else {
    pdf.text(`Monedă referință: ${commDoc.currency}`, metaX + 10, 83, {
      width: 165,
      align: "right",
    });
  }

  // Supplier & Client Cards
  const cardsY = 124;
  const cardW = (pageW - 14) / 2;
  const cardH = 104;

  pdf
    .roundedRect(leftX, cardsY, cardW, cardH, 6)
    .fillAndStroke("#ffffff", "#e2e8f0");
  pdf
    .roundedRect(leftX + cardW + 14, cardsY, cardW, cardH, 6)
    .fillAndStroke("#ffffff", "#e2e8f0");

  // Supplier details
  pdf
    .fillColor("#64748b")
    .font(fonts.bold)
    .fontSize(7.5)
    .text("FURNIZOR / EMITENT", leftX + 10, cardsY + 9);
  pdf
    .fillColor("#0f172a")
    .font(fonts.bold)
    .fontSize(10)
    .text(tenant?.name || "Furnizor", leftX + 10, cardsY + 21, {
      width: cardW - 20,
    });

  const supplierLines: string[] = [];
  if (tenant?.cui) supplierLines.push(`CIF: ${tenant.cui}`);
  if (settings.regCom) supplierLines.push(`Reg. Com.: ${settings.regCom}`);
  if (tenant?.address) supplierLines.push(`Adresă: ${tenant.address}`);
  if (bankInfo.iban) supplierLines.push(`IBAN: ${bankInfo.iban}`);
  if (bankInfo.bank) supplierLines.push(`Bancă: ${bankInfo.bank}`);

  pdf
    .fillColor("#334155")
    .font(fonts.reg)
    .fontSize(8.2)
    .text(supplierLines.join("\n"), leftX + 10, cardsY + 37, {
      width: cardW - 20,
      lineGap: 1.5,
    });

  // Client details
  const clientCardX = leftX + cardW + 14;
  pdf
    .fillColor("#64748b")
    .font(fonts.bold)
    .fontSize(7.5)
    .text(
      isProforma ? "CLIENT / BENEFICIAR" : "DESTINATAR / CLIENT",
      clientCardX + 10,
      cardsY + 9
    );
  pdf
    .fillColor("#0f172a")
    .font(fonts.bold)
    .fontSize(10)
    .text(commDoc.clientName, clientCardX + 10, cardsY + 21, {
      width: cardW - 20,
    });

  const clientDetails: string[] = [];
  if (commDoc.clientCUI) clientDetails.push(`CIF / CNP: ${commDoc.clientCUI}`);
  if (commDoc.clientRegCom)
    clientDetails.push(`Reg. Com.: ${commDoc.clientRegCom}`);
  if (commDoc.clientAddress)
    clientDetails.push(
      `Adresă: ${commDoc.clientAddress}${commDoc.clientCity ? `, ${commDoc.clientCity}` : ""}`
    );
  else if (commDoc.clientCity)
    clientDetails.push(`Localitate: ${commDoc.clientCity}`);
  if (commDoc.clientEmail) clientDetails.push(`Email: ${commDoc.clientEmail}`);

  pdf
    .fillColor("#334155")
    .font(fonts.reg)
    .fontSize(8.2)
    .text(clientDetails.join("\n"), clientCardX + 10, cardsY + 37, {
      width: cardW - 20,
      lineGap: 1.5,
    });

  // Table Header
  let y = cardsY + cardH + 18;
  const drawTableHeader = (topY: number) => {
    pdf.roundedRect(leftX, topY, pageW, 22, 4).fill("#0f172a");
    pdf.fillColor("#ffffff").font(fonts.bold).fontSize(8);

    if (showPrices) {
      pdf.text("#", leftX + 6, topY + 6.5, { width: 20 });
      pdf.text("Denumire produse / servicii", leftX + 28, topY + 6.5, {
        width: 215,
      });
      pdf.text("UM", leftX + 246, topY + 6.5, { width: 34, align: "center" });
      pdf.text("Cant.", leftX + 282, topY + 6.5, { width: 48, align: "right" });
      pdf.text("Preț unitar", leftX + 334, topY + 6.5, {
        width: 68,
        align: "right",
      });
      pdf.text("TVA", leftX + 404, topY + 6.5, { width: 34, align: "right" });
      pdf.text(`Valoare (${commDoc.currency})`, leftX + 440, topY + 6.5, {
        width: pageW - 446,
        align: "right",
      });
    } else {
      pdf.text("#", leftX + 8, topY + 6.5, { width: 26 });
      pdf.text("Denumire bunuri livrate", leftX + 38, topY + 6.5, {
        width: 340,
      });
      pdf.text("UM", leftX + 385, topY + 6.5, { width: 50, align: "center" });
      pdf.text("Cantitate livrată", leftX + 440, topY + 6.5, {
        width: pageW - 448,
        align: "right",
      });
    }
  };

  drawTableHeader(y);
  y += 24;

  const lines = commDoc.lines || [];
  lines.forEach((line, idx) => {
    const descWidth = showPrices ? 215 : 340;
    pdf.font(fonts.reg).fontSize(8.5);
    const textHeight = pdf.heightOfString(line.description || "", {
      width: descWidth,
    });
    const rowH = Math.max(22, Math.ceil(textHeight) + 10);

    if (y + rowH > pdf.page.height - 175) {
      pdf.addPage();
      y = 44;
      drawTableHeader(y);
      y += 24;
    }

    if (idx % 2 === 1) {
      pdf.rect(leftX, y, pageW, rowH).fill("#f8fafc");
    }
    pdf
      .moveTo(leftX, y + rowH)
      .lineTo(leftX + pageW, y + rowH)
      .lineWidth(0.5)
      .strokeColor("#e2e8f0")
      .stroke();

    pdf.fillColor("#0f172a").font(fonts.reg).fontSize(8.5);
    if (showPrices) {
      pdf.text(String(idx + 1), leftX + 6, y + 6, { width: 20 });
      pdf.text(line.description, leftX + 28, y + 6, { width: 215 });
      pdf.text(line.unit || "buc", leftX + 246, y + 6, {
        width: 34,
        align: "center",
      });
      pdf.text(formatMoneyRo(line.quantity), leftX + 282, y + 6, {
        width: 48,
        align: "right",
      });
      pdf.text(formatMoneyRo(line.unitPrice), leftX + 334, y + 6, {
        width: 68,
        align: "right",
      });
      pdf.text(`${round2(line.vatRate)}%`, leftX + 404, y + 6, {
        width: 34,
        align: "right",
      });
      pdf
        .font(fonts.bold)
        .text(formatMoneyRo(line.total), leftX + 440, y + 6, {
          width: pageW - 446,
          align: "right",
        });
    } else {
      pdf.text(String(idx + 1), leftX + 8, y + 6, { width: 26 });
      pdf.text(line.description, leftX + 38, y + 6, { width: 340 });
      pdf.text(line.unit || "buc", leftX + 385, y + 6, {
        width: 50,
        align: "center",
      });
      pdf
        .font(fonts.bold)
        .text(formatMoneyRo(line.quantity), leftX + 440, y + 6, {
          width: pageW - 448,
          align: "right",
        });
    }

    y += rowH;
  });

  y += 14;
  if (y > pdf.page.height - 200) {
    pdf.addPage();
    y = 48;
  }

  // Totals & EPC QR / Aviz Expedition Footer
  if (showPrices) {
    const totalsBoxW = 215;
    const totalsX = leftX + pageW - totalsBoxW;
    const totalsH =
      commDoc.currency !== "RON" && commDoc.exchangeRate > 0 ? 84 : 68;

    pdf
      .roundedRect(totalsX, y, totalsBoxW, totalsH, 6)
      .fillAndStroke("#f8fafc", "#cbd5e1");

    pdf.fillColor("#475569").font(fonts.reg).fontSize(8.5);
    pdf.text("Subtotal fără TVA:", totalsX + 10, y + 10, { width: 100 });
    pdf
      .fillColor("#0f172a")
      .font(fonts.bold)
      .text(
        `${formatMoneyRo(commDoc.subtotal)} ${commDoc.currency}`,
        totalsX + 105,
        y + 10,
        { width: 100, align: "right" }
      );

    pdf
      .fillColor("#475569")
      .font(fonts.reg)
      .text("Total TVA:", totalsX + 10, y + 25, { width: 100 });
    pdf
      .fillColor("#0f172a")
      .font(fonts.bold)
      .text(
        `${formatMoneyRo(commDoc.totalVAT)} ${commDoc.currency}`,
        totalsX + 105,
        y + 25,
        { width: 100, align: "right" }
      );

    pdf
      .moveTo(totalsX + 10, y + 41)
      .lineTo(totalsX + totalsBoxW - 10, y + 41)
      .lineWidth(0.6)
      .strokeColor("#cbd5e1")
      .stroke();

    pdf
      .fillColor("#0f172a")
      .font(fonts.bold)
      .fontSize(10)
      .text(
        isProforma ? "TOTAL DE PLATĂ:" : "TOTAL AVIZ:",
        totalsX + 10,
        y + 47,
        { width: 100 }
      );
    pdf.text(
      `${formatMoneyRo(commDoc.total)} ${commDoc.currency}`,
      totalsX + 100,
      y + 47,
      { width: 105, align: "right" }
    );

    if (commDoc.currency !== "RON" && commDoc.exchangeRate > 0) {
      const totalRon = round2(commDoc.total * commDoc.exchangeRate);
      pdf
        .fillColor("#64748b")
        .font(fonts.reg)
        .fontSize(8)
        .text(
          `Echivalent BNR: ${formatMoneyRo(totalRon)} RON`,
          totalsX + 10,
          y + 65,
          { width: totalsBoxW - 20, align: "right" }
        );
    }

    // EPC QR Code on the left of Totals for Proforma
    if (isProforma && qrBuffer) {
      pdf
        .roundedRect(leftX, y, 275, 84, 6)
        .fillAndStroke("#ffffff", "#e2e8f0");
      try {
        pdf.image(qrBuffer, leftX + 8, y + 8, { width: 68, height: 68 });
      } catch {
        /* ignore QR image decode edge case */
      }
      pdf
        .fillColor("#0f172a")
        .font(fonts.bold)
        .fontSize(8.5)
        .text("Plată rapidă prin cod QR (EPC)", leftX + 84, y + 12, {
          width: 182,
        });
      pdf
        .fillColor("#475569")
        .font(fonts.reg)
        .fontSize(7.8)
        .text(
          `Scanează codul din aplicația bancară pentru a precompleta IBAN-ul ${bankInfo.iban}, suma de ${formatMoneyRo(commDoc.total)} ${commDoc.currency} și referința ${commDoc.number}.`,
          leftX + 84,
          y + 26,
          { width: 182, lineGap: 1.5 }
        );
    } else if (commDoc.notes) {
      pdf
        .fillColor("#475569")
        .font(fonts.reg)
        .fontSize(8.2)
        .text(`Mențiuni: ${commDoc.notes}`, leftX, y + 6, { width: 275 });
    }

    y += Math.max(totalsH, qrBuffer ? 88 : 72) + 14;
  } else {
    pdf
      .fillColor("#475569")
      .font(fonts.reg)
      .fontSize(8.2)
      .text(
        "Notă: Aviz emis fără afișarea prețurilor — facturarea se efectuează ulterior.",
        leftX,
        y,
        { width: pageW }
      );
    y += 20;
  }

  // Aviz Delegate, Transport & Signatures Box
  if (!isProforma) {
    if (y + 92 > pdf.page.height - 45) {
      pdf.addPage();
      y = 48;
    }
    pdf
      .roundedRect(leftX, y, pageW, 88, 6)
      .fillAndStroke("#f8fafc", "#cbd5e1");

    pdf
      .fillColor("#0f172a")
      .font(fonts.bold)
      .fontSize(8.2)
      .text("DATE PRIVIND EXPEDIȚIA ȘI RECEPȚIA", leftX + 10, y + 9);

    pdf
      .fillColor("#334155")
      .font(fonts.reg)
      .fontSize(8.2)
      .text(
        `Delegat: ${commDoc.delegateName || "........................................"}\n` +
          `Act identitate (CI/BI): ${commDoc.delegateIdCard || "............................"}\n` +
          `Mijloc transport / Nr. auto: ${commDoc.vehicleNumber || "........................"}`,
        leftX + 10,
        y + 24,
        { width: 235, lineGap: 3 }
      );

    pdf
      .fillColor("#334155")
      .font(fonts.bold)
      .fontSize(8)
      .text("Semnătura expeditorului", leftX + 260, y + 24, {
        width: 115,
        align: "center",
      })
      .text("Semnătura de primire", leftX + 385, y + 24, {
        width: 120,
        align: "center",
      });

    pdf
      .fillColor("#94a3b8")
      .font(fonts.reg)
      .fontSize(7.5)
      .text(".................................", leftX + 260, y + 62, {
        width: 115,
        align: "center",
      })
      .text(".................................", leftX + 385, y + 62, {
        width: 120,
        align: "center",
      });

    if (commDoc.notes) {
      y += 96;
      pdf
        .fillColor("#475569")
        .font(fonts.reg)
        .fontSize(8)
        .text(`Observații: ${commDoc.notes}`, leftX, y, { width: pageW });
    }
  } else if (commDoc.notes && qrBuffer) {
    pdf
      .fillColor("#475569")
      .font(fonts.reg)
      .fontSize(8.2)
      .text(`Observații: ${commDoc.notes}`, leftX, y, { width: pageW });
  }

  pdf.end();
  return bufferPromise;
}

function drawCashReceiptBlock(
  pdf: PDFKit.PDFDocument,
  fonts: { reg: string; bold: string },
  topY: number,
  height: number,
  copyLabel: string,
  tenant: any,
  settings: Record<string, any>,
  receipt: CashReceiptRecord
) {
  const leftX = 38;
  const width = pdf.page.width - 76;

  pdf
    .roundedRect(leftX, topY, width, height, 7)
    .fillAndStroke("#ffffff", "#cbd5e1");

  // Top Header Strip inside Chitanță
  pdf
    .roundedRect(leftX + 1, topY + 1, width - 2, 28, 6)
    .fill("#f8fafc");

  pdf
    .fillColor("#64748b")
    .font(fonts.bold)
    .fontSize(7.5)
    .text(copyLabel.toUpperCase(), leftX + 12, topY + 10);

  pdf
    .fillColor("#64748b")
    .font(fonts.reg)
    .fontSize(7.5)
    .text("Formular fiscal cod 14-4-1 (OMFP 2634/2015)", leftX + 12, topY + 10, {
      width: width - 24,
      align: "right",
    });

  // Supplier left + Chitanță Title right
  const bodyY = topY + 38;
  pdf
    .fillColor("#0f172a")
    .font(fonts.bold)
    .fontSize(10.5)
    .text(tenant?.name || "Unitatea Emitentă", leftX + 14, bodyY, {
      width: 265,
    });

  const supMeta: string[] = [];
  if (tenant?.cui) supMeta.push(`CIF: ${tenant.cui}`);
  if (settings.regCom) supMeta.push(`Reg. Com.: ${settings.regCom}`);
  if (tenant?.address) supMeta.push(`Sediul: ${tenant.address}`);
  pdf
    .fillColor("#334155")
    .font(fonts.reg)
    .fontSize(8)
    .text(supMeta.join("  •  "), leftX + 14, bodyY + 15, {
      width: 275,
      lineGap: 1.5,
    });

  // Official CHITANȚĂ Box
  const titleBoxX = leftX + width - 210;
  pdf
    .roundedRect(titleBoxX, bodyY - 2, 196, 46, 5)
    .fillAndStroke("#0f172a", "#0f172a");
  pdf
    .fillColor("#ffffff")
    .font(fonts.bold)
    .fontSize(12.5)
    .text("CHITANȚĂ", titleBoxX + 10, bodyY + 4, {
      width: 176,
      align: "center",
    });
  pdf
    .fontSize(8.8)
    .font(fonts.reg)
    .text(
      `Seria ${receipt.series}  Nr. ${receipt.number}  •  Data ${formatDateRo(receipt.receiptDate)}`,
      titleBoxX + 8,
      bodyY + 23,
      { width: 180, align: "center" }
    );

  if (receipt.status === "cancelled") {
    pdf
      .fillColor("#dc2626")
      .font(fonts.bold)
      .fontSize(11)
      .text("ANULATĂ", titleBoxX, bodyY + 48, {
        width: 196,
        align: "right",
      });
  }

  // Receipt Legal Statement Body
  const stmtY = bodyY + 58;
  const words = amountToRomanianWords(receipt.amount, receipt.currency);

  pdf.fillColor("#0f172a").font(fonts.reg).fontSize(9.2);
  pdf.text("Am primit de la: ", leftX + 14, stmtY, { continued: true });
  pdf.font(fonts.bold).text(receipt.clientName);

  const clientMeta = [
    receipt.clientCUI ? `CIF / CNP: ${receipt.clientCUI}` : null,
    receipt.clientAddress ? `Adresa: ${receipt.clientAddress}` : null,
  ]
    .filter(Boolean)
    .join("   |   ");
  if (clientMeta) {
    pdf
      .fillColor("#475569")
      .font(fonts.reg)
      .fontSize(8.2)
      .text(clientMeta, leftX + 14, stmtY + 16, { width: width - 28 });
  }

  const amountY = stmtY + (clientMeta ? 34 : 22);
  pdf
    .roundedRect(leftX + 14, amountY, width - 28, 36, 5)
    .fillAndStroke("#f8fafc", "#e2e8f0");

  pdf
    .fillColor("#0f172a")
    .font(fonts.reg)
    .fontSize(9)
    .text("Suma de: ", leftX + 22, amountY + 6, { continued: true })
    .font(fonts.bold)
    .text(`${formatMoneyRo(receipt.amount)} ${receipt.currency}`, {
      continued: true,
    })
    .font(fonts.reg)
    .text(`   (adică: ${words})`, { width: width - 44 });

  const repY = amountY + 44;
  pdf
    .fillColor("#0f172a")
    .font(fonts.reg)
    .fontSize(9)
    .text("Reprezentând: ", leftX + 14, repY, { continued: true })
    .font(fonts.bold)
    .text(receipt.description || "Încasare numerar", { width: width - 28 });

  // Cashier Footer
  const sigY = topY + height - 30;
  pdf
    .fillColor("#475569")
    .font(fonts.bold)
    .fontSize(8.5)
    .text("Casier,  ....................................", leftX + width - 210, sigY, {
      width: 196,
      align: "right",
    });
}

/**
 * Generates official Romanian CHITANȚĂ PDF:
 * - Default: 2 copies on A4 (Exemplar 1 Client + Exemplar 2 Casierie)
 * - `includeInvoiceCopy: true` (when `emittedInvoiceId` is set): Factură Fiscală on upper A4 + tear-off Chitanță at bottom of the same A4 page!
 */
export async function generateCashReceiptPdfBuffer(
  db: any,
  tenantId: number,
  receiptId: number,
  options?: { includeInvoiceCopy?: boolean }
): Promise<Buffer> {
  await ensureCommercialDocsTables(db);
  const res = await db.execute(
    sql`SELECT * FROM cashReceipts WHERE tenantId = ${tenantId} AND id = ${receiptId} LIMIT 1`
  );
  const row = extractRows(res)[0];
  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Chitanța nu a fost găsită.",
    });
  }

  const receipt: CashReceiptRecord = {
    id: Number(row.id),
    tenantId: Number(row.tenantId),
    series: String(row.series || "CHIT"),
    number: String(row.number || ""),
    emittedInvoiceId: row.emittedInvoiceId ? Number(row.emittedInvoiceId) : null,
    invoiceNumber: row.invoiceNumber ? String(row.invoiceNumber) : null,
    clientId: row.clientId ? Number(row.clientId) : null,
    clientName: String(row.clientName || ""),
    clientCUI: row.clientCUI ? String(row.clientCUI) : null,
    clientAddress: row.clientAddress ? String(row.clientAddress) : null,
    receiptDate: String(row.receiptDate || ""),
    amount: Number(row.amount ?? 0) || 0,
    currency: String(row.currency || "RON").toUpperCase(),
    description: String(row.description || ""),
    status: row.status === "cancelled" ? "cancelled" : "valid",
  };

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const settings = parseSettingsJson(tenant?.settings);

  const pdf = new PDFDocument({ size: "A4", margin: 36 });
  const bufferPromise = pdfToBuffer(pdf);
  const fonts = attachSafeRobotoFonts(pdf);

  if (options?.includeInvoiceCopy && receipt.emittedInvoiceId) {
    const [inv] = await db
      .select()
      .from(emittedInvoices)
      .where(
        and(
          eq(emittedInvoices.id, receipt.emittedInvoiceId),
          eq(emittedInvoices.tenantId, tenantId)
        )
      )
      .limit(1);

    if (inv) {
      const invLines = await db
        .select()
        .from(emittedInvoiceLines)
        .where(eq(emittedInvoiceLines.emittedInvoiceId, inv.id))
        .orderBy(asc(emittedInvoiceLines.lineOrder), asc(emittedInvoiceLines.id));

      const leftX = 38;
      const pageW = pdf.page.width - 76;

      // Upper section: Compact FACTURĂ FISCALĂ (y: 32..518)
      pdf
        .fillColor("#0f172a")
        .font(fonts.bold)
        .fontSize(15)
        .text("FACTURĂ FISCALĂ", leftX, 34);
      pdf
        .fillColor("#334155")
        .font(fonts.reg)
        .fontSize(8.5)
        .text(
          `Nr. ${inv.number}  •  Data emiterii: ${formatDateRo(inv.issueDate)}${inv.dueDate ? `  •  Scadența: ${formatDateRo(inv.dueDate)}` : ""}`,
          leftX,
          53
        );

      const boxY = 72;
      const halfW = (pageW - 12) / 2;
      pdf
        .roundedRect(leftX, boxY, halfW, 74, 5)
        .fillAndStroke("#f8fafc", "#e2e8f0");
      pdf
        .roundedRect(leftX + halfW + 12, boxY, halfW, 74, 5)
        .fillAndStroke("#f8fafc", "#e2e8f0");

      pdf
        .fillColor("#64748b")
        .font(fonts.bold)
        .fontSize(7)
        .text("FURNIZOR", leftX + 8, boxY + 7);
      pdf
        .fillColor("#0f172a")
        .font(fonts.bold)
        .fontSize(9.2)
        .text(tenant?.name || "Furnizor", leftX + 8, boxY + 18, {
          width: halfW - 16,
        });
      pdf
        .fillColor("#334155")
        .font(fonts.reg)
        .fontSize(7.8)
        .text(
          [
            tenant?.cui ? `CIF: ${tenant.cui}` : null,
            settings.regCom ? `Reg. Com.: ${settings.regCom}` : null,
            tenant?.address || null,
          ]
            .filter(Boolean)
            .join("\n"),
          leftX + 8,
          boxY + 32,
          { width: halfW - 16 }
        );

      const cx = leftX + halfW + 12;
      pdf
        .fillColor("#64748b")
        .font(fonts.bold)
        .fontSize(7)
        .text("CLIENT", cx + 8, boxY + 7);
      pdf
        .fillColor("#0f172a")
        .font(fonts.bold)
        .fontSize(9.2)
        .text(inv.clientName, cx + 8, boxY + 18, { width: halfW - 16 });
      pdf
        .fillColor("#334155")
        .font(fonts.reg)
        .fontSize(7.8)
        .text(
          [
            inv.clientCUI ? `CIF / CNP: ${inv.clientCUI}` : null,
            inv.clientRegCom ? `Reg. Com.: ${inv.clientRegCom}` : null,
            inv.clientAddress || null,
          ]
            .filter(Boolean)
            .join("\n"),
          cx + 8,
          boxY + 32,
          { width: halfW - 16 }
        );

      // Compact Invoice Lines Table
      let ly = 156;
      pdf.roundedRect(leftX, ly, pageW, 19, 3).fill("#0f172a");
      pdf.fillColor("#ffffff").font(fonts.bold).fontSize(7.5);
      pdf.text("#", leftX + 6, ly + 5.5, { width: 18 });
      pdf.text("Denumire produs / serviciu", leftX + 26, ly + 5.5, {
        width: 235,
      });
      pdf.text("UM", leftX + 264, ly + 5.5, { width: 32, align: "center" });
      pdf.text("Cant.", leftX + 298, ly + 5.5, { width: 45, align: "right" });
      pdf.text("Preț", leftX + 346, ly + 5.5, { width: 65, align: "right" });
      pdf.text("TVA", leftX + 414, ly + 5.5, { width: 30, align: "right" });
      pdf.text("Valoare", leftX + 446, ly + 5.5, {
        width: pageW - 452,
        align: "right",
      });
      ly += 21;

      const maxCompactRows = 11;
      invLines.slice(0, maxCompactRows).forEach((l: any, idx: number) => {
        const rh = 18;
        if (idx % 2 === 1) pdf.rect(leftX, ly, pageW, rh).fill("#f8fafc");
        pdf.fillColor("#0f172a").font(fonts.reg).fontSize(7.8);
        pdf.text(String(idx + 1), leftX + 6, ly + 4, { width: 18 });
        pdf.text(String(l.description || "").slice(0, 65), leftX + 26, ly + 4, {
          width: 235,
          lineBreak: false,
        });
        pdf.text(String(l.unit || "buc"), leftX + 264, ly + 4, {
          width: 32,
          align: "center",
        });
        pdf.text(formatMoneyRo(l.quantity), leftX + 298, ly + 4, {
          width: 45,
          align: "right",
        });
        pdf.text(formatMoneyRo(l.unitPrice), leftX + 346, ly + 4, {
          width: 65,
          align: "right",
        });
        pdf.text(`${round2(Number(l.vatRate ?? 21))}%`, leftX + 414, ly + 4, {
          width: 30,
          align: "right",
        });
        pdf
          .font(fonts.bold)
          .text(formatMoneyRo(l.total), leftX + 446, ly + 4, {
            width: pageW - 452,
            align: "right",
          });
        ly += rh;
      });

      if (invLines.length > maxCompactRows) {
        pdf
          .fillColor("#64748b")
          .font(fonts.reg)
          .fontSize(7.5)
          .text(
            `+ încă ${invLines.length - maxCompactRows} poziții pe factura detaliată`,
            leftX + 26,
            ly + 3
          );
        ly += 15;
      }

      // Compact Invoice Totals
      const totY = Math.max(ly + 8, 442);
      pdf
        .roundedRect(leftX + pageW - 210, totY, 210, 50, 5)
        .fillAndStroke("#f8fafc", "#cbd5e1");
      pdf
        .fillColor("#334155")
        .font(fonts.reg)
        .fontSize(8)
        .text(
          `Subtotal: ${formatMoneyRo(inv.subtotal)} ${inv.currency}   •   TVA: ${formatMoneyRo(inv.totalVAT)} ${inv.currency}`,
          leftX + pageW - 202,
          totY + 9,
          { width: 194, align: "right" }
        );
      pdf
        .fillColor("#0f172a")
        .font(fonts.bold)
        .fontSize(10)
        .text(
          `TOTAL FACTURĂ: ${formatMoneyRo(inv.total)} ${inv.currency}`,
          leftX + pageW - 202,
          totY + 27,
          { width: 194, align: "right" }
        );

      // Tear-off Perforation Line
      const cutY = 514;
      pdf
        .save()
        .dash(5, { space: 4 })
        .moveTo(leftX, cutY)
        .lineTo(leftX + pageW, cutY)
        .lineWidth(0.8)
        .strokeColor("#94a3b8")
        .stroke()
        .undash()
        .restore();
      pdf
        .fillColor("#64748b")
        .font(fonts.reg)
        .fontSize(7.5)
        .text(
          "Detașați chitanța fiscală aferentă încasării în numerar",
          leftX,
          cutY - 10,
          { width: pageW, align: "center" }
        );

      // Bottom Detachable Chitanță on the same A4 page
      drawCashReceiptBlock(
        pdf,
        fonts,
        526,
        276,
        "Chitanță fiscală detașabilă — Exemplar Client",
        tenant,
        settings,
        receipt
      );

      pdf.end();
      return bufferPromise;
    }
  }

  // Standard 2-copy Chitanță on single A4 (Exemplar 1 Client + Exemplar 2 Casierie)
  drawCashReceiptBlock(
    pdf,
    fonts,
    38,
    356,
    "Exemplar 1 — Client",
    tenant,
    settings,
    receipt
  );

  const midY = 420;
  pdf
    .save()
    .dash(5, { space: 4 })
    .moveTo(38, midY)
    .lineTo(pdf.page.width - 38, midY)
    .lineWidth(0.8)
    .strokeColor("#94a3b8")
    .stroke()
    .undash()
    .restore();

  drawCashReceiptBlock(
    pdf,
    fonts,
    446,
    356,
    "Exemplar 2 — Casierie / Contabilitate",
    tenant,
    settings,
    receipt
  );

  pdf.end();
  return bufferPromise;
}

/**
 * Generates official Romanian REGISTRU DE CASĂ PDF (OMFP 2634/2015, cod 14-4-7A)
 * with Sold inițial lună, chronological Încasări & Plăți, running Sold curent, and Sold final.
 */
export async function generateCashRegisterPdfBuffer(
  db: any,
  tenantId: number,
  month: string,
  currency = "RON"
): Promise<Buffer> {
  const cleanMonth = /^\d{4}-\d{2}$/.test(String(month || ""))
    ? String(month)
    : new Date().toISOString().slice(0, 7);
  const report = await getCashRegisterReport(db, tenantId, {
    month: cleanMonth,
    currency,
  });

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const pdf = new PDFDocument({ size: "A4", margin: 36 });
  const bufferPromise = pdfToBuffer(pdf);
  const fonts = attachSafeRobotoFonts(pdf);

  const leftX = 36;
  const pageW = pdf.page.width - 72;

  pdf
    .fillColor("#0f172a")
    .font(fonts.bold)
    .fontSize(16)
    .text("REGISTRU DE CASĂ", leftX, 36);
  pdf
    .fillColor("#475569")
    .font(fonts.reg)
    .fontSize(8.5)
    .text(
      `Unitatea: ${tenant?.name || "—"}   •   CIF: ${tenant?.cui || "—"}   •   Perioada: ${cleanMonth}   •   Moneda: ${report.currency}`,
      leftX,
      57,
      { width: pageW }
    );

  // KPI Summary Strip
  const kpiY = 78;
  const boxW = (pageW - 18) / 4;
  const kpis = [
    { label: "Sold inițial lună", val: report.openingBalance },
    { label: "Total încasări", val: report.totalIn },
    { label: "Total plăți", val: report.totalOut },
    { label: "Sold final casă", val: report.closingBalance },
  ];
  kpis.forEach((k, i) => {
    const bx = leftX + i * (boxW + 6);
    pdf
      .roundedRect(bx, kpiY, boxW, 42, 5)
      .fillAndStroke("#f8fafc", "#e2e8f0");
    pdf
      .fillColor("#64748b")
      .font(fonts.reg)
      .fontSize(7.5)
      .text(k.label, bx + 8, kpiY + 7, { width: boxW - 16 });
    pdf
      .fillColor("#0f172a")
      .font(fonts.bold)
      .fontSize(9.5)
      .text(`${formatMoneyRo(k.val)} ${report.currency}`, bx + 8, kpiY + 21, {
        width: boxW - 16,
      });
  });

  let y = kpiY + 56;
  const drawHeader = (topY: number) => {
    pdf.roundedRect(leftX, topY, pageW, 21, 3).fill("#0f172a");
    pdf.fillColor("#ffffff").font(fonts.bold).fontSize(7.5);
    pdf.text("#", leftX + 5, topY + 6, { width: 20 });
    pdf.text("Data", leftX + 26, topY + 6, { width: 54 });
    pdf.text("Nr. act", leftX + 82, topY + 6, { width: 66 });
    pdf.text("Explicații / Partener", leftX + 150, topY + 6, { width: 170 });
    pdf.text("Încasări", leftX + 322, topY + 6, { width: 64, align: "right" });
    pdf.text("Plăți", leftX + 388, topY + 6, { width: 64, align: "right" });
    pdf.text("Sold curent", leftX + 454, topY + 6, {
      width: pageW - 460,
      align: "right",
    });
  };

  drawHeader(y);
  y += 23;

  // Opening balance row
  pdf.rect(leftX, y, pageW, 20).fill("#f1f5f9");
  pdf
    .fillColor("#0f172a")
    .font(fonts.bold)
    .fontSize(8)
    .text(`Sold inițial reportat la ${cleanMonth}-01`, leftX + 26, y + 5, {
      width: 290,
    })
    .text(formatMoneyRo(report.openingBalance), leftX + 454, y + 5, {
      width: pageW - 460,
      align: "right",
    });
  y += 22;

  report.entries.forEach((entry, idx) => {
    const explain = [
      DOC_TYPE_LABELS_RO[entry.docType] || entry.docType,
      entry.partnerName ? entry.partnerName : null,
      entry.description,
    ]
      .filter(Boolean)
      .join(" — ");

    pdf.font(fonts.reg).fontSize(7.8);
    const h = Math.max(
      20,
      Math.ceil(pdf.heightOfString(explain, { width: 168 })) + 8
    );

    if (y + h > pdf.page.height - 95) {
      pdf.addPage();
      y = 42;
      drawHeader(y);
      y += 23;
    }

    if (idx % 2 === 1) pdf.rect(leftX, y, pageW, h).fill("#f8fafc");
    pdf
      .moveTo(leftX, y + h)
      .lineTo(leftX + pageW, y + h)
      .lineWidth(0.4)
      .strokeColor("#e2e8f0")
      .stroke();

    pdf.fillColor("#0f172a").font(fonts.reg).fontSize(7.8);
    pdf.text(String(idx + 1), leftX + 5, y + 5, { width: 20 });
    pdf.text(formatDateRo(entry.entryDate), leftX + 26, y + 5, { width: 54 });
    pdf.text(entry.docNumber, leftX + 82, y + 5, { width: 66 });
    pdf.text(explain, leftX + 150, y + 5, { width: 168 });
    pdf.text(
      entry.direction === "in" ? formatMoneyRo(entry.amount) : "—",
      leftX + 322,
      y + 5,
      { width: 64, align: "right" }
    );
    pdf.text(
      entry.direction === "out" ? formatMoneyRo(entry.amount) : "—",
      leftX + 388,
      y + 5,
      { width: 64, align: "right" }
    );
    pdf
      .font(fonts.bold)
      .text(formatMoneyRo(entry.runningBalance), leftX + 454, y + 5, {
        width: pageW - 460,
        align: "right",
      });

    y += h;
  });

  // Closing totals row
  if (y + 65 > pdf.page.height - 40) {
    pdf.addPage();
    y = 48;
  }
  pdf.rect(leftX, y, pageW, 24).fill("#0f172a");
  pdf.fillColor("#ffffff").font(fonts.bold).fontSize(8.2);
  pdf.text("TOTAL RULAJ & SOLD FINAL CASĂ", leftX + 10, y + 7, { width: 280 });
  pdf.text(formatMoneyRo(report.totalIn), leftX + 322, y + 7, {
    width: 64,
    align: "right",
  });
  pdf.text(formatMoneyRo(report.totalOut), leftX + 388, y + 7, {
    width: 64,
    align: "right",
  });
  pdf.text(formatMoneyRo(report.closingBalance), leftX + 454, y + 7, {
    width: pageW - 460,
    align: "right",
  });

  y += 38;
  pdf
    .fillColor("#475569")
    .font(fonts.reg)
    .fontSize(8.2)
    .text("Casier,  ......................................", leftX, y, {
      width: 220,
    })
    .text(
      "Compartiment Financiar-Contabil,  ......................................",
      leftX + 240,
      y,
      { width: pageW - 240, align: "right" }
    );

  pdf.end();
  return bufferPromise;
}

/**
 * Generates official Romanian REGISTRU DE CASĂ Excel (.xlsx) workbook
 * with dynamic Excel formulas, cached formula values (zero formula errors),
 * BNR RON equivalent columns for foreign currencies, and explicit `!cols` widths.
 */
export async function generateCashRegisterXlsxBuffer(
  db: any,
  tenantId: number,
  month: string,
  currency = "RON"
): Promise<Buffer> {
  const cleanMonth = /^\d{4}-\d{2}$/.test(String(month || ""))
    ? String(month)
    : new Date().toISOString().slice(0, 7);
  const report = await getCashRegisterReport(db, tenantId, {
    month: cleanMonth,
    currency,
  });
  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const isForeign = report.currency !== "RON";
  const bnrRate = isForeign
    ? await resolveExchangeRateForCurrency(
        report.currency,
        `${cleanMonth}-01`
      )
    : 1;

  const headers = [
    "Nr. crt.",
    "Data",
    "Tip document",
    "Nr. document",
    "Partener",
    "CUI Partener",
    "Explicații",
    `Încasări (${report.currency})`,
    `Plăți (${report.currency})`,
    `Sold curent (${report.currency})`,
    ...(isForeign ? ["Curs BNR", "Echivalent Sold (RON)"] : []),
  ];

  const aoa: any[][] = [
    [`REGISTRU DE CASĂ — ${tenant?.name || "Unitate"}`],
    [
      `CIF: ${tenant?.cui || "—"} | Perioada: ${cleanMonth} | Moneda: ${report.currency}`,
    ],
    [],
    headers,
  ];

  // Row 5 (1-indexed in Excel): Opening Balance row
  const openRow: any[] = [
    "",
    `${cleanMonth}-01`,
    "Sold inițial",
    "—",
    "—",
    "—",
    `Sold inițial reportat la ${cleanMonth}-01`,
    0,
    0,
    report.openingBalance,
  ];
  if (isForeign) {
    openRow.push(bnrRate, round2(report.openingBalance * bnrRate));
  }
  aoa.push(openRow);

  report.entries.forEach((entry, idx) => {
    const inVal = entry.direction === "in" ? entry.amount : 0;
    const outVal = entry.direction === "out" ? entry.amount : 0;
    const row: any[] = [
      idx + 1,
      normalizeUblDate(entry.entryDate),
      DOC_TYPE_LABELS_RO[entry.docType] || entry.docType,
      entry.docNumber,
      entry.partnerName || "",
      entry.partnerCui || "",
      entry.description,
      inVal,
      outVal,
      entry.runningBalance,
    ];
    if (isForeign) {
      row.push(bnrRate, round2(entry.runningBalance * bnrRate));
    }
    aoa.push(row);
  });

  const ws = XLSX.utils.aoa_to_sheet(aoa);

  // Attach dynamic running-balance formulas (Row 5 is opening balance -> J5; entries start at Row 6)
  const firstEntryExcelRow = 6;
  const lastDataExcelRow = 5 + report.entries.length;

  for (let i = 0; i < report.entries.length; i++) {
    const r = firstEntryExcelRow + i;
    const prevR = r - 1;
    const entry = report.entries[i];
    ws[`J${r}`] = {
      t: "n",
      f: `ROUND(J${prevR}+H${r}-I${r},2)`,
      v: entry.runningBalance,
      z: "#,##0.00",
    };
    if (isForeign) {
      ws[`L${r}`] = {
        t: "n",
        f: `ROUND(J${r}*K${r},2)`,
        v: round2(entry.runningBalance * bnrRate),
        z: "#,##0.00",
      };
    }
  }

  // Totals Footer Row
  const totalExcelRow = lastDataExcelRow + 1;
  XLSX.utils.sheet_add_aoa(
    ws,
    [
      [
        "",
        "",
        "",
        "",
        "",
        "",
        "TOTAL RULAJ LUNAR & SOLD FINAL",
        report.totalIn,
        report.totalOut,
        report.closingBalance,
        ...(isForeign
          ? [bnrRate, round2(report.closingBalance * bnrRate)]
          : []),
      ],
    ],
    { origin: `A${totalExcelRow}` }
  );

  if (report.entries.length > 0) {
    ws[`H${totalExcelRow}`] = {
      t: "n",
      f: `ROUND(SUM(H${firstEntryExcelRow}:H${lastDataExcelRow}),2)`,
      v: report.totalIn,
      z: "#,##0.00",
    };
    ws[`I${totalExcelRow}`] = {
      t: "n",
      f: `ROUND(SUM(I${firstEntryExcelRow}:I${lastDataExcelRow}),2)`,
      v: report.totalOut,
      z: "#,##0.00",
    };
  }
  ws[`J${totalExcelRow}`] = {
    t: "n",
    f: `ROUND(J5+H${totalExcelRow}-I${totalExcelRow},2)`,
    v: report.closingBalance,
    z: "#,##0.00",
  };
  if (isForeign) {
    ws[`L${totalExcelRow}`] = {
      t: "n",
      f: `ROUND(J${totalExcelRow}*K${totalExcelRow},2)`,
      v: round2(report.closingBalance * bnrRate),
      z: "#,##0.00",
    };
  }

  // Explicit column widths (!cols) — mandatory per project XLSX rule
  ws["!cols"] = [
    { wch: 9 },
    { wch: 13 },
    { wch: 22 },
    { wch: 16 },
    { wch: 28 },
    { wch: 16 },
    { wch: 38 },
    { wch: 17 },
    { wch: 17 },
    { wch: 19 },
    ...(isForeign ? [{ wch: 12 }, { wch: 22 }] : []),
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Registru de Casa");

  const out = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  return Buffer.isBuffer(out) ? out : Buffer.from(out);
}
