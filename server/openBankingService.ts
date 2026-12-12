import crypto from "crypto";
import cron from "node-cron";
import { SignJWT } from "jose";
import { and, eq, inArray, sql } from "drizzle-orm";
import { bankStatements } from "../drizzle/schema";
import { getDb } from "./db";
import { getEffectiveJwtSecret } from "./session";
import { detectBankFromIban, ensureBankStatementsTable } from "./bankStatementsRouter";
import { ensureBankStatementTransactionsTable } from "./bankStatementTransactions";
import {
  reconcileTenantBankTransactions,
  rollbackReconciliationsForStatements,
} from "./bankInvoiceReconciliation";

const ENABLE_BANKING_API_BASE = "https://api.enablebanking.com";

export interface EnableBankingCredentials {
  applicationId: string;
  privateKeyPem: string;
  publicCertPem?: string | null;
  source: "tenant" | "env";
}

export interface EnableBankingAspsp {
  name: string;
  country: string;
  bic?: string | null;
  logo?: string | null;
  psuTypes: Array<"business" | "personal">;
  maxConsentValiditySeconds: number | null;
}

export interface MappedPsd2Transaction {
  externalId: string;
  txDate: string;
  currency: string;
  direction: "credit" | "debit";
  operationType: "incasare" | "plata" | "card" | "comision" | "schimb_valutar";
  amount: number;
  debit: number | null;
  credit: number | null;
  runningBalance: number | null;
  counterparty: string | null;
  counterpartyCui: string | null;
  counterpartyIban: string | null;
  counterpartyBank: string | null;
  reference: string | null;
  operationRef: string;
  rawDescription: string;
  isPending?: boolean;
}

export function extractCardMerchantFromRawDescription(
  rawDescription?: string | null
): string | null {
  const raw = String(rawDescription || "").trim();
  if (!raw) return null;
  // UniCredit / Romanian bank POS pattern: "Card[:]? 5586-84XX-XXXX-1396 2026.12.10 WWW.ORANGE.RO CONTUL-M CUMPARARE PRIN POS"
  const posMatch = raw.match(
    /\b20\d{2}[.\-/]\d{2}[.\-/]\d{2}\s+(.+?)\s+(?:CUMPARARE\s+PRIN\s+POS|PLATA\s+POS|POS\s+PURCHASE|ECOMMERCE)\b/i
  );
  if (posMatch?.[1]) {
    const cleaned = posMatch[1].replace(/\s+/g, " ").trim();
    if (cleaned.length >= 2) return cleaned.slice(0, 120);
  }
  return null;
}

export interface BalanceChangeNotificationDraft {
  previousBalance: number;
  newBalance: number;
  deltaAmount: number;
  newTxCount: number;
  summary: string | null;
}

export function buildBalanceChangeNotificationPayload(params: {
  previousBalance: number | null;
  newBalance: number | null;
  hadPreviousSync: boolean;
  currency: string;
  newlyAddedTxs: Array<{
    direction: "credit" | "debit";
    amount: number;
    counterparty: string | null;
    operationType: string;
    rawDescription?: string | null;
    isPending?: boolean;
  }>;
}): BalanceChangeNotificationDraft | null {
  const { previousBalance, newBalance, hadPreviousSync, currency, newlyAddedTxs } = params;
  if (!hadPreviousSync || previousBalance === null || newBalance === null) {
    return null;
  }
  if (!Number.isFinite(previousBalance) || !Number.isFinite(newBalance)) {
    return null;
  }
  const prev = Number(previousBalance.toFixed(2));
  const next = Number(newBalance.toFixed(2));
  const delta = Number((next - prev).toFixed(2));
  const balanceChanged = Math.abs(delta) >= 0.01;
  if (!balanceChanged) {
    return null;
  }

  let summary: string | null = null;
  if (newlyAddedTxs.length > 0) {
    const fmtAmt = (val: number) =>
      val.toLocaleString("ro-RO", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    const parts = newlyAddedTxs
      .slice(-2)
      .reverse()
      .map((tx) => {
        const sign = tx.direction === "credit" ? "+" : "-";
        const posMerchant = !tx.counterparty
          ? extractCardMerchantFromRawDescription(tx.rawDescription)
          : null;
        const label =
          tx.counterparty ||
          posMerchant ||
          (tx.operationType === "comision"
            ? "Comision bancar"
            : tx.operationType === "card"
              ? "Plată Card POS"
              : tx.direction === "credit"
                ? "Încasare"
                : "Plată");
        return `${label} (${sign}${fmtAmt(tx.amount)} ${currency})`;
      });
    const extra =
      newlyAddedTxs.length > 2 ? ` + încă ${newlyAddedTxs.length - 2}` : "";
    summary = `${parts.join(" · ")}${extra}`.slice(0, 480);
  }

  return {
    previousBalance: prev,
    newBalance: next,
    deltaAmount: delta,
    newTxCount: newlyAddedTxs.length,
    summary,
  };
}

// ─── DER ASN.1 helpers for RFC-5280 Self-Signed X.509 v3 Certificate ──────────

function derEncodeLength(len: number): Buffer {
  if (len < 128) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derEncodeLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derWrap(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derWrap(0x31, Buffer.concat(items));
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mi = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  return derWrap(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
}

function derRdnAttr(oidBytes: number[], utf8Value: string): Buffer {
  const oid = derWrap(0x06, Buffer.from(oidBytes));
  const val = derWrap(0x0c, Buffer.from(utf8Value, "utf8"));
  return derSet([derSequence([oid, val])]);
}

export function generateEnableBankingKeyAndCert(commonName = "Smart Invoice PSD2"): {
  privateKeyPem: string;
  publicCertPem: string;
  fingerprintSha256: string;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });

  const privateKeyPem = privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();

  const versionExplicit = derWrap(0xa0, Buffer.from([0x02, 0x01, 0x02])); // v3 (2)
  const serialRaw = crypto.randomBytes(16);
  serialRaw[0] = (serialRaw[0] & 0x7f) | 0x01; // positive non-zero DER INTEGER
  const serialNumber = derWrap(0x02, serialRaw);

  // sha256WithRSAEncryption (1.2.840.113549.1.1.11) + NULL
  const sigAlg = derSequence([
    derWrap(0x06, Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b])),
    Buffer.from([0x05, 0x00]),
  ]);

  const cleanCn = String(commonName || "Smart Invoice PSD2").slice(0, 60);
  const nameSeq = derSequence([
    derRdnAttr([0x55, 0x04, 0x06], "RO"), // C=RO
    derRdnAttr([0x55, 0x04, 0x0a], "Smart Invoice"), // O=Smart Invoice
    derRdnAttr([0x55, 0x04, 0x03], cleanCn), // CN=...
  ]);

  const now = new Date(Date.now() - 5 * 60 * 1000);
  const notAfter = new Date(now.getTime() + 5 * 365 * 24 * 60 * 60 * 1000); // 5 years
  const validity = derSequence([derUtcTime(now), derUtcTime(notAfter)]);

  const spkiDer = publicKey.export({ type: "spki", format: "der" }) as Buffer;

  const tbsCert = derSequence([
    versionExplicit,
    serialNumber,
    sigAlg,
    nameSeq,
    validity,
    nameSeq,
    spkiDer,
  ]);

  const signature = crypto.sign("sha256", tbsCert, privateKey);
  const sigBitString = derWrap(0x03, Buffer.concat([Buffer.from([0x00]), signature]));

  const certDer = derSequence([tbsCert, sigAlg, sigBitString]);
  const b64 = certDer.toString("base64");
  const lines = b64.match(/.{1,64}/g) || [b64];
  const publicCertPem = `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;

  const x509 = new crypto.X509Certificate(publicCertPem);
  return {
    privateKeyPem,
    publicCertPem,
    fingerprintSha256: x509.fingerprint256,
  };
}

// ─── Enable Banking RS256 JWT & HTTP Client ───────────────────────────────────

export async function createEnableBankingJwt(
  creds: Pick<EnableBankingCredentials, "applicationId" | "privateKeyPem">,
  ttlSeconds = 3600
): Promise<string> {
  const cleanAppId = String(creds.applicationId || "").trim();
  const cleanPem = String(creds.privateKeyPem || "")
    .replace(/\\n/g, "\n")
    .trim();

  if (!cleanAppId || !cleanPem) {
    throw new Error("Lipsesc Application ID sau cheia privată RSA pentru Enable Banking.");
  }

  let keyObj: crypto.KeyObject;
  try {
    keyObj = crypto.createPrivateKey(cleanPem);
  } catch {
    throw new Error("Cheia privată RSA nu este un fișier PEM valid.");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: "enablebanking.com",
    aud: "api.enablebanking.com",
    iat: nowSec,
    exp: nowSec + Math.max(60, Math.min(86400, ttlSeconds)),
  })
    .setProtectedHeader({
      typ: "JWT",
      alg: "RS256",
      kid: cleanAppId,
    })
    .sign(keyObj);
}

async function enableBankingRequest<T = any>(
  creds: EnableBankingCredentials,
  method: "GET" | "POST" | "DELETE",
  endpointPath: string,
  options?: {
    body?: any;
    psuIp?: string | null;
    psuUserAgent?: string | null;
  }
): Promise<T> {
  const jwt = await createEnableBankingJwt(creds);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${jwt}`,
    Accept: "application/json",
  };
  if (options?.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  let cleanPsuIp = sanitizePublicPsuIp(options?.psuIp);
  if (!cleanPsuIp && (options?.psuIp || options?.psuUserAgent)) {
    // Localhost dev fallback: resolve machine's real outbound public IPv4 so interactive user clicks work locally too
    cleanPsuIp = await resolveOutboundPublicIpv4();
  }
  if (cleanPsuIp) {
    headers["Psu-Ip-Address"] = cleanPsuIp;
    if (options?.psuUserAgent) {
      headers["Psu-User-Agent"] = String(options.psuUserAgent).slice(0, 250);
    }
  }

  const res = await fetch(`${ENABLE_BANKING_API_BASE}${endpointPath}`, {
    method,
    headers,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const text = await res.text();
  let parsed: any = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }

  if (!res.ok) {
    const rawDetail =
      parsed?.detail ||
      parsed?.message ||
      parsed?.error_description ||
      parsed?.error ||
      (typeof parsed?.raw === "string" ? parsed.raw.slice(0, 200) : "") ||
      `HTTP ${res.status}`;
    const detail =
      typeof rawDetail === "string"
        ? rawDetail
        : Array.isArray(rawDetail)
          ? rawDetail
              .map((item: any) =>
                item?.msg
                  ? `${Array.isArray(item.loc) ? item.loc.join(".") + ": " : ""}${item.msg}`
                  : JSON.stringify(item)
              )
              .join("; ")
          : JSON.stringify(rawDetail);
    throw new Error(`Enable Banking API (${res.status}): ${detail}`);
  }

  return parsed as T;
}

let _cachedOutboundPublicIpv4: { ip: string | null; fetchedAt: number } | null = null;

async function resolveOutboundPublicIpv4(): Promise<string | null> {
  const THIRTY_MIN = 30 * 60 * 1000;
  if (
    _cachedOutboundPublicIpv4 &&
    Date.now() - _cachedOutboundPublicIpv4.fetchedAt < THIRTY_MIN
  ) {
    return _cachedOutboundPublicIpv4.ip;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const r = await fetch("https://api.ipify.org", { signal: controller.signal });
    if (r.ok) {
      const txt = (await r.text()).trim();
      const valid = sanitizePublicPsuIp(txt);
      if (valid) {
        _cachedOutboundPublicIpv4 = { ip: valid, fetchedAt: Date.now() };
        return valid;
      }
    }
  } catch {
    // ignore network timeout
  } finally {
    clearTimeout(timer);
  }
  return null;
}

function sanitizePublicPsuIp(rawIp?: string | null): string | null {
  if (!rawIp) return null;
  const parts = String(rawIp)
    .split(",")
    .map((s) => s.trim().replace(/^::ffff:/i, ""))
    .filter(Boolean);
  for (const ip of parts) {
    const lower = ip.toLowerCase();
    if (
      lower === "::1" ||
      lower === "localhost" ||
      lower.startsWith("127.") ||
      lower.startsWith("10.") ||
      lower.startsWith("192.168.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(lower) ||
      lower.startsWith("fe80:") ||
      lower.startsWith("fc") ||
      lower.startsWith("fd")
    ) {
      continue;
    }
    if (/^[0-9a-fA-F:.]{3,45}$/.test(ip)) {
      return ip;
    }
  }
  return null;
}

// ─── Signed OAuth State (HMAC-SHA256 CSRF Protection) ─────────────────────────

export function createOpenBankingOAuthState(tenantId: number): string {
  const nonce = crypto.randomBytes(12).toString("hex");
  const expiresAt = Date.now() + 30 * 60 * 1000; // 30 minutes for bank SCA approval
  const payload = `${tenantId}-${nonce}-${expiresAt}`;
  const sig = crypto
    .createHmac("sha256", getEffectiveJwtSecret())
    .update(payload)
    .digest("hex");
  return `${payload}.${sig}`;
}

export function verifyOpenBankingOAuthState(stateStr: string): {
  tenantId: number;
  nonce: string;
} | null {
  try {
    if (!stateStr) return null;
    const dotIdx = stateStr.lastIndexOf(".");
    if (dotIdx <= 0) return null;
    const payload = stateStr.slice(0, dotIdx);
    const sig = stateStr.slice(dotIdx + 1);
    const sep = payload.includes("-") ? "-" : ":";
    const [tStr, nonce, expStr] = payload.split(sep);
    const tenantId = parseInt(tStr, 10);
    const expiresAt = parseInt(expStr, 10);
    if (!Number.isFinite(tenantId) || tenantId <= 0 || !nonce || !Number.isFinite(expiresAt)) {
      return null;
    }
    if (Date.now() > expiresAt) return null;

    const expected = crypto
      .createHmac("sha256", getEffectiveJwtSecret())
      .update(payload)
      .digest("hex");
    if (
      sig.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(sig, "utf8"), Buffer.from(expected, "utf8"))
    ) {
      return null;
    }
    return { tenantId, nonce };
  } catch {
    return null;
  }
}

// ─── Database Schema Initialization ───────────────────────────────────────────

let _obTablesEnsured = false;

export async function ensureOpenBankingTables(db: any): Promise<void> {
  if (_obTablesEnsured || !db) return;
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS openBankingConfigs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenantId INT NOT NULL,
        provider VARCHAR(32) NOT NULL DEFAULT 'enable_banking',
        applicationId VARCHAR(128) NULL,
        privateKeyPem TEXT NULL,
        publicCertPem TEXT NULL,
        autoSyncEnabled TINYINT(1) NOT NULL DEFAULT 1,
        createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_ob_cfg_tenant (tenantId)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS openBankingConnections (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenantId INT NOT NULL,
        provider VARCHAR(32) NOT NULL DEFAULT 'enable_banking',
        state VARCHAR(180) NOT NULL,
        authorizationId VARCHAR(128) NULL,
        sessionId VARCHAR(128) NULL,
        aspspName VARCHAR(160) NOT NULL,
        aspspCountry VARCHAR(8) NOT NULL DEFAULT 'RO',
        psuType VARCHAR(24) NOT NULL DEFAULT 'business',
        status VARCHAR(24) NOT NULL DEFAULT 'pending',
        validUntil VARCHAR(40) NULL,
        returnPath VARCHAR(160) NOT NULL DEFAULT '/extrase-cont',
        lastSyncedAt TIMESTAMP NULL,
        lastError TEXT NULL,
        createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_ob_conn_state (state),
        INDEX idx_ob_conn_tenant (tenantId, status)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS openBankingAccounts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenantId INT NOT NULL,
        connectionId INT NOT NULL,
        accountUid VARCHAR(160) NOT NULL,
        iban VARCHAR(64) NULL,
        currency VARCHAR(10) NOT NULL DEFAULT 'RON',
        accountName VARCHAR(200) NULL,
        aspspName VARCHAR(160) NOT NULL,
        latestBalance DECIMAL(14, 2) NULL,
        balanceType VARCHAR(40) NULL,
        balanceUpdatedAt TIMESTAMP NULL,
        lastSyncedAt TIMESTAMP NULL,
        syncedTxCount INT NOT NULL DEFAULT 0,
        createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_ob_acc_tenant_uid (tenantId, accountUid),
        INDEX idx_ob_acc_conn (tenantId, connectionId)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS openBankingNotifications (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenantId INT NOT NULL,
        accountId INT NULL,
        statementId INT NULL,
        transactionId INT NULL,
        transactionIds VARCHAR(255) NULL,
        bankName VARCHAR(160) NOT NULL,
        iban VARCHAR(64) NULL,
        currency VARCHAR(12) NOT NULL DEFAULT 'RON',
        previousBalance DECIMAL(15, 2) NOT NULL,
        newBalance DECIMAL(15, 2) NOT NULL,
        deltaAmount DECIMAL(15, 2) NOT NULL,
        newTxCount INT NOT NULL DEFAULT 0,
        summary VARCHAR(500) NULL,
        isRead TINYINT(1) NOT NULL DEFAULT 0,
        createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_ob_notif_tenant_read (tenantId, isRead, id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    await db
      .execute(
        sql`ALTER TABLE openBankingNotifications ADD COLUMN transactionId INT NULL AFTER statementId`
      )
      .catch(() => {});
    await db
      .execute(
        sql`ALTER TABLE openBankingNotifications ADD COLUMN transactionIds VARCHAR(255) NULL AFTER transactionId`
      )
      .catch(() => {});

    _obTablesEnsured = true;
  } catch (err: any) {
    console.error("[OpenBanking] Failed to ensure tables:", err?.message || err);
  }
}

export async function resolveTenantEnableBankingCredentials(
  db: any,
  tenantId: number
): Promise<EnableBankingCredentials | null> {
  await ensureOpenBankingTables(db);
  const [rows]: any = await db.execute(
    sql`SELECT applicationId, privateKeyPem, publicCertPem FROM openBankingConfigs WHERE tenantId = ${tenantId} LIMIT 1`
  );
  const row = rows?.[0];
  if (
    row?.applicationId &&
    String(row.applicationId).trim() &&
    row?.privateKeyPem &&
    String(row.privateKeyPem).trim()
  ) {
    return {
      applicationId: String(row.applicationId).trim(),
      privateKeyPem: String(row.privateKeyPem).trim(),
      publicCertPem: row.publicCertPem ? String(row.publicCertPem) : null,
      source: "tenant",
    };
  }

  const envAppId = String(process.env.ENABLE_BANKING_APP_ID || "").trim();
  const envKey = String(process.env.ENABLE_BANKING_PRIVATE_KEY || "")
    .replace(/\\n/g, "\n")
    .trim();
  if (envAppId && envKey) {
    return {
      applicationId: envAppId,
      privateKeyPem: envKey,
      publicCertPem: null,
      source: "env",
    };
  }

  return null;
}

// ─── Bank Priority & ASPSP Discovery ──────────────────────────────────────────

const RO_BANK_PRIORITY: RegExp[] = [
  /unicredit/i,
  /transilvania|\bbt\b/i,
  /\bing\b/i,
  /\bbcr\b|comercial[aă]\s+rom[aâ]n[aă]/i,
  /raiffeisen/i,
  /\bbrd\b/i,
  /\bcec\b/i,
  /revolut/i,
  /salt\s+bank/i,
  /libra/i,
  /alpha\s+bank/i,
  /garanti/i,
  /wise/i,
];

function bankPriorityRank(name: string): number {
  for (let i = 0; i < RO_BANK_PRIORITY.length; i++) {
    if (RO_BANK_PRIORITY[i].test(name)) return i;
  }
  return 999;
}

const _aspspCache = new Map<string, { expiresAt: number; items: EnableBankingAspsp[] }>();

export async function listEnableBankingAspsps(
  creds: EnableBankingCredentials,
  country = "RO"
): Promise<EnableBankingAspsp[]> {
  const cleanCountry = String(country || "RO")
    .trim()
    .toUpperCase()
    .slice(0, 2);
  const cacheKey = `${creds.applicationId}:${cleanCountry}`;
  const cached = _aspspCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.items;
  }

  const res = await enableBankingRequest<{ aspsps?: any[] }>(
    creds,
    "GET",
    `/aspsps?country=${encodeURIComponent(cleanCountry)}`
  );

  const rawList = Array.isArray(res?.aspsps) ? res.aspsps : [];
  const mapped: EnableBankingAspsp[] = rawList
    .filter((a: any) => a && typeof a.name === "string" && a.name.trim())
    .map((a: any) => {
      const rawPsu: string[] = Array.isArray(a.psu_types) ? a.psu_types : ["business", "personal"];
      const psuTypes: Array<"business" | "personal"> = [];
      if (rawPsu.includes("business") || rawPsu.includes("corporate")) psuTypes.push("business");
      if (rawPsu.includes("personal") || rawPsu.includes("private")) psuTypes.push("personal");
      if (psuTypes.length === 0) psuTypes.push("business", "personal");

      const maxSec = Number(a.maximum_consent_validity);
      return {
        name: String(a.name).trim(),
        country: String(a.country || cleanCountry).trim().toUpperCase(),
        bic: a.bic ? String(a.bic).trim() : null,
        logo: a.logo ? String(a.logo).trim() : null,
        psuTypes,
        maxConsentValiditySeconds: Number.isFinite(maxSec) && maxSec > 0 ? maxSec : null,
      };
    })
    .sort((a, b) => {
      const rA = bankPriorityRank(a.name);
      const rB = bankPriorityRank(b.name);
      if (rA !== rB) return rA - rB;
      return a.name.localeCompare(b.name);
    });

  _aspspCache.set(cacheKey, {
    expiresAt: Date.now() + 15 * 60 * 1000,
    items: mapped,
  });
  return mapped;
}

// ─── Transaction Mapping & Deduplication ──────────────────────────────────────

function extractRemittanceStrings(rawRemit: any): string[] {
  if (!rawRemit) return [];
  if (typeof rawRemit === "string") return [rawRemit.trim()].filter(Boolean);
  if (Array.isArray(rawRemit)) {
    return rawRemit
      .map((x) => (typeof x === "string" ? x.trim() : ""))
      .filter(Boolean);
  }
  if (typeof rawRemit === "object") {
    const out: string[] = [];
    for (const k of ["unstructured", "structured", "reference"]) {
      const v = rawRemit[k];
      if (typeof v === "string" && v.trim()) out.push(v.trim());
      else if (Array.isArray(v)) {
        for (const item of v) {
          if (typeof item === "string" && item.trim()) out.push(item.trim());
        }
      }
    }
    return out;
  }
  return [];
}

function classifyPsd2OperationType(
  direction: "credit" | "debit",
  combinedText: string
): "incasare" | "plata" | "card" | "comision" | "schimb_valutar" {
  if (
    /\b(?:comision|package\s+fee|dobanda\s+aplicata|account\s+fee|monthly\s+fee|com\.\s*sent)\b/i.test(
      combinedText
    )
  ) {
    return "comision";
  }
  if (
    /\b(?:schimb\s+valutar|compensare\s+debit|fx\s+exchange|currency\s+exchange)\b/i.test(
      combinedText
    )
  ) {
    return "schimb_valutar";
  }
  if (
    direction === "debit" &&
    /\b(?:cumparare\s+prin\s+pos|\bpos\b|card\s+\d{4}|apple\s+pay|google\s+pay)\b/i.test(
      combinedText
    )
  ) {
    return "card";
  }
  return direction === "credit" ? "incasare" : "plata";
}

export function mapEnableBankingTransactions(
  rawTransactions: any[],
  accountMeta: {
    accountUid: string;
    currency: string;
    includePending?: boolean;
    todayIso?: string;
  }
): MappedPsd2Transaction[] {
  if (!Array.isArray(rawTransactions) || rawTransactions.length === 0) return [];
  const fallbackCur = String(accountMeta.currency || "RON").trim().toUpperCase();
  const includePending = Boolean(accountMeta.includePending);
  const fallbackToday =
    accountMeta.todayIso || new Date().toISOString().slice(0, 10);
  const mapped: MappedPsd2Transaction[] = [];
  const seenKeys = new Set<string>();

  for (const tx of rawTransactions) {
    if (!tx || typeof tx !== "object") continue;

    const status = String(
      tx.status || tx.transaction_status || "BOOK"
    )
      .trim()
      .toUpperCase();
    const isPending = status === "PDNG" || status === "PENDING";
    if (
      status === "CANC" ||
      status === "CNCL" ||
      status === "RJCT" ||
      status === "INFO"
    ) {
      continue;
    }
    if (isPending && !includePending) {
      continue;
    }

    const rawDateStr = String(
      tx.booking_date ||
        tx.bookingDate ||
        tx.value_date ||
        tx.valueDate ||
        tx.transaction_date ||
        tx.transactionDate ||
        tx.creation_date_time ||
        ""
    ).trim();
    const dateMatch = rawDateStr.match(/(\d{4}-\d{2}-\d{2})/);
    if (!dateMatch && !isPending) continue;
    const txDate = dateMatch ? dateMatch[1] : fallbackToday;

    const amtObj = tx.transaction_amount || {};
    const parsedAmt = parseFloat(String(amtObj.amount ?? tx.amount ?? "0").replace(",", "."));
    if (!Number.isFinite(parsedAmt) || parsedAmt === 0) continue;

    const indicator = String(tx.credit_debit_indicator || "").trim().toUpperCase();
    let direction: "credit" | "debit";
    if (indicator === "CRDT" || indicator === "CREDIT") {
      direction = "credit";
    } else if (indicator === "DBIT" || indicator === "DEBIT") {
      direction = "debit";
    } else {
      direction = parsedAmt < 0 ? "debit" : "credit";
    }

    const amount = Number(Math.abs(parsedAmt).toFixed(2));
    if (!(amount > 0)) continue;

    const currency = String(amtObj.currency || fallbackCur)
      .trim()
      .toUpperCase();

    const counterpartyParty =
      direction === "credit"
        ? tx.debtor || tx.creditor || null
        : tx.creditor || tx.debtor || null;
    const counterpartyAcc =
      direction === "credit"
        ? tx.debtor_account || tx.creditor_account || null
        : tx.creditor_account || tx.debtor_account || null;

    const counterparty = counterpartyParty?.name
      ? String(counterpartyParty.name).trim().slice(0, 255)
      : null;
    const counterpartyIban = counterpartyAcc?.iban
      ? String(counterpartyAcc.iban).replace(/\s+/g, "").toUpperCase().slice(0, 64)
      : null;
    const counterpartyBank = counterpartyIban
      ? detectBankFromIban(counterpartyIban)
      : counterpartyAcc?.bic
        ? String(counterpartyAcc.bic).trim().slice(0, 150)
        : null;

    const remitLines = extractRemittanceStrings(tx.remittance_information);
    if (tx.additional_information && typeof tx.additional_information === "string") {
      const add = tx.additional_information.trim();
      if (add && !remitLines.includes(add)) remitLines.push(add);
    }

    const reference = remitLines.length > 0 ? remitLines.join(" · ").slice(0, 500) : null;
    const descParts = [
      counterparty || "",
      counterpartyIban ? `CONT ${counterpartyIban}` : "",
      remitLines.join(" "),
    ].filter(Boolean);
    const rawDescription =
      descParts.join(" — ") ||
      `${direction === "credit" ? "Încasare" : "Plată"} PSD2 ${amount.toFixed(2)} ${currency}`;

    // Extract partner CUI from party identification or remittance text
    let counterpartyCui: string | null = null;
    const partyTaxId =
      counterpartyParty?.identification ||
      counterpartyParty?.tax_identification ||
      counterpartyParty?.organisation_id ||
      "";
    if (typeof partyTaxId === "string" && /^(?:RO)?\d{4,10}$/i.test(partyTaxId.trim())) {
      counterpartyCui = partyTaxId.trim().toUpperCase();
    } else {
      const cuiInText = `${reference || ""} ${rawDescription}`.match(
        /\b(?:CUI|CIF)\s*[:.]?\s*((?:RO)?\d{4,10})\b/i
      );
      if (cuiInText) counterpartyCui = cuiInText[1].toUpperCase();
    }

    let runningBalance: number | null = null;
    const balAfter =
      tx.balance_after_transaction?.balance_amount?.amount ??
      tx.balance_after_transaction?.amount;
    if (balAfter !== undefined && balAfter !== null) {
      const bNum = parseFloat(String(balAfter).replace(",", "."));
      if (Number.isFinite(bNum)) runningBalance = Number(bNum.toFixed(2));
    }

    const rawExtId = String(tx.entry_reference || tx.transaction_id || "").trim();
    const fallbackHash = crypto
      .createHash("sha256")
      .update(
        `${accountMeta.accountUid}|${txDate}|${direction}|${amount.toFixed(2)}|${
          counterparty || ""
        }|${reference || ""}|${mapped.length}`
      )
      .digest("hex")
      .slice(0, 28);
    const externalId = (rawExtId || fallbackHash).slice(0, 85);

    const operationType = classifyPsd2OperationType(direction, rawDescription);
    const opRef = isPending ? `psd2-pdng:${externalId}` : `psd2:${externalId}`;
    const dedupKey = `${isPending ? "P" : "B"}|${externalId}|${txDate}|${direction}|${amount.toFixed(2)}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    mapped.push({
      externalId,
      txDate,
      currency,
      direction,
      operationType,
      amount,
      debit: direction === "debit" ? amount : null,
      credit: direction === "credit" ? amount : null,
      runningBalance,
      counterparty,
      counterpartyCui,
      counterpartyIban,
      counterpartyBank,
      reference,
      operationRef: opRef,
      rawDescription,
      isPending,
    });
  }

  // If a pending item has the exact same (txDate, direction, amount, counterparty/description) as a booked item, drop the pending duplicate
  const bookedSigs = new Set(
    mapped
      .filter((m) => !m.isPending)
      .map((m) => `${m.txDate}|${m.direction}|${m.amount.toFixed(2)}|${m.externalId}`)
  );
  const deduped = mapped.filter(
    (m) =>
      !m.isPending ||
      !bookedSigs.has(`${m.txDate}|${m.direction}|${m.amount.toFixed(2)}|${m.externalId}`)
  );

  deduped.sort((a, b) => a.txDate.localeCompare(b.txDate));
  return deduped;
}

export interface DailyPsd2BalanceSummary {
  openingBalance: number | null;
  closingBalance: number | null;
  totalDebit: number;
  totalCredit: number;
}

/**
 * Computes exact daily openingBalance, closingBalance, and per-transaction runningBalance
 * across all settled PSD2 transactions of an account.
 *
 * Primary anchor: `latestBalance` (live account balance after the latest booked day), walking backwards.
 * Fallback anchor (if `latestBalance` is unavailable): `priorClosingBalance` before the first day, walking forwards.
 */
export function computeDailyPsd2Balances(
  allTransactions: MappedPsd2Transaction[],
  latestBalance: number | null,
  priorClosingBalance: number | null = null
): Map<string, DailyPsd2BalanceSummary> {
  const round2 = (n: number) => Number((Math.round((n + Number.EPSILON) * 100) / 100).toFixed(2));
  const byDay = new Map<string, MappedPsd2Transaction[]>();
  for (const tx of allTransactions) {
    const bucket = byDay.get(tx.txDate) || [];
    bucket.push(tx);
    byDay.set(tx.txDate, bucket);
  }

  const sortedDays = Array.from(byDay.keys()).sort();
  const summaries = new Map<string, DailyPsd2BalanceSummary>();
  if (sortedDays.length === 0) return summaries;

  if (latestBalance !== null && Number.isFinite(latestBalance)) {
    let cursorClosing = round2(latestBalance);
    for (let i = sortedDays.length - 1; i >= 0; i--) {
      const dayKey = sortedDays[i];
      const dayTxs = byDay.get(dayKey) || [];
      const totalDebit = round2(dayTxs.reduce((s, t) => s + (t.debit || 0), 0));
      const totalCredit = round2(dayTxs.reduce((s, t) => s + (t.credit || 0), 0));
      const dayClosing = cursorClosing;
      const dayOpening = round2(dayClosing - totalCredit + totalDebit);

      let run = dayOpening;
      for (const tx of dayTxs) {
        run = round2(run + (tx.credit || 0) - (tx.debit || 0));
        if (tx.runningBalance === null || !Number.isFinite(tx.runningBalance)) {
          tx.runningBalance = run;
        }
      }

      summaries.set(dayKey, {
        openingBalance: dayOpening,
        closingBalance: dayClosing,
        totalDebit,
        totalCredit,
      });
      cursorClosing = dayOpening;
    }
    return summaries;
  }

  if (priorClosingBalance !== null && Number.isFinite(priorClosingBalance)) {
    let cursorOpening = round2(priorClosingBalance);
    for (const dayKey of sortedDays) {
      const dayTxs = byDay.get(dayKey) || [];
      const totalDebit = round2(dayTxs.reduce((s, t) => s + (t.debit || 0), 0));
      const totalCredit = round2(dayTxs.reduce((s, t) => s + (t.credit || 0), 0));
      const dayOpening = cursorOpening;

      let run = dayOpening;
      for (const tx of dayTxs) {
        run = round2(run + (tx.credit || 0) - (tx.debit || 0));
        if (tx.runningBalance === null || !Number.isFinite(tx.runningBalance)) {
          tx.runningBalance = run;
        }
      }

      const dayClosing = round2(dayOpening + totalCredit - totalDebit);
      summaries.set(dayKey, {
        openingBalance: dayOpening,
        closingBalance: dayClosing,
        totalDebit,
        totalCredit,
      });
      cursorOpening = dayClosing;
    }
    return summaries;
  }

  for (const dayKey of sortedDays) {
    const dayTxs = byDay.get(dayKey) || [];
    const totalDebit = round2(dayTxs.reduce((s, t) => s + (t.debit || 0), 0));
    const totalCredit = round2(dayTxs.reduce((s, t) => s + (t.credit || 0), 0));
    const lastRun =
      dayTxs.length > 0 ? dayTxs[dayTxs.length - 1].runningBalance : null;
    const dayClosing =
      lastRun !== null && Number.isFinite(lastRun) ? round2(lastRun) : null;
    const dayOpening =
      dayClosing !== null ? round2(dayClosing - totalCredit + totalDebit) : null;
    summaries.set(dayKey, {
      openingBalance: dayOpening,
      closingBalance: dayClosing,
      totalDebit,
      totalCredit,
    });
  }
  return summaries;
}

// ─── Authorization & Sync Orchestration ───────────────────────────────────────

export async function startEnableBankingAuthorization(opts: {
  db: any;
  tenantId: number;
  aspspName: string;
  aspspCountry: string;
  psuType: "business" | "personal";
  redirectOrigin: string;
  returnPath?: string;
  consentDays?: number;
  psuIp?: string | null;
  psuUserAgent?: string | null;
}): Promise<{ url: string; state: string; connectionId: number }> {
  const { db, tenantId } = opts;
  await ensureOpenBankingTables(db);

  const creds = await resolveTenantEnableBankingCredentials(db, tenantId);
  if (!creds) {
    throw new Error(
      "Configurează mai întâi Application ID și certificatul RSA pentru Enable Banking."
    );
  }

  const cleanCountry = String(opts.aspspCountry || "RO")
    .trim()
    .toUpperCase()
    .slice(0, 2);
  const cleanBank = String(opts.aspspName || "").trim();
  if (!cleanBank) {
    throw new Error("Selectează o bancă.");
  }

  // Clamp consent validity safely below the bank's maximum_consent_validity to prevent CONSENT_VALIDITY_EXCEEDED
  let requestedSeconds = Math.max(1, Math.min(180, opts.consentDays || 90)) * 86400;
  try {
    const banks = await listEnableBankingAspsps(creds, cleanCountry);
    const matchedAspsp = banks.find(
      (b) => b.name.toLowerCase() === cleanBank.toLowerCase()
    );
    if (matchedAspsp?.maxConsentValiditySeconds) {
      // Subtract 10 minutes safety margin from bank's maximum validity
      const safeMax = Math.max(3600, matchedAspsp.maxConsentValiditySeconds - 600);
      if (requestedSeconds > safeMax) {
        requestedSeconds = safeMax;
      }
    }
  } catch {
    // Fallback to 89 days if /aspsps lookup fails
    requestedSeconds = Math.min(requestedSeconds, 89 * 86400);
  }

  const validUntilIso = new Date(Date.now() + requestedSeconds * 1000).toISOString();
  const state = createOpenBankingOAuthState(tenantId);
  const cleanOrigin = String(opts.redirectOrigin || "").replace(/\/+$/, "");
  const redirectUrl = `${cleanOrigin}/api/open-banking/callback`;
  const safeReturnPath =
    opts.returnPath && opts.returnPath.startsWith("/")
      ? opts.returnPath.slice(0, 150)
      : "/extrase-cont";

  const authPayload = {
    access: {
      balances: true,
      transactions: true,
      valid_until: validUntilIso,
    },
    aspsp: {
      name: cleanBank,
      country: cleanCountry,
    },
    state,
    redirect_url: redirectUrl,
    psu_type: opts.psuType === "personal" ? "personal" : "business",
  };

  const authRes = await enableBankingRequest<{
    url?: string;
    authorization_id?: string;
  }>(creds, "POST", "/auth", {
    body: authPayload,
    psuIp: opts.psuIp,
    psuUserAgent: opts.psuUserAgent,
  });

  if (!authRes?.url) {
    throw new Error("Enable Banking nu a returnat URL-ul de autorizare bancară.");
  }

  const [ins]: any = await db.execute(sql`
    INSERT INTO openBankingConnections (
      tenantId, provider, state, authorizationId, aspspName, aspspCountry,
      psuType, status, validUntil, returnPath
    ) VALUES (
      ${tenantId}, 'enable_banking', ${state}, ${authRes.authorization_id || null},
      ${cleanBank}, ${cleanCountry}, ${opts.psuType}, 'pending',
      ${validUntilIso}, ${safeReturnPath}
    )
  `);

  return {
    url: authRes.url,
    state,
    connectionId: Number(ins?.insertId || 0),
  };
}

export async function completeEnableBankingCallback(opts: {
  code?: string | null;
  state?: string | null;
  error?: string | null;
  errorDescription?: string | null;
  psuIp?: string | null;
  psuUserAgent?: string | null;
}): Promise<{
  returnPath: string;
  success: boolean;
  errorMessage?: string;
  accountsCount?: number;
  syncedTransactions?: number;
  autoReconciledInvoices?: number;
}> {
  const db = await getDb();
  if (!db) {
    return {
      returnPath: "/extrase-cont",
      success: false,
      errorMessage: "Baza de date indisponibilă.",
    };
  }
  await ensureOpenBankingTables(db);

  const rawState = String(opts.state || "").trim();
  const verifiedState = verifyOpenBankingOAuthState(rawState);
  if (!verifiedState) {
    return {
      returnPath: "/extrase-cont",
      success: false,
      errorMessage: "Sesiunea de autorizare PSD2 a expirat sau este invalidă.",
    };
  }

  const { tenantId } = verifiedState;
  const [connRows]: any = await db.execute(
    sql`SELECT * FROM openBankingConnections WHERE tenantId = ${tenantId} AND state = ${rawState} LIMIT 1`
  );
  const conn = connRows?.[0];
  if (!conn) {
    return {
      returnPath: "/extrase-cont",
      success: false,
      errorMessage: "Cererea de conectare bancară nu a fost găsită.",
    };
  }

  const returnPath = String(conn.returnPath || "/extrase-cont");

  if (opts.error) {
    const msg = String(opts.errorDescription || opts.error).slice(0, 300);
    await db.execute(
      sql`UPDATE openBankingConnections SET status = 'error', lastError = ${msg} WHERE id = ${conn.id} AND tenantId = ${tenantId}`
    );
    return {
      returnPath,
      success: false,
      errorMessage: msg,
    };
  }

  const code = String(opts.code || "").trim();
  if (!code) {
    return {
      returnPath,
      success: false,
      errorMessage: "Codul de autorizare bancară lipsește din callback.",
    };
  }

  const creds = await resolveTenantEnableBankingCredentials(db, tenantId);
  if (!creds) {
    return {
      returnPath,
      success: false,
      errorMessage: "Credențialele Enable Banking nu sunt configurate.",
    };
  }

  try {
    const sessionRes = await enableBankingRequest<{
      session_id?: string;
      accounts?: any[];
      aspsp?: { name?: string; country?: string };
      access?: { valid_until?: string };
    }>(creds, "POST", "/sessions", {
      body: { code },
      psuIp: opts.psuIp,
      psuUserAgent: opts.psuUserAgent,
    });

    const sessionId = String(sessionRes?.session_id || "").trim();
    if (!sessionId) {
      throw new Error("Enable Banking nu a returnat session_id.");
    }

    const validUntil =
      sessionRes?.access?.valid_until || conn.validUntil || null;
    const aspspName = sessionRes?.aspsp?.name || conn.aspspName;

    await db.execute(sql`
      UPDATE openBankingConnections
      SET sessionId = ${sessionId},
          status = 'active',
          aspspName = ${aspspName},
          validUntil = ${validUntil},
          lastError = NULL
      WHERE id = ${conn.id} AND tenantId = ${tenantId}
    `);

    const accounts = Array.isArray(sessionRes?.accounts) ? sessionRes.accounts : [];
    for (const acc of accounts) {
      const uid = String(acc?.uid || acc?.account_id?.uid || "").trim();
      if (!uid) continue;
      const rawIban =
        acc?.account_id?.iban ||
        acc?.iban ||
        acc?.account_id?.other?.identification ||
        null;
      const iban = rawIban
        ? String(rawIban).replace(/\s+/g, "").toUpperCase().slice(0, 64)
        : null;
      const currency = String(acc?.currency || "RON")
        .trim()
        .toUpperCase()
        .slice(0, 10);
      const accountName = String(
        acc?.name || acc?.details || acc?.product || aspspName
      )
        .trim()
        .slice(0, 200);

      await db.execute(sql`
        INSERT INTO openBankingAccounts (
          tenantId, connectionId, accountUid, iban, currency, accountName, aspspName
        ) VALUES (
          ${tenantId}, ${conn.id}, ${uid}, ${iban}, ${currency}, ${accountName}, ${aspspName}
        )
        ON DUPLICATE KEY UPDATE
          connectionId = VALUES(connectionId),
          iban = COALESCE(VALUES(iban), iban),
          currency = VALUES(currency),
          accountName = VALUES(accountName),
          aspspName = VALUES(aspspName)
      `);
    }

    const syncRes = await syncOpenBankingConnection(db, tenantId, Number(conn.id), {
      daysBack: 90,
      psuIp: opts.psuIp,
      psuUserAgent: opts.psuUserAgent,
    });

    return {
      returnPath,
      success: true,
      accountsCount: accounts.length,
      syncedTransactions: syncRes.importedTransactions,
      autoReconciledInvoices: syncRes.autoReconciledInvoices,
    };
  } catch (err: any) {
    const errMsg = String(err?.message || "Eroare la activarea sesiunii PSD2").slice(0, 400);
    await db.execute(
      sql`UPDATE openBankingConnections SET status = 'error', lastError = ${errMsg} WHERE id = ${conn.id} AND tenantId = ${tenantId}`
    );
    return {
      returnPath,
      success: false,
      errorMessage: errMsg,
    };
  }
}

export async function syncOpenBankingConnection(
  db: any,
  tenantId: number,
  connectionId?: number,
  options?: {
    daysBack?: number;
    psuIp?: string | null;
    psuUserAgent?: string | null;
    isBackgroundCron?: boolean;
  }
): Promise<{
  syncedAccounts: number;
  importedTransactions: number;
  newTransactions: number;
  skippedManualDuplicates: number;
  autoReconciledInvoices: number;
}> {
  await ensureOpenBankingTables(db);
  await ensureBankStatementsTable(db);
  await ensureBankStatementTransactionsTable(db);

  const creds = await resolveTenantEnableBankingCredentials(db, tenantId);
  if (!creds) {
    throw new Error("Credențialele Enable Banking nu sunt configurate.");
  }

  const [connRows]: any = connectionId
    ? await db.execute(
        sql`SELECT *, TIMESTAMPDIFF(MINUTE, lastSyncedAt, NOW()) AS minsSinceLastSync FROM openBankingConnections WHERE tenantId = ${tenantId} AND id = ${connectionId} AND status = 'active'`
      )
    : await db.execute(
        sql`SELECT *, TIMESTAMPDIFF(MINUTE, lastSyncedAt, NOW()) AS minsSinceLastSync FROM openBankingConnections WHERE tenantId = ${tenantId} AND status = 'active'`
      );

  const connections: any[] = connRows || [];
  if (connections.length === 0) {
    return {
      syncedAccounts: 0,
      importedTransactions: 0,
      newTransactions: 0,
      skippedManualDuplicates: 0,
      autoReconciledInvoices: 0,
    };
  }

  const [beforeCountRows]: any = await db.execute(sql`
    SELECT COUNT(*) AS cnt
    FROM bankStatementTransactions tx
    INNER JOIN bankStatements bs
      ON bs.id = tx.statementId AND bs.tenantId = tx.tenantId
    WHERE tx.tenantId = ${tenantId}
      AND LOWER(COALESCE(bs.fileType, '')) = 'psd2'
  `);
  const psd2TxCountBefore = Number(beforeCountRows?.[0]?.cnt || 0);

  // Load manually uploaded PDF/MT940/CSV transactions so PSD2 sync never duplicates transactions already uploaded as PDFs
  const [manualTxRows]: any = await db.execute(sql`
    SELECT
      tx.txDate,
      tx.direction,
      tx.amount,
      COALESCE(bs.currency, tx.currency, 'RON') AS currency,
      COALESCE(bs.iban, tx.accountIban, '') AS accountIban
    FROM bankStatementTransactions tx
    INNER JOIN bankStatements bs
      ON bs.id = tx.statementId AND bs.tenantId = tx.tenantId
    WHERE tx.tenantId = ${tenantId}
      AND LOWER(COALESCE(bs.fileType, 'pdf')) != 'psd2'
  `);

  const manualSigsWithIban = new Set<string>();
  const manualSigsNoIban = new Set<string>();
  for (const m of manualTxRows || []) {
    const cleanIban = String(m.accountIban || "").replace(/\s+/g, "").toUpperCase();
    const cur = String(m.currency || "RON").trim().toUpperCase();
    const amt = Number(m.amount || 0).toFixed(2);
    const dir = String(m.direction || "debit");
    const dt = String(m.txDate || "");
    if (cleanIban) {
      manualSigsWithIban.add(`${cleanIban}|${cur}|${dt}|${dir}|${amt}`);
    } else {
      manualSigsNoIban.add(`${cur}|${dt}|${dir}|${amt}`);
    }
  }

  const daysBack = Math.max(7, Math.min(365, options?.daysBack || 90));
  const dateFrom = new Date(Date.now() - daysBack * 86_400_000)
    .toISOString()
    .slice(0, 10);

  let syncedAccounts = 0;
  let importedTransactions = 0;
  let skippedManualDuplicates = 0;

  for (const conn of connections) {
    if (
      options?.isBackgroundCron &&
      conn.lastSyncedAt &&
      conn.minsSinceLastSync !== null &&
      conn.minsSinceLastSync !== undefined &&
      Number(conn.minsSinceLastSync) >= 0 &&
      Number(conn.minsSinceLastSync) < 170
    ) {
      console.info(
        `[OpenBanking Cron] Connection ${conn.id} (${conn.aspspName}) already synced ${conn.minsSinceLastSync}m ago; skipping headless call to preserve 4/day PSD2 background quota.`
      );
      continue;
    }

    const [accRows]: any = await db.execute(
      sql`SELECT * FROM openBankingAccounts WHERE tenantId = ${tenantId} AND connectionId = ${conn.id}`
    );
    const accounts: any[] = accRows || [];

    try {
      for (const acc of accounts) {
        const uid = String(acc.accountUid || "").trim();
        if (!uid) continue;

        // 1. Fetch latest account balance
        const previousBalance: number | null =
          acc.latestBalance !== null &&
          acc.latestBalance !== undefined &&
          Number.isFinite(Number(acc.latestBalance))
            ? Number(acc.latestBalance)
            : null;
        const hadPreviousSync = Boolean(acc.lastSyncedAt);
        let latestBalance: number | null = previousBalance;
        let balanceType: string | null = acc.balanceType || null;

        try {
          const balRes = await enableBankingRequest<{ balances?: any[] }>(
            creds,
            "GET",
            `/accounts/${encodeURIComponent(uid)}/balances`,
            { psuIp: options?.psuIp, psuUserAgent: options?.psuUserAgent }
          );
          const balList = Array.isArray(balRes?.balances) ? balRes.balances : [];
          const priorityTypes = [
            "CLBD",
            "ClosingBooked",
            "ITBD",
            "InterimBooked",
            "XPCD",
            "Expected",
            "ITAV",
            "InterimAvailable",
          ];
          let preferred: any = null;
          for (const pType of priorityTypes) {
            const match = balList.find(
              (b: any) =>
                String(b?.balance_type || "").trim().toLowerCase() ===
                pType.toLowerCase()
            );
            if (match) {
              preferred = match;
              break;
            }
          }
          if (!preferred) preferred = balList[0];
          const rawBal =
            preferred?.balance_amount?.amount ?? preferred?.amount ?? null;
          if (rawBal !== null && rawBal !== undefined) {
            const parsedBal = parseFloat(String(rawBal).replace(",", "."));
            if (Number.isFinite(parsedBal)) {
              latestBalance = Number(parsedBal.toFixed(2));
              balanceType = String(preferred?.balance_type || "CLBD").slice(0, 40);
            }
          }
        } catch (balErr: any) {
          const balMsg = String(balErr?.message || balErr || "");
          if (
            options?.isBackgroundCron &&
            /429|too many|rate.?limit|quota|frequency/i.test(balMsg)
          ) {
            throw balErr;
          }
          console.warn(
            `[OpenBanking] Balance fetch warning for ${uid}:`,
            balMsg
          );
        }

        // 2. Fetch booked transactions (with continuation_key pagination)
        const allRawTxs: any[] = [];
        let continuationKey: string | null = null;
        for (let page = 0; page < 20; page++) {
          const qs = new URLSearchParams({ date_from: dateFrom });
          if (continuationKey) qs.set("continuation_key", continuationKey);
          const txRes = await enableBankingRequest<{
            transactions?: any[];
            continuation_key?: string | null;
          }>(
            creds,
            "GET",
            `/accounts/${encodeURIComponent(uid)}/transactions?${qs.toString()}`,
            { psuIp: options?.psuIp, psuUserAgent: options?.psuUserAgent }
          );
          if (Array.isArray(txRes?.transactions)) {
            allRawTxs.push(...txRes.transactions);
          }
          const nextKey = txRes?.continuation_key
            ? String(txRes.continuation_key).trim()
            : "";
          if (!nextKey || nextKey === continuationKey) break;
          continuationKey = nextKey;
        }

        const hasPendingInDefault = allRawTxs.some((t: any) => {
          const st = String(
            t?.status || t?.transaction_status || ""
          )
            .trim()
            .toUpperCase();
          return st === "PDNG" || st === "PENDING";
        });
        const balanceDeltaExists =
          hadPreviousSync &&
          previousBalance !== null &&
          latestBalance !== null &&
          Math.abs(latestBalance - previousBalance) >= 0.01;
        const isAvailableBalanceType = /^(?:XPCD|ITAV|EXPECTED|INTERIMAVAILABLE)$/i.test(
          String(balanceType || "").trim()
        );

        if (
          !hasPendingInDefault &&
          (Boolean(options?.psuIp) || balanceDeltaExists || isAvailableBalanceType)
        ) {
          try {
            const pdngFromDate = new Date(Date.now() - 14 * 86400 * 1000)
              .toISOString()
              .slice(0, 10);
            const pdngQs = new URLSearchParams({
              date_from: pdngFromDate < dateFrom ? dateFrom : pdngFromDate,
              transaction_status: "PDNG",
            });
            const pdngRes = await enableBankingRequest<{
              transactions?: any[];
            }>(
              creds,
              "GET",
              `/accounts/${encodeURIComponent(uid)}/transactions?${pdngQs.toString()}`,
              { psuIp: options?.psuIp, psuUserAgent: options?.psuUserAgent }
            );
            if (Array.isArray(pdngRes?.transactions)) {
              for (const ptx of pdngRes.transactions) {
                if (ptx && typeof ptx === "object") {
                  allRawTxs.push({
                    ...ptx,
                    status: ptx.status || ptx.transaction_status || "PDNG",
                  });
                }
              }
            }
          } catch {
            // Bank ASPSP may not support transaction_status=PDNG; safely proceed with booked list
          }
        }

        const todayBucharestIso = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Europe/Bucharest",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date());

        const mappedTxs = mapEnableBankingTransactions(allRawTxs, {
          accountUid: uid,
          currency: acc.currency || "RON",
          includePending: true,
          todayIso: todayBucharestIso,
        });

        const cleanAccIban = String(acc.iban || "").replace(/\s+/g, "").toUpperCase();
        const accCur = String(acc.currency || "RON").trim().toUpperCase();
        const bankDisplayName =
          (cleanAccIban ? detectBankFromIban(cleanAccIban) : null) ||
          String(acc.aspspName || conn.aspspName || "Bancă PSD2");

        // Snapshot existing operationRefs before refreshing transient PDNG rows so notifications don't re-count unchanged pending holds
        const accountStmtPrefix = `psd2-${tenantId}-${uid.slice(0, 40)}-`;
        const [prevPdngRows]: any = await db.execute(sql`
          SELECT tx.operationRef
          FROM bankStatementTransactions tx
          INNER JOIN bankStatements bs
            ON bs.id = tx.statementId AND bs.tenantId = tx.tenantId
          WHERE tx.tenantId = ${tenantId}
            AND bs.fileKey LIKE ${`${accountStmtPrefix}%`}
            AND tx.operationRef LIKE 'psd2-pdng:%'
        `);
        const previouslySeenPendingRefs = new Set<string>(
          (prevPdngRows || []).map((r: any) => String(r.operationRef || ""))
        );

        // Remove transient `psd2-pdng:%` rows for this PSD2 account before re-inserting active pending holds (prevents duplicates once settled as BOOK)
        await db.execute(sql`
          DELETE tx FROM bankStatementTransactions tx
          INNER JOIN bankStatements bs
            ON bs.id = tx.statementId AND bs.tenantId = tx.tenantId
          WHERE tx.tenantId = ${tenantId}
            AND bs.fileKey LIKE ${`${accountStmtPrefix}%`}
            AND tx.operationRef LIKE 'psd2-pdng:%'
        `);

        // Clean up any legacy monthly-lumped PSD2 containers (psd2-<tid>-<uid>-YYYY-MM) before writing daily statements
        const legacyMonthlyPrefix = `psd2-${tenantId}-${uid.slice(0, 40)}-`;
        const [legacyRows]: any = await db.execute(sql`
          SELECT id, fileKey
          FROM bankStatements
          WHERE tenantId = ${tenantId}
            AND fileKey LIKE ${`${legacyMonthlyPrefix}%`}
        `);
        const legacyMonthlyIds = (legacyRows || [])
          .filter((r: any) => /^psd2-\d+-.+-\d{4}-\d{2}$/.test(String(r.fileKey || "")))
          .map((r: any) => Number(r.id))
          .filter(Boolean);
        if (legacyMonthlyIds.length > 0) {
          await rollbackReconciliationsForStatements(db, tenantId, legacyMonthlyIds);
          await db
            .delete(bankStatements)
            .where(
              and(
                eq(bankStatements.tenantId, tenantId),
                inArray(bankStatements.id, legacyMonthlyIds)
              )
            );
          for (const lid of legacyMonthlyIds) {
            await db.execute(
              sql`DELETE FROM bankStatementTransactions WHERE tenantId = ${tenantId} AND statementId = ${lid}`
            );
          }
        }

        // Compute continuous daily openingBalance, closingBalance, and per-transaction runningBalance
        // across ALL booked transactions before skipping manually uploaded PDF duplicates
        let priorClosingBalance: number | null = null;
        if (latestBalance === null && mappedTxs.length > 0 && cleanAccIban) {
          const earliestMappedDay = mappedTxs[0].txDate;
          const [priorRows]: any = await db.execute(sql`
            SELECT closingBalance
            FROM bankStatements
            WHERE tenantId = ${tenantId}
              AND REPLACE(UPPER(COALESCE(iban, '')), ' ', '') = ${cleanAccIban}
              AND UPPER(COALESCE(currency, 'RON')) = ${accCur}
              AND closingBalance IS NOT NULL
              AND COALESCE(periodEnd, CONCAT(statementMonth, '-31')) < ${earliestMappedDay}
            ORDER BY COALESCE(periodEnd, CONCAT(statementMonth, '-31')) DESC, id DESC
            LIMIT 1
          `);
          const rawPrior = priorRows?.[0]?.closingBalance;
          if (rawPrior !== null && rawPrior !== undefined && Number.isFinite(Number(rawPrior))) {
            priorClosingBalance = Number(Number(rawPrior).toFixed(2));
          }
        }
        const dailyBalanceMap = computeDailyPsd2Balances(
          mappedTxs,
          latestBalance,
          priorClosingBalance
        );

        // Filter out transactions already present in manually uploaded PDF statements, grouping 1 statement per banking day (YYYY-MM-DD)
        const filteredByDay = new Map<string, MappedPsd2Transaction[]>();
        for (const mtx of mappedTxs) {
          const amtStr = mtx.amount.toFixed(2);
          const isDupOfManual =
            (cleanAccIban &&
              manualSigsWithIban.has(
                `${cleanAccIban}|${mtx.currency}|${mtx.txDate}|${mtx.direction}|${amtStr}`
              )) ||
            manualSigsNoIban.has(
              `${mtx.currency}|${mtx.txDate}|${mtx.direction}|${amtStr}`
            );

          if (isDupOfManual) {
            skippedManualDuplicates++;
            continue;
          }

          const dayKey = mtx.txDate; // YYYY-MM-DD (1 extras individual per zi cu mișcări, identic cu extrasele bancare zilnice)
          const bucket = filteredByDay.get(dayKey) || [];
          bucket.push(mtx);
          filteredByDay.set(dayKey, bucket);
        }

        const sortedDays = Array.from(filteredByDay.keys()).sort();

        // Remove any daily PSD2 statements of this account that became empty after a temporary PDNG hold moved to a different BOOK date
        const [acctDailyStmts]: any = await db.execute(sql`
          SELECT id, periodStart
          FROM bankStatements
          WHERE tenantId = ${tenantId}
            AND fileKey LIKE ${`${accountStmtPrefix}%`}
        `);
        const activeDaySet = new Set(sortedDays);
        const orphanEmptyStmtIds = (acctDailyStmts || [])
          .filter((r: any) => !activeDaySet.has(String(r.periodStart || "")))
          .map((r: any) => Number(r.id))
          .filter(Boolean);
        for (const oid of orphanEmptyStmtIds) {
          const [remCntRows]: any = await db.execute(
            sql`SELECT COUNT(*) AS cnt FROM bankStatementTransactions WHERE tenantId = ${tenantId} AND statementId = ${oid}`
          );
          if (Number(remCntRows?.[0]?.cnt || 0) === 0) {
            await db
              .delete(bankStatements)
              .where(
                and(
                  eq(bankStatements.id, oid),
                  eq(bankStatements.tenantId, tenantId)
                )
              );
          }
        }

        // Upsert 1 PSD2 statement per (accountUid, YYYY-MM-DD) + its transactions
        let accountImportedCount = 0;
        const newlyAddedAccountTxs: MappedPsd2Transaction[] = [];
        const newlyAddedOperationRefs: string[] = [];
        let latestChangedStatementId: number | null = null;
        for (const dayKey of sortedDays) {
          const dayTxs = filteredByDay.get(dayKey) || [];
          const monthKey = dayKey.slice(0, 7);
          const psd2FileKey = `psd2-${tenantId}-${uid.slice(0, 40)}-${dayKey}`;
          const [existingStmts]: any = await db.execute(
            sql`SELECT id FROM bankStatements WHERE tenantId = ${tenantId} AND fileKey = ${psd2FileKey} LIMIT 1`
          );

          const periodStart = dayKey;
          const periodEnd = dayKey;
          const daySummary = dailyBalanceMap.get(dayKey);
          const totalDebit = dayTxs.reduce((s, t) => s + (t.debit || 0), 0);
          const totalCredit = dayTxs.reduce((s, t) => s + (t.credit || 0), 0);
          const openingBal =
            daySummary && daySummary.openingBalance !== null
              ? daySummary.openingBalance
              : null;
          const closingBal =
            daySummary && daySummary.closingBalance !== null
              ? daySummary.closingBalance
              : null;
          const fileName = `PSD2_${bankDisplayName.replace(/\s+/g, "_")}_${accCur}_${dayKey}.pdf`;

          let statementId: number;
          if (existingStmts?.[0]?.id) {
            statementId = Number(existingStmts[0].id);
            const [existingDayTxRows]: any = await db.execute(
              sql`SELECT operationRef FROM bankStatementTransactions WHERE tenantId = ${tenantId} AND statementId = ${statementId}`
            );
            const existingRefs = new Set<string>([
              ...(existingDayTxRows || []).map((r: any) =>
                String(r.operationRef || "")
              ),
              ...Array.from(previouslySeenPendingRefs),
            ]);
            const addedOnExistingDay = dayTxs.filter(
              (t) => !existingRefs.has(String(t.operationRef || ""))
            );
            if (addedOnExistingDay.length > 0) {
              newlyAddedAccountTxs.push(...addedOnExistingDay);
              for (const atx of addedOnExistingDay) {
                if (atx.operationRef) newlyAddedOperationRefs.push(atx.operationRef);
              }
              latestChangedStatementId = statementId;
            }
            await db
              .update(bankStatements)
              .set({
                bankName: bankDisplayName,
                iban: cleanAccIban || null,
                currency: accCur,
                statementMonth: monthKey,
                periodStart,
                periodEnd,
                openingBalance:
                  openingBal !== null ? (openingBal.toFixed(2) as any) : undefined,
                closingBalance:
                  closingBal !== null ? (closingBal.toFixed(2) as any) : undefined,
                totalDebit: totalDebit.toFixed(2) as any,
                totalCredit: totalCredit.toFixed(2) as any,
                transactionsCount: dayTxs.length,
                fileName,
              })
              .where(
                and(
                  eq(bankStatements.id, statementId),
                  eq(bankStatements.tenantId, tenantId)
                )
              );
          } else {
            const [insStmt] = await db.insert(bankStatements).values({
              tenantId,
              bankName: bankDisplayName,
              iban: cleanAccIban || null,
              currency: accCur,
              statementNumber: "PSD2",
              statementMonth: monthKey,
              periodStart,
              periodEnd,
              openingBalance: openingBal !== null ? (openingBal.toFixed(2) as any) : null,
              closingBalance: closingBal !== null ? (closingBal.toFixed(2) as any) : null,
              totalDebit: totalDebit.toFixed(2) as any,
              totalCredit: totalCredit.toFixed(2) as any,
              transactionsCount: dayTxs.length,
              fileKey: psd2FileKey,
              fileUrl: "/evidenta-banca",
              fileName,
              fileType: "psd2",
              fileSize: null,
              notes: null,
            });
            statementId = Number((insStmt as any).insertId);
            const trulyNewDayTxs = dayTxs.filter(
              (t) => !previouslySeenPendingRefs.has(String(t.operationRef || ""))
            );
            if (trulyNewDayTxs.length > 0) {
              newlyAddedAccountTxs.push(...trulyNewDayTxs);
              for (const atx of trulyNewDayTxs) {
                if (atx.operationRef) newlyAddedOperationRefs.push(atx.operationRef);
              }
              latestChangedStatementId = statementId;
            }
          }

          await db.execute(
            sql`DELETE FROM bankStatementTransactions WHERE tenantId = ${tenantId} AND statementId = ${statementId} AND txIndex > ${dayTxs.length}`
          );

          for (let i = 0; i < dayTxs.length; i++) {
            const tx = dayTxs[i];
            const txIndex = i + 1;
            await db.execute(sql`
              INSERT INTO bankStatementTransactions (
                tenantId, statementId, statementMonth, txIndex, txDate, rawDate,
                currency, bankName, accountIban, direction, operationType,
                amount, debit, credit, runningBalance,
                counterparty, counterpartyCui, counterpartyIban, counterpartyBank,
                reference, operationRef, rawDescription
              ) VALUES (
                ${tenantId}, ${statementId}, ${monthKey}, ${txIndex}, ${tx.txDate}, ${tx.txDate},
                ${tx.currency}, ${bankDisplayName}, ${cleanAccIban || null}, ${tx.direction}, ${tx.operationType},
                ${tx.amount.toFixed(2)},
                ${tx.debit !== null ? tx.debit.toFixed(2) : null},
                ${tx.credit !== null ? tx.credit.toFixed(2) : null},
                ${tx.runningBalance !== null ? tx.runningBalance.toFixed(2) : null},
                ${tx.counterparty},
                ${tx.counterpartyCui},
                ${tx.counterpartyIban},
                ${tx.counterpartyBank},
                ${tx.reference},
                ${tx.operationRef},
                ${tx.rawDescription}
              )
              ON DUPLICATE KEY UPDATE
                statementMonth = VALUES(statementMonth),
                txDate = VALUES(txDate),
                rawDate = VALUES(rawDate),
                currency = VALUES(currency),
                bankName = VALUES(bankName),
                accountIban = VALUES(accountIban),
                direction = VALUES(direction),
                operationType = VALUES(operationType),
                amount = VALUES(amount),
                debit = VALUES(debit),
                credit = VALUES(credit),
                runningBalance = VALUES(runningBalance),
                counterparty = VALUES(counterparty),
                counterpartyCui = VALUES(counterpartyCui),
                counterpartyIban = VALUES(counterpartyIban),
                counterpartyBank = VALUES(counterpartyBank),
                reference = VALUES(reference),
                operationRef = VALUES(operationRef),
                rawDescription = VALUES(rawDescription)
            `);
          }

          accountImportedCount += dayTxs.length;
        }

        await db.execute(sql`
          UPDATE openBankingAccounts
          SET latestBalance = ${latestBalance !== null ? latestBalance.toFixed(2) : sql`latestBalance`},
              balanceType = ${balanceType !== null ? balanceType : sql`balanceType`},
              balanceUpdatedAt = ${latestBalance !== null ? sql`NOW()` : sql`balanceUpdatedAt`},
              lastSyncedAt = NOW(),
              syncedTxCount = ${accountImportedCount}
          WHERE id = ${acc.id} AND tenantId = ${tenantId}
        `);

        const notifDraft = buildBalanceChangeNotificationPayload({
          previousBalance,
          newBalance: latestBalance,
          hadPreviousSync,
          currency: accCur,
          newlyAddedTxs: newlyAddedAccountTxs,
        });
        if (notifDraft) {
          let notifPrimaryTxId: number | null = null;
          let notifTxIdsCsv: string | null = null;
          if (latestChangedStatementId && newlyAddedOperationRefs.length > 0) {
            try {
              const [insertedTxRows]: any = await db.execute(sql`
                SELECT id, operationRef
                FROM bankStatementTransactions
                WHERE tenantId = ${tenantId}
                  AND statementId = ${latestChangedStatementId}
                ORDER BY id DESC
              `);
              const refSet = new Set(newlyAddedOperationRefs);
              const matchedDbIds = (insertedTxRows || [])
                .filter((r: any) => refSet.has(String(r.operationRef || "")))
                .map((r: any) => Number(r.id))
                .filter((n: number) => Number.isFinite(n) && n > 0);
              if (matchedDbIds.length > 0) {
                notifPrimaryTxId = matchedDbIds[0];
                notifTxIdsCsv = matchedDbIds.slice(0, 20).join(",");
              }
            } catch {
              /* ignore */
            }
          }

          await db.execute(sql`
            INSERT INTO openBankingNotifications (
              tenantId, accountId, statementId, transactionId, transactionIds, bankName, iban, currency,
              previousBalance, newBalance, deltaAmount, newTxCount, summary, isRead
            ) VALUES (
              ${tenantId}, ${acc.id}, ${latestChangedStatementId}, ${notifPrimaryTxId}, ${notifTxIdsCsv}, ${bankDisplayName}, ${cleanAccIban || null}, ${accCur},
              ${notifDraft.previousBalance.toFixed(2)},
              ${notifDraft.newBalance.toFixed(2)},
              ${notifDraft.deltaAmount.toFixed(2)},
              ${notifDraft.newTxCount},
              ${notifDraft.summary},
              0
            )
          `);
        }

        syncedAccounts++;
        importedTransactions += accountImportedCount;
      }

      await db.execute(
        sql`UPDATE openBankingConnections SET lastSyncedAt = NOW(), lastError = NULL WHERE id = ${conn.id} AND tenantId = ${tenantId}`
      );
    } catch (connErr: any) {
      const msg = String(connErr?.message || "Eroare la sincronizarea PSD2").slice(0, 400);
      const isRateLimited = /429|too many|rate.?limit|quota|frequency/i.test(msg);
      if (options?.isBackgroundCron && isRateLimited) {
        console.info(
          `[OpenBanking Cron] Connection ${conn.id} (${conn.aspspName}) temporarily throttled by bank PSD2 window; keeping active.`
        );
      } else {
        const isExpired = /401|403|expired|revoked|consent/i.test(msg);
        await db.execute(sql`
          UPDATE openBankingConnections
          SET status = ${isExpired ? "expired" : "active"},
              lastError = ${msg}
          WHERE id = ${conn.id} AND tenantId = ${tenantId}
        `);
      }
      if (connectionId || !options?.isBackgroundCron) throw connErr;
    }
  }

  const [afterCountRows]: any = await db.execute(sql`
    SELECT COUNT(*) AS cnt
    FROM bankStatementTransactions tx
    INNER JOIN bankStatements bs
      ON bs.id = tx.statementId AND bs.tenantId = tx.tenantId
    WHERE tx.tenantId = ${tenantId}
      AND LOWER(COALESCE(bs.fileType, '')) = 'psd2'
  `);
  const psd2TxCountAfter = Number(afterCountRows?.[0]?.cnt || 0);
  const newTransactions = Math.max(0, psd2TxCountAfter - psd2TxCountBefore);

  const rec = await reconcileTenantBankTransactions(db, tenantId);
  let convertedProformas = 0;
  try {
    const { autoConvertPaidProformasFromBank } = await import("./commercialDocsService");
    const convRes = await autoConvertPaidProformasFromBank(db, tenantId);
    convertedProformas = Number(convRes?.convertedCount || 0);
  } catch (convErr: any) {
    console.warn("[OpenBanking] Proforma auto-convert warning:", convErr?.message || convErr);
  }

  return {
    syncedAccounts,
    importedTransactions,
    newTransactions,
    skippedManualDuplicates,
    autoReconciledInvoices: rec.newlyMarkedCount + convertedProformas,
  };
}

export async function disconnectOpenBankingConnection(
  db: any,
  tenantId: number,
  connectionId: number,
  options?: { removeSyncedTransactions?: boolean }
): Promise<void> {
  await ensureOpenBankingTables(db);
  const [rows]: any = await db.execute(
    sql`SELECT * FROM openBankingConnections WHERE tenantId = ${tenantId} AND id = ${connectionId} LIMIT 1`
  );
  const conn = rows?.[0];
  if (!conn) return;

  if (conn.sessionId) {
    const creds = await resolveTenantEnableBankingCredentials(db, tenantId);
    if (creds) {
      await enableBankingRequest(
        creds,
        "DELETE",
        `/sessions/${encodeURIComponent(String(conn.sessionId))}`
      ).catch(() => {});
    }
  }

  if (options?.removeSyncedTransactions) {
    const [accRows]: any = await db.execute(
      sql`SELECT accountUid FROM openBankingAccounts WHERE tenantId = ${tenantId} AND connectionId = ${connectionId}`
    );
    const prefixes = (accRows || [])
      .map((r: any) => `psd2-${tenantId}-${String(r.accountUid || "").slice(0, 40)}-`)
      .filter(Boolean);
    for (const pref of prefixes) {
      const [stmtRows]: any = await db.execute(
        sql`SELECT id FROM bankStatements WHERE tenantId = ${tenantId} AND fileKey LIKE ${`${pref}%`}`
      );
      const sIds = (stmtRows || []).map((r: any) => Number(r.id)).filter(Boolean);
      if (sIds.length > 0) {
        await rollbackReconciliationsForStatements(db, tenantId, sIds);
        await db
          .delete(bankStatements)
          .where(and(eq(bankStatements.tenantId, tenantId), inArray(bankStatements.id, sIds)));
        for (const sid of sIds) {
          await db.execute(
            sql`DELETE FROM bankStatementTransactions WHERE tenantId = ${tenantId} AND statementId = ${sid}`
          );
        }
      }
    }
    await reconcileTenantBankTransactions(db, tenantId).catch(() => {});
  }

  await db.execute(
    sql`DELETE FROM openBankingAccounts WHERE tenantId = ${tenantId} AND connectionId = ${connectionId}`
  );
  await db.execute(
    sql`UPDATE openBankingConnections SET status = 'revoked', sessionId = NULL WHERE tenantId = ${tenantId} AND id = ${connectionId}`
  );
}

// ─── PSD2 Background Auto-Sync (4/day PSD2 RTS quota: 08:00, 12:00, 16:00, 20:00) ─

let _obCronStarted = false;

export function startOpenBankingCron(): void {
  if (_obCronStarted) return;
  _obCronStarted = true;

  const runScheduledSync = async () => {
    try {
      console.log("[OpenBanking Cron] Starting scheduled PSD2 background verification (08:00/12:00/16:00/20:00)...");
      const db = await getDb();
      if (!db) return;
      await ensureOpenBankingTables(db);
      const [activeTenants]: any = await db.execute(
        sql`SELECT DISTINCT tenantId FROM openBankingConnections WHERE status = 'active'`
      );
      for (const row of activeTenants || []) {
        const tid = Number(row.tenantId);
        if (!tid) continue;
        const [cfgRows]: any = await db.execute(
          sql`SELECT autoSyncEnabled FROM openBankingConfigs WHERE tenantId = ${tid} LIMIT 1`
        );
        if (cfgRows?.[0] && Number(cfgRows[0].autoSyncEnabled) === 0) continue;
        const res = await syncOpenBankingConnection(db, tid, undefined, {
          daysBack: 30,
          isBackgroundCron: true,
        }).catch((e) => {
          console.warn(`[OpenBanking Cron] Tenant ${tid} sync skipped:`, e?.message || e);
          return null;
        });
        if (res) {
          console.log(
            `[OpenBanking Cron] Tenant ${tid} scheduled sync done: accounts=${res.syncedAccounts}, newTx=${res.newTransactions}, autoReconciled=${res.autoReconciledInvoices}`
          );
        }
      }
    } catch (err: any) {
      console.warn("[OpenBanking Cron] Error:", err?.message || err);
    }
  };

  // Exact 4 verificări de fundal / 24h conform limitei PSD2 RTS Art. 36(5)(b): 08:00, 12:00, 16:00, 20:00 (Europe/Bucharest)
  // Când utilizatorul are aplicația deschisă, browserul sincronizează suplimentar din oră în oră cu PSU-IP (canal nelimitat).
  cron.schedule("0 8,12,16,20 * * *", runScheduledSync, {
    timezone: "Europe/Bucharest",
  });
}

// ─── Notification → Exact Statement & Transaction(s) Matcher ──────────────────

export interface NotificationTxCandidate {
  id: number;
  statementId: number;
  txDate: string;
  currency: string;
  accountIban: string | null;
  direction: "credit" | "debit";
  operationType: string;
  amount: number;
  counterparty: string | null;
  rawDescription: string | null;
}

export interface NotificationToMatch {
  id: number;
  statementId: number | null;
  transactionId: number | null;
  transactionIds: number[];
  iban: string | null;
  currency: string;
  deltaAmount: number;
  summary: string | null;
  createdAt: string | null;
}

export interface MatchedNotificationResult {
  id: number;
  statementId: number | null;
  fallbackStatementId: number | null;
  transactionId: number | null;
  transactionIds: number[];
  summary: string | null;
  isPendingSettlement: boolean;
  needsDbUpdate: boolean;
}

function isoDayDiff(dayA: string, dayB: string): number {
  const tA = Date.parse(`${dayA.slice(0, 10)}T00:00:00Z`);
  const tB = Date.parse(`${dayB.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(tA) || !Number.isFinite(tB)) return 999;
  return Math.round((tA - tB) / 86400000);
}

function findExactSubsetTxIds(
  candidates: NotificationTxCandidate[],
  targetAbs: number
): NotificationTxCandidate[] | null {
  const n = Math.min(candidates.length, 10);
  if (n < 2) return null;
  const items = candidates.slice(0, n);

  for (let size = 2; size <= Math.min(5, n); size++) {
    const picked: NotificationTxCandidate[] = [];
    const dfs = (startIdx: number, sum: number): boolean => {
      if (picked.length === size) {
        return Math.abs(sum - targetAbs) <= 0.02;
      }
      for (let i = startIdx; i < n; i++) {
        const nextSum = sum + items[i].amount;
        if (nextSum > targetAbs + 0.05 && items[i].amount > 0) {
          // do not prune blindly unless sorted, so just check
        }
        picked.push(items[i]);
        if (dfs(i + 1, nextSum)) return true;
        picked.pop();
      }
      return false;
    };
    if (dfs(0, 0)) return [...picked];
  }
  return null;
}

function summarizeMatchedTransactions(
  txs: NotificationTxCandidate[],
  currency: string
): string | null {
  if (!txs.length) return null;
  const fmtAmt = (val: number) =>
    val.toLocaleString("ro-RO", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  const parts = txs.slice(0, 2).map((tx) => {
    const sign = tx.direction === "credit" ? "+" : "-";
    const posMerchant = !tx.counterparty
      ? extractCardMerchantFromRawDescription(tx.rawDescription)
      : null;
    const label =
      tx.counterparty ||
      posMerchant ||
      (tx.operationType === "comision"
        ? "Comision bancar"
        : tx.operationType === "card"
          ? "Plată Card POS"
          : tx.direction === "credit"
            ? "Încasare"
            : "Plată");
    return `${label} (${sign}${fmtAmt(tx.amount)} ${currency})`;
  });
  const extra = txs.length > 2 ? ` + încă ${txs.length - 2}` : "";
  return `${parts.join(" · ")}${extra}`.slice(0, 480);
}

export function matchNotificationsToStatementTransactions(
  notifications: NotificationToMatch[],
  allTransactions: NotificationTxCandidate[],
  latestStatementByAccountKey?: Map<string, number>
): Map<number, MatchedNotificationResult> {
  const results = new Map<number, MatchedNotificationResult>();
  const claimedTxIds = new Set<number>();

  const normIban = (raw?: string | null) =>
    String(raw || "")
      .replace(/\s+/g, "")
      .toUpperCase();

  const txById = new Map<number, NotificationTxCandidate>();
  for (const t of allTransactions) {
    txById.set(t.id, t);
  }

  // Pre-claim already persisted valid transactionIds
  for (const n of notifications) {
    const validExisting = (n.transactionIds || []).filter((id) =>
      txById.has(id)
    );
    for (const id of validExisting) {
      claimedTxIds.add(id);
    }
  }

  // Process oldest notifications first so settled card holds bind chronologically
  const chronological = [...notifications].sort((a, b) => a.id - b.id);

  for (const n of chronological) {
    const cleanIban = normIban(n.iban);
    const cur = String(n.currency || "RON").trim().toUpperCase();
    const accKey = `${cleanIban}|${cur}`;
    const fallbackStmtId =
      latestStatementByAccountKey?.get(accKey) ||
      latestStatementByAccountKey?.get(`|${cur}`) ||
      null;

    const validExisting = (n.transactionIds || []).filter((id) =>
      txById.has(id)
    );
    if (n.statementId && validExisting.length > 0) {
      const firstTx = txById.get(validExisting[0])!;
      const resolvedStmtId = firstTx.statementId || n.statementId;
      const computedSummary =
        n.summary ||
        summarizeMatchedTransactions(
          validExisting.map((id) => txById.get(id)!),
          cur
        );
      results.set(n.id, {
        id: n.id,
        statementId: resolvedStmtId,
        fallbackStatementId: fallbackStmtId,
        transactionId: validExisting[0],
        transactionIds: validExisting,
        summary: computedSummary,
        isPendingSettlement: false,
        needsDbUpdate: Boolean(!n.summary && computedSummary),
      });
      continue;
    }

    const delta = Number(n.deltaAmount || 0);
    const targetAbs = Math.abs(delta);
    const expectedDir: "credit" | "debit" = delta >= 0 ? "credit" : "debit";

    const matchTxInStatement = (
      stmtId: number
    ): NotificationTxCandidate[] | null => {
      const stmtTxs = allTransactions.filter(
        (t) => t.statementId === stmtId && !claimedTxIds.has(t.id)
      );
      if (stmtTxs.length === 0) return null;
      const sameDir = stmtTxs.filter((t) => t.direction === expectedDir);
      const exactOne = sameDir.find(
        (t) => Math.abs(t.amount - targetAbs) <= 0.02
      );
      if (exactOne) return [exactOne];

      const subset = findExactSubsetTxIds(sameDir, targetAbs);
      if (subset) return subset;

      const netDelta = stmtTxs.reduce(
        (acc, t) => acc + (t.direction === "credit" ? t.amount : -t.amount),
        0
      );
      if (Math.abs(netDelta - delta) <= 0.02) return stmtTxs;

      if (stmtTxs.length === 1) return [stmtTxs[0]];
      return null;
    };

    // 1. Notification already has statementId, find its exact transaction(s)
    if (n.statementId) {
      const matched = matchTxInStatement(n.statementId);
      if (matched && matched.length > 0) {
        const ids = matched.map((t) => t.id);
        ids.forEach((id) => claimedTxIds.add(id));
        const computedSummary =
          n.summary || summarizeMatchedTransactions(matched, cur);
        results.set(n.id, {
          id: n.id,
          statementId: n.statementId,
          fallbackStatementId: fallbackStmtId,
          transactionId: ids[0],
          transactionIds: ids,
          summary: computedSummary,
          isPendingSettlement: false,
          needsDbUpdate: true,
        });
        continue;
      }
    }

    // 2. Notification had statementId = null (card hold / pending transfer at notification time) -> search [-2d, +6d]
    const notifDay = n.createdAt
      ? String(n.createdAt).slice(0, 10)
      : new Date().toISOString().slice(0, 10);

    const accountTxs = allTransactions.filter((t) => {
      if (claimedTxIds.has(t.id)) return false;
      if (String(t.currency || "RON").toUpperCase() !== cur) return false;
      if (cleanIban && t.accountIban && normIban(t.accountIban) !== cleanIban) {
        return false;
      }
      const diff = isoDayDiff(t.txDate, notifDay);
      return diff >= -2 && diff <= 6;
    });

    // Sort preferring txDate >= notifDay and smallest |diff|
    const sortedCandidates = [...accountTxs].sort((a, b) => {
      const dA = isoDayDiff(a.txDate, notifDay);
      const dB = isoDayDiff(b.txDate, notifDay);
      const afterA = dA >= 0 ? 0 : 1;
      const afterB = dB >= 0 ? 0 : 1;
      if (afterA !== afterB) return afterA - afterB;
      return Math.abs(dA) - Math.abs(dB) || b.id - a.id;
    });

    let matchedGroup: NotificationTxCandidate[] | null = null;
    const exactSingle = sortedCandidates.find(
      (t) =>
        t.direction === expectedDir && Math.abs(t.amount - targetAbs) <= 0.02
    );
    if (exactSingle) {
      matchedGroup = [exactSingle];
    } else {
      // Group candidates by statementId and check bounded subset sum
      const stmtIdsOrdered: number[] = [];
      for (const t of sortedCandidates) {
        if (!stmtIdsOrdered.includes(t.statementId)) {
          stmtIdsOrdered.push(t.statementId);
        }
      }
      for (const sid of stmtIdsOrdered) {
        const sameStmtDir = sortedCandidates.filter(
          (t) => t.statementId === sid && t.direction === expectedDir
        );
        const subset = findExactSubsetTxIds(sameStmtDir, targetAbs);
        if (subset) {
          matchedGroup = subset;
          break;
        }
      }
    }

    if (matchedGroup && matchedGroup.length > 0) {
      const resolvedStmtId = matchedGroup[0].statementId;
      const ids = matchedGroup.map((t) => t.id);
      ids.forEach((id) => claimedTxIds.add(id));
      const computedSummary =
        n.summary || summarizeMatchedTransactions(matchedGroup, cur);
      results.set(n.id, {
        id: n.id,
        statementId: resolvedStmtId,
        fallbackStatementId: fallbackStmtId,
        transactionId: ids[0],
        transactionIds: ids,
        summary: computedSummary,
        isPendingSettlement: false,
        needsDbUpdate: true,
      });
    } else {
      results.set(n.id, {
        id: n.id,
        statementId: n.statementId,
        fallbackStatementId: fallbackStmtId,
        transactionId: null,
        transactionIds: [],
        summary: n.summary,
        isPendingSettlement: !n.statementId,
        needsDbUpdate: false,
      });
    }
  }

  return results;
}

export async function enrichOpenBankingNotificationsWithMatches(
  db: any,
  tenantId: number,
  rawItems: Array<{
    id: number;
    accountId: number | null;
    statementId: number | null;
    transactionId: number | null;
    transactionIds: number[];
    bankName: string;
    iban: string | null;
    currency: string;
    previousBalance: number;
    newBalance: number;
    deltaAmount: number;
    newTxCount: number;
    summary: string | null;
    isRead: boolean;
    createdAt: string | null;
  }>
) {
  if (!rawItems.length) return [];

  const [txRowsRes, latestStmtsRes]: any = await Promise.all([
    db.execute(sql`
      SELECT
        tx.id,
        tx.statementId,
        tx.txDate,
        COALESCE(bs.currency, tx.currency, 'RON') AS currency,
        COALESCE(bs.iban, tx.accountIban) AS accountIban,
        tx.direction,
        tx.operationType,
        tx.amount,
        tx.counterparty,
        tx.rawDescription
      FROM bankStatementTransactions tx
      INNER JOIN bankStatements bs
        ON bs.id = tx.statementId AND bs.tenantId = tx.tenantId
      WHERE tx.tenantId = ${tenantId}
      ORDER BY tx.txDate DESC, tx.id DESC
      LIMIT 400
    `),
    db.execute(sql`
      SELECT id, iban, currency
      FROM bankStatements
      WHERE tenantId = ${tenantId}
      ORDER BY COALESCE(periodEnd, periodStart, statementMonth) DESC, id DESC
    `),
  ]);

  const txCandidates: NotificationTxCandidate[] = (txRowsRes?.[0] || []).map(
    (r: any) => ({
      id: Number(r.id),
      statementId: Number(r.statementId),
      txDate: String(r.txDate || "").slice(0, 10),
      currency: String(r.currency || "RON").toUpperCase(),
      accountIban: r.accountIban ? String(r.accountIban) : null,
      direction:
        String(r.direction || "").toLowerCase() === "credit"
          ? "credit"
          : "debit",
      operationType: String(r.operationType || "plata"),
      amount: Math.abs(Number(r.amount || 0)),
      counterparty: r.counterparty ? String(r.counterparty) : null,
      rawDescription: r.rawDescription ? String(r.rawDescription) : null,
    })
  );

  const latestStmtMap = new Map<string, number>();
  for (const s of latestStmtsRes?.[0] || []) {
    const cleanIb = String(s.iban || "")
      .replace(/\s+/g, "")
      .toUpperCase();
    const cur = String(s.currency || "RON").toUpperCase();
    const sid = Number(s.id);
    if (!sid) continue;
    if (cleanIb && !latestStmtMap.has(`${cleanIb}|${cur}`)) {
      latestStmtMap.set(`${cleanIb}|${cur}`, sid);
    }
    if (!latestStmtMap.has(`|${cur}`)) {
      latestStmtMap.set(`|${cur}`, sid);
    }
  }

  const matchedMap = matchNotificationsToStatementTransactions(
    rawItems,
    txCandidates,
    latestStmtMap
  );

  // Persist newly resolved statementId / transactionIds / summary asynchronously
  for (const item of rawItems) {
    const m = matchedMap.get(item.id);
    if (m && m.needsDbUpdate && m.statementId) {
      const csv = m.transactionIds.length
        ? m.transactionIds.slice(0, 20).join(",")
        : null;
      await db
        .execute(sql`
          UPDATE openBankingNotifications
          SET statementId = ${m.statementId},
              transactionId = ${m.transactionId},
              transactionIds = ${csv},
              summary = COALESCE(summary, ${m.summary})
          WHERE tenantId = ${tenantId} AND id = ${item.id}
        `)
        .catch(() => {});
    }
  }

  return rawItems.map((item) => {
    const m = matchedMap.get(item.id);
    if (!m) {
      return {
        ...item,
        fallbackStatementId: null as number | null,
        isPendingSettlement: !item.statementId,
      };
    }
    return {
      ...item,
      statementId: m.statementId,
      fallbackStatementId: m.fallbackStatementId,
      transactionId: m.transactionId,
      transactionIds: m.transactionIds,
      summary: m.summary || item.summary,
      isPendingSettlement: m.isPendingSettlement,
    };
  });
}
