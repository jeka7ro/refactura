import { GoogleGenerativeAI } from "@google/generative-ai";
import { eq, sql } from "drizzle-orm";
import { bankStatements, tenants } from "../drizzle/schema";
import {
  doesPartnerNameMatch,
  getTenantBankReconciliationMaps,
  normalizeFiscalCui,
  normalizeReconciliationCurrency,
} from "./bankInvoiceReconciliation";
import { ensureBankStatementsTable } from "./bankStatementsRouter";
import { ensureTenantStatementsIndexed } from "./bankStatementTransactions";
import { todayIsoBucharest, unwrapSqlRows } from "./billingAutomationService";
import { fetchBnrExchangeRates, getBnrRateForDate } from "./bnrService";
import {
  ensureFiscalAndTransportTables,
  extractPdfTextFromReceiptBuffer,
  extractReceiptMetadataFromText,
} from "./fiscalReceiptsAndETransportService";
import {
  detectMerchantTokenFromText,
  ensureMissingBankDocsTables,
  extractCleanMerchantFromBankTx,
  isNonDocumentBankOperation,
  normalizeDocIsoDate,
} from "./missingReceiptsDetectorService";

export type ReceiptOcrDocKind = "fiscal_receipt" | "external_invoice";
export type ReceiptOcrPaymentMethod = "card" | "cash" | "decont";
export type ReceiptOcrCategory =
  | "combustibil"
  | "protocol"
  | "deplasare"
  | "auto"
  | "consumabile"
  | "altele";

export interface ExtractedReceiptOcrResult {
  docKind: "fiscal_receipt" | "external_invoice";
  supplierName: string;
  supplierCui: string | null;
  receiptNumber: string | null;
  receiptDate: string; // YYYY-MM-DD
  total: number;
  vatAmount: number;
  vatRate: number; // e.g. 21, 19, 11, 9, 5, 0
  currency: string; // RON, EUR, USD, GBP
  hasBuyerCui: boolean;
  buyerCuiFound: string | null;
  paymentMethod: "card" | "cash" | "decont";
  category:
    | "combustibil"
    | "protocol"
    | "deplasare"
    | "auto"
    | "consumabile"
    | "altele";
  confidence: number; // 0..100
  ocrEngine: "gemini_vision" | "deterministic_fallback";
  summaryLine?: string | null;
}

export interface TargetTransactionOcrContext {
  id?: number | null;
  txDate?: string | null;
  amount?: number | null;
  currency?: string | null;
  counterparty?: string | null;
  rawDescription?: string | null;
  operationType?: string | null;
}

export interface CandidateBankTxForOcrMatch {
  id: number;
  statementId: number;
  txDate: string;
  amount: number;
  currency: string;
  bankName: string;
  iban: string | null;
  counterparty: string | null;
  counterpartyCui?: string | null;
  rawDescription: string;
  reference?: string | null;
  operationType: string;
}

export interface MatchedBankTransactionForScannedDoc {
  id: number;
  statementId: number;
  txDate: string;
  amount: number;
  currency: string;
  bankName: string;
  iban: string | null;
  counterparty: string;
  rawDescription: string;
  operationType: "card" | "plata";
  matchScore: number;
  matchExplanation: string;
}

export interface BankTransactionsMatchResult {
  matchedTransactions: MatchedBankTransactionForScannedDoc[];
  bestMatch: MatchedBankTransactionForScannedDoc | null;
}

const VALID_CATEGORIES = new Set<ReceiptOcrCategory>([
  "combustibil",
  "protocol",
  "deplasare",
  "auto",
  "consumabile",
  "altele",
]);

const VALID_PAYMENT_METHODS = new Set<ReceiptOcrPaymentMethod>([
  "card",
  "cash",
  "decont",
]);

const STANDARD_VAT_RATES = [21, 20, 19, 11, 9, 5, 0];

const ENGLISH_MONTHS: Record<string, string> = {
  jan: "01",
  january: "01",
  feb: "02",
  february: "02",
  mar: "03",
  march: "03",
  apr: "04",
  april: "04",
  may: "05",
  jun: "06",
  june: "06",
  jul: "07",
  july: "07",
  aug: "08",
  august: "08",
  sep: "09",
  sept: "09",
  september: "09",
  oct: "10",
  october: "10",
  nov: "11",
  november: "11",
  dec: "12",
  december: "12",
};

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function stripDiacritics(input?: string | null): string {
  return String(input || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[șş]/gi, "s")
    .replace(/[țţ]/gi, "t")
    .replace(/[ăâ]/gi, "a")
    .replace(/[î]/gi, "i");
}

export function cleanCuiDigits(raw?: string | null): string {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/^RO\s*/i, "")
    .replace(/[^0-9]/g, "");
}

function normalizeVatOrCuiString(raw?: string | null): string | null {
  const clean = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[\s.-]+/g, "");
  if (!clean || clean === "NULL" || clean === "N/A" || clean === "NONE") {
    return null;
  }
  if (/^(?:RO)?\d{2,10}$/.test(clean)) {
    const digits = clean.replace(/^RO/, "");
    return clean.startsWith("RO") ? `RO${digits}` : digits;
  }
  if (/^[A-Z]{2}[A-Z0-9]{4,14}$/.test(clean)) {
    return clean.slice(0, 20);
  }
  return null;
}

function parseFlexibleIsoDate(raw?: string | null): string | null {
  if (!raw) return null;
  const direct = normalizeDocIsoDate(raw);
  if (direct) return direct;

  const s = String(raw).trim();
  // English date format e.g. "Dec 2, 2026" or "December 02, 2026"
  const mdy = s.match(/\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(20\d{2})\b/);
  if (mdy) {
    const mm = ENGLISH_MONTHS[mdy[1].toLowerCase()];
    const dd = String(parseInt(mdy[2], 10)).padStart(2, "0");
    if (mm && +dd >= 1 && +dd <= 31) {
      return `${mdy[3]}-${mm}-${dd}`;
    }
  }
  // "2 Dec 2026" or "02 December 2026"
  const dmyEn = s.match(/\b(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(20\d{2})\b/);
  if (dmyEn) {
    const mm = ENGLISH_MONTHS[dmyEn[2].toLowerCase()];
    const dd = String(parseInt(dmyEn[1], 10)).padStart(2, "0");
    if (mm && +dd >= 1 && +dd <= 31) {
      return `${dmyEn[3]}-${mm}-${dd}`;
    }
  }
  return null;
}

function diffDaysIso(txIso: string | null, docIso: string | null): number | null {
  if (!txIso || !docIso) return null;
  const txMs = Date.parse(`${txIso.slice(0, 10)}T00:00:00Z`);
  const docMs = Date.parse(`${docIso.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(txMs) || !Number.isFinite(docMs)) return null;
  return Math.round((txMs - docMs) / 86_400_000);
}

export function extractForeignAmountHints(
  rawText?: string | null
): Array<{ amount: number; currency: string }> {
  const text = String(rawText || "");
  if (!text) return [];
  const results: Array<{ amount: number; currency: string }> = [];

  const afterRe = /(\d+(?:[.,]\d{1,2}))\s*(USD|EUR|GBP|CHF)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = afterRe.exec(text)) !== null) {
    const val = parseFloat(m[1].replace(",", "."));
    if (Number.isFinite(val) && val > 0) {
      results.push({ amount: round2(val), currency: m[2].toUpperCase() });
    }
  }

  const beforeRe = /\b(USD|EUR|GBP|CHF)\s*(\d+(?:[.,]\d{1,2}))/gi;
  while ((m = beforeRe.exec(text)) !== null) {
    const val = parseFloat(m[2].replace(",", "."));
    if (Number.isFinite(val) && val > 0) {
      results.push({ amount: round2(val), currency: m[1].toUpperCase() });
    }
  }

  const symbolRe = /([$€£])\s*(\d+(?:[.,]\d{2}))\b/g;
  while ((m = symbolRe.exec(text)) !== null) {
    const val = parseFloat(m[2].replace(",", "."));
    if (Number.isFinite(val) && val > 0) {
      const cur = m[1] === "$" ? "USD" : m[1] === "€" ? "EUR" : "GBP";
      results.push({ amount: round2(val), currency: cur });
    }
  }

  return results;
}

const FUEL_STATION_REGEX =
  /\b(?:OMV|PETROM|MOL\s+ROMANIA|MOL\s+PETROLEUM|STATIA\s+MOL|\bMOL\b|ROMPETROL|LUKOIL|SOCAR|GAZPROM|NIS\s+PETROL|MOTORINA|BENZINA|MAXXMOTION|ECTO\s+DIESEL|EVO\s+DIESEL)\b/i;

const FOREIGN_SAAS_OR_EXTERNAL_REGEX =
  /\b(?:OPENAI|CHATGPT|ANTHROPIC|CLAUDE|AMAZON\s+WEB\s+SERVICES|\bAWS\b|AMZN|AMAZON|GOOGLE\s+IRELAND|GOOGLE\s+CLOUD|GOOGLE\s+WORKSPACE|META\s+PLATFORMS|FACEBK|FACEBOOK|INSTAGRAM|ULTRAMSG|APPLE\s+DISTRIBUTION|APPLE\.COM|HETZNER|CLOUDFLARE|VERCEL|ADOBE|MICROSOFT|STRIPE|GITHUB|CURSOR|ANYSPHERE|FIGMA|NOTION|DIGITALOCEAN|CANVA|LINKEDIN|TIKTOK|GODADDY|NAMECHEAP|RESEND)\b/i;

const PROTOCOL_MERCHANT_REGEX =
  /\b(?:STARBUCKS|MEGA\s*IMAGE|5\s*TO\s*GO|TED'?S\s*COFFEE|TUCANO|RESTAURANT|BISTRO|TRATTORIA|PIZZERIA|CAFENEA|COFFEE|PROTOCOL)\b/i;

const CONSUMABLES_MERCHANT_REGEX =
  /\b(?:KAUFLAND|LIDL|CARREFOUR|AUCHAN|PENNY|DEDEMAN|LEROY\s*MERLIN|HORNBACH|BRICO\s*DEPOT|IKEA|METRO\s+CASH|\bMETRO\b|SELGROS|PAPETARIE)\b/i;

const TRAVEL_MERCHANT_REGEX =
  /\b(?:UBER|BOLT|TAXI|BOOKING\.COM|BOOKING|AIRBNB|TAROM|WIZZ\s*AIR|RYANAIR|LUFTHANSA|CFR\s+CALATORI|HOTEL|CAZARE|BILET\s+AVION)\b/i;

const AUTO_MERCHANT_REGEX =
  /\b(?:SPALATORIE|VULCANIZARE|SERVICE\s+AUTO|PIESE\s+AUTO|AUTOKARMA|EPIS|ROVINIETA|ROVINIETE|EROVINIETA|CNAIR|PARCARE|PARKING|ANVELOPE)\b/i;

function classifyMerchantAndCategory(params: {
  supplierName: string;
  rawContextText?: string | null;
  currency: string;
  supplierCui: string | null;
  rawDocKind?: string | null;
  rawCategory?: string | null;
}): {
  docKind: ReceiptOcrDocKind;
  category: ReceiptOcrCategory;
  canonicalSupplier: string;
} {
  const combined = stripDiacritics(
    `${params.supplierName || ""} ${params.rawContextText || ""}`
  );
  const merchantRule = detectMerchantTokenFromText(combined);
  let canonicalSupplier = params.supplierName.trim();
  if (
    (!canonicalSupplier ||
      canonicalSupplier === "Comerciant" ||
      canonicalSupplier === "Furnizor") &&
    merchantRule
  ) {
    canonicalSupplier = merchantRule.canonicalName;
  }

  const isForeignVat =
    Boolean(params.supplierCui) &&
    /^[A-Z]{2}/.test(params.supplierCui!) &&
    !params.supplierCui!.startsWith("RO");

  const hasInvoiceHeader =
    /\b(?:TAX\s+INVOICE|INVOICE\s+NUMBER|INVOICE\s*#|AMOUNT\s+PAID|REVERSE\s+CHARGE)\b/i.test(
      combined
    );

  // 1. Fuel stations always classify as combustibil + fiscal_receipt unless explicitly external
  if (FUEL_STATION_REGEX.test(combined)) {
    const docKind: ReceiptOcrDocKind =
      params.rawDocKind === "external_invoice" && isForeignVat
        ? "external_invoice"
        : "fiscal_receipt";
    return {
      docKind,
      category: "combustibil",
      canonicalSupplier: canonicalSupplier || merchantRule?.canonicalName || "Stație Carburant",
    };
  }

  // 2. Foreign SaaS / B2B external invoices
  if (
    FOREIGN_SAAS_OR_EXTERNAL_REGEX.test(combined) ||
    merchantRule?.docKind === "external_invoice" ||
    isForeignVat ||
    (hasInvoiceHeader && params.currency !== "RON")
  ) {
    const rawCat = params.rawCategory as ReceiptOcrCategory;
    const category: ReceiptOcrCategory = TRAVEL_MERCHANT_REGEX.test(combined)
      ? "deplasare"
      : VALID_CATEGORIES.has(rawCat)
        ? rawCat
        : "altele";
    return {
      docKind: "external_invoice",
      category,
      canonicalSupplier: canonicalSupplier || merchantRule?.canonicalName || "Furnizor Extern",
    };
  }

  const docKind: ReceiptOcrDocKind =
    params.rawDocKind === "external_invoice" ? "external_invoice" : "fiscal_receipt";

  // 3. Category classification
  let category: ReceiptOcrCategory = VALID_CATEGORIES.has(
    params.rawCategory as ReceiptOcrCategory
  )
    ? (params.rawCategory as ReceiptOcrCategory)
    : "altele";

  if (TRAVEL_MERCHANT_REGEX.test(combined)) {
    category = "deplasare";
  } else if (AUTO_MERCHANT_REGEX.test(combined)) {
    category = "auto";
  } else if (PROTOCOL_MERCHANT_REGEX.test(combined)) {
    category = "protocol";
  } else if (CONSUMABLES_MERCHANT_REGEX.test(combined)) {
    if (category === "altele" || !params.rawCategory) {
      category = "consumabile";
    }
  }

  return {
    docKind,
    category,
    canonicalSupplier:
      canonicalSupplier ||
      merchantRule?.canonicalName ||
      (docKind === "external_invoice" ? "Furnizor Extern" : "Comerciant"),
  };
}

/**
 * Post-normalizes raw AI or fallback extraction payload, enforcing strict
 * buyer-vs-seller CUI separation using the active tenant's own CUI.
 */
export function normalizeExtractedOcrPayload(
  raw: Partial<Record<string, any>>,
  ocrEngine: "gemini_vision" | "deterministic_fallback",
  buyerTenantCui?: string | null,
  targetTransaction?: TargetTransactionOcrContext | null,
  rawContextText?: string | null
): ExtractedReceiptOcrResult {
  const cleanBuyerTenantDigits = cleanCuiDigits(buyerTenantCui);

  let supplierCui = normalizeVatOrCuiString(raw.supplierCui);
  let buyerCuiFound = normalizeVatOrCuiString(raw.buyerCuiFound ?? raw.buyerCui);

  // CRITICAL: Never confuse the buyer tenant's own CUI with the merchant's supplierCui!
  if (supplierCui && cleanBuyerTenantDigits) {
    const supDigits = cleanCuiDigits(supplierCui);
    if (supDigits && supDigits === cleanBuyerTenantDigits) {
      if (!buyerCuiFound) {
        buyerCuiFound = supplierCui;
      }
      supplierCui = null;
    }
  }

  let hasBuyerCui = Boolean(raw.hasBuyerCui);
  if (buyerCuiFound) {
    const foundDigits = cleanCuiDigits(buyerCuiFound);
    if (cleanBuyerTenantDigits) {
      if (foundDigits === cleanBuyerTenantDigits) {
        hasBuyerCui = true;
      }
    } else if (foundDigits.length >= 4) {
      hasBuyerCui = true;
    }
  } else if (cleanBuyerTenantDigits && rawContextText) {
    const tenantRe = new RegExp(`\\b(RO\\s*)?${cleanBuyerTenantDigits}\\b`, "i");
    const m = rawContextText.match(tenantRe);
    if (m) {
      buyerCuiFound = `${m[1] ? "RO" : ""}${cleanBuyerTenantDigits}`;
      hasBuyerCui = true;
    }
  }

  // If buyerCuiFound is empty on a fiscal receipt and raw.hasBuyerCui wasn't explicitly proven, keep false unless raw explicitly found buyer CUI
  if (!buyerCuiFound && cleanBuyerTenantDigits && raw.buyerCuiFound === null) {
    hasBuyerCui = Boolean(raw.hasBuyerCui && ocrEngine === "gemini_vision" && !rawContextText);
  }

  const currency = normalizeReconciliationCurrency(
    raw.currency || targetTransaction?.currency || "RON"
  );

  const classified = classifyMerchantAndCategory({
    supplierName: String(raw.supplierName || "").trim(),
    rawContextText,
    currency,
    supplierCui,
    rawDocKind: raw.docKind,
    rawCategory: raw.category,
  });

  const fallbackDate =
    parseFlexibleIsoDate(targetTransaction?.txDate) || todayIsoBucharest();
  const receiptDate =
    parseFlexibleIsoDate(raw.receiptDate) || fallbackDate;

  const rawTotal = Number(
    typeof raw.total === "string" ? raw.total.replace(",", ".") : raw.total
  );
  const total =
    Number.isFinite(rawTotal) && rawTotal > 0 ? round2(rawTotal) : 0;

  let vatRate = Number(
    typeof raw.vatRate === "string" ? raw.vatRate.replace(",", ".") : raw.vatRate
  );
  if (!Number.isFinite(vatRate) || vatRate < 0 || vatRate > 100) {
    vatRate = classified.docKind === "external_invoice" ? 0 : 21;
  }

  const rawVatProvided =
    raw.vatAmount !== undefined && raw.vatAmount !== null && raw.vatAmount !== "";
  let vatAmount = rawVatProvided
    ? Number(
        typeof raw.vatAmount === "string"
          ? raw.vatAmount.replace(",", ".")
          : raw.vatAmount
      )
    : NaN;

  if (!Number.isFinite(vatAmount) || vatAmount < 0 || (total > 0 && vatAmount >= total)) {
    if (classified.docKind === "fiscal_receipt" && total > 0 && vatRate > 0) {
      vatAmount = round2(total - total / (1 + vatRate / 100));
    } else {
      vatAmount = 0;
    }
  } else {
    vatAmount = round2(vatAmount);
  }

  // Infer closest standard VAT rate when vatAmount > 0 but vatRate came back 0
  if (vatAmount > 0 && vatRate === 0 && total > vatAmount) {
    const net = total - vatAmount;
    const approxRate = (vatAmount / net) * 100;
    let closest = 21;
    let bestDiff = 999;
    for (const r of STANDARD_VAT_RATES) {
      if (r === 0) continue;
      const d = Math.abs(approxRate - r);
      if (d < bestDiff) {
        bestDiff = d;
        closest = r;
      }
    }
    if (bestDiff <= 2.2) {
      vatRate = closest;
    }
  }

  const combinedPaymentHints = stripDiacritics(
    `${raw.paymentMethod || ""} ${rawContextText || ""}`
  ).toUpperCase();

  let paymentMethod: ReceiptOcrPaymentMethod = VALID_PAYMENT_METHODS.has(
    raw.paymentMethod
  )
    ? raw.paymentMethod
    : "card";

  if (
    /\b(?:CARD|POS|MASTERCARD|VISA|CONTACTLESS|TRANZACTIE\s+APROBATA|APPLE\s+PAY|GOOGLE\s+PAY)\b/.test(
      combinedPaymentHints
    )
  ) {
    paymentMethod = "card";
  } else if (
    !VALID_PAYMENT_METHODS.has(raw.paymentMethod) &&
    /\b(?:NUMERAR|CASH|CONTANT)\b/.test(combinedPaymentHints)
  ) {
    paymentMethod = "cash";
  }

  const rawNumber = String(raw.receiptNumber || "").trim();
  const receiptNumber =
    rawNumber && rawNumber.toLowerCase() !== "null"
      ? rawNumber.slice(0, 80)
      : null;

  const rawConf = Number(raw.confidence);
  const confidence = Number.isFinite(rawConf)
    ? Math.max(0, Math.min(100, Math.round(rawConf)))
    : total > 0
      ? 85
      : 40;

  const summaryLine =
    raw.summaryLine && typeof raw.summaryLine === "string"
      ? raw.summaryLine.trim().slice(0, 200)
      : null;

  return {
    docKind: classified.docKind,
    supplierName: classified.canonicalSupplier.slice(0, 255),
    supplierCui,
    receiptNumber,
    receiptDate,
    total,
    vatAmount,
    vatRate: round2(vatRate),
    currency,
    hasBuyerCui,
    buyerCuiFound,
    paymentMethod,
    category: classified.category,
    confidence,
    ocrEngine,
    summaryLine,
  };
}

function stripJsonCodeFences(rawText: string): string {
  const trimmed = String(rawText || "").trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

/**
 * Multimodal Vision OCR powered by Gemini 2.5 Flash (with automatic fallback to Gemini 2.0 Flash).
 * Returns `null` if `GEMINI_API_KEY` is unset or if the API call cannot complete.
 */
export async function extractDocumentWithGeminiVision(params: {
  buffer: Buffer;
  mimeType: string;
  buyerTenantCui?: string | null;
  targetTransaction?: TargetTransactionOcrContext | null;
}): Promise<ExtractedReceiptOcrResult | null> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || !params.buffer || params.buffer.length === 0) {
    return null;
  }

  const cleanBuyerDigits = cleanCuiDigits(params.buyerTenantCui);
  const buyerPromptHint = cleanBuyerDigits
    ? `IMPORTANT BUYER CUI RULE: The active buyer company's own Romanian CUI is "${cleanBuyerDigits}" (or "RO${cleanBuyerDigits}"). NEVER output "${cleanBuyerDigits}" as supplierCui! Instead, if "${cleanBuyerDigits}" appears on the receipt/invoice (e.g. under CUI CUMPARATOR / CIF CLIENT / Bill To / Customer VAT), set "hasBuyerCui": true and "buyerCuiFound": "RO${cleanBuyerDigits}", and put the MERCHANT/SELLER fiscal code in "supplierCui".`
    : `IMPORTANT BUYER CUI RULE: Distinguish carefully between the seller/merchant CUI at the top of the receipt and the buyer CUI printed near "CUI CUMPARATOR / CIF CLIENT / BENEFICIAR". Put the merchant CUI in "supplierCui", and if a buyer CUI is printed on the receipt, set "hasBuyerCui": true and put it in "buyerCuiFound".`;

  const prompt = [
    `You are an expert Romanian & EU accounting OCR engine inspecting a receipt photo ("BON FISCAL") or supplier/SaaS invoice (image or PDF).`,
    buyerPromptHint,
    `Extract the document data and return STRICT JSON matching this exact schema:`,
    `{`,
    `  "docKind": "fiscal_receipt" | "external_invoice",`,
    `  "supplierName": "Clean merchant or supplier legal/brand name",`,
    `  "supplierCui": "Merchant CUI / EU VAT ID (e.g. RO11201891, IE3668997OH) or null",`,
    `  "receiptNumber": "Receipt number (NR. BON / BON #) or Invoice number, or null",`,
    `  "receiptDate": "YYYY-MM-DD",`,
    `  "total": 0.00,`,
    `  "vatAmount": 0.00,`,
    `  "vatRate": 21,`,
    `  "currency": "RON" | "EUR" | "USD" | "GBP",`,
    `  "hasBuyerCui": true | false,`,
    `  "buyerCuiFound": "Buyer CUI/VAT printed on document or null",`,
    `  "paymentMethod": "card" | "cash" | "decont",`,
    `  "category": "combustibil" | "protocol" | "deplasare" | "auto" | "consumabile" | "altele",`,
    `  "confidence": 95,`,
    `  "summaryLine": "Short 4-10 word summary of purchased items"`,
    `}`,
    `Classification rules:`,
    `- Fuel stations (OMV, Petrom, MOL, Rompetrol, Lukoil, Socar, Gazprom, diesel/gasoline) -> docKind: "fiscal_receipt", category: "combustibil".`,
    `- Restaurants, cafes, protocol groceries (Starbucks, Mega Image, restaurant, coffee) -> category: "protocol".`,
    `- Supermarkets, DIY, office supplies (Kaufland, Lidl, Carrefour, Dedeman, Leroy Merlin, IKEA) -> category: "consumabile".`,
    `- Taxi, Uber, Bolt, train, airline, hotel, Booking.com, Airbnb -> category: "deplasare".`,
    `- Car wash, auto service, auto parts, rovinieta, parking -> category: "auto".`,
    `- Foreign SaaS / B2B invoices (OpenAI, Anthropic, Amazon/AWS, Google, Meta, UltraMsg, Apple, Hetzner, Cloudflare, Vercel, Adobe, Microsoft, Stripe, or full A4 INVOICE with foreign currency / EU VAT ID) -> docKind: "external_invoice".`,
    `- If receipt mentions CARD, POS, VISA, MASTERCARD, CONTACTLESS, TRANZACTIE APROBATA -> paymentMethod: "card"; if NUMERAR / CASH -> "cash".`,
  ].join("\n");

  const genAI = new GoogleGenerativeAI(apiKey);
  const inlinePart = {
    inlineData: {
      data: params.buffer.toString("base64"),
      mimeType: params.mimeType || "image/jpeg",
    },
  };

  const modelsToTry = ["gemini-2.5-flash", "gemini-2.0-flash"];

  for (const modelName of modelsToTry) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0.1,
        },
      });
      const response = await model.generateContent([prompt, inlinePart]);
      const rawText = response?.response?.text?.() || "";
      if (!rawText.trim()) continue;

      const parsed = JSON.parse(stripJsonCodeFences(rawText));
      if (parsed && typeof parsed === "object") {
        return normalizeExtractedOcrPayload(
          parsed,
          "gemini_vision",
          params.buyerTenantCui,
          params.targetTransaction,
          parsed.summaryLine || ""
        );
      }
    } catch {
      // Fall through to next model or deterministic fallback
    }
  }

  return null;
}

/**
 * Offline / deterministic fallback extractor for PDFs, text hints, and pre-targeted POS transactions.
 */
export async function extractDocumentDeterministicFallback(params: {
  buffer?: Buffer | null;
  mimeType?: string | null;
  fileName?: string | null;
  buyerTenantCui?: string | null;
  hintText?: string | null;
  targetTransaction?: TargetTransactionOcrContext | null;
}): Promise<ExtractedReceiptOcrResult> {
  const buf = params.buffer || Buffer.alloc(0);
  const isPdf =
    params.mimeType === "application/pdf" ||
    /\.pdf$/i.test(String(params.fileName || "")) ||
    (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "%PDF");

  let extractedPdfText = "";
  if (isPdf && buf.length > 0) {
    extractedPdfText = await extractPdfTextFromReceiptBuffer(buf);
  }

  const combinedText = [extractedPdfText, params.hintText || ""]
    .filter(Boolean)
    .join("\n")
    .trim();

  if (combinedText) {
    const baseMeta = extractReceiptMetadataFromText(
      combinedText,
      params.buyerTenantCui
    );

    // Enhanced currency detection (USD / EUR / GBP / RON)
    let currency = baseMeta.currency || "RON";
    if (
      (/\bUSD\b|\$\s*\d/i.test(combinedText) &&
        !/\b(?:RON|LEI)\b/i.test(combinedText)) ||
      /\bAMOUNT\s+PAID\s*[:$]?\s*\$/i.test(combinedText)
    ) {
      currency = "USD";
    } else if (
      (/\bEUR\b|€\s*\d|\d\s*€/i.test(combinedText) &&
        !/\b(?:RON|LEI)\b/i.test(combinedText))
    ) {
      currency = "EUR";
    } else if (
      /\bGBP\b|£\s*\d/i.test(combinedText) &&
      !/\b(?:RON|LEI)\b/i.test(combinedText)
    ) {
      currency = "GBP";
    }

    // Enhanced total extraction for international SaaS invoices ("Amount paid $20.00", "Total $39.00", "Total EUR 24.00")
    let total = baseMeta.total;
    if (total === null || total <= 0) {
      const intlTotalPatterns = [
        /\b(?:AMOUNT\s+PAID|AMOUNT\s+DUE|TOTAL\s+DUE|INVOICE\s+TOTAL|TOTAL)\s*[:=]?\s*(?:USD|EUR|GBP|RON|LEI|\$|€|£)?\s*([0-9]{1,7}(?:[.,][0-9]{2}))\s*(?:USD|EUR|GBP|RON|LEI|€)?/i,
        /([$€£])\s*([0-9]{1,7}(?:[.,][0-9]{2}))\b/,
      ];
      for (const pat of intlTotalPatterns) {
        const m = combinedText.match(pat);
        if (m) {
          const numStr = m[2] && /^[$€£]$/.test(m[1]) ? m[2] : m[1];
          const parsed = parseFloat(String(numStr).replace(",", "."));
          if (Number.isFinite(parsed) && parsed > 0) {
            total = round2(parsed);
            break;
          }
        }
      }
    }

    // Enhanced invoice number extraction for external invoices ("Invoice number 4B82C1-0004")
    let receiptNumber = baseMeta.receiptNumber;
    if (!receiptNumber) {
      const invNumMatch = combinedText.match(
        /\b(?:INVOICE\s+(?:NUMBER|NO\.?|#)|FACTURA\s+(?:NR\.?|SERIA))\s*[:#-]?\s*([A-Z0-9][A-Z0-9/_-]{2,32})/i
      );
      if (invNumMatch?.[1]) {
        receiptNumber = invNumMatch[1].trim();
      }
    }

    // Enhanced EU VAT ID extraction (e.g. IE3668997OH, EU372041333, DE123456789)
    let supplierCui = baseMeta.supplierCui;
    if (!supplierCui) {
      const euVatMatch = combinedText.match(
        /\b(?:VAT\s*(?:ID|NO\.?|NUMBER|REG)?|TAX\s*ID)\s*[:#-]?\s*([A-Z]{2}[A-Z0-9]{5,14})\b/i
      );
      if (euVatMatch?.[1]) {
        supplierCui = euVatMatch[1].toUpperCase();
      }
    }

    // Enhanced date extraction (including English month names like "Dec 2, 2026")
    let receiptDate = baseMeta.receiptDate;
    if (!receiptDate) {
      const enDateMatch =
        combinedText.match(/\b([A-Za-z]{3,9}\.?\s+\d{1,2},?\s+20\d{2})\b/) ||
        combinedText.match(/\b(\d{1,2}\s+[A-Za-z]{3,9}\.?,?\s+20\d{2})\b/);
      if (enDateMatch?.[1]) {
        receiptDate = parseFlexibleIsoDate(enDateMatch[1]);
      }
    }

    // Check explicit 0% VAT on external / reverse-charge invoices
    let vatAmount = baseMeta.vatAmount;
    let vatRate = baseMeta.vatRate;
    if (
      /\b(?:REVERSE\s+CHARGE|VAT\s*\(0%\)|TAX\s*\(0%\)|TVA\s*0%)\b/i.test(
        combinedText
      )
    ) {
      vatRate = 0;
      vatAmount = 0;
    }

    return normalizeExtractedOcrPayload(
      {
        supplierName: baseMeta.supplierName || "",
        supplierCui,
        buyerCuiFound: baseMeta.buyerCui,
        hasBuyerCui: baseMeta.hasBuyerCui,
        receiptNumber,
        receiptDate,
        total: total ?? 0,
        vatAmount: vatAmount ?? undefined,
        vatRate: vatRate ?? undefined,
        currency,
        paymentMethod: baseMeta.paymentMethod || "card",
        category: baseMeta.category || undefined,
        confidence: total && total > 0 && receiptDate ? 80 : 48,
      },
      "deterministic_fallback",
      params.buyerTenantCui,
      params.targetTransaction,
      combinedText
    );
  }

  // Offline image without text -> pre-populate sensible defaults from targetTransaction if provided
  const tx = params.targetTransaction;
  if (tx) {
    const cleanMerchant = extractCleanMerchantFromBankTx({
      counterparty: tx.counterparty,
      rawDescription: tx.rawDescription,
      operationType: tx.operationType,
    });
    const fxHints = extractForeignAmountHints(tx.rawDescription);
    const preferredFx = fxHints[0] || null;
    const inferredCurrency = preferredFx
      ? preferredFx.currency
      : normalizeReconciliationCurrency(tx.currency || "RON");
    const inferredTotal = preferredFx
      ? preferredFx.amount
      : round2(Math.abs(Number(tx.amount) || 0));

    return normalizeExtractedOcrPayload(
      {
        supplierName: cleanMerchant.merchantName,
        receiptDate: parseFlexibleIsoDate(tx.txDate) || todayIsoBucharest(),
        total: inferredTotal,
        currency: inferredCurrency,
        paymentMethod:
          String(tx.operationType || "").toLowerCase() === "card"
            ? "card"
            : "card",
        hasBuyerCui: true,
        confidence: 45,
        summaryLine: "Precompletat din tranzacția bancară selectată — verifică suma de pe bon",
      },
      "deterministic_fallback",
      params.buyerTenantCui,
      tx,
      `${tx.counterparty || ""} ${tx.rawDescription || ""}`
    );
  }

  return normalizeExtractedOcrPayload(
    {
      supplierName: "",
      receiptDate: todayIsoBucharest(),
      total: 0,
      vatAmount: 0,
      vatRate: 21,
      currency: "RON",
      hasBuyerCui: true,
      paymentMethod: "card",
      category: "altele",
      confidence: 20,
    },
    "deterministic_fallback",
    params.buyerTenantCui,
    null,
    ""
  );
}

/**
 * Primary OCR orchestrator: runs Gemini Multimodal Vision first, with seamless
 * fallback to deterministic extraction when offline or without API key.
 */
export async function scanReceiptBufferWithAiOcr(params: {
  buffer: Buffer;
  mimeType: string;
  fileName?: string | null;
  buyerTenantCui?: string | null;
  hintText?: string | null;
  targetTransaction?: TargetTransactionOcrContext | null;
}): Promise<ExtractedReceiptOcrResult> {
  const visionResult = await extractDocumentWithGeminiVision({
    buffer: params.buffer,
    mimeType: params.mimeType,
    buyerTenantCui: params.buyerTenantCui,
    targetTransaction: params.targetTransaction,
  });

  if (
    visionResult &&
    (visionResult.total > 0 ||
      (visionResult.supplierName &&
        visionResult.supplierName !== "Comerciant" &&
        visionResult.supplierName !== "Furnizor Extern"))
  ) {
    return visionResult;
  }

  return extractDocumentDeterministicFallback(params);
}

function hasDistinctiveMerchantWordOverlap(
  docSupplier: string,
  txCounterparty: string,
  txRawDesc: string
): boolean {
  if (doesPartnerNameMatch(txCounterparty, txRawDesc, docSupplier)) {
    return true;
  }
  const stopWords = new Set([
    "SRL",
    "ROMANIA",
    "BUCURESTI",
    "MARKETING",
    "DOWNSTREAM",
    "PETROLEUM",
    "PRODUCTS",
    "SERVICES",
    "ONLINE",
    "DISTRIBUTION",
    "IRELAND",
    "PLATFORMS",
    "SYSTEMS",
    "INTERNATIONAL",
    "COMERCIANT",
    "FURNIZOR",
  ]);
  const docTokens = stripDiacritics(docSupplier)
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((w) => w.length >= 3 && !stopWords.has(w));
  if (docTokens.length === 0) return false;

  const hay = ` ${stripDiacritics(`${txCounterparty} ${txRawDesc}`)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")} `;

  return docTokens.some((tok) =>
    tok.length >= 4 ? hay.includes(` ${tok}`) : hay.includes(` ${tok} `)
  );
}

/**
 * Pure, deterministic scorer matching a scanned receipt/invoice against unlinked bank debit transactions.
 * Exported directly for Vitest unit testing.
 */
export function scoreScannedDocAgainstBankTransactions(
  extracted: Pick<
    ExtractedReceiptOcrResult,
    | "supplierName"
    | "supplierCui"
    | "receiptDate"
    | "total"
    | "currency"
    | "paymentMethod"
  >,
  candidateTxs: CandidateBankTxForOcrMatch[],
  bnrRates: Record<string, number> = {
    RON: 1,
    EUR: 5.0,
    USD: 4.55,
    GBP: 6.05,
    CHF: 5.45,
  },
  targetTransactionId?: number | null
): BankTransactionsMatchResult {
  const docCur = normalizeReconciliationCurrency(extracted.currency || "RON");
  const docTotal = round2(Math.max(0, Number(extracted.total) || 0));
  const docIso = parseFlexibleIsoDate(extracted.receiptDate);
  const docCuiNorm = normalizeFiscalCui(extracted.supplierCui);
  const docMerchantRule = detectMerchantTokenFromText(extracted.supplierName);

  const scored: Array<
    MatchedBankTransactionForScannedDoc & { _absLag: number }
  > = [];

  for (const tx of candidateTxs) {
    const txId = Number(tx.id);
    const txAmount = round2(Math.abs(Number(tx.amount) || 0));
    if (!txId || txAmount <= 0) continue;

    const isTarget =
      Boolean(targetTransactionId) && txId === Number(targetTransactionId);
    const txCur = normalizeReconciliationCurrency(tx.currency || "RON");
    const txIso = parseFlexibleIsoDate(tx.txDate) || String(tx.txDate || "").slice(0, 10);
    const opType: "card" | "plata" =
      String(tx.operationType || "").toLowerCase() === "card" ? "card" : "plata";

    let score = 0;
    const reasons: string[] = [];

    if (isTarget) {
      score += 200;
      reasons.push("Plată selectată");
    }

    // 1. Amount match (same-currency OR cross-currency POS card FX)
    if (docTotal > 0) {
      if (txCur === docCur) {
        const absDiff = Math.abs(txAmount - docTotal);
        const relDiff = absDiff / Math.max(0.01, docTotal);
        if (absDiff <= 0.05) {
          score += 55;
          reasons.push(`Sumă exactă (${txAmount.toFixed(2)} ${txCur})`);
        } else if (relDiff <= 0.015) {
          score += 35;
          reasons.push(`Sumă apropiată (±${(relDiff * 100).toFixed(1)}%)`);
        }
      } else {
        const fxHints = extractForeignAmountHints(tx.rawDescription);
        const matchingHint = fxHints.find(
          (h) => h.currency === docCur && Math.abs(h.amount - docTotal) <= 0.5
        );
        if (matchingHint) {
          score += 55;
          reasons.push(
            `Sumă valutară POS (${matchingHint.amount.toFixed(2)} ${docCur})`
          );
        } else {
          const docRate = Number(bnrRates[docCur]) || 1;
          const txRate = Number(bnrRates[txCur]) || 1;
          const docInRon = docTotal * docRate;
          const txInRon = txAmount * txRate;
          const relFxDiff =
            Math.abs(docInRon - txInRon) / Math.max(0.01, docInRon);
          if (relFxDiff <= 0.035) {
            score += 42;
            reasons.push(
              `Conversie card BNR (±${(relFxDiff * 100).toFixed(1)}%)`
            );
          }
        }
      }
    }

    // 2. Date proximity (accounting for POS settlement lag D .. D+7 days)
    const lagDays = diffDaysIso(txIso, docIso);
    let absLag = 999;
    if (lagDays !== null) {
      absLag = Math.abs(lagDays);
      if (lagDays >= -1 && lagDays <= 3) {
        score += 25;
        reasons.push(
          lagDays === 0
            ? "Aceeași dată"
            : `Decontare POS ${lagDays > 0 ? `+${lagDays}` : lagDays} zile`
        );
      } else if (lagDays >= 4 && lagDays <= 7) {
        score += 16;
        reasons.push(`Decontare POS +${lagDays} zile`);
      } else if (absLag <= 14) {
        score += 6;
        reasons.push(`Dată apropiată (${lagDays > 0 ? `+${lagDays}` : lagDays} zile)`);
      }
    }

    // 3. Merchant / CUI alignment + Card operation bonus
    const txCuiNorm = normalizeFiscalCui(tx.counterpartyCui);
    const txMerchantInfo = extractCleanMerchantFromBankTx({
      counterparty: tx.counterparty,
      rawDescription: tx.rawDescription,
      reference: tx.reference,
      operationType: opType,
    });

    if (docCuiNorm && txCuiNorm && docCuiNorm === txCuiNorm) {
      score += 30;
      reasons.push(`CUI identic (${docCuiNorm})`);
    } else if (
      (docMerchantRule &&
        txMerchantInfo.merchantToken &&
        docMerchantRule.token === txMerchantInfo.merchantToken) ||
      hasDistinctiveMerchantWordOverlap(
        extracted.supplierName,
        txMerchantInfo.merchantName,
        tx.rawDescription || ""
      )
    ) {
      score += 25;
      reasons.push(`Comerciant potrivit (${txMerchantInfo.merchantName})`);
    }

    if (opType === "card" && extracted.paymentMethod === "card") {
      score += 8;
    }

    if (score >= 45 || isTarget) {
      scored.push({
        id: txId,
        statementId: Number(tx.statementId) || 0,
        txDate: txIso,
        amount: txAmount,
        currency: txCur,
        bankName: String(tx.bankName || "Cont Bancar"),
        iban: tx.iban ? String(tx.iban) : null,
        counterparty: txMerchantInfo.merchantName,
        rawDescription: String(tx.rawDescription || ""),
        operationType: opType,
        matchScore: score,
        matchExplanation: reasons.join(" · ") || "Candidat bancar",
        _absLag: absLag,
      });
    }
  }

  scored.sort((a, b) => {
    if (b.matchScore !== a.matchScore) return b.matchScore - a.matchScore;
    if (a._absLag !== b._absLag) return a._absLag - b._absLag;
    return b.id - a.id;
  });

  const top5: MatchedBankTransactionForScannedDoc[] = scored
    .slice(0, 5)
    .map(({ _absLag, ...rest }) => rest);

  return {
    matchedTransactions: top5,
    bestMatch: top5[0] || null,
  };
}

/**
 * Loads unlinked commercial debit transactions for `tenantId` and scores them against `extracted`.
 */
export async function findMatchingBankTransactionsForScannedDoc(
  db: any,
  tenantId: number,
  extracted: ExtractedReceiptOcrResult,
  targetTransactionId?: number | null
): Promise<BankTransactionsMatchResult> {
  if (!db || !tenantId) {
    return { matchedTransactions: [], bestMatch: null };
  }

  await ensureBankStatementsTable(db);
  await ensureTenantStatementsIndexed(db, tenantId);
  await ensureFiscalAndTransportTables(db);
  await ensureMissingBankDocsTables(db);

  // 1. Resolve live & historical BNR rates for accurate cross-currency POS matching
  const liveBnr = await fetchBnrExchangeRates().catch(() => null);
  const bnrRates: Record<string, number> = {
    RON: 1,
    EUR: Number(liveBnr?.rates?.EUR) || 5.0,
    USD: Number(liveBnr?.rates?.USD) || 4.55,
    GBP: Number(liveBnr?.rates?.GBP) || 6.05,
    CHF: Number(liveBnr?.rates?.CHF) || 5.45,
  };

  const docCur = normalizeReconciliationCurrency(extracted.currency);
  const docDate = parseFlexibleIsoDate(extracted.receiptDate);
  if (docCur !== "RON" && docDate) {
    const histRate = await getBnrRateForDate(docDate, docCur).catch(() => null);
    if (histRate && Number.isFinite(histRate.rate) && histRate.rate > 0) {
      bnrRates[docCur] = histRate.rate;
    }
  }

  // 2. Load tenant identity & own IBANs to filter out internal transfers / taxes / fees
  const [tenantRow] = await db
    .select({ cui: tenants.cui, name: tenants.name })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const tenantCuiNorm = normalizeFiscalCui(tenantRow?.cui);
  const tenantNameNorm = stripDiacritics(tenantRow?.name || "")
    .toUpperCase()
    .replace(/\bS\.?C\.?\b/g, " ")
    .replace(/\bS\.?R\.?L\.?\b|\bS\.?A\.?\b|\bP\.?F\.?A\.?\b/g, " ")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();

  const tenantIbans = new Set<string>();
  const stmtIbans = await db
    .select({ iban: bankStatements.iban })
    .from(bankStatements)
    .where(eq(bankStatements.tenantId, tenantId));
  for (const r of stmtIbans) {
    const clean = String(r.iban || "")
      .replace(/[\s-]+/g, "")
      .toUpperCase()
      .trim();
    if (clean) tenantIbans.add(clean);
  }

  // 3. Identify already-resolved or already-reconciled bank transactions
  const { byTransactionId } = await getTenantBankReconciliationMaps(
    db,
    tenantId
  );
  const resExec = await db.execute(
    sql`SELECT transactionId FROM bankTxDocResolutions WHERE tenantId = ${tenantId}`
  );
  const resolvedTxIds = new Set<number>();
  for (const row of unwrapSqlRows(resExec)) {
    const tid = Number(row.transactionId);
    if (tid > 0) resolvedTxIds.add(tid);
  }

  // 4. Load debit transactions joined with bankStatements
  const txExec = await db.execute(sql`
    SELECT
      t.id,
      t.statementId,
      t.txDate,
      t.currency,
      t.bankName,
      t.accountIban,
      t.operationType,
      t.amount,
      t.counterparty,
      t.counterpartyCui,
      t.counterpartyIban,
      t.reference,
      t.rawDescription,
      bs.iban AS stmtIban,
      bs.bankName AS stmtBankName,
      bs.currency AS stmtCurrency
    FROM bankStatementTransactions t
    INNER JOIN bankStatements bs
      ON bs.id = t.statementId AND bs.tenantId = t.tenantId
    WHERE t.tenantId = ${tenantId}
      AND t.direction = 'debit'
      AND t.amount > 0
    ORDER BY t.txDate DESC, t.id DESC
  `);

  const candidateTxs: CandidateBankTxForOcrMatch[] = [];
  for (const row of unwrapSqlRows(txExec)) {
    const txId = Number(row.id);
    if (!txId) continue;

    const isTarget =
      Boolean(targetTransactionId) && txId === Number(targetTransactionId);

    if (!isTarget) {
      if (resolvedTxIds.has(txId) || byTransactionId.has(txId)) continue;

      const nonDoc = isNonDocumentBankOperation(
        {
          operationType: row.operationType,
          counterparty: row.counterparty,
          counterpartyCui: row.counterpartyCui,
          counterpartyIban: row.counterpartyIban,
          reference: row.reference,
          rawDescription: row.rawDescription,
        },
        {
          tenantCuiNorm,
          tenantNameNorm,
          tenantIbans,
        }
      );
      if (nonDoc.excluded) continue;
    }

    candidateTxs.push({
      id: txId,
      statementId: Number(row.statementId) || 0,
      txDate: String(row.txDate || ""),
      amount: Math.abs(parseFloat(String(row.amount || "0")) || 0),
      currency: String(row.currency || row.stmtCurrency || "RON"),
      bankName: String(row.bankName || row.stmtBankName || "Cont Bancar"),
      iban: row.accountIban
        ? String(row.accountIban)
        : row.stmtIban
          ? String(row.stmtIban)
          : null,
      counterparty: row.counterparty ? String(row.counterparty) : null,
      counterpartyCui: row.counterpartyCui ? String(row.counterpartyCui) : null,
      rawDescription: String(row.rawDescription || ""),
      reference: row.reference ? String(row.reference) : null,
      operationType: String(row.operationType || "plata"),
    });
  }

  return scoreScannedDocAgainstBankTransactions(
    extracted,
    candidateTxs,
    bnrRates,
    targetTransactionId
  );
}
