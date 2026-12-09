import { and, eq, sql } from "drizzle-orm";
import { bankStatements, invoiceArchive, tenants } from "../drizzle/schema";
import {
  doesPartnerNameMatch,
  getTenantBankReconciliationMaps,
  normalizeFiscalCui,
  normalizeReconciliationCurrency,
} from "./bankInvoiceReconciliation";
import { ensureBankStatementsTable } from "./bankStatementsRouter";
import { ensureTenantStatementsIndexed } from "./bankStatementTransactions";
import { unwrapSqlRows } from "./billingAutomationService";
import { fetchBnrExchangeRates, getBnrRateForDate } from "./bnrService";
import { ensureFiscalAndTransportTables } from "./fiscalReceiptsAndETransportService";

export type MissingDocResolutionType =
  | "linked_archive"
  | "linked_receipt"
  | "exempt";

export type SuggestedMissingDocKind =
  | "external_invoice"
  | "fiscal_receipt"
  | "spv_or_supplier_invoice";

export type MissingBankDocStatus = "missing" | "matched" | "exempt";

export interface MatchedBankDocumentInfo {
  source: "spv" | "external" | "receipt" | "manual";
  id: number;
  number: string;
  partnerName: string;
  amount: number;
  currency: string;
  docKind?: "archive" | "receipt";
  issueDate?: string | null;
  fileUrl?: string | null;
}

export interface AnalyzedBankDebitTransaction {
  transactionId: number;
  statementId: number;
  statementFileUrl: string | null;
  statementFileName: string | null;
  txDate: string;
  month: string;
  bankName: string;
  iban: string | null;
  currency: string;
  amount: number;
  amountRonApprox: number;
  operationType: "card" | "plata";
  merchantName: string;
  merchantToken: string | null;
  counterpartyCui: string | null;
  rawDescription: string;
  reference: string | null;
  suggestedDocKind: SuggestedMissingDocKind;
  status: MissingBankDocStatus;
  isManualResolution: boolean;
  resolutionNote: string | null;
  matchedDoc: MatchedBankDocumentInfo | null;
}

export interface CandidateLinkableDoc {
  id: number;
  docKind: "archive" | "receipt";
  source: "spv" | "external" | "receipt";
  number: string;
  partnerName: string;
  partnerCui: string | null;
  merchantToken: string | null;
  issueDate: string;
  amount: number;
  amountRonApprox: number;
  currency: string;
  fileUrl: string | null;
}

export interface MissingBankDocumentsAnalysisResult {
  transactions: AnalyzedBankDebitTransaction[];
  months: string[];
  archiveDocs: CandidateLinkableDoc[];
  receiptDocs: CandidateLinkableDoc[];
  bnrRates: Record<string, number>;
  summary: {
    totalCommercialCount: number;
    missingCount: number;
    matchedCount: number;
    exemptCount: number;
    missingCardCount: number;
    coveragePercent: number;
    missingByCurrency: Record<string, number>;
    missingTotalRonApprox: number;
  };
}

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

export function normalizeDocIsoDate(raw?: string | null): string | null {
  if (!raw) return null;
  const s = String(raw).trim().split("T")[0];
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  }
  const dmy = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  }
  return null;
}

function diffDaysIso(txIso: string | null, docIso: string | null): number | null {
  if (!txIso || !docIso) return null;
  const txMs = Date.parse(`${txIso}T00:00:00Z`);
  const docMs = Date.parse(`${docIso}T00:00:00Z`);
  if (!Number.isFinite(txMs) || !Number.isFinite(docMs)) return null;
  return Math.round((txMs - docMs) / 86_400_000);
}

function normalizeIbanCompact(raw?: string | null): string {
  return String(raw || "")
    .replace(/[\s-]+/g, "")
    .toUpperCase()
    .trim();
}

let _resolutionsTableEnsured = new WeakSet<object>();

export async function ensureMissingBankDocsTables(db: any): Promise<void> {
  if (!db) return;
  if (typeof db === "object" && _resolutionsTableEnsured.has(db)) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS bankTxDocResolutions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      transactionId INT NOT NULL,
      resolutionType VARCHAR(32) NOT NULL,
      linkedDocId INT NULL,
      note VARCHAR(255) NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_tenant_tx_res (tenantId, transactionId),
      INDEX idx_bank_tx_doc_res_tenant (tenantId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  if (typeof db === "object") {
    _resolutionsTableEnsured.add(db);
  }
}

interface MerchantRule {
  token: string;
  canonicalName: string;
  docKind: SuggestedMissingDocKind;
  pattern: RegExp;
}

const KNOWN_MERCHANT_DICTIONARY: MerchantRule[] = [
  // Foreign SaaS / AI / Cloud / Ads
  {
    token: "OPENAI",
    canonicalName: "OpenAI (ChatGPT)",
    docKind: "external_invoice",
    pattern: /\b(?:OPENAI|CHATGPT)\b/i,
  },
  {
    token: "ANTHROPIC",
    canonicalName: "Anthropic (Claude)",
    docKind: "external_invoice",
    pattern: /\b(?:ANTHROPIC|CLAUDE(?:\.AI)?)\b/i,
  },
  {
    token: "AWS",
    canonicalName: "Amazon Web Services (AWS)",
    docKind: "external_invoice",
    pattern: /\b(?:AMAZON\s+WEB\s+SERVICES|AWS\.AMAZON|AMZN\s*AWS|\bAWS\b)\b/i,
  },
  {
    token: "AMAZON",
    canonicalName: "Amazon",
    docKind: "external_invoice",
    pattern: /\b(?:AMAZON|AMZN(?:\s*MKTP)?)\b/i,
  },
  {
    token: "GOOGLE",
    canonicalName: "Google Ireland / Cloud / Workspace",
    docKind: "external_invoice",
    pattern: /\b(?:GOOGLE|GSUITE|G\.CO\/HELPPAY|YOUTUBE)\b/i,
  },
  {
    token: "META",
    canonicalName: "Meta Platforms (Facebook / Instagram)",
    docKind: "external_invoice",
    pattern: /\b(?:META\s+PLATFORMS|FACEBK|FACEBOOK|FB\.ME|INSTAGRAM)\b/i,
  },
  {
    token: "ULTRAMSG",
    canonicalName: "UltraMsg",
    docKind: "external_invoice",
    pattern: /\bULTRAMSG\b/i,
  },
  {
    token: "SWIFT_TECH",
    canonicalName: "Swift Tech",
    docKind: "external_invoice",
    pattern: /\bSWIFT\s*TECH\b/i,
  },
  {
    token: "HETZNER",
    canonicalName: "Hetzner Online GmbH",
    docKind: "external_invoice",
    pattern: /\bHETZNER\b/i,
  },
  {
    token: "CLOUDFLARE",
    canonicalName: "Cloudflare",
    docKind: "external_invoice",
    pattern: /\bCLOUDFLARE\b/i,
  },
  {
    token: "APPLE",
    canonicalName: "Apple Distribution / Apple.com",
    docKind: "external_invoice",
    pattern: /\b(?:APPLE\.COM(?:\/BILL)?|APPLE\s+DISTRIBUTION|ITUNES\.COM)\b/i,
  },
  {
    token: "MICROSOFT",
    canonicalName: "Microsoft",
    docKind: "external_invoice",
    pattern: /\b(?:MICROSOFT|MSFT|MSBILL\.INFO)\b/i,
  },
  {
    token: "ADOBE",
    canonicalName: "Adobe Systems",
    docKind: "external_invoice",
    pattern: /\bADOBE\b/i,
  },
  {
    token: "CANVA",
    canonicalName: "Canva",
    docKind: "external_invoice",
    pattern: /\bCANVA\b/i,
  },
  {
    token: "STRIPE",
    canonicalName: "Stripe",
    docKind: "external_invoice",
    pattern: /\bSTRIPE\b/i,
  },
  {
    token: "VERCEL",
    canonicalName: "Vercel Inc.",
    docKind: "external_invoice",
    pattern: /\bVERCEL\b/i,
  },
  {
    token: "GITHUB",
    canonicalName: "GitHub",
    docKind: "external_invoice",
    pattern: /\bGITHUB\b/i,
  },
  {
    token: "CURSOR",
    canonicalName: "Cursor (Anysphere)",
    docKind: "external_invoice",
    pattern: /\b(?:CURSOR\.SH|CURSOR\s+AI|ANYSPHERE)\b/i,
  },
  {
    token: "FIGMA",
    canonicalName: "Figma",
    docKind: "external_invoice",
    pattern: /\bFIGMA\b/i,
  },
  {
    token: "NOTION",
    canonicalName: "Notion Labs",
    docKind: "external_invoice",
    pattern: /\bNOTION\b/i,
  },
  {
    token: "DIGITALOCEAN",
    canonicalName: "DigitalOcean",
    docKind: "external_invoice",
    pattern: /\bDIGITALOCEAN\b/i,
  },
  {
    token: "RESEND",
    canonicalName: "Resend",
    docKind: "external_invoice",
    pattern: /\bRESEND\b/i,
  },
  {
    token: "GODADDY",
    canonicalName: "GoDaddy",
    docKind: "external_invoice",
    pattern: /\bGODADDY\b/i,
  },
  {
    token: "NAMECHEAP",
    canonicalName: "Namecheap",
    docKind: "external_invoice",
    pattern: /\bNAMECHEAP\b/i,
  },
  {
    token: "LINKEDIN",
    canonicalName: "LinkedIn Ireland",
    docKind: "external_invoice",
    pattern: /\bLINKEDIN\b/i,
  },
  {
    token: "TIKTOK",
    canonicalName: "TikTok Information Technologies",
    docKind: "external_invoice",
    pattern: /\bTIKTOK\b/i,
  },
  {
    token: "BOOKING",
    canonicalName: "Booking.com",
    docKind: "external_invoice",
    pattern: /\bBOOKING\.COM\b/i,
  },
  {
    token: "AIRBNB",
    canonicalName: "Airbnb",
    docKind: "external_invoice",
    pattern: /\bAIRBNB\b/i,
  },

  // Fuel & Auto / Tolls
  {
    token: "OMV_PETROM",
    canonicalName: "OMV Petrom",
    docKind: "fiscal_receipt",
    pattern: /\b(?:OMV|PETROM)\b/i,
  },
  {
    token: "ROMPETROL",
    canonicalName: "Rompetrol",
    docKind: "fiscal_receipt",
    pattern: /\bROMPETROL\b/i,
  },
  {
    token: "MOL",
    canonicalName: "MOL România",
    docKind: "fiscal_receipt",
    pattern: /\b(?:MOL\s+ROMANIA|MOL\s+PETROLEUM|STATIA\s+MOL|\bMOL\b)\b/i,
  },
  {
    token: "SOCAR",
    canonicalName: "SOCAR Petroleum",
    docKind: "fiscal_receipt",
    pattern: /\bSOCAR\b/i,
  },
  {
    token: "LUKOIL",
    canonicalName: "Lukoil România",
    docKind: "fiscal_receipt",
    pattern: /\bLUKOIL\b/i,
  },
  {
    token: "GAZPROM",
    canonicalName: "Gazprom / NIS Petrol",
    docKind: "fiscal_receipt",
    pattern: /\b(?:GAZPROM|NIS\s+PETROL)\b/i,
  },
  {
    token: "CNAIR",
    canonicalName: "CNAIR (Roviniete / Peaj)",
    docKind: "spv_or_supplier_invoice",
    pattern: /\b(?:CNAIR|ROVINIETE|EROVINIETA|ETARIFE)\b/i,
  },
  {
    token: "UBER",
    canonicalName: "Uber",
    docKind: "fiscal_receipt",
    pattern: /\bUBER\b/i,
  },
  {
    token: "BOLT",
    canonicalName: "Bolt",
    docKind: "fiscal_receipt",
    pattern: /\bBOLT(?:\.EU)?\b/i,
  },

  // Couriers
  {
    token: "FAN_COURIER",
    canonicalName: "FAN Courier",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bFAN\s*COURIER\b/i,
  },
  {
    token: "SAMEDAY",
    canonicalName: "Sameday (Delivery Solutions)",
    docKind: "spv_or_supplier_invoice",
    pattern: /\b(?:SAMEDAY|DELIVERY\s+SOLUTIONS)\b/i,
  },
  {
    token: "CARGUS",
    canonicalName: "Cargus",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bCARGUS\b/i,
  },
  {
    token: "DHL",
    canonicalName: "DHL",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bDHL\b/i,
  },
  {
    token: "DPD",
    canonicalName: "DPD România",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bDPD\b/i,
  },
  {
    token: "GLS",
    canonicalName: "GLS România",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bGLS\b/i,
  },

  // DIY, Retail & Supermarkets
  {
    token: "DEDEMAN",
    canonicalName: "Dedeman",
    docKind: "fiscal_receipt",
    pattern: /\bDEDEMAN\b/i,
  },
  {
    token: "LEROY_MERLIN",
    canonicalName: "Leroy Merlin",
    docKind: "fiscal_receipt",
    pattern: /\bLEROY\s*MERLIN\b/i,
  },
  {
    token: "HORNBACH",
    canonicalName: "Hornbach",
    docKind: "fiscal_receipt",
    pattern: /\bHORNBACH\b/i,
  },
  {
    token: "BRICO_DEPOT",
    canonicalName: "Brico Dépôt",
    docKind: "fiscal_receipt",
    pattern: /\bBRICO\s*DEPOT\b/i,
  },
  {
    token: "IKEA",
    canonicalName: "IKEA",
    docKind: "fiscal_receipt",
    pattern: /\bIKEA\b/i,
  },
  {
    token: "LIDL",
    canonicalName: "Lidl",
    docKind: "fiscal_receipt",
    pattern: /\bLIDL\b/i,
  },
  {
    token: "KAUFLAND",
    canonicalName: "Kaufland",
    docKind: "fiscal_receipt",
    pattern: /\bKAUFLAND\b/i,
  },
  {
    token: "MEGA_IMAGE",
    canonicalName: "Mega Image",
    docKind: "fiscal_receipt",
    pattern: /\bMEGA\s*IMAGE\b/i,
  },
  {
    token: "CARREFOUR",
    canonicalName: "Carrefour",
    docKind: "fiscal_receipt",
    pattern: /\bCARREFOUR\b/i,
  },
  {
    token: "AUCHAN",
    canonicalName: "Auchan",
    docKind: "fiscal_receipt",
    pattern: /\bAUCHAN\b/i,
  },
  {
    token: "METRO",
    canonicalName: "Metro Cash & Carry",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bMETRO\s+CASH|\bMETRO\b/i,
  },
  {
    token: "SELGROS",
    canonicalName: "Selgros Cash & Carry",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bSELGROS\b/i,
  },
  {
    token: "PENNY",
    canonicalName: "Penny Market",
    docKind: "fiscal_receipt",
    pattern: /\bPENNY\b/i,
  },
  {
    token: "EMAG",
    canonicalName: "eMAG (Dante International)",
    docKind: "spv_or_supplier_invoice",
    pattern: /\b(?:EMAG|DANTE\s+INTERNATIONAL)\b/i,
  },
  {
    token: "ALTEX",
    canonicalName: "Altex România",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bALTEX\b/i,
  },

  // Telecom, Utilities, Wellness
  {
    token: "DIGI",
    canonicalName: "Digi România (RCS & RDS)",
    docKind: "spv_or_supplier_invoice",
    pattern: /\b(?:DIGI\s+ROMANIA|RCS\s*[&]\s*RDS|\bDIGI\b)\b/i,
  },
  {
    token: "ORANGE",
    canonicalName: "Orange România",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bORANGE\b/i,
  },
  {
    token: "VODAFONE",
    canonicalName: "Vodafone România",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bVODAFONE\b/i,
  },
  {
    token: "WORLD_CLASS",
    canonicalName: "World Class România",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bWORLD\s*CLASS\b/i,
  },
  {
    token: "PPC_ENEL",
    canonicalName: "PPC Energie (Enel)",
    docKind: "spv_or_supplier_invoice",
    pattern: /\b(?:PPC\s+ENERGIE|ENEL)\b/i,
  },
  {
    token: "ENGIE",
    canonicalName: "Engie România",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bENGIE\b/i,
  },
  {
    token: "HIDROELECTRICA",
    canonicalName: "Hidroelectrica",
    docKind: "spv_or_supplier_invoice",
    pattern: /\bHIDROELECTRICA\b/i,
  },
];

const GENERIC_COUNTERPARTY_REGEX =
  /^(?:card\s*pos|pos|plata\s+card|cumparare\s+(?:prin\s+)?pos|tranzactie\s+card|card\s+payment|plata\s+comerciant|debitare\s+directa|ordin\s+de\s+plata|plata\s+op)$/i;

export function detectMerchantTokenFromText(text?: string | null): MerchantRule | null {
  const clean = stripDiacritics(text);
  if (!clean) return null;
  for (const rule of KNOWN_MERCHANT_DICTIONARY) {
    if (rule.pattern.test(clean)) {
      return rule;
    }
  }
  return null;
}

export function extractCleanMerchantFromBankTx(tx: {
  counterparty?: string | null;
  rawDescription?: string | null;
  reference?: string | null;
  operationType?: string | null;
}): {
  merchantName: string;
  merchantToken: string | null;
  matchedRule: MerchantRule | null;
} {
  const combined = `${tx.counterparty || ""} ${tx.rawDescription || ""} ${tx.reference || ""}`;
  const rule = detectMerchantTokenFromText(combined);

  const rawCp = String(tx.counterparty || "").trim();
  const cleanCpCheck = stripDiacritics(rawCp);
  if (rawCp && !GENERIC_COUNTERPARTY_REGEX.test(cleanCpCheck) && rawCp.length >= 2) {
    return {
      merchantName: rule ? `${rawCp}` : rawCp,
      merchantToken: rule?.token || null,
      matchedRule: rule,
    };
  }

  if (rule) {
    return {
      merchantName: rule.canonicalName,
      merchantToken: rule.token,
      matchedRule: rule,
    };
  }

  // Extract merchant segment from raw POS / bank transfer description
  let desc = String(tx.rawDescription || tx.reference || "").trim();
  desc = desc
    .replace(/\b(?:CUMPARARE\s+PRIN\s+POS|PLATA\s+LA\s+POS|TRANZACTIE\s+POS|PLATA\s+CU\s+CARDUL|TRANZACTIE\s+COMERCIANT|COMERCIANT)\b[:\s-]*/gi, " ")
    .replace(/\bCard\s*[:#]?\s*[\dX*._-]{6,24}\b/gi, " ")
    .replace(/\b(?:Data(?:\s+tranzactiei)?|Ora|Auth(?:\s*code)?|Cod\s+autorizare|Terminal|TID|MID|Ref(?:\.\s*client)?|RRN|STAN)\s*[:#.]?\s*[A-Z0-9./:-]+/gi, " ")
    .replace(/\b[A-Z]{2}\d{2}[A-Z0-9]{12,30}\b/g, " ")
    .replace(/\b\d{2}[./-]\d{2}[./-]\d{2,4}\b/g, " ")
    .replace(/\b20\d{2}-\d{2}-\d{2}\b/g, " ")
    .replace(/\b\d+[.,]\d{2}\s*(?:RON|LEI|EUR|USD|GBP)\b/gi, " ")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s,.;:/|-]+|[\s,.;:/|-]+$/g, "")
    .trim();

  if (desc.length >= 3) {
    const truncated = desc.length > 72 ? `${desc.slice(0, 70).trim()}…` : desc;
    return {
      merchantName: truncated,
      merchantToken: null,
      matchedRule: null,
    };
  }

  return {
    merchantName: tx.operationType === "card" ? "Plată card comerciant" : "Plată bancară furnizor",
    merchantToken: null,
    matchedRule: null,
  };
}

const TAX_AND_STATE_BUDGET_REGEX =
  /\b(?:TREZORERIA|TREZORERIE|BUGETUL\s+DE\s+STAT|BUGETELE\s+DE\s+ASIGURARI|BUGETUL\s+ASIGURARILOR|ANAF|AGENTIA\s+NATIONALA\s+DE\s+ADMINISTRARE\s+FISCALA|MINISTERUL\s+FINANTELOR|IMPOZIT\s+PE\s+VENIT|IMPOZIT\s+PROFIT|IMPOZIT\s+MICRO|IMPOZIT\s+DIVIDENDE|CONTRIBUTII\s+SOCIALE|\bCAS\b|\bCASS\b|\bCAM\b|CONTRIBUTIA\s+ASIGURATORIE|TVA\s+DE\s+PLATA|PLATA\s+TVA|OBLIGATII\s+BUGETARE|CONT\s+UNIC|GHISEUL\.RO|DIRECTIA\s+(?:DE\s+)?TAXE\s+SI\s+IMPOZITE|\bDITL\b|TAXE\s+LOCALE)\b/i;

const LOAN_SALARY_CASH_NON_DOC_REGEX =
  /\b(?:RESTITUIRE\s+IMPRUMUT|ACORDARE\s+IMPRUMUT|RAMBURSARE\s+IMPRUMUT|CONFORM\s+CONTRACT\s+IMPRUMUT|CREDITARE\s+SOCIETATE|CREDITARE\s+FIRMA|RESTITUIRE\s+CREDITARE|APORT\s+CAPITAL|DIVIDENDE|PLATA\s+DIVIDENDE|SALARIU|SALARII|LICHIDARE\s+SALARIU|AVANS\s+SALARIU|DREPTURI\s+SALARIALE|RETRAGERE\s+NUMERAR|RETRAGERE\s+ATM|DEPUNERE\s+NUMERAR|ALIMENTARE\s+CONT|TRANSFER\s+INTERN|INTRE\s+CONTURI\s+PROPRII|CONSTITUIRE\s+DEPOZIT|LICHIDARE\s+DEPOZIT|RATA\s+CREDIT|DOBANDA\s+CREDIT|COMISION\s+BANCAR|COMISION\s+ADMINISTRARE|COMISION\s+PLATA|COMISION\s+INCASARE|SCHIMB\s+VALUTAR|CONVERSIE\s+VALUTARA|POPRIRE)\b/i;

export function isNonDocumentBankOperation(
  tx: {
    operationType?: string | null;
    counterparty?: string | null;
    counterpartyCui?: string | null;
    counterpartyIban?: string | null;
    reference?: string | null;
    rawDescription?: string | null;
  },
  tenantCtx: {
    tenantCuiNorm: string;
    tenantNameNorm: string;
    tenantIbans: Set<string>;
  }
): { excluded: boolean; reason: string | null } {
  const op = String(tx.operationType || "").toLowerCase();
  if (op === "comision" || op === "schimb_valutar") {
    return { excluded: true, reason: op };
  }

  const cpIban = normalizeIbanCompact(tx.counterpartyIban);
  if (cpIban && tenantCtx.tenantIbans.has(cpIban)) {
    return { excluded: true, reason: "internal_iban_transfer" };
  }

  const cpCui = normalizeFiscalCui(tx.counterpartyCui);
  if (cpCui && tenantCtx.tenantCuiNorm && cpCui === tenantCtx.tenantCuiNorm) {
    return { excluded: true, reason: "internal_cui_transfer" };
  }

  const combinedText = stripDiacritics(
    `${tx.counterparty || ""} ${tx.reference || ""} ${tx.rawDescription || ""}`
  ).toUpperCase();

  // Check if counterparty is explicitly the tenant's own company name
  if (tenantCtx.tenantNameNorm && tenantCtx.tenantNameNorm.length >= 5) {
    const cpNorm = stripDiacritics(tx.counterparty || "")
      .toUpperCase()
      .replace(/\bS\.?C\.?\b/g, " ")
      .replace(/\bS\.?R\.?L\.?\b|\bS\.?A\.?\b|\bP\.?F\.?A\.?\b/g, " ")
      .replace(/[^A-Z0-9]+/g, " ")
      .trim();
    if (cpNorm && cpNorm === tenantCtx.tenantNameNorm) {
      return { excluded: true, reason: "internal_company_transfer" };
    }
  }

  // Check TREZORERIA IBANs (RO..TREZ..)
  if (cpIban && /^RO\d{2}TREZ/.test(cpIban)) {
    return { excluded: true, reason: "state_treasury" };
  }

  if (TAX_AND_STATE_BUDGET_REGEX.test(combinedText)) {
    return { excluded: true, reason: "taxes_state_budget" };
  }

  if (LOAN_SALARY_CASH_NON_DOC_REGEX.test(combinedText)) {
    return { excluded: true, reason: "loan_salary_or_banking" };
  }

  return { excluded: false, reason: null };
}

export function inferSuggestedDocKind(params: {
  operationType: "card" | "plata";
  currency: string;
  amountRonApprox: number;
  counterpartyIban?: string | null;
  counterpartyCui?: string | null;
  rawDescription?: string | null;
  matchedRule: MerchantRule | null;
}): SuggestedMissingDocKind {
  if (params.matchedRule) {
    return params.matchedRule.docKind;
  }

  const cpIban = normalizeIbanCompact(params.counterpartyIban);
  if (cpIban && /^[A-Z]{2}\d{2}/.test(cpIban) && !cpIban.startsWith("RO")) {
    return "external_invoice";
  }

  const descUpper = stripDiacritics(params.rawDescription || "").toUpperCase();
  const hasForeignCurrencyHint =
    params.currency !== "RON" ||
    /\b(?:USD|EUR|GBP)\s*\d+[.,]\d{2}\b|\b\d+[.,]\d{2}\s*(?:USD|EUR|GBP)\b|\b(?:IRELAND|DUBLIN|LUXEMBOURG|SAN\s+FRANCISCO|DELAWARE|LONDON|AMSTERDAM|BERLIN|ESTONIA)\b/.test(
      descUpper
    );

  if (params.operationType === "card" && hasForeignCurrencyHint) {
    return "external_invoice";
  }

  if (params.operationType === "card" && params.amountRonApprox < 500) {
    return "fiscal_receipt";
  }

  return "spv_or_supplier_invoice";
}

function extractForeignAmountHintsFromDesc(
  rawDescription?: string | null
): Array<{ amount: number; currency: string }> {
  const text = String(rawDescription || "");
  if (!text) return [];
  const results: Array<{ amount: number; currency: string }> = [];

  const afterRe = /(\d+(?:[.,]\d{2}))\s*(USD|EUR|GBP)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = afterRe.exec(text)) !== null) {
    const val = parseFloat(m[1].replace(",", "."));
    if (Number.isFinite(val) && val > 0) {
      results.push({ amount: val, currency: m[2].toUpperCase() });
    }
  }

  const beforeRe = /\b(USD|EUR|GBP)\s*(\d+(?:[.,]\d{2}))/gi;
  while ((m = beforeRe.exec(text)) !== null) {
    const val = parseFloat(m[2].replace(",", "."));
    if (Number.isFinite(val) && val > 0) {
      results.push({ amount: val, currency: m[1].toUpperCase() });
    }
  }

  return results;
}

function containsExplicitDocNumber(
  txText: string,
  docNumber?: string | null
): boolean {
  const rawNum = String(docNumber || "").trim();
  if (!rawNum || rawNum.length < 3) return false;
  const cleanNum = stripDiacritics(rawNum).toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleanNum.length < 4) return false;
  // Require at least one digit so plain words don't match as numbers
  if (!/\d/.test(cleanNum)) return false;
  const hay = stripDiacritics(txText).toUpperCase().replace(/[^A-Z0-9]+/g, " ");
  const rawParts = stripDiacritics(rawNum)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
  if (rawParts.length >= 4 && ` ${hay} `.includes(` ${rawParts} `)) {
    return true;
  }
  const compactTokens = hay.split(" ").filter((t) => t.length >= 4);
  return compactTokens.includes(cleanNum);
}

export async function analyzeTenantMissingBankDocuments(
  db: any,
  tenantId: number,
  options?: { month?: string }
): Promise<MissingBankDocumentsAnalysisResult> {
  if (!db || !tenantId) {
    return {
      transactions: [],
      months: [],
      archiveDocs: [],
      receiptDocs: [],
      bnrRates: { RON: 1, EUR: 5.0, USD: 4.6 },
      summary: {
        totalCommercialCount: 0,
        missingCount: 0,
        matchedCount: 0,
        exemptCount: 0,
        missingCardCount: 0,
        coveragePercent: 100,
        missingByCurrency: {},
        missingTotalRonApprox: 0,
      },
    };
  }

  await ensureBankStatementsTable(db);
  await ensureTenantStatementsIndexed(db, tenantId);
  await ensureFiscalAndTransportTables(db);
  await ensureMissingBankDocsTables(db);

  // 1. Live BNR rates + cached date rate resolver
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
    const cached = dateRateCache.get(cacheKey);
    if (cached !== undefined) return cached;

    if (dKey && /^\d{4}-\d{2}-\d{2}$/.test(dKey)) {
      const r = await getBnrRateForDate(dKey, cur).catch(() => null);
      if (r && Number.isFinite(r.rate) && r.rate > 0) {
        dateRateCache.set(cacheKey, r.rate);
        return r.rate;
      }
    }
    const fallback = liveRates[cur] || 1;
    dateRateCache.set(cacheKey, fallback);
    return fallback;
  };

  // 2. Load tenant identity + own IBANs for accurate internal-transfer exclusion
  const [tenantRow] = await db
    .select({
      cui: tenants.cui,
      name: tenants.name,
    })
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
  const stmtIbanRows = await db
    .select({ iban: bankStatements.iban })
    .from(bankStatements)
    .where(eq(bankStatements.tenantId, tenantId));

  for (const r of stmtIbanRows) {
    const clean = normalizeIbanCompact(r.iban);
    if (clean) tenantIbans.add(clean);
  }

  try {
    const obRes = await db.execute(
      sql`SELECT iban FROM openBankingAccounts WHERE tenantId = ${tenantId}`
    );
    for (const r of unwrapSqlRows(obRes)) {
      const clean = normalizeIbanCompact(r.iban);
      if (clean) tenantIbans.add(clean);
    }
  } catch {
    // openBankingAccounts table optional
  }

  // 3. Existing reconciliations + manual resolutions
  const { byTransactionId, byInvoiceKey } = await getTenantBankReconciliationMaps(
    db,
    tenantId
  );

  const resExec = await db.execute(
    sql`SELECT * FROM bankTxDocResolutions WHERE tenantId = ${tenantId}`
  );
  const manualResByTxId = new Map<
    number,
    {
      resolutionType: MissingDocResolutionType;
      linkedDocId: number | null;
      note: string | null;
    }
  >();
  for (const row of unwrapSqlRows(resExec)) {
    const txId = Number(row.transactionId);
    const rType = String(row.resolutionType) as MissingDocResolutionType;
    if (
      txId > 0 &&
      (rType === "linked_archive" || rType === "linked_receipt" || rType === "exempt")
    ) {
      manualResByTxId.set(txId, {
        resolutionType: rType,
        linkedDocId:
          row.linkedDocId !== null && row.linkedDocId !== undefined
            ? Number(row.linkedDocId)
            : null,
        note: row.note ? String(row.note) : null,
      });
    }
  }

  // 4. Load tenant incoming / external invoices (`invoiceArchive`) and `fiscalReceipts`
  const archiveRows = await db
    .select({
      id: invoiceArchive.id,
      invoiceNumber: invoiceArchive.invoiceNumber,
      supplierName: invoiceArchive.supplierName,
      supplierCUI: invoiceArchive.supplierCUI,
      issueDate: invoiceArchive.issueDate,
      total: invoiceArchive.total,
      currency: invoiceArchive.currency,
      source: invoiceArchive.source,
      direction: invoiceArchive.direction,
      spvIndex: invoiceArchive.spvIndex,
      fileUrl: invoiceArchive.fileUrl,
    })
    .from(invoiceArchive)
    .where(eq(invoiceArchive.tenantId, tenantId));

  const archiveById = new Map<number, CandidateLinkableDoc>();
  for (const a of archiveRows) {
    if (a.direction === "out") continue;
    const supCuiNorm = normalizeFiscalCui(a.supplierCUI);
    if (tenantCuiNorm && supCuiNorm && supCuiNorm === tenantCuiNorm) continue;

    const amt = Math.abs(parseFloat(String(a.total || "0")) || 0);
    if (amt <= 0) continue;

    const cur = normalizeReconciliationCurrency(a.currency);
    const isoDate = normalizeDocIsoDate(a.issueDate) || "";
    const rate = await getRateToRon(isoDate || null, cur);
    const isSpv =
      a.source === "spv_anaf" || a.source === "efactura" || Boolean(a.spvIndex);
    const mRule = detectMerchantTokenFromText(a.supplierName);

    archiveById.set(a.id, {
      id: a.id,
      docKind: "archive",
      source: isSpv ? "spv" : "external",
      number: String(a.invoiceNumber || `#${a.id}`),
      partnerName: String(a.supplierName || "Furnizor"),
      partnerCui: a.supplierCUI ? String(a.supplierCUI) : null,
      merchantToken: mRule?.token || null,
      issueDate: isoDate,
      amount: round2(amt),
      amountRonApprox: round2(amt * rate),
      currency: cur,
      fileUrl: a.fileUrl ? String(a.fileUrl) : null,
    });
  }

  const receiptsExec = await db.execute(
    sql`SELECT * FROM fiscalReceipts WHERE tenantId = ${tenantId} ORDER BY receiptDate DESC, id DESC`
  );
  const receiptById = new Map<number, CandidateLinkableDoc>();
  for (const r of unwrapSqlRows(receiptsExec)) {
    const id = Number(r.id);
    const amt = Math.abs(parseFloat(String(r.total || "0")) || 0);
    if (!id || amt <= 0) continue;
    const cur = normalizeReconciliationCurrency(r.currency);
    const isoDate = normalizeDocIsoDate(r.receiptDate) || "";
    const rate = await getRateToRon(isoDate || null, cur);
    const supName = String(r.supplierName || "Comerciant");
    const mRule = detectMerchantTokenFromText(supName);

    receiptById.set(id, {
      id,
      docKind: "receipt",
      source: "receipt",
      number: String(r.receiptNumber || `BON-${id}`),
      partnerName: supName,
      partnerCui: r.supplierCui ? String(r.supplierCui) : null,
      merchantToken: mRule?.token || null,
      issueDate: isoDate,
      amount: round2(amt),
      amountRonApprox: round2(amt * rate),
      currency: cur,
      fileUrl: r.fileUrl ? String(r.fileUrl) : null,
    });
  }

  // Track already-consumed docs so 1 doc never matches multiple bank payments
  const usedArchiveIds = new Set<number>();
  const usedReceiptIds = new Set<number>();

  for (const invKey of Array.from(byInvoiceKey.keys())) {
    if (invKey.startsWith("archive:")) {
      const aid = Number(invKey.split(":")[1]);
      if (aid > 0) usedArchiveIds.add(aid);
    }
  }
  for (const res of Array.from(manualResByTxId.values())) {
    if (res.resolutionType === "linked_archive" && res.linkedDocId) {
      usedArchiveIds.add(res.linkedDocId);
    } else if (res.resolutionType === "linked_receipt" && res.linkedDocId) {
      usedReceiptIds.add(res.linkedDocId);
    }
  }

  // 5. Load all debit transactions joined with bankStatements for this tenant
  const txExec = await db.execute(sql`
    SELECT
      t.id AS transactionId,
      t.statementId,
      t.statementMonth,
      t.txDate,
      t.currency,
      t.bankName,
      t.accountIban,
      t.direction,
      t.operationType,
      t.amount,
      t.counterparty,
      t.counterpartyCui,
      t.counterpartyIban,
      t.reference,
      t.rawDescription,
      bs.fileUrl AS statementFileUrl,
      bs.fileName AS statementFileName,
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

  const rawDebits = unwrapSqlRows(txExec);
  const allMonthsSet = new Set<string>();
  const commercialTxs: AnalyzedBankDebitTransaction[] = [];

  for (const row of rawDebits) {
    const txId = Number(row.transactionId);
    const amount = round2(Math.abs(parseFloat(String(row.amount || "0")) || 0));
    if (!txId || amount <= 0) continue;

    // Exclude non-document banking operations unless manually linked by user
    const manualRes = manualResByTxId.get(txId);
    if (!manualRes) {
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

    const txIso = normalizeDocIsoDate(row.txDate) || String(row.txDate || "").slice(0, 10);
    const month =
      txIso && /^\d{4}-\d{2}/.test(txIso)
        ? txIso.slice(0, 7)
        : String(row.statementMonth || "").slice(0, 7);
    if (month && /^\d{4}-\d{2}$/.test(month)) {
      allMonthsSet.add(month);
    }

    const cur = normalizeReconciliationCurrency(row.currency || row.stmtCurrency);
    const rate = await getRateToRon(txIso || null, cur);
    const amountRonApprox = round2(amount * rate);
    const opRaw = String(row.operationType || "").toLowerCase();
    const operationType: "card" | "plata" = opRaw === "card" ? "card" : "plata";

    const merchantInfo = extractCleanMerchantFromBankTx({
      counterparty: row.counterparty,
      rawDescription: row.rawDescription,
      reference: row.reference,
      operationType,
    });

    const suggestedDocKind = inferSuggestedDocKind({
      operationType,
      currency: cur,
      amountRonApprox,
      counterpartyIban: row.counterpartyIban,
      counterpartyCui: row.counterpartyCui,
      rawDescription: row.rawDescription,
      matchedRule: merchantInfo.matchedRule,
    });

    let status: MissingBankDocStatus = "missing";
    let isManualResolution = false;
    let resolutionNote: string | null = null;
    let matchedDoc: MatchedBankDocumentInfo | null = null;

    // Priority A: Explicit manual resolution
    if (manualRes) {
      isManualResolution = true;
      resolutionNote = manualRes.note;
      if (manualRes.resolutionType === "exempt") {
        status = "exempt";
      } else if (
        manualRes.resolutionType === "linked_archive" &&
        manualRes.linkedDocId
      ) {
        const doc = archiveById.get(manualRes.linkedDocId);
        if (doc) {
          status = "matched";
          matchedDoc = {
            source: "manual",
            id: doc.id,
            number: doc.number,
            partnerName: doc.partnerName,
            amount: doc.amount,
            currency: doc.currency,
            docKind: "archive",
            issueDate: doc.issueDate,
            fileUrl: doc.fileUrl,
          };
        }
      } else if (
        manualRes.resolutionType === "linked_receipt" &&
        manualRes.linkedDocId
      ) {
        const doc = receiptById.get(manualRes.linkedDocId);
        if (doc) {
          status = "matched";
          matchedDoc = {
            source: "manual",
            id: doc.id,
            number: doc.number,
            partnerName: doc.partnerName,
            amount: doc.amount,
            currency: doc.currency,
            docKind: "receipt",
            issueDate: doc.issueDate,
            fileUrl: doc.fileUrl,
          };
        }
      }
    }

    // Priority B: Existing bankInvoiceReconciliation match
    if (status === "missing") {
      const recMatch = byTransactionId.get(txId);
      if (recMatch && recMatch.invoiceTable === "archive") {
        const doc = archiveById.get(recMatch.invoiceId);
        status = "matched";
        matchedDoc = doc
          ? {
              source: doc.source === "spv" ? "spv" : "external",
              id: doc.id,
              number: doc.number,
              partnerName: doc.partnerName,
              amount: doc.amount,
              currency: doc.currency,
              docKind: "archive",
              issueDate: doc.issueDate,
              fileUrl: doc.fileUrl,
            }
          : {
              source: "spv",
              id: recMatch.invoiceId,
              number: recMatch.invoiceNumber,
              partnerName: merchantInfo.merchantName,
              amount,
              currency: cur,
              docKind: "archive",
            };
        usedArchiveIds.add(recMatch.invoiceId);
      }
    }

    commercialTxs.push({
      transactionId: txId,
      statementId: Number(row.statementId),
      statementFileUrl: row.statementFileUrl ? String(row.statementFileUrl) : null,
      statementFileName: row.statementFileName ? String(row.statementFileName) : null,
      txDate: txIso,
      month,
      bankName: String(row.bankName || row.stmtBankName || "Cont Bancar"),
      iban: row.accountIban
        ? String(row.accountIban)
        : row.stmtIban
          ? String(row.stmtIban)
          : null,
      currency: cur,
      amount,
      amountRonApprox,
      operationType,
      merchantName: merchantInfo.merchantName,
      merchantToken: merchantInfo.merchantToken,
      counterpartyCui: row.counterpartyCui ? String(row.counterpartyCui) : null,
      rawDescription: String(row.rawDescription || ""),
      reference: row.reference ? String(row.reference) : null,
      suggestedDocKind,
      status,
      isManualResolution,
      resolutionNote,
      matchedDoc,
    });
  }

  // 6. Priority C: Smart multi-currency & merchant matching against unlinked archiveDocs + receiptDocs
  interface SmartCandidatePair {
    txIdx: number;
    doc: CandidateLinkableDoc;
    score: number;
  }

  const candidatePool: CandidateLinkableDoc[] = [
    ...Array.from(archiveById.values()).filter((d) => !usedArchiveIds.has(d.id)),
    ...Array.from(receiptById.values()).filter((d) => !usedReceiptIds.has(d.id)),
  ];

  const scoredPairs: SmartCandidatePair[] = [];

  for (let txIdx = 0; txIdx < commercialTxs.length; txIdx++) {
    const tx = commercialTxs[txIdx];
    if (tx.status !== "missing") continue;

    const txCuiNorm = normalizeFiscalCui(tx.counterpartyCui);
    const combinedTxText = `${tx.merchantName} ${tx.reference || ""} ${tx.rawDescription || ""}`;
    const fxHints = extractForeignAmountHintsFromDesc(tx.rawDescription);

    for (const doc of candidatePool) {
      const daysDiff = diffDaysIso(tx.txDate, doc.issueDate);
      if (daysDiff === null) continue;

      const docCuiNorm = normalizeFiscalCui(doc.partnerCui);
      const cuiMatches = Boolean(txCuiNorm && docCuiNorm && txCuiNorm === docCuiNorm);
      const tokenMatches = Boolean(
        tx.merchantToken && doc.merchantToken && tx.merchantToken === doc.merchantToken
      );
      const nameMatches = doesPartnerNameMatch(
        tx.merchantName,
        tx.rawDescription,
        doc.partnerName
      );
      const docNumMatches = containsExplicitDocNumber(combinedTxText, doc.number);

      const merchantAligned = cuiMatches || tokenMatches || nameMatches || docNumMatches;
      if (!merchantAligned) continue;

      if (tx.currency === doc.currency) {
        const maxWindowValid = docNumMatches
          ? daysDiff >= -15 && daysDiff <= 45
          : daysDiff >= -10 && daysDiff <= 20;
        if (!maxWindowValid) continue;

        const absDiff = Math.abs(tx.amount - doc.amount);
        const tol = Math.max(2.0, doc.amount * 0.015);
        if (absDiff > tol) continue;

        const closeness = 1 - Math.min(1, absDiff / Math.max(0.01, tol));
        const dateBonus = Math.max(0, 15 - Math.abs(daysDiff));
        const score =
          100 +
          (docNumMatches ? 35 : 0) +
          (cuiMatches ? 25 : 0) +
          (tokenMatches ? 20 : 0) +
          closeness * 20 +
          dateBonus;

        scoredPairs.push({ txIdx, doc, score });
      } else {
        // Cross-currency match via BNR rate (±4.5% FX card markup within -7..+15 days)
        if (daysDiff < -7 || daysDiff > 15) continue;

        const docRateAtTxDate = await getRateToRon(
          tx.txDate || doc.issueDate || null,
          doc.currency
        );
        const docRonAtTxDate = round2(doc.amount * docRateAtTxDate);
        const relDiffRon =
          Math.abs(tx.amountRonApprox - docRonAtTxDate) /
          Math.max(0.01, docRonAtTxDate);

        const explicitFxHintMatch = fxHints.some(
          (h) =>
            h.currency === doc.currency &&
            Math.abs(h.amount - doc.amount) <= Math.max(0.5, doc.amount * 0.015)
        );

        if (!explicitFxHintMatch && relDiffRon > 0.045) continue;

        const closeness = explicitFxHintMatch
          ? 1
          : 1 - Math.min(1, relDiffRon / 0.045);
        const dateBonus = Math.max(0, 12 - Math.abs(daysDiff));
        const score =
          85 +
          (explicitFxHintMatch ? 30 : 0) +
          (docNumMatches ? 25 : 0) +
          (tokenMatches ? 20 : 0) +
          closeness * 18 +
          dateBonus;

        scoredPairs.push({ txIdx, doc, score });
      }
    }
  }

  scoredPairs.sort((a, b) => b.score - a.score);

  const matchedTxIndices = new Set<number>();
  for (const pair of scoredPairs) {
    if (matchedTxIndices.has(pair.txIdx)) continue;
    const isUsed =
      pair.doc.docKind === "archive"
        ? usedArchiveIds.has(pair.doc.id)
        : usedReceiptIds.has(pair.doc.id);
    if (isUsed) continue;

    matchedTxIndices.add(pair.txIdx);
    if (pair.doc.docKind === "archive") {
      usedArchiveIds.add(pair.doc.id);
    } else {
      usedReceiptIds.add(pair.doc.id);
    }

    const tx = commercialTxs[pair.txIdx];
    tx.status = "matched";
    tx.matchedDoc = {
      source: pair.doc.source,
      id: pair.doc.id,
      number: pair.doc.number,
      partnerName: pair.doc.partnerName,
      amount: pair.doc.amount,
      currency: pair.doc.currency,
      docKind: pair.doc.docKind,
      issueDate: pair.doc.issueDate,
      fileUrl: pair.doc.fileUrl,
    };
  }

  // 7. Apply optional month filter and compute summary
  const requestedMonth =
    options?.month && options.month !== "all" && /^\d{4}-\d{2}$/.test(options.month)
      ? options.month
      : null;

  const filteredTransactions = requestedMonth
    ? commercialTxs.filter((t) => t.month === requestedMonth)
    : commercialTxs;

  let missingCount = 0;
  let matchedCount = 0;
  let exemptCount = 0;
  let missingCardCount = 0;
  let missingTotalRonApprox = 0;
  const missingByCurrency: Record<string, number> = {};

  for (const tx of filteredTransactions) {
    if (tx.status === "missing") {
      missingCount++;
      if (tx.operationType === "card") missingCardCount++;
      missingByCurrency[tx.currency] = round2(
        (missingByCurrency[tx.currency] || 0) + tx.amount
      );
      missingTotalRonApprox = round2(missingTotalRonApprox + tx.amountRonApprox);
    } else if (tx.status === "matched") {
      matchedCount++;
    } else if (tx.status === "exempt") {
      exemptCount++;
    }
  }

  const requiredDocsDenominator = matchedCount + missingCount;
  const coveragePercent =
    requiredDocsDenominator > 0
      ? round2((matchedCount / requiredDocsDenominator) * 100)
      : 100;

  const months = Array.from(allMonthsSet).sort((a, b) => b.localeCompare(a));

  const unlinkedArchiveDocs = Array.from(archiveById.values())
    .filter((d) => !usedArchiveIds.has(d.id))
    .sort((a, b) => (b.issueDate || "").localeCompare(a.issueDate || ""));

  const unlinkedReceiptDocs = Array.from(receiptById.values())
    .filter((d) => !usedReceiptIds.has(d.id))
    .sort((a, b) => (b.issueDate || "").localeCompare(a.issueDate || ""));

  return {
    transactions: filteredTransactions,
    months,
    archiveDocs: unlinkedArchiveDocs,
    receiptDocs: unlinkedReceiptDocs,
    bnrRates: liveRates,
    summary: {
      totalCommercialCount: filteredTransactions.length,
      missingCount,
      matchedCount,
      exemptCount,
      missingCardCount,
      coveragePercent,
      missingByCurrency,
      missingTotalRonApprox,
    },
  };
}
