import crypto from "crypto";
import dns from "dns";
import fs from "fs";
import net from "net";
import path from "path";
import tls from "tls";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { bankStatements, invoiceArchive, tenants } from "../drizzle/schema";
import { ensurePartnerRiskTables } from "./anafPartnerRiskService";
import {
  doesPartnerNameMatch,
  getTenantBankReconciliationMaps,
  normalizeFiscalCui,
} from "./bankInvoiceReconciliation";
import {
  detectBankFromIban,
  ensureBankStatementsTable,
} from "./bankStatementsRouter";
import {
  ensureBankStatementTransactionsTable,
  ensureTenantStatementsIndexed,
} from "./bankStatementTransactions";
import {
  addDaysIso,
  diffDaysIso,
  ensureBillingAutomationTables,
  extractSupplierIbanFromUblXml,
  generateIso20022Pain001Xml,
  getTenantPaymentProgressMap,
  normalizeIban,
  normalizeIsoDate,
  recordPartialOrFullInvoicePayment,
  todayIsoBucharest,
  unwrapSqlInsertId,
  unwrapSqlRows,
} from "./billingAutomationService";
import { getBnrRateForDate } from "./bnrService";
import { saveStoredFile } from "./fileStore";
import { ensureMissingBankDocsTables } from "./missingReceiptsDetectorService";
import { getEffectiveJwtSecret } from "./session";
import { parseSettingsJson } from "./tenant";
import { extractExternalInvoiceMetadata } from "./uploadRoute";

// ─── Types & Interfaces ───────────────────────────────────────────────────────

export type IbanSecurityStatus =
  | "verified"
  | "iban_mismatch"
  | "first_time"
  | "missing_iban";

export type BankBatchProfile =
  | "unicredit_pain001"
  | "unicredit_businessnet_csv"
  | "standard_ro_csv";

export interface ParsedEmlAttachment {
  filename: string;
  contentType: string;
  pdfBuffer: Buffer;
}

export interface ParsedEmlMessage {
  messageId: string | null;
  fromAddress: string | null;
  subject: string | null;
  receivedDate: string | null;
  attachments: ParsedEmlAttachment[];
}

export interface ImapConnectionParams {
  host: string;
  port: number;
  useTls: boolean;
  username: string;
  password: string;
  mailbox?: string;
  senderFilter?: string | null;
  subjectFilter?: string | null;
  lookbackDays?: number;
}

export interface IngestExternalInvoiceInput {
  pdfBuffer: Buffer;
  attachmentName: string;
  messageUid: string;
  fromAddress?: string | null;
  subject?: string | null;
  receivedDate?: string | null;
}

export interface MatchedPsd2TxCandidate {
  id: number;
  statementId: number;
  txDate: string;
  bankName: string;
  accountIban: string | null;
  currency: string;
  amount: number;
  operationType: string;
  counterparty: string | null;
  reference: string | null;
  operationRef: string | null;
  rawDescription: string;
}

export interface IngestExternalInvoiceResult {
  logId: number;
  invoiceArchiveId: number | null;
  duplicate: boolean;
  matchedBankTxId: number | null;
  matchedBankTxSummary: string | null;
  supplierName: string;
  invoiceNumber: string | null;
  issueDate: string;
  amount: number;
  currency: string;
  bnrRate: number;
  amountRon: number;
  fileUrl: string | null;
  status: string;
}

export interface TenantDebtorBankAccount {
  iban: string;
  bankName: string;
  currency: string;
  balance: number | null;
  source: "psd2" | "statement" | "settings";
  bic: string | null;
}

export interface SupplierPayableWithGuardRow {
  id: number;
  invoiceNumber: string;
  supplierName: string;
  supplierCui: string | null;
  supplierKey: string;
  issueDate: string;
  dueDate: string;
  daysOverdue: number;
  total: number;
  paidAmount: number;
  remainingAmount: number;
  currency: string;
  source: string;
  fileUrl: string | null;
  fileName: string | null;
  invoiceIban: string | null;
  trustedIban: string | null;
  trustedIbanSource: string | null;
  effectiveIban: string;
  effectiveBankName: string | null;
  effectiveBic: string | null;
  ibanMod97Valid: boolean;
  ibanSecurityStatus: IbanSecurityStatus;
  alreadyExportedInBatchRef: string | null;
}

export interface SupplierPaymentBatchRow {
  id: number;
  batchRef: string;
  bankProfile: BankBatchProfile;
  debtorIban: string;
  debtorBank: string | null;
  currency: string;
  paymentsCount: number;
  totalAmount: number;
  invoiceIds: number[];
  filename: string;
  createdByEmail: string | null;
  createdAt: string | null;
}

// ─── Internal Constants & Pure Helpers ────────────────────────────────────────

const _ensuredImapBatchDbs = new WeakSet<object>();

const RO_BANK_BIC_MAP: Record<string, string> = {
  BACX: "BACXROBU", // UniCredit Bank
  BTRL: "BTRLRO22", // Banca Transilvania
  INGB: "INGBROBU", // ING Bank
  RNCB: "RNCBROBU", // BCR
  RZBR: "RZBRROBU", // Raiffeisen Bank
  BRDE: "BRDEROBU", // BRD
  CECE: "CECEROBU", // CEC Bank
  BREL: "BRELROBU", // Libra Internet Bank
  LIBR: "BRELROBU", // Libra Internet Bank
  TREZ: "TREZROBU", // Trezoreria Statului
  ROIN: "ROINROBU", // Salt Bank
  REVO: "REVOROBB", // Revolut Bank
  UGBI: "UGBIROBU", // Garanti BBVA
  EGNA: "EGNAROBX", // Vista Bank
  BUCU: "BUCUROBU", // Alpha Bank
  PIRB: "PIRBROBU", // First Bank
  BFER: "EXIMROBU", // Exim Banca Romaneasca
  EXIM: "EXIMROBU",
  CARP: "CARPRO22", // Patria Bank
  MIND: "MIROBU22", // ProCredit Bank
};

const IBAN_LENGTH_BY_COUNTRY: Record<string, number> = {
  RO: 24,
  DE: 22,
  FR: 27,
  GB: 22,
  IT: 27,
  ES: 24,
  NL: 18,
  BE: 16,
  AT: 20,
  IE: 22,
  LT: 20,
  LU: 20,
  CH: 21,
  PL: 28,
  HU: 28,
  BG: 22,
  MD: 24,
  CY: 28,
  CZ: 24,
  SK: 24,
  PT: 25,
  SE: 24,
  DK: 18,
  FI: 18,
  NO: 15,
  GR: 27,
  EE: 20,
  LV: 21,
  SI: 19,
  HR: 21,
};

interface SaasVendorRule {
  token: string;
  canonicalName: string;
  cui?: string;
  emailOrSubjectPattern: RegExp;
  bankTxPattern: RegExp;
}

const SAAS_VENDOR_RULES: SaasVendorRule[] = [
  {
    token: "ULTRAMSG",
    canonicalName: "UltraMsg",
    emailOrSubjectPattern: /\bultramsg(?:\.com)?\b/i,
    bankTxPattern: /\bultramsg(?:\.com)?\b/i,
  },
  {
    token: "OPENAI",
    canonicalName: "OpenAI Ireland Ltd",
    cui: "IE3668997OH",
    emailOrSubjectPattern: /\b(?:openai(?:\.com)?|chatgpt)\b/i,
    bankTxPattern: /\b(?:openai|chatgpt)\b/i,
  },
  {
    token: "ANTHROPIC",
    canonicalName: "Anthropic PBC",
    emailOrSubjectPattern: /\b(?:anthropic(?:\.com)?|claude\.ai)\b/i,
    bankTxPattern: /\b(?:anthropic|claude(?:\.ai)?)\b/i,
  },
  {
    token: "META",
    canonicalName: "Meta Platforms Ireland Limited",
    cui: "IE9692928F",
    emailOrSubjectPattern:
      /\b(?:facebookmail\.com|meta\s+platforms|meta\.com|fb\.com|facebk|instagram)\b/i,
    bankTxPattern: /\b(?:meta\s+platforms|facebk|facebook|fb\.me|instagram)\b/i,
  },
  {
    token: "GOOGLE",
    canonicalName: "Google Ireland Limited",
    cui: "IE6388047V",
    emailOrSubjectPattern:
      /\b(?:google(?:\.com)?|google\s+ireland|google\s+cloud|google\s+workspace|gsuite|youtube)\b/i,
    bankTxPattern: /\b(?:google|gsuite|g\.co\/helppay|youtube)\b/i,
  },
  {
    token: "AWS",
    canonicalName: "Amazon Web Services EMEA SARL",
    cui: "LU26888617",
    emailOrSubjectPattern:
      /\b(?:amazonaws\.com|aws\.amazon\.com|amazon\s+web\s+services|\baws\b)\b/i,
    bankTxPattern: /\b(?:amazon\s+web\s+services|aws\.amazon|amzn\s*aws|\baws\b)\b/i,
  },
  {
    token: "AMAZON",
    canonicalName: "Amazon EU S.a r.l.",
    emailOrSubjectPattern: /\b(?:amazon\.(?:com|de|co\.uk|fr|it|es)|amzn)\b/i,
    bankTxPattern: /\b(?:amazon|amzn(?:\s*mktp)?)\b/i,
  },
  {
    token: "RAILWAY",
    canonicalName: "Railway Corp",
    emailOrSubjectPattern: /\brailway(?:\.app|\.com|\s+corp)?\b/i,
    bankTxPattern: /\brailway(?:\.app|\.com)?\b/i,
  },
  {
    token: "APPLE",
    canonicalName: "Apple Distribution International Ltd.",
    cui: "IE9700053D",
    emailOrSubjectPattern:
      /\b(?:apple\.com|apple\s+distribution|itunes\.com|icloud)\b/i,
    bankTxPattern: /\b(?:apple\.com(?:\/bill)?|apple\s+distribution|itunes\.com)\b/i,
  },
  {
    token: "CLOUDFLARE",
    canonicalName: "Cloudflare, Inc.",
    emailOrSubjectPattern: /\bcloudflare(?:\.com)?\b/i,
    bankTxPattern: /\bcloudflare\b/i,
  },
  {
    token: "VERCEL",
    canonicalName: "Vercel Inc.",
    emailOrSubjectPattern: /\bvercel(?:\.com|\s+inc)?\b/i,
    bankTxPattern: /\bvercel\b/i,
  },
  {
    token: "GITHUB",
    canonicalName: "GitHub, Inc.",
    emailOrSubjectPattern: /\bgithub(?:\.com)?\b/i,
    bankTxPattern: /\bgithub\b/i,
  },
  {
    token: "DIGITALOCEAN",
    canonicalName: "DigitalOcean, LLC",
    emailOrSubjectPattern: /\bdigitalocean(?:\.com)?\b/i,
    bankTxPattern: /\bdigital\s*ocean\b/i,
  },
  {
    token: "ADOBE",
    canonicalName: "Adobe Systems Software Ireland Ltd",
    cui: "IE6364992H",
    emailOrSubjectPattern: /\badobe(?:\.com|\s+systems)?\b/i,
    bankTxPattern: /\badobe\b/i,
  },
  {
    token: "STRIPE",
    canonicalName: "Stripe Payments Europe Limited",
    cui: "IE3206488LH",
    emailOrSubjectPattern: /\bstripe(?:\.com|\s+payments)?\b/i,
    bankTxPattern: /\bstripe\b/i,
  },
  {
    token: "MICROSOFT",
    canonicalName: "Microsoft Ireland Operations Limited",
    cui: "IE8256796U",
    emailOrSubjectPattern:
      /\b(?:microsoft(?:\.com)?|msbill\.info|azure\.com|office\s*365)\b/i,
    bankTxPattern: /\b(?:microsoft|msft|msbill\.info|azure)\b/i,
  },
  {
    token: "ZOOM",
    canonicalName: "Zoom Video Communications, Inc.",
    emailOrSubjectPattern: /\bzoom(?:\.us|\.com|\s+video)?\b/i,
    bankTxPattern: /\bzoom(?:\.us|\.com|\s*vid)?\b/i,
  },
];

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function stripDiacriticsAscii(raw: string): string {
  return String(raw || "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[șş]/gi, "s")
    .replace(/[țţ]/gi, "t")
    .replace(/[ăâ]/gi, "a")
    .replace(/[î]/gi, "i");
}

function cleanBankingAscii(raw: string, maxLen: number): string {
  return stripDiacriticsAscii(raw)
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function extractSupplierKey(
  cui?: string | null,
  name?: string | null
): string {
  const cleanCui = String(cui || "")
    .trim()
    .toUpperCase()
    .replace(/^RO/i, "")
    .replace(/[^A-Z0-9]/g, "");
  if (cleanCui) return `CUI:${cleanCui}`.slice(0, 120);
  const cleanName = stripDiacriticsAscii(String(name || ""))
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  return cleanName ? `NAME:${cleanName}`.slice(0, 120) : "";
}

export function inferRomanianOrSepaBic(iban?: string | null): string | null {
  const clean = normalizeIban(iban);
  if (!clean) return null;
  if (clean.includes("BACX") && clean.startsWith("RO")) return "BACXROBU";
  if (clean.startsWith("RO") && clean.length === 24) {
    const code = clean.slice(4, 8);
    return RO_BANK_BIC_MAP[code] || null;
  }
  if (/^LT\d{2}32500/.test(clean) || /^IE\d{2}REVO/.test(clean)) {
    return "REVOLT21";
  }
  return null;
}

/**
 * Pure ISO 13616 Mod-97 IBAN validator (strictly checks country length + Mod-97 === 1).
 */
export function validateIbanMod97(rawIban?: string | null): boolean {
  const clean = normalizeIban(rawIban);
  if (!clean || clean.length < 15 || clean.length > 34) return false;
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(clean)) return false;

  const country = clean.slice(0, 2);
  const expectedLen = IBAN_LENGTH_BY_COUNTRY[country];
  if (expectedLen && clean.length !== expectedLen) return false;
  if (country === "RO" && !/^RO\d{2}[A-Z]{4}[A-Z0-9]{16}$/.test(clean)) {
    return false;
  }

  const rearranged = clean.slice(4) + clean.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const code = rearranged.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      remainder = (remainder * 10 + (code - 48)) % 97;
    } else if (code >= 65 && code <= 90) {
      remainder = (remainder * 100 + (code - 55)) % 97;
    } else {
      return false;
    }
  }
  return remainder === 1;
}

// ─── 1. Schema Bootstrap ──────────────────────────────────────────────────────

export async function ensureImapAndBatchPayTables(db: any): Promise<void> {
  if (!db) return;
  if (typeof db === "object" && _ensuredImapBatchDbs.has(db)) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS tenantImapInvoiceConfigs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL UNIQUE,
      host VARCHAR(255) NOT NULL,
      port INT NOT NULL DEFAULT 993,
      useTls TINYINT(1) NOT NULL DEFAULT 1,
      username VARCHAR(320) NOT NULL,
      passwordEnc TEXT NOT NULL,
      mailbox VARCHAR(120) NOT NULL DEFAULT 'INBOX',
      senderFilter VARCHAR(500) NULL,
      subjectFilter VARCHAR(500) NULL,
      lookbackDays INT NOT NULL DEFAULT 30,
      isEnabled TINYINT(1) NOT NULL DEFAULT 1,
      lastSyncedAt TIMESTAMP NULL,
      lastSyncStatus VARCHAR(32) NULL,
      lastSyncMessage TEXT NULL,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS imapImportedInvoiceLogs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      messageUid VARCHAR(120) NOT NULL,
      fromAddress VARCHAR(320) NULL,
      subject VARCHAR(500) NULL,
      receivedDate VARCHAR(32) NULL,
      attachmentName VARCHAR(255) NOT NULL,
      fileHash VARCHAR(64) NOT NULL,
      invoiceArchiveId INT NULL,
      matchedBankTxId INT NULL,
      supplierName VARCHAR(255) NULL,
      invoiceNumber VARCHAR(100) NULL,
      issueDate VARCHAR(20) NULL,
      amount DECIMAL(14,2) NULL,
      currency VARCHAR(10) NULL,
      bnrRate DECIMAL(12,4) NULL,
      amountRon DECIMAL(14,2) NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'imported',
      notes TEXT NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_tenant_uid_hash (tenantId, messageUid, fileHash),
      INDEX idx_tenant_imap_logs (tenantId, createdAt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS supplierTrustedIbans (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      supplierKey VARCHAR(120) NOT NULL,
      supplierCui VARCHAR(32) NULL,
      supplierName VARCHAR(255) NOT NULL,
      trustedIban VARCHAR(64) NOT NULL,
      previousIban VARCHAR(64) NULL,
      source VARCHAR(32) NOT NULL DEFAULT 'bank_history',
      verifiedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      verifiedByEmail VARCHAR(255) NULL,
      UNIQUE KEY uniq_tenant_trusted_supp (tenantId, supplierKey)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS supplierPaymentBatches (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      batchRef VARCHAR(64) NOT NULL,
      bankProfile VARCHAR(32) NOT NULL,
      debtorIban VARCHAR(64) NOT NULL,
      debtorBank VARCHAR(120) NULL,
      currency VARCHAR(10) NOT NULL,
      paymentsCount INT NOT NULL,
      totalAmount DECIMAL(14,2) NOT NULL,
      invoiceIdsJson TEXT NOT NULL,
      filename VARCHAR(255) NOT NULL,
      createdByEmail VARCHAR(255) NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_tenant_pay_batches (tenantId, createdAt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  if (typeof db === "object") {
    _ensuredImapBatchDbs.add(db);
  }
}

// ─── 2. AES-256-GCM Credential Encryption & SSRF Guard ────────────────────────

function deriveAes256Key(): Buffer {
  return crypto.createHash("sha256").update(getEffectiveJwtSecret()).digest();
}

export function encryptImapPassword(plainText: string): string {
  const key = deriveAes256Key();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([
    cipher.update(String(plainText || ""), "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptImapPassword(cipherPayload: string): string {
  const parts = String(cipherPayload || "").split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Parola IMAP stocată are format criptografic invalid.");
  }
  const iv = Buffer.from(parts[1], "hex");
  const authTag = Buffer.from(parts[2], "hex");
  const encrypted = Buffer.from(parts[3], "hex");
  if (iv.length !== 12 || authTag.length !== 16) {
    throw new Error("Metadatele AES-256-GCM ale parolei IMAP sunt invalide.");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", deriveAes256Key(), iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => parseInt(n, 10));
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = String(rawIp || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const version = net.isIP(ip);
  if (version === 4) {
    return isPrivateOrReservedIpv4(ip);
  }
  if (version === 6) {
    if (ip === "::" || ip === "::1" || ip === "0:0:0:0:0:0:0:1" || ip === "0:0:0:0:0:0:0:0") {
      return true;
    }
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // fc00::/7 Unique Local
    if (
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb")
    ) {
      return true; // fe80::/10 Link-Local
    }
    if (ip.startsWith("ff")) return true; // Multicast
    if (ip.startsWith("2001:db8:")) return true; // Documentation

    // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:0001)
    const v4MappedDotted = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (v4MappedDotted) {
      return isPrivateOrReservedIpv4(v4MappedDotted[1]);
    }
    const v4MappedHex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (v4MappedHex) {
      const hi = parseInt(v4MappedHex[1], 16);
      const lo = parseInt(v4MappedHex[2], 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrReservedIpv4(dotted);
    }
    return false;
  }
  return true;
}

export async function assertSafeImapHost(
  rawHost: string
): Promise<{ cleanHost: string; resolvedIp: string; family: 4 | 6 }> {
  const cleanHost = String(rawHost || "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");

  if (
    !cleanHost ||
    cleanHost.length > 253 ||
    /[\s/@:\\]/.test(cleanHost) ||
    cleanHost === "localhost" ||
    cleanHost.endsWith(".localhost") ||
    cleanHost.endsWith(".local") ||
    cleanHost.endsWith(".internal") ||
    cleanHost.endsWith(".lan") ||
    cleanHost.endsWith(".home.arpa")
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Serverul IMAP introdus este local sau invalid. Sunt permise exclusiv servere de email publice (ex: imap.gmail.com, outlook.office365.com).",
    });
  }

  if (net.isIP(cleanHost)) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Adresele IP private, loopback sau link-local sunt blocate din motive de securitate (protecție SSRF).",
      });
    }
    return {
      cleanHost,
      resolvedIp: cleanHost,
      family: net.isIP(cleanHost) === 6 ? 6 : 4,
    };
  }

  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(cleanHost)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Numele de domeniu al serverului IMAP este invalid.",
    });
  }

  let records: dns.LookupAddress[];
  try {
    records = await dns.promises.lookup(cleanHost, { all: true });
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: ` Domeniul IMAP «${cleanHost}» nu a putut fi rezolvat prin DNS.`,
    });
  }

  if (!records || records.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Domeniul IMAP «${cleanHost}» nu are înregistrări DNS publice.`,
    });
  }

  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Serverul IMAP rezolvă către o rețea internă sau privată și a fost blocat (protecție SSRF).",
      });
    }
  }

  const preferred = records.find((r) => r.family === 4) || records[0];
  return {
    cleanHost,
    resolvedIp: preferred.address,
    family: preferred.family === 6 ? 6 : 4,
  };
}

// ─── 3. Pure RFC 2047 + Multipart MIME (.eml) Parser ──────────────────────────

function decodeBufferWithCharset(buf: Buffer, charsetRaw: string): string {
  const cs = String(charsetRaw || "utf-8").trim().toLowerCase();
  try {
    if (cs === "utf-8" || cs === "utf8") return buf.toString("utf8");
    const dec = new TextDecoder(cs, { fatal: false });
    return dec.decode(buf);
  } catch {
    return buf.toString("utf8");
  }
}

export function decodeQuotedPrintableToBuffer(input: string): Buffer {
  const unfolded = String(input || "").replace(/=(?:\r\n|\n|\r)/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i++) {
    const ch = unfolded.charCodeAt(i);
    if (ch === 0x3d && i + 2 < unfolded.length) {
      const hex = unfolded.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    bytes.push(ch & 0xff);
  }
  return Buffer.from(bytes);
}

export function decodeRfc2047Header(raw: string): string {
  if (!raw) return "";
  const collapsed = String(raw)
    .replace(/\r?\n[ \t]+/g, " ")
    .replace(/(\?=)[ \t]+(=\?)/g, "$1$2");

  return collapsed
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_full, charset, enc, text) => {
      try {
        if (String(enc).toUpperCase() === "B") {
          const buf = Buffer.from(String(text).replace(/\s+/g, ""), "base64");
          return decodeBufferWithCharset(buf, charset);
        }
        const qNormalized = String(text).replace(/_/g, " ");
        const buf = decodeQuotedPrintableToBuffer(qNormalized);
        return decodeBufferWithCharset(buf, charset);
      } catch {
        return text;
      }
    })
    .trim();
}

function parseMimeHeaders(headerBlock: string): Record<string, string> {
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const lines = unfolded.split(/\r?\n/);
  const headers: Record<string, string> = {};
  for (const line of lines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();
    if (headers[key]) {
      headers[key] = `${headers[key]}, ${val}`;
    } else {
      headers[key] = val;
    }
  }
  return headers;
}

function extractHeaderParam(headerVal: string | undefined, paramName: string): string | null {
  if (!headerVal) return null;
  // RFC 2231 encoded parameter e.g. filename*=UTF-8''Factura%20OpenAI.pdf
  const starRegex = new RegExp(
    `(?:^|;)\\s*${paramName}\\*\\s*=\\s*([^'\\s;]+)'[^']*'([^;\\r\\n]+)`,
    "i"
  );
  const starMatch = headerVal.match(starRegex);
  if (starMatch) {
    try {
      const pctDecoded = decodeURIComponent(starMatch[2].trim().replace(/^"|"$/g, ""));
      return decodeRfc2047Header(pctDecoded);
    } catch {
      return decodeRfc2047Header(starMatch[2].trim().replace(/^"|"$/g, ""));
    }
  }

  const quotedRegex = new RegExp(
    `(?:^|;)\\s*${paramName}\\s*=\\s*"([^"]+)"`,
    "i"
  );
  const qMatch = headerVal.match(quotedRegex);
  if (qMatch) return decodeRfc2047Header(qMatch[1]);

  const plainRegex = new RegExp(
    `(?:^|;)\\s*${paramName}\\s*=\\s*([^;\\s]+)`,
    "i"
  );
  const pMatch = headerVal.match(plainRegex);
  if (pMatch) return decodeRfc2047Header(pMatch[1]);

  return null;
}

function parseEmailDateToIso(rawDate?: string | null): string | null {
  if (!rawDate) return null;
  const cleaned = String(rawDate).replace(/\([^)]*\)/g, "").trim();
  const parsedMs = Date.parse(cleaned);
  if (Number.isFinite(parsedMs)) {
    const dt = new Date(parsedMs);
    return dt.toISOString().split("T")[0];
  }
  return null;
}

function splitHeaderAndBodyLatin1(rawLatin1: string): {
  headerText: string;
  bodyLatin1: string;
} {
  const crlfIdx = rawLatin1.indexOf("\r\n\r\n");
  const lfIdx = rawLatin1.indexOf("\n\n");
  if (crlfIdx !== -1 && (lfIdx === -1 || crlfIdx < lfIdx)) {
    return {
      headerText: rawLatin1.slice(0, crlfIdx),
      bodyLatin1: rawLatin1.slice(crlfIdx + 4),
    };
  }
  if (lfIdx !== -1) {
    return {
      headerText: rawLatin1.slice(0, lfIdx),
      bodyLatin1: rawLatin1.slice(lfIdx + 2),
    };
  }
  return { headerText: rawLatin1, bodyLatin1: "" };
}

function hasPdfMagicHeader(buf: Buffer): boolean {
  if (!buf || buf.length < 5) return false;
  const head = buf.subarray(0, Math.min(1024, buf.length)).toString("latin1");
  return head.includes("%PDF-");
}

function collectPdfPartsFromMimeEntity(
  entityLatin1: string,
  out: ParsedEmlAttachment[],
  depth = 0
): void {
  if (depth > 8 || out.length >= 25) return;
  const { headerText, bodyLatin1 } = splitHeaderAndBodyLatin1(entityLatin1);
  const headers = parseMimeHeaders(headerText);
  const contentTypeRaw = headers["content-type"] || "text/plain";
  const contentDispositionRaw = headers["content-disposition"] || "";
  const transferEncoding = (headers["content-transfer-encoding"] || "7bit")
    .trim()
    .toLowerCase();
  const mimeType = contentTypeRaw.split(";")[0].trim().toLowerCase();

  if (mimeType.startsWith("multipart/")) {
    const boundary = extractHeaderParam(contentTypeRaw, "boundary");
    if (!boundary) return;
    const delim = `--${boundary}`;
    const chunks = bodyLatin1.split(delim);
    // chunks[0] is preamble; subsequent chunks start with \r\n or \n, or -- for closing boundary
    for (let i = 1; i < chunks.length; i++) {
      let part = chunks[i];
      if (part.startsWith("--")) break;
      if (part.startsWith("\r\n")) part = part.slice(2);
      else if (part.startsWith("\n")) part = part.slice(1);
      if (part.endsWith("\r\n")) part = part.slice(0, -2);
      else if (part.endsWith("\n")) part = part.slice(0, -1);
      if (part.trim().length > 0) {
        collectPdfPartsFromMimeEntity(part, out, depth + 1);
      }
    }
    return;
  }

  if (mimeType === "message/rfc822") {
    collectPdfPartsFromMimeEntity(bodyLatin1, out, depth + 1);
    return;
  }

  const rawFilename =
    extractHeaderParam(contentDispositionRaw, "filename") ||
    extractHeaderParam(contentTypeRaw, "name") ||
    "";
  const cleanName = rawFilename
    .replace(/[\r\n\0\\/]+/g, "_")
    .trim();

  const isCandidatePdf =
    mimeType === "application/pdf" ||
    mimeType === "application/x-pdf" ||
    /\.pdf$/i.test(cleanName) ||
    (mimeType === "application/octet-stream" && bodyLatin1.length > 32);

  if (!isCandidatePdf) return;

  let decoded: Buffer;
  if (transferEncoding === "base64") {
    const cleanB64 = bodyLatin1.replace(/[^A-Za-z0-9+/=]/g, "");
    decoded = Buffer.from(cleanB64, "base64");
  } else if (transferEncoding === "quoted-printable") {
    decoded = decodeQuotedPrintableToBuffer(bodyLatin1);
  } else {
    decoded = Buffer.from(bodyLatin1, "latin1");
  }

  if (
    decoded.length > 0 &&
    decoded.length <= 25 * 1024 * 1024 &&
    hasPdfMagicHeader(decoded)
  ) {
    const pdfStartIdx = decoded.indexOf("%PDF-");
    const finalPdf = pdfStartIdx > 0 ? decoded.subarray(pdfStartIdx) : decoded;
    const finalName = cleanName
      ? /\.pdf$/i.test(cleanName)
        ? cleanName
        : `${cleanName}.pdf`
      : `Factura_Email_${out.length + 1}.pdf`;

    out.push({
      filename: finalName.slice(0, 240),
      contentType: "application/pdf",
      pdfBuffer: finalPdf,
    });
  }
}

/**
 * Pure testable RFC822 / MIME `.eml` parser extracting sender, subject, date, and all real PDF attachments.
 */
export function parseRawEmlBuffer(emlBuffer: Buffer): ParsedEmlMessage {
  if (!Buffer.isBuffer(emlBuffer) || emlBuffer.length === 0) {
    return {
      messageId: null,
      fromAddress: null,
      subject: null,
      receivedDate: null,
      attachments: [],
    };
  }

  const rawLatin1 = emlBuffer.toString("latin1");
  const { headerText } = splitHeaderAndBodyLatin1(rawLatin1);
  const headers = parseMimeHeaders(headerText);

  const fromDecoded = headers["from"]
    ? decodeRfc2047Header(
        decodeBufferWithCharset(Buffer.from(headers["from"], "latin1"), "utf-8")
      )
    : null;
  const subjectDecoded = headers["subject"]
    ? decodeRfc2047Header(
        decodeBufferWithCharset(
          Buffer.from(headers["subject"], "latin1"),
          "utf-8"
        )
      )
    : null;
  const msgId = headers["message-id"]
    ? headers["message-id"].trim().slice(0, 120)
    : null;
  const receivedDate = parseEmailDateToIso(headers["date"]);

  const attachments: ParsedEmlAttachment[] = [];
  collectPdfPartsFromMimeEntity(rawLatin1, attachments, 0);

  return {
    messageId: msgId,
    fromAddress: fromDecoded ? fromDecoded.slice(0, 320) : null,
    subject: subjectDecoded ? subjectDecoded.slice(0, 500) : null,
    receivedDate,
    attachments,
  };
}

// ─── 4. Native TLS IMAP4rev1 Client ───────────────────────────────────────────

function quoteImapString(val: string): string {
  const sanitized = String(val || "").replace(/[\r\n\0]/g, "");
  return `"${sanitized.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatImapSinceDate(daysBack: number): string {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const clampedDays = Math.min(365, Math.max(1, Math.floor(Number(daysBack) || 30)));
  const dt = new Date(Date.now() - clampedDays * 86_400_000);
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  const mon = months[dt.getUTCMonth()];
  const yyyy = dt.getUTCFullYear();
  return `${dd}-${mon}-${yyyy}`;
}

interface ImapCommandResponse {
  status: "OK" | "NO" | "BAD";
  statusLine: string;
  rawBuffer: Buffer;
}

class NativeImapSession {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = Buffer.alloc(0);
  private tagCounter = 0;
  private closed = false;
  private waiter: (() => void) | null = null;
  private socketError: Error | null = null;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w();
      }
    });
    this.socket.on("error", (err) => {
      this.socketError = err;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w();
      }
    });
    this.socket.on("close", () => {
      this.closed = true;
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = null;
        w();
      }
    });
  }

  private waitForMoreData(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.socketError) return reject(this.socketError);
      if (this.closed) {
        return reject(new Error("Conexiunea IMAP s-a închis neașteptat."));
      }
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(
          new Error("Timeout (15s) la așteptarea răspunsului de la serverul IMAP.")
        );
      }, timeoutMs);
      this.waiter = () => {
        clearTimeout(timer);
        if (this.socketError) reject(this.socketError);
        else resolve();
      };
    });
  }

  async readGreeting(timeoutMs = 15_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx !== -1) {
        const line = this.buffer.subarray(0, nlIdx + 1).toString("latin1").trim();
        this.buffer = this.buffer.subarray(nlIdx + 1);
        if (!line.startsWith("* OK") && !line.startsWith("* PREAUTH")) {
          throw new Error(`Serverul IMAP a refuzat conexiunea: ${line.slice(0, 140)}`);
        }
        return line;
      }
      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error("Timeout la conectarea cu serverul IMAP.");
      }
      await this.waitForMoreData(rem);
    }
  }

  /**
   * Sends an IMAP command and parses lines + exact byte-counted IMAP literals `{N}\r\n`
   * until the tagged completion line `<TAG> OK|NO|BAD ...` is completely received.
   */
  async sendCommand(command: string, timeoutMs = 15_000): Promise<ImapCommandResponse> {
    this.tagCounter += 1;
    const tag = `A${String(this.tagCounter).padStart(4, "0")}`;
    const wire = `${tag} ${command}\r\n`;
    this.socket.write(wire, "utf8");

    const deadline = Date.now() + timeoutMs;
    let scanOffset = 0;

    while (true) {
      while (scanOffset < this.buffer.length) {
        const nlIdx = this.buffer.indexOf(0x0a, scanOffset);
        if (nlIdx === -1) break;

        const lineSlice = this.buffer
          .subarray(scanOffset, nlIdx + 1)
          .toString("latin1");
        const trimmedLine = lineSlice.replace(/\r?\n$/, "");
        let nextOffset = nlIdx + 1;

        // Check if this line ends with an IMAP literal count `{12345}`
        const litMatch = trimmedLine.match(/\{(\d+)\}$/);
        if (litMatch) {
          const litBytes = parseInt(litMatch[1], 10);
          if (litBytes > 30 * 1024 * 1024) {
            throw new Error("Atașamentul IMAP depășește limita maximă de 30 MB.");
          }
          if (this.buffer.length < nextOffset + litBytes) {
            // Wait until all literal bytes arrive in buffer before advancing scanOffset
            break;
          }
          nextOffset += litBytes;
          scanOffset = nextOffset;
          continue;
        }

        // Check if this is our tagged completion response
        if (
          trimmedLine.startsWith(`${tag} OK`) ||
          trimmedLine.startsWith(`${tag} NO`) ||
          trimmedLine.startsWith(`${tag} BAD`)
        ) {
          const rawResp = this.buffer.subarray(0, nextOffset);
          this.buffer = this.buffer.subarray(nextOffset);
          const statusToken = trimmedLine
            .slice(tag.length + 1)
            .split(" ")[0]
            .toUpperCase() as "OK" | "NO" | "BAD";
          return {
            status: statusToken,
            statusLine: trimmedLine,
            rawBuffer: rawResp,
          };
        }

        scanOffset = nextOffset;
      }

      const rem = deadline - Date.now();
      if (rem <= 0) {
        throw new Error("Timeout (15s) în timpul comenzii IMAP.");
      }
      await this.waitForMoreData(rem);
    }
  }

  destroy(): void {
    try {
      this.socket.destroy();
    } catch {}
  }
}

async function openImapSocket(
  params: ImapConnectionParams
): Promise<NativeImapSession> {
  const { cleanHost, resolvedIp } = await assertSafeImapHost(params.host);
  const port = Number(params.port) || 993;

  const socket = await new Promise<net.Socket | tls.TLSSocket>(
    (resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(`Timeout (15s) la conectarea TCP/TLS cu ${cleanHost}:${port}.`)
        );
      }, 15_000);

      const onErr = (err: Error) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Nu s-a putut stabili conexiunea IMAP cu ${cleanHost}:${port} (${err.message}).`
          )
        );
      };

      if (params.useTls !== false) {
        const tlsSock = tls.connect(
          {
            host: resolvedIp,
            port,
            servername: net.isIP(cleanHost) ? undefined : cleanHost,
            rejectUnauthorized: true,
            minVersion: "TLSv1.2",
          },
          () => {
            clearTimeout(timer);
            tlsSock.removeListener("error", onErr);
            tlsSock.setTimeout(15_000, () => tlsSock.destroy());
            resolve(tlsSock);
          }
        );
        tlsSock.once("error", onErr);
      } else {
        const netSock = net.connect({ host: resolvedIp, port }, () => {
          clearTimeout(timer);
          netSock.removeListener("error", onErr);
          netSock.setTimeout(15_000, () => netSock.destroy());
          resolve(netSock);
        });
        netSock.once("error", onErr);
      }
    }
  );

  return new NativeImapSession(socket);
}

function extractFirstImapLiteral(rawBuf: Buffer): Buffer | null {
  const latin1 = rawBuf.toString("latin1");
  const match = /\{(\d+)\}\r?\n/.exec(latin1);
  if (!match) return null;
  const byteCount = parseInt(match[1], 10);
  const start = match.index + match[0].length;
  if (byteCount <= 0 || start + byteCount > rawBuf.length) return null;
  return rawBuf.subarray(start, start + byteCount);
}

export async function testImapConnection(params: ImapConnectionParams): Promise<{
  ok: boolean;
  host: string;
  mailbox: string;
  messagesTotal: number;
  message: string;
}> {
  const mailbox = String(params.mailbox || "INBOX").trim() || "INBOX";
  const session = await openImapSocket(params);
  try {
    await session.readGreeting(15_000);

    const loginRes = await session.sendCommand(
      `LOGIN ${quoteImapString(params.username)} ${quoteImapString(params.password)}`
    );
    if (loginRes.status !== "OK") {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message:
          "Autentificare IMAP eșuată. Verifică adresa de email și parola de aplicație (App Password).",
      });
    }

    const examineRes = await session.sendCommand(
      `EXAMINE ${quoteImapString(mailbox)}`
    );
    if (examineRes.status !== "OK") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Folderul IMAP «${mailbox}» nu a putut fi deschis.`,
      });
    }

    const examineText = examineRes.rawBuffer.toString("latin1");
    const existsMatch = examineText.match(/\*\s+(\d+)\s+EXISTS/i);
    const messagesTotal = existsMatch ? parseInt(existsMatch[1], 10) : 0;

    await session.sendCommand("LOGOUT", 4_000).catch(() => {});
    return {
      ok: true,
      host: params.host.trim(),
      mailbox,
      messagesTotal,
      message: `Conexiune TLS reușită la ${params.host.trim()} (${mailbox}: ${messagesTotal} mesaje).`,
    };
  } finally {
    session.destroy();
  }
}

function matchesOptionalCsvKeywords(
  haystack: string | null | undefined,
  filterCsv?: string | null
): boolean {
  const cleanFilter = String(filterCsv || "").trim();
  if (!cleanFilter) return true;
  const tokens = cleanFilter
    .split(/[,;]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return true;
  const hay = String(haystack || "").toLowerCase();
  return tokens.some((tok) => hay.includes(tok));
}

export interface ImapFetchedInvoicePdf {
  messageUid: string;
  fromAddress: string | null;
  subject: string | null;
  receivedDate: string | null;
  attachmentName: string;
  pdfBuffer: Buffer;
}

/**
 * Connects over TLS IMAP4rev1 (read-only EXAMINE + BODY.PEEK[]), scans max 25 recent messages,
 * and extracts real PDF attachments.
 */
export async function fetchPdfAttachmentsFromImap(
  params: ImapConnectionParams
): Promise<{
  scannedMessagesCount: number;
  attachments: ImapFetchedInvoicePdf[];
}> {
  const mailbox = String(params.mailbox || "INBOX").trim() || "INBOX";
  const sinceStr = formatImapSinceDate(params.lookbackDays ?? 30);
  const session = await openImapSocket(params);

  try {
    await session.readGreeting(15_000);

    const loginRes = await session.sendCommand(
      `LOGIN ${quoteImapString(params.username)} ${quoteImapString(params.password)}`
    );
    if (loginRes.status !== "OK") {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message:
          "Autentificare IMAP eșuată. Verifică utilizatorul și parola de aplicație.",
      });
    }

    const examineRes = await session.sendCommand(
      `EXAMINE ${quoteImapString(mailbox)}`
    );
    if (examineRes.status !== "OK") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Folderul IMAP «${mailbox}» nu există pe server.`,
      });
    }

    const searchRes = await session.sendCommand(`UID SEARCH SINCE ${sinceStr}`);
    if (searchRes.status !== "OK") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Căutarea mesajelor IMAP a eșuat.",
      });
    }

    const searchLines = searchRes.rawBuffer.toString("latin1").split(/\r?\n/);
    const uids: number[] = [];
    for (const line of searchLines) {
      if (line.toUpperCase().startsWith("* SEARCH")) {
        const nums = line
          .slice(8)
          .trim()
          .split(/\s+/)
          .map((s) => parseInt(s, 10))
          .filter((n) => Number.isInteger(n) && n > 0);
        uids.push(...nums);
      }
    }

    // Newest messages first, scan headers on up to 40 and download body on max 25
    const candidateUids = uids.sort((a, b) => b - a).slice(0, 40);
    const attachments: ImapFetchedInvoicePdf[] = [];
    let fetchedBodies = 0;

    for (const uid of candidateUids) {
      if (fetchedBodies >= 25) break;

      const hdrRes = await session.sendCommand(
        `UID FETCH ${uid} (UID RFC822.SIZE BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])`
      );
      if (hdrRes.status !== "OK") continue;

      const hdrTextLatin1 = hdrRes.rawBuffer.toString("latin1");
      const sizeMatch = hdrTextLatin1.match(/RFC822\.SIZE\s+(\d+)/i);
      if (sizeMatch && parseInt(sizeMatch[1], 10) > 22 * 1024 * 1024) {
        continue;
      }

      const hdrLit = extractFirstImapLiteral(hdrRes.rawBuffer);
      if (hdrLit) {
        const hdrMap = parseMimeHeaders(hdrLit.toString("latin1"));
        const fromVal = hdrMap["from"] ? decodeRfc2047Header(hdrMap["from"]) : "";
        const subjVal = hdrMap["subject"]
          ? decodeRfc2047Header(hdrMap["subject"])
          : "";
        if (!matchesOptionalCsvKeywords(fromVal, params.senderFilter)) continue;
        if (!matchesOptionalCsvKeywords(subjVal, params.subjectFilter)) continue;
      }

      fetchedBodies += 1;
      const bodyRes = await session.sendCommand(
        `UID FETCH ${uid} (UID BODY.PEEK[])`,
        15_000
      );
      if (bodyRes.status !== "OK") continue;

      const rawEml = extractFirstImapLiteral(bodyRes.rawBuffer);
      if (!rawEml || rawEml.length === 0) continue;

      const parsed = parseRawEmlBuffer(rawEml);
      if (!matchesOptionalCsvKeywords(parsed.fromAddress, params.senderFilter)) {
        continue;
      }
      if (!matchesOptionalCsvKeywords(parsed.subject, params.subjectFilter)) {
        continue;
      }

      for (const att of parsed.attachments) {
        attachments.push({
          messageUid: `${mailbox}:${uid}`,
          fromAddress: parsed.fromAddress,
          subject: parsed.subject,
          receivedDate: parsed.receivedDate,
          attachmentName: att.filename,
          pdfBuffer: att.pdfBuffer,
        });
      }
    }

    await session.sendCommand("LOGOUT", 4_000).catch(() => {});
    return {
      scannedMessagesCount: fetchedBodies,
      attachments,
    };
  } finally {
    session.destroy();
  }
}

// ─── 5. Smart SaaS Enrichment & PSD2 Card Auto-Coupling ───────────────────────

function detectSaasVendor(
  ...sources: Array<string | null | undefined>
): SaasVendorRule | null {
  const combined = sources
    .map((s) => String(s || "").trim())
    .filter(Boolean)
    .join(" \n ");
  if (!combined) return null;
  for (const rule of SAAS_VENDOR_RULES) {
    if (rule.emailOrSubjectPattern.test(combined)) {
      return rule;
    }
  }
  return null;
}

function parseFlexibleNumber(raw: string): number | null {
  const s = String(raw || "").trim().replace(/\s+/g, "");
  if (!s) return null;
  let normalized = s;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma > -1 && lastDot > -1) {
    if (lastComma > lastDot) {
      normalized = s.replace(/\./g, "").replace(",", ".");
    } else {
      normalized = s.replace(/,/g, "");
    }
  } else if (lastComma > -1) {
    normalized = s.replace(",", ".");
  }
  const val = parseFloat(normalized);
  return Number.isFinite(val) && val > 0 ? round2(val) : null;
}

/**
 * Extracts explicit foreign currency amounts embedded inside PSD2 card descriptions,
 * e.g. `Card:5586... ULTRAMSG.COM ... 39,00 USD` or `OPENAI *CHATGPT 20.00 USD` or `EUR 19,99`.
 */
export function extractForeignAmountsFromDescription(
  rawDescription?: string | null
): Array<{ amount: number; currency: string }> {
  const text = String(rawDescription || "");
  if (!text) return [];

  const found: Array<{ amount: number; currency: string }> = [];
  const trailingRe =
    /(?:^|[^\d.,])(\d{1,6}(?:[.,]\d{3})*(?:[.,]\d{2})|\d{1,6})\s*(USD|EUR|GBP|CHF|PLN|RON)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = trailingRe.exec(text)) !== null) {
    const amt = parseFlexibleNumber(m[1]);
    if (amt && amt > 0) {
      found.push({ amount: amt, currency: m[2].toUpperCase() });
    }
  }

  const leadingRe =
    /\b(USD|EUR|GBP|CHF|US\$)\s*(\d{1,6}(?:[.,]\d{3})*(?:[.,]\d{2})|\d{1,6})(?=$|[^\d.,])/gi;
  while ((m = leadingRe.exec(text)) !== null) {
    const amt = parseFlexibleNumber(m[2]);
    const ccy = m[1].toUpperCase() === "US$" ? "USD" : m[1].toUpperCase();
    if (amt && amt > 0) {
      found.push({ amount: amt, currency: ccy });
    }
  }

  return found;
}

function extractAmountFromEmailSubject(
  subject?: string | null
): { amount: number; currency: string } | null {
  if (!subject) return null;
  const list = extractForeignAmountsFromDescription(subject);
  if (list.length > 0) return list[0];

  const symMatch = String(subject).match(
    /([€$£])\s*(\d{1,6}(?:[.,]\d{2})?)/
  );
  if (symMatch) {
    const amt = parseFlexibleNumber(symMatch[2]);
    if (amt) {
      const ccy =
        symMatch[1] === "$" ? "USD" : symMatch[1] === "£" ? "GBP" : "EUR";
      return { amount: amt, currency: ccy };
    }
  }
  return null;
}

function extractDistinctiveVendorTokens(supplierName: string): string[] {
  const stopWords = new Set([
    "SRL",
    "SA",
    "LTD",
    "LIMITED",
    "INC",
    "LLC",
    "CORP",
    "CORPORATION",
    "GMBH",
    "SARL",
    "PBC",
    "IRELAND",
    "EUROPE",
    "EMEA",
    "PLATFORMS",
    "PAYMENTS",
    "OPERATIONS",
    "DISTRIBUTION",
    "INTERNATIONAL",
    "SYSTEMS",
    "SOFTWARE",
    "SERVICES",
    "SOLUTIONS",
    "TECHNOLOGIES",
    "ONLINE",
    "CLOUD",
  ]);
  return stripDiacriticsAscii(supplierName)
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((tok) => tok.length >= 3 && !stopWords.has(tok));
}

export function findBestMatchingCardOrBankTxForExternalInvoice(params: {
  candidates: MatchedPsd2TxCandidate[];
  issueDate: string;
  amount: number;
  currency: string;
  amountRon: number;
  supplierName: string;
  vendorRule?: SaasVendorRule | null;
}): { tx: MatchedPsd2TxCandidate; matchReason: string } | null {
  const {
    candidates,
    issueDate,
    amount,
    currency,
    amountRon,
    supplierName,
    vendorRule,
  } = params;
  if (!candidates.length || amount <= 0) return null;

  const invCurrency = String(currency || "EUR").trim().toUpperCase();
  const vendorTokens = extractDistinctiveVendorTokens(supplierName);

  let best: {
    tx: MatchedPsd2TxCandidate;
    score: number;
    matchReason: string;
  } | null = null;

  for (const tx of candidates) {
    const txIso = normalizeIsoDate(tx.txDate, "");
    if (!txIso) continue;
    const dayDiff = Math.abs(diffDaysIso(issueDate, txIso));
    if (dayDiff > 6) continue;

    const txAmount = Math.abs(Number(tx.amount) || 0);
    if (txAmount <= 0) continue;

    const txCurrency = String(tx.currency || "RON").trim().toUpperCase();
    const txHaystack = stripDiacriticsAscii(
      `${tx.counterparty || ""} ${tx.rawDescription || ""} ${tx.reference || ""}`
    );
    const txHayUpper = txHaystack.toUpperCase();

    const vendorMatched = Boolean(
      (vendorRule && vendorRule.bankTxPattern.test(txHaystack)) ||
        doesPartnerNameMatch(tx.counterparty, tx.rawDescription, supplierName) ||
        vendorTokens.some((tok) => txHayUpper.includes(tok))
    );

    // 1) Exact foreign amount embedded in PSD2 card rawDescription (e.g. "39,00 USD" on RON card)
    const embeddedAmounts = extractForeignAmountsFromDescription(
      tx.rawDescription
    );
    const exactEmbedded = embeddedAmounts.find(
      (e) => e.currency === invCurrency && Math.abs(e.amount - amount) <= 0.05
    );
    if (exactEmbedded && vendorMatched) {
      const score = 100 - dayDiff;
      if (!best || score > best.score) {
        best = {
          tx,
          score,
          matchReason: `Sumă valutară exactă (${amount.toFixed(2)} ${invCurrency}) în descrierea cardului PSD2`,
        };
      }
      continue;
    }

    // 2) Same-currency exact debit match + vendor match
    if (txCurrency === invCurrency && Math.abs(txAmount - amount) <= 0.05 && vendorMatched) {
      const score = 95 - dayDiff;
      if (!best || score > best.score) {
        best = {
          tx,
          score,
          matchReason: `Plată exactă ${amount.toFixed(2)} ${invCurrency} (${tx.bankName})`,
        };
      }
      continue;
    }

    // 3) RON BNR equivalent within ±3.5% FX tolerance + vendor token match
    if (
      txCurrency === "RON" &&
      invCurrency !== "RON" &&
      amountRon > 0 &&
      vendorMatched
    ) {
      const relDiff = Math.abs(txAmount - amountRon) / amountRon;
      if (relDiff <= 0.035) {
        const score = 85 - relDiff * 200 - dayDiff;
        if (!best || score > best.score) {
          best = {
            tx,
            score,
            matchReason: `Echivalent RON BNR ±${(relDiff * 100).toFixed(1)}% (${txAmount.toFixed(2)} RON)`,
          };
        }
      }
    }
  }

  return best ? { tx: best.tx, matchReason: best.matchReason } : null;
}

/**
 * Ingests a real external PDF invoice attachment, deduplicates by SHA-256 & invoice metadata,
 * computes official BNR rate, saves to `stored_files` + `invoiceArchive`, and auto-couples with
 * unmatched PSD2 card / bank debit transactions!
 */
export async function ingestExternalInvoiceAttachment(
  db: any,
  tenantId: number,
  input: IngestExternalInvoiceInput
): Promise<IngestExternalInvoiceResult> {
  await ensureImapAndBatchPayTables(db);
  await ensureBillingAutomationTables(db);
  await ensureBankStatementsTable(db);
  await ensureBankStatementTransactionsTable(db);
  await ensureMissingBankDocsTables(db);

  if (!Buffer.isBuffer(input.pdfBuffer) || input.pdfBuffer.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Fișierul PDF al facturii este gol sau invalid.",
    });
  }

  const fileHash = crypto
    .createHash("sha256")
    .update(input.pdfBuffer)
    .digest("hex");

  // 1) Check SHA-256 deduplication in imapImportedInvoiceLogs
  const existingLogRes = await db.execute(sql`
    SELECT *
    FROM imapImportedInvoiceLogs
    WHERE tenantId = ${tenantId} AND fileHash = ${fileHash}
    ORDER BY id DESC
    LIMIT 1
  `);
  const existingLog = unwrapSqlRows<any>(existingLogRes)[0];
  if (existingLog) {
    let existingFileUrl: string | null = null;
    if (existingLog.invoiceArchiveId) {
      const [archRow] = await db
        .select({ fileUrl: invoiceArchive.fileUrl })
        .from(invoiceArchive)
        .where(
          and(
            eq(invoiceArchive.id, Number(existingLog.invoiceArchiveId)),
            eq(invoiceArchive.tenantId, tenantId)
          )
        )
        .limit(1);
      existingFileUrl = archRow?.fileUrl || null;
    }
    return {
      logId: Number(existingLog.id),
      invoiceArchiveId: existingLog.invoiceArchiveId
        ? Number(existingLog.invoiceArchiveId)
        : null,
      duplicate: true,
      matchedBankTxId: existingLog.matchedBankTxId
        ? Number(existingLog.matchedBankTxId)
        : null,
      matchedBankTxSummary: existingLog.notes || null,
      supplierName: String(existingLog.supplierName || "Furnizor extern"),
      invoiceNumber: existingLog.invoiceNumber || null,
      issueDate: String(existingLog.issueDate || todayIsoBucharest()),
      amount: parseFloat(String(existingLog.amount || "0")) || 0,
      currency: String(existingLog.currency || "EUR"),
      bnrRate: parseFloat(String(existingLog.bnrRate || "1")) || 1,
      amountRon: parseFloat(String(existingLog.amountRon || "0")) || 0,
      fileUrl: existingFileUrl,
      status: String(existingLog.status || "duplicate"),
    };
  }

  // 2) Extract PDF metadata + SaaS vendor enrichment
  const [tenantRow] = await db
    .select({ cui: tenants.cui, name: tenants.name })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const extracted = await extractExternalInvoiceMetadata(
    input.pdfBuffer,
    input.attachmentName,
    tenantRow?.cui,
    tenantRow?.name
  );

  const vendorRule = detectSaasVendor(
    input.fromAddress,
    input.subject,
    input.attachmentName,
    extracted.supplierName
  );

  const supplierName = (
    extracted.supplierName ||
    vendorRule?.canonicalName ||
    (input.fromAddress
      ? input.fromAddress.replace(/<[^>]+>/g, "").replace(/["']/g, "").trim()
      : "") ||
    "Furnizor Extern"
  ).slice(0, 255);

  const supplierCui = (
    extracted.supplierCUI ||
    vendorRule?.cui ||
    null
  )?.slice(0, 20) || null;

  const subjectAmountFallback = extractAmountFromEmailSubject(input.subject);
  const parsedExtractedTotal = Math.abs(
    parseFloat(String(extracted.total || "0")) || 0
  );
  const amount =
    parsedExtractedTotal > 0
      ? round2(parsedExtractedTotal)
      : subjectAmountFallback?.amount || 0;
  const totalVat = round2(
    Math.abs(parseFloat(String(extracted.totalVAT || "0")) || 0)
  );

  const currency = (
    (parsedExtractedTotal > 0
      ? extracted.currency
      : subjectAmountFallback?.currency || extracted.currency) || "EUR"
  )
    .trim()
    .toUpperCase()
    .slice(0, 3);

  let invoiceNumber = extracted.invoiceNumber;
  if (!invoiceNumber && input.subject) {
    const subjInvMatch = input.subject.match(
      /(?:invoice|factura|receipt|bill|nr\.?|#)\s*[:#-]?\s*([A-Z0-9][A-Z0-9._/-]{2,36})/i
    );
    if (subjInvMatch) {
      invoiceNumber = subjInvMatch[1].trim().slice(0, 100);
    }
  }

  const issueDate = normalizeIsoDate(
    extracted.issueDate || input.receivedDate,
    todayIsoBucharest()
  );
  const dueDate = extracted.dueDate
    ? normalizeIsoDate(extracted.dueDate, issueDate)
    : issueDate;

  // 3) Fetch official BNR exchange rate (note: getBnrRateForDate(dateStr, currency))
  let bnrRate = 1;
  let amountRon = amount;
  if (currency !== "RON" && amount > 0) {
    const bnr = await getBnrRateForDate(issueDate, currency);
    bnrRate = Number(bnr.rate) > 0 ? Number(bnr.rate) : 1;
    amountRon = round2(amount * bnrRate);
  }

  // 4) Check existing invoiceArchive row by invoiceNumber + supplierName + total
  let invoiceArchiveId: number | null = null;
  let fileUrl: string | null = null;
  let wasExistingArchive = false;

  if (invoiceNumber && amount > 0) {
    const candidates = await db
      .select({
        id: invoiceArchive.id,
        supplierName: invoiceArchive.supplierName,
        total: invoiceArchive.total,
        fileUrl: invoiceArchive.fileUrl,
      })
      .from(invoiceArchive)
      .where(
        and(
          eq(invoiceArchive.tenantId, tenantId),
          eq(invoiceArchive.direction, "in"),
          eq(invoiceArchive.invoiceNumber, invoiceNumber)
        )
      );

    const dupArch = candidates.find((c: any) => {
      const cAmt = Math.abs(parseFloat(String(c.total || "0")) || 0);
      if (Math.abs(cAmt - amount) > 0.02) return false;
      return (
        String(c.supplierName || "").trim().toLowerCase() ===
          supplierName.trim().toLowerCase() ||
        doesPartnerNameMatch(c.supplierName, null, supplierName)
      );
    });

    if (dupArch) {
      invoiceArchiveId = Number(dupArch.id);
      fileUrl = dupArch.fileUrl || null;
      wasExistingArchive = true;
    }
  }

  // 5) Save real PDF file & insert into invoiceArchive if not already present
  if (!invoiceArchiveId) {
    const safeOriginal =
      String(input.attachmentName || "factura.pdf")
        .replace(/[^a-zA-Z0-9._-]/g, "_")
        .slice(0, 140) || "factura.pdf";
    const finalSafeName = /\.pdf$/i.test(safeOriginal)
      ? safeOriginal
      : `${safeOriginal}.pdf`;
    const fileKey = `t${tenantId}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}-${finalSafeName}`;
    fileUrl = `/uploads/invoices/${fileKey}`;

    const uploadDirs = [
      path.join(process.cwd(), "dist", "public", "uploads", "invoices"),
      path.join(process.cwd(), "client", "public", "uploads", "invoices"),
    ];
    for (const dir of uploadDirs) {
      await fs.promises.mkdir(dir, { recursive: true }).catch(() => {});
      await fs.promises
        .writeFile(path.join(dir, fileKey), input.pdfBuffer)
        .catch(() => {});
    }

    await saveStoredFile({
      tenantId,
      fileUrl,
      fileName: input.attachmentName.slice(0, 255),
      mimeType: "application/pdf",
      buffer: input.pdfBuffer,
    });

    const noteParts = [
      `Preluată automat din email (${input.fromAddress || "Inbox Extern"})`,
      currency !== "RON" && amount > 0
        ? `Curs BNR ${issueDate}: 1 ${currency} = ${bnrRate.toFixed(4)} RON (${amountRon.toFixed(2)} RON)`
        : null,
    ].filter(Boolean);

    const insertArchRes = await db
      .insert(invoiceArchive)
      .values({
        tenantId,
        fileKey,
        fileUrl,
        fileName: input.attachmentName.slice(0, 255),
        fileType: "pdf",
        fileSize: input.pdfBuffer.length,
        invoiceNumber: invoiceNumber || null,
        supplierName,
        supplierCUI: supplierCui,
        issueDate,
        dueDate,
        total: amount.toFixed(2),
        totalVAT: totalVat.toFixed(2),
        currency,
        source: "pdf_manual",
        direction: "in",
        status: "pending",
        notes: noteParts.join(" · "),
        tags: JSON.stringify(["extern", "email_auto"]),
      });

    invoiceArchiveId = unwrapSqlInsertId(insertArchRes);
  }

  // 6) Auto-couple with unmatched PSD2 card / bank debit transactions
  let matchedBankTxId: number | null = null;
  let matchedSummary: string | null = null;

  if (invoiceArchiveId && amount > 0) {
    await ensureTenantStatementsIndexed(db, tenantId).catch(() => {});
    const minDate = addDaysIso(issueDate, -6);
    const maxDate = addDaysIso(issueDate, 6);

    const [debitTxsRes, resDocsRes, paidBankTxsRes, logMatchedRes, recMaps] =
      await Promise.all([
        db.execute(sql`
          SELECT
            id, statementId, txDate, bankName, accountIban,
            currency, amount, operationType, counterparty,
            reference, operationRef, rawDescription
          FROM bankStatementTransactions
          WHERE tenantId = ${tenantId}
            AND direction = 'debit'
            AND txDate >= ${minDate}
            AND txDate <= ${maxDate}
          ORDER BY txDate DESC, id DESC
        `),
        db.execute(sql`
          SELECT transactionId
          FROM bankTxDocResolutions
          WHERE tenantId = ${tenantId}
        `),
        db.execute(sql`
          SELECT bankTxId
          FROM invoicePayments
          WHERE tenantId = ${tenantId} AND bankTxId IS NOT NULL
        `),
        db.execute(sql`
          SELECT matchedBankTxId
          FROM imapImportedInvoiceLogs
          WHERE tenantId = ${tenantId} AND matchedBankTxId IS NOT NULL
        `),
        getTenantBankReconciliationMaps(db, tenantId).catch(() => null),
      ]);

    const usedTxIds = new Set<number>();
    for (const r of unwrapSqlRows<any>(resDocsRes)) {
      if (r.transactionId) usedTxIds.add(Number(r.transactionId));
    }
    for (const r of unwrapSqlRows<any>(paidBankTxsRes)) {
      if (r.bankTxId) usedTxIds.add(Number(r.bankTxId));
    }
    for (const r of unwrapSqlRows<any>(logMatchedRes)) {
      if (r.matchedBankTxId) usedTxIds.add(Number(r.matchedBankTxId));
    }
    if (recMaps?.byTransactionId) {
      recMaps.byTransactionId.forEach((_v: any, txId: number) => {
        usedTxIds.add(Number(txId));
      });
    }

    const unmatchedCandidates: MatchedPsd2TxCandidate[] = unwrapSqlRows<any>(
      debitTxsRes
    )
      .filter((r) => !usedTxIds.has(Number(r.id)))
      .map((r) => ({
        id: Number(r.id),
        statementId: Number(r.statementId),
        txDate: String(r.txDate || ""),
        bankName: String(r.bankName || "Bancă"),
        accountIban: r.accountIban ? String(r.accountIban) : null,
        currency: String(r.currency || "RON"),
        amount: Math.abs(parseFloat(String(r.amount || "0")) || 0),
        operationType: String(r.operationType || "card"),
        counterparty: r.counterparty ? String(r.counterparty) : null,
        reference: r.reference ? String(r.reference) : null,
        operationRef: r.operationRef ? String(r.operationRef) : null,
        rawDescription: String(r.rawDescription || ""),
      }));

    const match = findBestMatchingCardOrBankTxForExternalInvoice({
      candidates: unmatchedCandidates,
      issueDate,
      amount,
      currency,
      amountRon,
      supplierName,
      vendorRule,
    });

    if (match) {
      matchedBankTxId = match.tx.id;
      matchedSummary = `${match.tx.bankName} (${match.tx.txDate}) · ${match.tx.amount.toFixed(2)} ${match.tx.currency} — ${match.matchReason}`;

      const isCardTx =
        match.tx.operationType === "card" ||
        /\bcard\b/i.test(match.tx.rawDescription);

      await recordPartialOrFullInvoicePayment(db, tenantId, {
        targetType: "received",
        targetId: invoiceArchiveId,
        paymentDate: match.tx.txDate,
        amount,
        currency,
        method: isCardTx ? "card" : "bank",
        reference:
          match.tx.operationRef ||
          match.tx.reference ||
          `PSD2-TX-${match.tx.id}`,
        bankTxId: match.tx.id,
        notes: matchedSummary,
      }).catch(() => {});

      await db.execute(sql`
        INSERT INTO bankTxDocResolutions (
          tenantId, transactionId, resolutionType, linkedDocId, note
        ) VALUES (
          ${tenantId},
          ${match.tx.id},
          'linked_archive',
          ${invoiceArchiveId},
          ${`Cuplat automat din Inbox Facturi Externe (${supplierName})`.slice(0, 255)}
        )
        ON DUPLICATE KEY UPDATE
          resolutionType = 'linked_archive',
          linkedDocId = VALUES(linkedDocId),
          note = VALUES(note)
      `);
    }
  }

  const finalStatus = matchedBankTxId
    ? "matched_paid"
    : wasExistingArchive
      ? "linked_existing"
      : "imported";

  const safeUid = String(input.messageUid || `upload:${fileHash.slice(0, 24)}`).slice(
    0,
    120
  );

  const insertLogRes = await db.execute(sql`
    INSERT INTO imapImportedInvoiceLogs (
      tenantId, messageUid, fromAddress, subject, receivedDate,
      attachmentName, fileHash, invoiceArchiveId, matchedBankTxId,
      supplierName, invoiceNumber, issueDate, amount, currency,
      bnrRate, amountRon, status, notes
    ) VALUES (
      ${tenantId},
      ${safeUid},
      ${input.fromAddress ? input.fromAddress.slice(0, 320) : null},
      ${input.subject ? input.subject.slice(0, 500) : null},
      ${input.receivedDate ? input.receivedDate.slice(0, 32) : issueDate},
      ${input.attachmentName.slice(0, 255)},
      ${fileHash},
      ${invoiceArchiveId},
      ${matchedBankTxId},
      ${supplierName},
      ${invoiceNumber || null},
      ${issueDate},
      ${amount.toFixed(2)},
      ${currency},
      ${bnrRate.toFixed(4)},
      ${amountRon.toFixed(2)},
      ${finalStatus},
      ${matchedSummary}
    )
    ON DUPLICATE KEY UPDATE
      matchedBankTxId = COALESCE(VALUES(matchedBankTxId), matchedBankTxId),
      status = VALUES(status),
      notes = COALESCE(VALUES(notes), notes)
  `);

  return {
    logId: unwrapSqlInsertId(insertLogRes),
    invoiceArchiveId,
    duplicate: false,
    matchedBankTxId,
    matchedBankTxSummary: matchedSummary,
    supplierName,
    invoiceNumber: invoiceNumber || null,
    issueDate,
    amount,
    currency,
    bnrRate,
    amountRon,
    fileUrl,
    status: finalStatus,
  };
}

export async function getTenantImapStatusAndLogs(db: any, tenantId: number) {
  await ensureImapAndBatchPayTables(db);
  await ensureBankStatementTransactionsTable(db);

  const [cfgRes, logsRes] = await Promise.all([
    db.execute(sql`
      SELECT
        id, tenantId, host, port, useTls, username, mailbox,
        senderFilter, subjectFilter, lookbackDays, isEnabled,
        lastSyncedAt, lastSyncStatus, lastSyncMessage,
        CHAR_LENGTH(passwordEnc) AS pwdLen
      FROM tenantImapInvoiceConfigs
      WHERE tenantId = ${tenantId}
      LIMIT 1
    `),
    db.execute(sql`
      SELECT
        l.*,
        a.fileUrl AS archiveFileUrl,
        a.fileName AS archiveFileName,
        a.status AS archiveStatus,
        tx.bankName AS txBankName,
        tx.txDate AS txDate,
        tx.amount AS txAmount,
        tx.currency AS txCurrency,
        tx.operationType AS txOperationType,
        tx.rawDescription AS txRawDescription
      FROM imapImportedInvoiceLogs l
      LEFT JOIN invoiceArchive a
        ON a.id = l.invoiceArchiveId AND a.tenantId = l.tenantId
      LEFT JOIN bankStatementTransactions tx
        ON tx.id = l.matchedBankTxId AND tx.tenantId = l.tenantId
      WHERE l.tenantId = ${tenantId}
      ORDER BY l.id DESC
      LIMIT 250
    `),
  ]);

  const cfgRow = unwrapSqlRows<any>(cfgRes)[0];
  const logRows = unwrapSqlRows<any>(logsRes);

  const totalsByCurrency: Record<string, number> = {};
  let totalRonEquivalent = 0;
  let autoMatchedCount = 0;

  const logs = logRows.map((r) => {
    const amount = round2(parseFloat(String(r.amount || "0")) || 0);
    const currency = String(r.currency || "EUR").toUpperCase();
    const bnrRate = parseFloat(String(r.bnrRate || "1")) || 1;
    const amountRon = round2(
      parseFloat(String(r.amountRon || "0")) || amount * bnrRate
    );

    if (amount > 0) {
      totalsByCurrency[currency] = round2(
        (totalsByCurrency[currency] || 0) + amount
      );
      totalRonEquivalent = round2(totalRonEquivalent + amountRon);
    }
    const matchedBankTxId = r.matchedBankTxId ? Number(r.matchedBankTxId) : null;
    if (matchedBankTxId) autoMatchedCount += 1;

    return {
      id: Number(r.id),
      messageUid: String(r.messageUid || ""),
      fromAddress: r.fromAddress ? String(r.fromAddress) : null,
      subject: r.subject ? String(r.subject) : null,
      receivedDate: r.receivedDate ? String(r.receivedDate) : null,
      attachmentName: String(r.attachmentName || "factura.pdf"),
      invoiceArchiveId: r.invoiceArchiveId ? Number(r.invoiceArchiveId) : null,
      fileUrl: r.archiveFileUrl ? String(r.archiveFileUrl) : null,
      supplierName: String(r.supplierName || "Furnizor extern"),
      invoiceNumber: r.invoiceNumber ? String(r.invoiceNumber) : null,
      issueDate: String(r.issueDate || ""),
      amount,
      currency,
      bnrRate,
      amountRon,
      status: String(r.status || "imported"),
      notes: r.notes ? String(r.notes) : null,
      matchedBankTxId,
      matchedTx: matchedBankTxId
        ? {
            id: matchedBankTxId,
            bankName: String(r.txBankName || "Card / Bancă"),
            txDate: String(r.txDate || r.issueDate || ""),
            amount: round2(parseFloat(String(r.txAmount || "0")) || 0),
            currency: String(r.txCurrency || "RON"),
            operationType: String(r.txOperationType || "card"),
            rawDescription: String(r.txRawDescription || ""),
          }
        : null,
      createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
    };
  });

  return {
    config: cfgRow
      ? {
          configured: true,
          host: String(cfgRow.host),
          port: Number(cfgRow.port) || 993,
          useTls: Number(cfgRow.useTls) !== 0,
          username: String(cfgRow.username),
          hasSavedPassword: Number(cfgRow.pwdLen || 0) > 0,
          mailbox: String(cfgRow.mailbox || "INBOX"),
          senderFilter: cfgRow.senderFilter ? String(cfgRow.senderFilter) : "",
          subjectFilter: cfgRow.subjectFilter
            ? String(cfgRow.subjectFilter)
            : "",
          lookbackDays: Number(cfgRow.lookbackDays) || 30,
          isEnabled: Number(cfgRow.isEnabled) !== 0,
          lastSyncedAt: cfgRow.lastSyncedAt
            ? new Date(cfgRow.lastSyncedAt).toISOString()
            : null,
          lastSyncStatus: cfgRow.lastSyncStatus
            ? String(cfgRow.lastSyncStatus)
            : null,
          lastSyncMessage: cfgRow.lastSyncMessage
            ? String(cfgRow.lastSyncMessage)
            : null,
        }
      : {
          configured: false,
          host: "imap.gmail.com",
          port: 993,
          useTls: true,
          username: "",
          hasSavedPassword: false,
          mailbox: "INBOX",
          senderFilter: "",
          subjectFilter: "",
          lookbackDays: 30,
          isEnabled: true,
          lastSyncedAt: null,
          lastSyncStatus: null,
          lastSyncMessage: null,
        },
    logs,
    stats: {
      totalImported: logs.length,
      autoMatchedCount,
      unmatchedCount: Math.max(0, logs.length - autoMatchedCount),
      totalRonEquivalent,
      totalsByCurrency,
    },
  };
}

export async function saveTenantImapConfig(
  db: any,
  tenantId: number,
  input: {
    host: string;
    port: number;
    useTls: boolean;
    username: string;
    password?: string;
    mailbox: string;
    senderFilter?: string | null;
    subjectFilter?: string | null;
    lookbackDays: number;
    isEnabled: boolean;
  }
) {
  await ensureImapAndBatchPayTables(db);
  const { cleanHost } = await assertSafeImapHost(input.host);

  const existingRes = await db.execute(sql`
    SELECT passwordEnc
    FROM tenantImapInvoiceConfigs
    WHERE tenantId = ${tenantId}
    LIMIT 1
  `);
  const existing = unwrapSqlRows<any>(existingRes)[0];

  let passwordEnc = existing?.passwordEnc ? String(existing.passwordEnc) : "";
  if (input.password && input.password.trim().length > 0) {
    passwordEnc = encryptImapPassword(input.password.trim());
  }
  if (!passwordEnc) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Introdu parola de aplicație (App Password) pentru conectarea IMAP.",
    });
  }

  const cleanPort = Math.min(65535, Math.max(1, Math.floor(input.port || 993)));
  const cleanMailbox = String(input.mailbox || "INBOX").trim().slice(0, 120) || "INBOX";
  const cleanUser = input.username.trim().slice(0, 320);
  const cleanSender = input.senderFilter?.trim()
    ? input.senderFilter.trim().slice(0, 500)
    : null;
  const cleanSubject = input.subjectFilter?.trim()
    ? input.subjectFilter.trim().slice(0, 500)
    : null;
  const cleanLookback = Math.min(
    365,
    Math.max(1, Math.floor(input.lookbackDays || 30))
  );

  await db.execute(sql`
    INSERT INTO tenantImapInvoiceConfigs (
      tenantId, host, port, useTls, username, passwordEnc,
      mailbox, senderFilter, subjectFilter, lookbackDays, isEnabled
    ) VALUES (
      ${tenantId},
      ${cleanHost},
      ${cleanPort},
      ${input.useTls ? 1 : 0},
      ${cleanUser},
      ${passwordEnc},
      ${cleanMailbox},
      ${cleanSender},
      ${cleanSubject},
      ${cleanLookback},
      ${input.isEnabled ? 1 : 0}
    )
    ON DUPLICATE KEY UPDATE
      host = VALUES(host),
      port = VALUES(port),
      useTls = VALUES(useTls),
      username = VALUES(username),
      passwordEnc = VALUES(passwordEnc),
      mailbox = VALUES(mailbox),
      senderFilter = VALUES(senderFilter),
      subjectFilter = VALUES(subjectFilter),
      lookbackDays = VALUES(lookbackDays),
      isEnabled = VALUES(isEnabled)
  `);

  return { success: true, host: cleanHost };
}

export async function syncTenantImapExternalInvoices(
  db: any,
  tenantId: number
) {
  await ensureImapAndBatchPayTables(db);
  const cfgRes = await db.execute(sql`
    SELECT *
    FROM tenantImapInvoiceConfigs
    WHERE tenantId = ${tenantId}
    LIMIT 1
  `);
  const cfg = unwrapSqlRows<any>(cfgRes)[0];
  if (!cfg) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Configurează mai întâi conexiunea IMAP (server, email și parola de aplicație).",
    });
  }

  let plainPassword: string;
  try {
    plainPassword = decryptImapPassword(String(cfg.passwordEnc));
  } catch {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Parola IMAP trebuie reintrodusă în fereastra de configurare (cheia de criptare s-a schimbat).",
    });
  }

  try {
    const fetched = await fetchPdfAttachmentsFromImap({
      host: String(cfg.host),
      port: Number(cfg.port) || 993,
      useTls: Number(cfg.useTls) !== 0,
      username: String(cfg.username),
      password: plainPassword,
      mailbox: String(cfg.mailbox || "INBOX"),
      senderFilter: cfg.senderFilter ? String(cfg.senderFilter) : null,
      subjectFilter: cfg.subjectFilter ? String(cfg.subjectFilter) : null,
      lookbackDays: Number(cfg.lookbackDays) || 30,
    });

    let importedCount = 0;
    let matchedPaidCount = 0;
    let skippedDuplicatesCount = 0;
    const items: IngestExternalInvoiceResult[] = [];

    for (const att of fetched.attachments) {
      const res = await ingestExternalInvoiceAttachment(db, tenantId, {
        pdfBuffer: att.pdfBuffer,
        attachmentName: att.attachmentName,
        messageUid: att.messageUid,
        fromAddress: att.fromAddress,
        subject: att.subject,
        receivedDate: att.receivedDate,
      });
      items.push(res);
      if (res.duplicate) {
        skippedDuplicatesCount += 1;
      } else {
        importedCount += 1;
        if (res.matchedBankTxId) matchedPaidCount += 1;
      }
    }

    const summaryMsg = `Scanate ${fetched.scannedMessagesCount} emailuri: ${importedCount} facturi noi preluate, ${matchedPaidCount} cuplate automat cu cardul PSD2.`;

    await db.execute(sql`
      UPDATE tenantImapInvoiceConfigs
      SET lastSyncedAt = NOW(),
          lastSyncStatus = 'ok',
          lastSyncMessage = ${summaryMsg}
      WHERE tenantId = ${tenantId}
    `);

    return {
      importedCount,
      matchedPaidCount,
      skippedDuplicatesCount,
      scannedMessagesCount: fetched.scannedMessagesCount,
      message: summaryMsg,
      items,
    };
  } catch (err: any) {
    const errMsg = String(err?.message || "Eroare la sincronizarea IMAP").slice(
      0,
      500
    );
    await db
      .execute(sql`
        UPDATE tenantImapInvoiceConfigs
        SET lastSyncedAt = NOW(),
            lastSyncStatus = 'error',
            lastSyncMessage = ${errMsg}
        WHERE tenantId = ${tenantId}
      `)
      .catch(() => {});
    throw err;
  }
}

// ─── 6. Module 6 — Lot de Plăți Furnizori + Anti-Fraud IBAN Change Guard ──────

async function collectTenantDebtorBankAccounts(
  db: any,
  tenantId: number,
  settings: Record<string, any>
): Promise<TenantDebtorBankAccount[]> {
  const accountsMap = new Map<string, TenantDebtorBankAccount>();

  const registerAccount = (
    rawIban: unknown,
    rawBank: unknown,
    rawCurrency: unknown,
    balance: number | null,
    source: "psd2" | "statement" | "settings"
  ) => {
    const cleanIban = normalizeIban(String(rawIban || ""));
    if (!cleanIban || cleanIban.length < 14) return;
    const currency =
      String(rawCurrency || "RON")
        .trim()
        .toUpperCase()
        .slice(0, 3) || "RON";
    const bankName =
      detectBankFromIban(cleanIban) ||
      String(rawBank || "Cont bancar").trim() ||
      "Cont bancar";

    const existing = accountsMap.get(cleanIban);
    if (existing) {
      if (existing.balance === null && balance !== null) {
        existing.balance = balance;
      }
      if (source === "psd2") {
        existing.source = "psd2";
      }
      return;
    }

    accountsMap.set(cleanIban, {
      iban: cleanIban,
      bankName,
      currency,
      balance,
      source,
      bic: inferRomanianOrSepaBic(cleanIban),
    });
  };

  // 1) Active PSD2 Open Banking accounts
  try {
    const obRes = await db.execute(sql`
      SELECT a.iban, a.currency, a.aspspName, a.latestBalance
      FROM openBankingAccounts a
      INNER JOIN openBankingConnections c
        ON c.id = a.connectionId AND c.tenantId = a.tenantId
      WHERE a.tenantId = ${tenantId} AND c.status = 'active'
      ORDER BY a.id ASC
    `);
    for (const row of unwrapSqlRows<any>(obRes)) {
      const bal =
        row.latestBalance !== null && row.latestBalance !== undefined
          ? round2(Number(row.latestBalance))
          : null;
      registerAccount(row.iban, row.aspspName, row.currency, bal, "psd2");
    }
  } catch {}

  // 2) Uploaded / PSD2 bank statements
  try {
    const stRows = await db
      .select({
        iban: bankStatements.iban,
        bankName: bankStatements.bankName,
        currency: bankStatements.currency,
        closingBalance: bankStatements.closingBalance,
      })
      .from(bankStatements)
      .where(eq(bankStatements.tenantId, tenantId))
      .orderBy(desc(bankStatements.id));

    for (const st of stRows) {
      const bal =
        st.closingBalance !== null && st.closingBalance !== undefined
          ? round2(Number(st.closingBalance))
          : null;
      registerAccount(st.iban, st.bankName, st.currency, bal, "statement");
    }
  } catch {}

  // 3) Tenant payment links config & company settings
  try {
    const cfgRes = await db.execute(sql`
      SELECT defaultIbanRon, defaultIbanEur
      FROM tenantPaymentLinksConfig
      WHERE tenantId = ${tenantId}
      LIMIT 1
    `);
    const cfg = unwrapSqlRows<any>(cfgRes)[0];
    if (cfg?.defaultIbanRon) {
      registerAccount(cfg.defaultIbanRon, settings.bank, "RON", null, "settings");
    }
    if (cfg?.defaultIbanEur) {
      registerAccount(
        cfg.defaultIbanEur,
        settings.bankEur || settings.bank,
        "EUR",
        null,
        "settings"
      );
    }
  } catch {}

  if (Array.isArray(settings.bankAccounts)) {
    for (const acc of settings.bankAccounts) {
      registerAccount(acc?.iban, acc?.bank, acc?.currency, null, "settings");
    }
  }
  registerAccount(settings.iban, settings.bank, "RON", null, "settings");
  registerAccount(settings.ibanEur, settings.bankEur, "EUR", null, "settings");

  const rankCurrency = (c: string) =>
    c === "RON" ? 0 : c === "EUR" ? 1 : c === "USD" ? 2 : 9;

  return Array.from(accountsMap.values()).sort((a, b) => {
    // Prioritize UniCredit accounts first, then RON -> EUR -> others
    const aUni = a.iban.includes("BACX") ? 0 : 1;
    const bUni = b.iban.includes("BACX") ? 0 : 1;
    if (aUni !== bUni) return aUni - bUni;
    const cDiff = rankCurrency(a.currency) - rankCurrency(b.currency);
    if (cDiff !== 0) return cDiff;
    return a.iban.localeCompare(b.iban);
  });
}

function extractIbanFromFreeText(text?: string | null): string | null {
  if (!text) return null;
  const roMatch = String(text).match(
    /\bRO\d{2}\s*[A-Z]{4}(?:\s*[A-Z0-9]{4}){4}\b/i
  );
  if (roMatch) {
    const cand = normalizeIban(roMatch[0]);
    if (validateIbanMod97(cand)) return cand;
  }
  const sepaMatch = String(text).match(
    /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/
  );
  if (sepaMatch) {
    const cand = normalizeIban(sepaMatch[0]);
    if (validateIbanMod97(cand)) return cand;
  }
  return null;
}

export function isValidSupplierCounterpartyIban(
  candidateIban: string | null | undefined,
  ownTenantIbans: Set<string>,
  operationType?: string | null
): boolean {
  const op = String(operationType || "").trim().toLowerCase();
  if (op === "card" || op === "comision" || op === "dobanda") {
    return false;
  }
  const clean = normalizeIban(candidateIban);
  if (!clean || !validateIbanMod97(clean)) return false;
  if (ownTenantIbans.has(clean)) return false;
  return true;
}

export async function listSupplierPayablesWithIbanGuard(
  db: any,
  tenantId: number
) {
  await ensureImapAndBatchPayTables(db);
  await ensureBillingAutomationTables(db);
  await ensureBankStatementsTable(db);
  await ensureBankStatementTransactionsTable(db);
  await ensureMissingBankDocsTables(db);
  await ensureTenantStatementsIndexed(db, tenantId).catch(() => {});

  const [
    receivedInvoices,
    progressMap,
    tenantRows,
    trustedRowsRes,
    batchesRes,
    debitTxsRes,
    resDocsRes,
    imapPaidRes,
    recMaps,
  ] = await Promise.all([
    db
      .select()
      .from(invoiceArchive)
      .where(
        and(
          eq(invoiceArchive.tenantId, tenantId),
          eq(invoiceArchive.direction, "in")
        )
      )
      .orderBy(desc(invoiceArchive.issueDate), desc(invoiceArchive.id)),
    getTenantPaymentProgressMap(db, tenantId),
    db
      .select({ name: tenants.name, cui: tenants.cui, settings: tenants.settings })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1),
    db.execute(sql`
      SELECT *
      FROM supplierTrustedIbans
      WHERE tenantId = ${tenantId}
    `),
    db.execute(sql`
      SELECT *
      FROM supplierPaymentBatches
      WHERE tenantId = ${tenantId}
      ORDER BY id DESC
      LIMIT 50
    `),
    db.execute(sql`
      SELECT
        id, txDate, currency, amount, accountIban, operationType,
        counterparty, counterpartyCui, counterpartyIban, reference, rawDescription
      FROM bankStatementTransactions
      WHERE tenantId = ${tenantId} AND direction = 'debit'
      ORDER BY txDate DESC, id DESC
    `),
    db.execute(sql`
      SELECT linkedDocId
      FROM bankTxDocResolutions
      WHERE tenantId = ${tenantId}
        AND resolutionType = 'linked_archive'
        AND linkedDocId IS NOT NULL
    `),
    db.execute(sql`
      SELECT invoiceArchiveId
      FROM imapImportedInvoiceLogs
      WHERE tenantId = ${tenantId}
        AND invoiceArchiveId IS NOT NULL
        AND matchedBankTxId IS NOT NULL
    `),
    getTenantBankReconciliationMaps(db, tenantId).catch(() => null),
  ]);

  const settings = parseSettingsJson(tenantRows[0]?.settings);
  const savedSupplierIbans: Record<string, string> =
    settings.supplierIbans && typeof settings.supplierIbans === "object"
      ? settings.supplierIbans
      : {};
  const invoiceIbanOverrides: Record<string, string> =
    settings.invoiceIbanOverrides &&
    typeof settings.invoiceIbanOverrides === "object"
      ? settings.invoiceIbanOverrides
      : {};

  const debtorAccounts = await collectTenantDebtorBankAccounts(
    db,
    tenantId,
    settings
  );
  const ownTenantIbansSet = new Set<string>(
    debtorAccounts.map((a) => normalizeIban(a.iban)).filter(Boolean)
  );
  for (const tx of unwrapSqlRows<any>(debitTxsRes)) {
    const ownAcc = normalizeIban(tx.accountIban);
    if (ownAcc) ownTenantIbansSet.add(ownAcc);
  }

  // Track invoices already paid via bank reconciliation / PSD2 resolutions / IMAP card coupling
  const bankPaidArchiveIds = new Set<number>();
  for (const r of unwrapSqlRows<any>(resDocsRes)) {
    if (r.linkedDocId) bankPaidArchiveIds.add(Number(r.linkedDocId));
  }
  for (const r of unwrapSqlRows<any>(imapPaidRes)) {
    if (r.invoiceArchiveId) bankPaidArchiveIds.add(Number(r.invoiceArchiveId));
  }
  if (recMaps?.byInvoiceKey) {
    recMaps.byInvoiceKey.forEach((_info, key) => {
      if (key.startsWith("archive:")) {
        const parsedId = parseInt(key.slice(8), 10);
        if (Number.isInteger(parsedId) && parsedId > 0) {
          bankPaidArchiveIds.add(parsedId);
        }
      }
    });
  }

  // Track recent exported batches & map invoiceId -> latest batchRef
  const recentBatches: SupplierPaymentBatchRow[] = [];
  const exportedBatchByInvoiceId = new Map<number, string>();
  for (const b of unwrapSqlRows<any>(batchesRes)) {
    let ids: number[] = [];
    try {
      const parsed = JSON.parse(String(b.invoiceIdsJson || "[]"));
      if (Array.isArray(parsed)) {
        ids = parsed
          .map((n) => Number(n))
          .filter((n) => Number.isInteger(n) && n > 0);
      }
    } catch {}
    const batchRef = String(b.batchRef || `LOT-${b.id}`);
    for (const invId of ids) {
      if (!exportedBatchByInvoiceId.has(invId)) {
        exportedBatchByInvoiceId.set(invId, batchRef);
      }
    }
    recentBatches.push({
      id: Number(b.id),
      batchRef,
      bankProfile: String(b.bankProfile || "unicredit_pain001") as BankBatchProfile,
      debtorIban: String(b.debtorIban || ""),
      debtorBank: b.debtorBank ? String(b.debtorBank) : null,
      currency: String(b.currency || "RON"),
      paymentsCount: Number(b.paymentsCount) || ids.length,
      totalAmount: round2(parseFloat(String(b.totalAmount || "0")) || 0),
      invoiceIds: ids,
      filename: String(b.filename || ""),
      createdByEmail: b.createdByEmail ? String(b.createdByEmail) : null,
      createdAt: b.createdAt ? new Date(b.createdAt).toISOString() : null,
    });
  }

  // Build historical trusted IBAN map from the 4 prioritized real sources:
  // 1) Explicit `supplierTrustedIbans`
  const explicitTrustedByKey = new Map<
    string,
    { iban: string; source: string }
  >();
  for (const tr of unwrapSqlRows<any>(trustedRowsRes)) {
    const sKey = String(tr.supplierKey || "");
    const clean = normalizeIban(tr.trustedIban);
    if (sKey && clean && !ownTenantIbansSet.has(clean)) {
      explicitTrustedByKey.set(sKey, {
        iban: clean,
        source: String(tr.source || "manual_verified"),
      });
    }
  }

  // 2) Historical real outgoing bank payments (`bankStatementTransactions` debit with `counterpartyIban`, excluding card POS & tenant's own debtor IBANs!)
  const debitTxs = unwrapSqlRows<any>(debitTxsRes);
  const bankHistoryByCui = new Map<string, string>();
  const debitTxsWithIban: Array<{
    txDate: string;
    amount: number;
    currency: string;
    counterparty: string | null;
    counterpartyCui: string;
    counterpartyIban: string;
    rawDescription: string;
  }> = [];

  for (const tx of debitTxs) {
    const cleanIban = normalizeIban(tx.counterpartyIban);
    const cleanCui = normalizeFiscalCui(tx.counterpartyCui);
    if (
      isValidSupplierCounterpartyIban(
        cleanIban,
        ownTenantIbansSet,
        tx.operationType
      )
    ) {
      if (cleanCui && !bankHistoryByCui.has(cleanCui)) {
        bankHistoryByCui.set(cleanCui, cleanIban);
      }
      debitTxsWithIban.push({
        txDate: String(tx.txDate || ""),
        amount: Math.abs(parseFloat(String(tx.amount || "0")) || 0),
        currency: String(tx.currency || "RON").toUpperCase(),
        counterparty: tx.counterparty ? String(tx.counterparty) : null,
        counterpartyCui: cleanCui,
        counterpartyIban: cleanIban,
        rawDescription: String(tx.rawDescription || ""),
      });
    }
  }

  // 3) Older PAID SPV UBL XML invoices (chronologically ascending so earliest/established paid IBAN is recorded, or latest paid invoice!)
  const paidSpvXmlIbanByKey = new Map<string, string>();
  const anySpvXmlIbanByKey = new Map<string, string>();
  for (const inv of receivedInvoices) {
    const sKey = extractSupplierKey(inv.supplierCUI, inv.supplierName);
    if (!sKey) continue;
    const xmlIban = extractSupplierIbanFromUblXml(inv.rawXml);
    if (!xmlIban) continue;

    if (!anySpvXmlIbanByKey.has(sKey)) {
      anySpvXmlIbanByKey.set(sKey, xmlIban);
    }
    const prog = progressMap[`received:${inv.id}`];
    const isPaid =
      inv.status === "processed" ||
      inv.status === "refactured" ||
      prog?.state === "paid" ||
      bankPaidArchiveIds.has(inv.id);

    if (isPaid && !paidSpvXmlIbanByKey.has(sKey)) {
      paidSpvXmlIbanByKey.set(sKey, xmlIban);
    }
  }

  const resolveTrustedIbanForSupplier = (
    sKey: string,
    supplierCui: string | null,
    supplierName: string
  ): { iban: string | null; source: string | null } => {
    if (sKey && explicitTrustedByKey.has(sKey)) {
      const hit = explicitTrustedByKey.get(sKey)!;
      return { iban: hit.iban, source: hit.source };
    }

    const normCui = normalizeFiscalCui(supplierCui);
    if (normCui && bankHistoryByCui.has(normCui)) {
      return { iban: bankHistoryByCui.get(normCui)!, source: "bank_history" };
    }

    for (const tx of debitTxsWithIban) {
      if (
        doesPartnerNameMatch(tx.counterparty, tx.rawDescription, supplierName)
      ) {
        return { iban: tx.counterpartyIban, source: "bank_history" };
      }
    }

    if (sKey && paidSpvXmlIbanByKey.has(sKey)) {
      return {
        iban: paidSpvXmlIbanByKey.get(sKey)!,
        source: "paid_spv_history",
      };
    }

    if (sKey && savedSupplierIbans[sKey]) {
      const cleanSaved = normalizeIban(savedSupplierIbans[sKey]);
      if (cleanSaved && !ownTenantIbansSet.has(cleanSaved)) {
        return { iban: cleanSaved, source: "tenant_settings" };
      }
    }

    return { iban: null, source: null };
  };

  // Helper to check if an unpaid invoice was already directly paid in outgoing bankStatementTransactions
  const isPaidDirectlyInOutgoingDebits = (inv: any, remaining: number): boolean => {
    const invNo = String(inv.invoiceNumber || "").trim();
    const invCur = String(inv.currency || "RON").trim().toUpperCase();
    const normCui = normalizeFiscalCui(inv.supplierCUI);
    const escapedNo =
      invNo.length >= 4
        ? invNo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        : "";
    const invNoRegex = escapedNo
      ? new RegExp(`(?:^|[^A-Z0-9])${escapedNo}(?:$|[^A-Z0-9])`, "i")
      : null;

    for (const tx of debitTxs) {
      const txAmt = Math.abs(parseFloat(String(tx.amount || "0")) || 0);
      const txCur = String(tx.currency || "RON").trim().toUpperCase();
      if (txCur !== invCur || Math.abs(txAmt - remaining) > 0.05) continue;

      const txCui = normalizeFiscalCui(tx.counterpartyCui);
      const cuiMatches = Boolean(normCui && txCui && normCui === txCui);
      const nameMatches = doesPartnerNameMatch(
        tx.counterparty,
        tx.rawDescription,
        inv.supplierName
      );
      const refText = `${tx.reference || ""} ${tx.rawDescription || ""}`;
      if (invNoRegex && invNoRegex.test(refText) && (cuiMatches || nameMatches)) {
        return true;
      }
    }
    return false;
  };

  const today = todayIsoBucharest();
  const payables: SupplierPayableWithGuardRow[] = [];

  for (const inv of receivedInvoices) {
    if (inv.status === "archived") continue;
    if (bankPaidArchiveIds.has(inv.id)) continue;

    const rawTotal = parseFloat(String(inv.total || "0")) || 0;
    const isCreditNote =
      rawTotal < 0 ||
      Boolean(
        inv.rawXml &&
          (inv.rawXml.includes("<CreditNote") ||
            inv.rawXml.includes(":CreditNote") ||
            inv.rawXml.includes("<cbc:InvoiceTypeCode>381</cbc:InvoiceTypeCode>"))
      );
    if (isCreditNote || rawTotal <= 0) continue;

    const prog = progressMap[`received:${inv.id}`] || {
      paidAmount:
        inv.status === "processed" || inv.status === "refactured" ? rawTotal : 0,
      remainingAmount:
        inv.status === "processed" || inv.status === "refactured" ? 0 : rawTotal,
      state:
        inv.status === "processed" || inv.status === "refactured"
          ? "paid"
          : "unpaid",
      percent:
        inv.status === "processed" || inv.status === "refactured" ? 100 : 0,
      count: 0,
    };

    if (prog.state === "paid" || prog.remainingAmount <= 0.05) continue;
    if (isPaidDirectlyInOutgoingDebits(inv, prog.remainingAmount)) continue;

    const supplierName = String(inv.supplierName || "Furnizor");
    const supplierCui = inv.supplierCUI ? String(inv.supplierCUI) : null;
    const sKey = extractSupplierKey(supplierCui, supplierName);

    const trusted = resolveTrustedIbanForSupplier(sKey, supplierCui, supplierName);
    const overrideForInvoice = invoiceIbanOverrides[String(inv.id)]
      ? normalizeIban(invoiceIbanOverrides[String(inv.id)])
      : "";
    const directXmlIban = extractSupplierIbanFromUblXml(inv.rawXml);
    const notesIban = extractIbanFromFreeText(inv.notes);

    // Requested IBAN on THIS invoice (override > direct UBL XML > invoice notes > inherited XML if no trusted)
    const invoiceIban =
      overrideForInvoice ||
      directXmlIban ||
      notesIban ||
      (!trusted.iban && sKey ? anySpvXmlIbanByKey.get(sKey) || null : null) ||
      null;

    const effectiveIban = normalizeIban(invoiceIban || trusted.iban || "");
    const ibanMod97Valid = effectiveIban
      ? validateIbanMod97(effectiveIban)
      : false;

    let ibanSecurityStatus: IbanSecurityStatus;
    if (!effectiveIban) {
      ibanSecurityStatus = "missing_iban";
    } else if (
      trusted.iban &&
      invoiceIban &&
      normalizeIban(trusted.iban) !== normalizeIban(invoiceIban)
    ) {
      ibanSecurityStatus = "iban_mismatch";
    } else if (trusted.iban && normalizeIban(trusted.iban) === effectiveIban) {
      ibanSecurityStatus = "verified";
    } else {
      ibanSecurityStatus = "first_time";
    }

    const effectiveDue = inv.dueDate
      ? normalizeIsoDate(inv.dueDate, today)
      : inv.issueDate
        ? addDaysIso(normalizeIsoDate(inv.issueDate, today), 15)
        : today;
    const daysOverdue = diffDaysIso(effectiveDue, today);

    payables.push({
      id: inv.id,
      invoiceNumber: inv.invoiceNumber || `FURN-${inv.id}`,
      supplierName,
      supplierCui,
      supplierKey: sKey,
      issueDate: inv.issueDate
        ? normalizeIsoDate(inv.issueDate, today)
        : today,
      dueDate: effectiveDue,
      daysOverdue,
      total: round2(rawTotal),
      paidAmount: round2(prog.paidAmount),
      remainingAmount: round2(prog.remainingAmount),
      currency: String(inv.currency || "RON").trim().toUpperCase(),
      source: String(inv.source || "spv_anaf"),
      fileUrl: inv.fileUrl ? String(inv.fileUrl) : null,
      fileName: inv.fileName ? String(inv.fileName) : null,
      invoiceIban: invoiceIban ? normalizeIban(invoiceIban) : null,
      trustedIban: trusted.iban ? normalizeIban(trusted.iban) : null,
      trustedIbanSource: trusted.source,
      effectiveIban,
      effectiveBankName: effectiveIban
        ? detectBankFromIban(effectiveIban)
        : null,
      effectiveBic: effectiveIban
        ? inferRomanianOrSepaBic(effectiveIban)
        : null,
      ibanMod97Valid,
      ibanSecurityStatus,
      alreadyExportedInBatchRef: exportedBatchByInvoiceId.get(inv.id) || null,
    });
  }

  payables.sort((a, b) => {
    // Mismatches & overdue first
    const aMis = a.ibanSecurityStatus === "iban_mismatch" ? 0 : 1;
    const bMis = b.ibanSecurityStatus === "iban_mismatch" ? 0 : 1;
    if (aMis !== bMis) return aMis - bMis;
    return b.daysOverdue - a.daysOverdue;
  });

  const totalsByCurrency: Record<string, number> = {};
  let verifiedCount = 0;
  let mismatchCount = 0;
  let firstTimeCount = 0;
  let missingIbanCount = 0;

  for (const p of payables) {
    totalsByCurrency[p.currency] = round2(
      (totalsByCurrency[p.currency] || 0) + p.remainingAmount
    );
    if (p.ibanSecurityStatus === "verified") verifiedCount += 1;
    else if (p.ibanSecurityStatus === "iban_mismatch") mismatchCount += 1;
    else if (p.ibanSecurityStatus === "first_time") firstTimeCount += 1;
    else missingIbanCount += 1;
  }

  return {
    payables,
    debtorAccounts,
    recentBatches,
    stats: {
      totalPayablesCount: payables.length,
      verifiedCount,
      mismatchCount,
      firstTimeCount,
      missingIbanCount,
      exportedBatchesCount: recentBatches.length,
      totalsByCurrency,
    },
  };
}

export async function syncSupplierIbanMismatchSmartAlerts(
  db: any,
  tenantId: number
): Promise<{ activeMismatchesCount: number }> {
  await ensureImapAndBatchPayTables(db);
  await ensurePartnerRiskTables(db);

  const { payables } = await listSupplierPayablesWithIbanGuard(db, tenantId);
  const mismatchBySupplier = new Map<string, SupplierPayableWithGuardRow>();

  for (const row of payables) {
    if (
      row.ibanSecurityStatus === "iban_mismatch" &&
      row.supplierKey &&
      !mismatchBySupplier.has(row.supplierKey)
    ) {
      mismatchBySupplier.set(row.supplierKey, row);
    }
  }

  const activeAlertKeys: string[] = [];

  for (const [sKey, row] of Array.from(mismatchBySupplier.entries())) {
    const alertKey = `iban_mismatch:${sKey}`.slice(0, 160);
    activeAlertKeys.push(alertKey);
    const title = `Alertă Anti-Fraudă: IBAN schimbat la ${row.supplierName}`.slice(
      0,
      255
    );
    const summary =
      `Factura ${row.invoiceNumber} (${row.remainingAmount.toFixed(2)} ${row.currency}) solicită plata în contul ${row.invoiceIban}, diferit de contul istoric ${row.trustedIban}.`.slice(
        0,
        500
      );

    await db.execute(sql`
      INSERT INTO tenantSmartAlerts (
        tenantId, alertKey, category, severity, title, summary, targetHref, isRead
      ) VALUES (
        ${tenantId},
        ${alertKey},
        'iban_guard',
        'critical',
        ${title},
        ${summary},
        '/lot-plati-si-inbox-extern?tab=batch',
        0
      )
      ON DUPLICATE KEY UPDATE
        severity = 'critical',
        title = VALUES(title),
        summary = VALUES(summary),
        targetHref = VALUES(targetHref)
    `);
  }

  // Clear resolved iban_mismatch smart alerts for this tenant
  const existingRes = await db.execute(sql`
    SELECT id, alertKey
    FROM tenantSmartAlerts
    WHERE tenantId = ${tenantId} AND alertKey LIKE 'iban_mismatch:%'
  `);
  for (const ex of unwrapSqlRows<any>(existingRes)) {
    if (!activeAlertKeys.includes(String(ex.alertKey))) {
      await db.execute(sql`
        DELETE FROM tenantSmartAlerts
        WHERE id = ${Number(ex.id)} AND tenantId = ${tenantId}
      `);
    }
  }

  return { activeMismatchesCount: activeAlertKeys.length };
}

export async function approveOrSetSupplierTrustedIban(
  db: any,
  tenantId: number,
  input: {
    supplierCui?: string | null;
    supplierName: string;
    iban: string;
    userEmail?: string | null;
    overrideInvoiceId?: number;
  }
) {
  await ensureImapAndBatchPayTables(db);
  await ensurePartnerRiskTables(db);

  const cleanIban = normalizeIban(input.iban);
  if (!validateIbanMod97(cleanIban)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Contul IBAN introdus nu trece validarea cifrei de control ISO 13616 (Mod-97). Verifică toate caracterele.",
    });
  }

  const sKey = extractSupplierKey(input.supplierCui, input.supplierName);
  if (!sKey) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Furnizorul nu poate fi identificat fără CUI sau denumire.",
    });
  }

  const prevRes = await db.execute(sql`
    SELECT trustedIban
    FROM supplierTrustedIbans
    WHERE tenantId = ${tenantId} AND supplierKey = ${sKey}
    LIMIT 1
  `);
  const prevRow = unwrapSqlRows<any>(prevRes)[0];
  const previousIban =
    prevRow?.trustedIban && normalizeIban(prevRow.trustedIban) !== cleanIban
      ? normalizeIban(prevRow.trustedIban)
      : null;

  await db.execute(sql`
    INSERT INTO supplierTrustedIbans (
      tenantId, supplierKey, supplierCui, supplierName,
      trustedIban, previousIban, source, verifiedAt, verifiedByEmail
    ) VALUES (
      ${tenantId},
      ${sKey},
      ${input.supplierCui ? String(input.supplierCui).trim().slice(0, 32) : null},
      ${input.supplierName.trim().slice(0, 255)},
      ${cleanIban},
      ${previousIban},
      'manual_verified',
      NOW(),
      ${input.userEmail ? String(input.userEmail).slice(0, 255) : null}
    )
    ON DUPLICATE KEY UPDATE
      supplierCui = COALESCE(VALUES(supplierCui), supplierCui),
      supplierName = VALUES(supplierName),
      previousIban = IF(trustedIban <> VALUES(trustedIban), trustedIban, previousIban),
      trustedIban = VALUES(trustedIban),
      source = 'manual_verified',
      verifiedAt = NOW(),
      verifiedByEmail = VALUES(verifiedByEmail)
  `);

  // Sync tenants.settings.supplierIbans (+ optional invoice override if user overrode a specific invoice's wrong XML IBAN)
  const [tenantRow] = await db
    .select({ settings: tenants.settings })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const settings = parseSettingsJson(tenantRow?.settings);
  const supplierIbans: Record<string, string> =
    settings.supplierIbans && typeof settings.supplierIbans === "object"
      ? { ...settings.supplierIbans }
      : {};
  supplierIbans[sKey] = cleanIban;

  const nextSettings: Record<string, any> = {
    ...settings,
    supplierIbans,
  };
  if (input.overrideInvoiceId && Number.isInteger(input.overrideInvoiceId)) {
    const overrides: Record<string, string> =
      settings.invoiceIbanOverrides &&
      typeof settings.invoiceIbanOverrides === "object"
        ? { ...settings.invoiceIbanOverrides }
        : {};
    overrides[String(input.overrideInvoiceId)] = cleanIban;
    nextSettings.invoiceIbanOverrides = overrides;
  }

  await db
    .update(tenants)
    .set({ settings: JSON.stringify(nextSettings) })
    .where(eq(tenants.id, tenantId));

  // Clear active mismatch smart alert for this supplier
  const alertKey = `iban_mismatch:${sKey}`.slice(0, 160);
  await db.execute(sql`
    DELETE FROM tenantSmartAlerts
    WHERE tenantId = ${tenantId} AND alertKey = ${alertKey}
  `);

  return {
    success: true,
    supplierKey: sKey,
    trustedIban: cleanIban,
    bankName: detectBankFromIban(cleanIban),
  };
}

function escapeCsvFieldSemicolon(val: string): string {
  const clean = String(val ?? "").replace(/[\r\n]+/g, " ").trim();
  if (/[";]/.test(clean)) {
    return `"${clean.replace(/"/g, '""')}"`;
  }
  return clean;
}

function escapeCsvFieldComma(val: string): string {
  const clean = String(val ?? "").replace(/[\r\n]+/g, " ").trim();
  if (/[",]/.test(clean)) {
    return `"${clean.replace(/"/g, '""')}"`;
  }
  return clean;
}

export async function exportBankPaymentBatch(
  db: any,
  tenantId: number,
  input: {
    invoiceIds: number[];
    debtorIban: string;
    bankProfile: BankBatchProfile;
    executionDate?: string;
    allowUnconfirmedMismatch?: boolean;
    userEmail?: string | null;
  }
) {
  await ensureImapAndBatchPayTables(db);

  const uniqueIds = Array.from(
    new Set(
      (input.invoiceIds || [])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0)
    )
  );
  if (uniqueIds.length === 0) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Selectează cel puțin o factură furnizor pentru lotul de plăți.",
    });
  }

  const cleanDebtorIban = normalizeIban(input.debtorIban);
  if (!validateIbanMod97(cleanDebtorIban)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Contul plătitor selectat nu are un format IBAN valid (verificare ISO 13616 Mod-97 eșuată).",
    });
  }

  const { payables, debtorAccounts } = await listSupplierPayablesWithIbanGuard(
    db,
    tenantId
  );

  const payableById = new Map<number, SupplierPayableWithGuardRow>();
  for (const p of payables) payableById.set(p.id, p);

  const selected: SupplierPayableWithGuardRow[] = [];
  for (const id of uniqueIds) {
    const row = payableById.get(id);
    if (!row) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Factura #${id} nu mai figurează ca neachitată sau nu aparține firmei active.`,
      });
    }
    selected.push(row);
  }

  // Validate IBAN presence, Mod-97 checksum, and Anti-Fraud IBAN Change Guard
  for (const row of selected) {
    if (!row.effectiveIban) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Lipsește contul beneficiar pentru furnizorul «${row.supplierName}» (factura ${row.invoiceNumber}). Completează-l înainte de export.`,
      });
    }
    if (!validateIbanMod97(row.effectiveIban)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Contul beneficiar «${row.effectiveIban}» pentru «${row.supplierName}» are cifra de control Mod-97 invalidă.`,
      });
    }
    if (
      row.ibanSecurityStatus === "iban_mismatch" &&
      !input.allowUnconfirmedMismatch
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `Export blocat preventiv (Gardian Anti-Fraudă): furnizorul «${row.supplierName}» are un cont nou pe factura ${row.invoiceNumber} (${row.invoiceIban}) față de contul istoric (${row.trustedIban}). Verifică și confirmă contul înainte de generarea fișierului bancar.`,
      });
    }
  }

  // Validate currency consistency across selected invoices & debtor account
  const currencies = Array.from(new Set(selected.map((r) => r.currency)));
  if (currencies.length > 1) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Un lot bancar trebuie să conțină o singură monedă. Ai selectat facturi în monede diferite (${currencies.join(", ")}).`,
    });
  }
  const batchCurrency = currencies[0] || "RON";

  const matchedDebtorAcc = debtorAccounts.find(
    (a) => normalizeIban(a.iban) === cleanDebtorIban
  );
  if (
    matchedDebtorAcc &&
    matchedDebtorAcc.currency &&
    matchedDebtorAcc.currency.toUpperCase() !== batchCurrency
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Contul plătitor selectat (${cleanDebtorIban}) este în ${matchedDebtorAcc.currency}, iar facturile selectate sunt în ${batchCurrency}. Selectează contul plătitor în ${batchCurrency}.`,
    });
  }

  const [tenantRow] = await db
    .select({ name: tenants.name, cui: tenants.cui })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const execDate = normalizeIsoDate(input.executionDate, todayIsoBucharest());
  const shortStamp = `${execDate.replace(/-/g, "")}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
  const batchRef = `LOT-${shortStamp}`;
  const debtorBank =
    matchedDebtorAcc?.bankName ||
    detectBankFromIban(cleanDebtorIban) ||
    "UniCredit Bank";

  const totalAmount = round2(
    selected.reduce((sum, r) => sum + r.remainingAmount, 0)
  );

  let content = "";
  let filename = "";
  let mimeType = "";

  if (input.bankProfile === "unicredit_pain001") {
    content = generateIso20022Pain001Xml({
      messageId: batchRef,
      executionDate: execDate,
      debtorName: tenantRow?.name || "Companie",
      debtorIban: cleanDebtorIban,
      debtorCui: tenantRow?.cui || undefined,
      payments: selected.map((r) => {
        const cleanCui = normalizeFiscalCui(r.supplierCui);
        const remittance = cleanBankingAscii(
          cleanCui
            ? `Plata factura ${r.invoiceNumber} CUI ${cleanCui}`
            : `Plata factura ${r.invoiceNumber}`,
          140
        );
        return {
          endToEndId: cleanBankingAscii(
            `INV-${r.id}-${r.invoiceNumber}`,
            35
          ),
          creditorName: r.supplierName,
          creditorIban: r.effectiveIban,
          amount: r.remainingAmount,
          currency: batchCurrency,
          remittanceInfo: remittance,
        };
      }),
    });
    filename = `UniCredit_BusinessNet_${batchRef}.xml`;
    mimeType = "application/xml;charset=utf-8";
  } else if (input.bankProfile === "unicredit_businessnet_csv") {
    const header =
      "Cont_Platitor;Beneficiar;CUI_Beneficiar;IBAN_Beneficiar;BIC_Beneficiar;Suma;Moneda;Data_Executie;Detalii_Plata;Referinta_Factura";
    const lines = selected.map((r) => {
      const cleanCui = normalizeFiscalCui(r.supplierCui);
      const bic = inferRomanianOrSepaBic(r.effectiveIban) || "";
      const details = cleanBankingAscii(
        cleanCui
          ? `Plata factura ${r.invoiceNumber} CUI ${cleanCui}`
          : `Plata factura ${r.invoiceNumber}`,
        140
      );
      return [
        escapeCsvFieldSemicolon(cleanDebtorIban),
        escapeCsvFieldSemicolon(cleanBankingAscii(r.supplierName, 70)),
        escapeCsvFieldSemicolon(cleanCui),
        escapeCsvFieldSemicolon(r.effectiveIban),
        escapeCsvFieldSemicolon(bic),
        r.remainingAmount.toFixed(2),
        escapeCsvFieldSemicolon(batchCurrency),
        escapeCsvFieldSemicolon(execDate),
        escapeCsvFieldSemicolon(details),
        escapeCsvFieldSemicolon(cleanBankingAscii(r.invoiceNumber, 35)),
      ].join(";");
    });
    content = `\uFEFF${[header, ...lines].join("\r\n")}`;
    filename = `UniCredit_BusinessNet_${batchRef}.csv`;
    mimeType = "text/csv;charset=utf-8";
  } else {
    const header =
      "Beneficiar,CUI,IBAN_Beneficiar,BIC_Beneficiar,Suma,Moneda,Data_Executie,Detalii_Plata";
    const lines = selected.map((r) => {
      const cleanCui = normalizeFiscalCui(r.supplierCui);
      const bic = inferRomanianOrSepaBic(r.effectiveIban) || "";
      const details = cleanBankingAscii(
        cleanCui
          ? `Plata factura ${r.invoiceNumber} CUI ${cleanCui}`
          : `Plata factura ${r.invoiceNumber}`,
        140
      );
      return [
        escapeCsvFieldComma(cleanBankingAscii(r.supplierName, 70)),
        escapeCsvFieldComma(cleanCui),
        escapeCsvFieldComma(r.effectiveIban),
        escapeCsvFieldComma(bic),
        r.remainingAmount.toFixed(2),
        escapeCsvFieldComma(batchCurrency),
        escapeCsvFieldComma(execDate),
        escapeCsvFieldComma(details),
      ].join(",");
    });
    content = `\uFEFF${[header, ...lines].join("\r\n")}`;
    filename = `Lot_Plati_Furnizori_${batchRef}.csv`;
    mimeType = "text/csv;charset=utf-8";
  }

  const insertBatchRes = await db.execute(sql`
    INSERT INTO supplierPaymentBatches (
      tenantId, batchRef, bankProfile, debtorIban, debtorBank,
      currency, paymentsCount, totalAmount, invoiceIdsJson,
      filename, createdByEmail
    ) VALUES (
      ${tenantId},
      ${batchRef},
      ${input.bankProfile},
      ${cleanDebtorIban},
      ${debtorBank.slice(0, 120)},
      ${batchCurrency},
      ${selected.length},
      ${totalAmount.toFixed(2)},
      ${JSON.stringify(selected.map((s) => s.id))},
      ${filename.slice(0, 255)},
      ${input.userEmail ? String(input.userEmail).slice(0, 255) : null}
    )
  `);

  return {
    batchId: unwrapSqlInsertId(insertBatchRes),
    batchRef,
    bankProfile: input.bankProfile,
    debtorIban: cleanDebtorIban,
    debtorBank,
    currency: batchCurrency,
    paymentsCount: selected.length,
    totalAmount,
    filename,
    mimeType,
    content,
  };
}
