import crypto from "crypto";
import type { Express, Request, Response } from "express";
import QRCode from "qrcode";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, getTableColumns, sql } from "drizzle-orm";
import {
  bankStatements,
  clients,
  emittedInvoiceLines,
  emittedInvoices,
  invoiceArchive,
  reInvoiceLines,
  reInvoices,
  tenants,
} from "../drizzle/schema";
import { generateUblXml } from "./anafXmlGenerator";
import { getTenantBankReconciliationMaps } from "./bankInvoiceReconciliation";
import {
  buildEpcQrPayload,
  computeInvoicePaymentProgress,
  ensureBillingAutomationTables,
  normalizeIban,
  todayIsoBucharest,
  unwrapSqlInsertId,
  unwrapSqlRows,
} from "./billingAutomationService";
import {
  ensureCommercialDocsTables,
  generateCommercialDocPdfBuffer,
  getCommercialDocById,
} from "./commercialDocsService";
import { getDb } from "./db";
import { generateEmittedInvoicePdfBuffer } from "./emailService";
import {
  streamArchiveInvoicePdfById,
  streamReinvoicePdfById,
} from "./pdfRoute";
import { doesTariffMatchClient } from "./subscriptionTariffsService";
import { parseSettingsJson } from "./tenant";

// ─── Types & Interfaces ───────────────────────────────────────────────────────

export interface ClientPortalLinkInput {
  clientId?: number | null;
  clientName: string;
  clientCUI?: string | null;
  clientEmail?: string | null;
  clientPhone?: string | null;
}

export interface ClientPortalLinkRecord {
  id: number;
  tenantId: number;
  clientId: number | null;
  clientName: string;
  clientCUI: string | null;
  clientEmail: string | null;
  clientPhone: string | null;
  token: string;
  urlPath: string;
  isEnabled: boolean;
  allowXmlDownload: boolean;
  accessCount: number;
  lastAccessedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface PortalBankAccountInfo {
  iban: string;
  bank: string;
  currency: string;
}

export interface PublicPortalSupplierInfo {
  name: string;
  cui: string;
  regCom: string;
  address: string;
  city: string;
  county: string;
  country: string;
  phone: string;
  email: string;
  themeColor: string;
  logoUrl: string | null;
  logoHasBackground: boolean;
  logoBgColor: string;
  bankAccounts: PortalBankAccountInfo[];
  stripeEnabled: boolean;
}

export interface PublicPortalInvoiceRow {
  id: number;
  source?: "emitted" | "reinvoice" | "archive";
  series: string;
  number: string;
  displayNumber: string;
  issueDate: string;
  dueDate: string | null;
  currency: string;
  subtotal: number;
  totalVAT: number;
  total: number;
  paidAmount: number;
  remainingAmount: number;
  paymentState: "paid" | "partial" | "unpaid" | "cancelled";
  status: string;
  isOverdue: boolean;
  spvStatus: string | null;
  spvIndex: string | null;
  notes: string | null;
  beneficiaryName: string;
  iban: string;
  bank: string;
  paymentReference: string;
  epcQrDataUrl: string | null;
  stripePaymentUrl: string | null;
  canCreateStripeCheckout: boolean;
  allowXmlDownload: boolean;
  pdfPreviewUrl: string;
  pdfDownloadUrl: string;
  xmlDownloadUrl: string | null;
}

export interface PublicPortalProformaRow {
  id: number;
  series: string;
  number: string;
  displayNumber: string;
  issueDate: string;
  dueDate: string | null;
  validUntil: string | null;
  currency: string;
  subtotal: number;
  totalVAT: number;
  total: number;
  status: string;
  convertedEmittedInvoiceId: number | null;
  notes: string | null;
  beneficiaryName: string;
  iban: string;
  bank: string;
  paymentReference: string;
  epcQrDataUrl: string | null;
  pdfPreviewUrl: string;
  pdfDownloadUrl: string;
}

export interface PublicPortalSubscriptionRow {
  id: number;
  serviceName: string;
  contractRef: string | null;
  quantity: number;
  unit: string;
  unitPrice: number;
  lineTotalNet: number;
  tariffCurrency: "EUR" | "RON" | "USD" | "GBP";
  billingCurrency: "RON" | "EUR" | "USD" | "GBP";
  vatRate: number;
  frequency: string;
  billingDay: number;
  nextBillingDate: string;
}

export interface CurrencyTotalEntry {
  currency: string;
  amount: number;
}

export interface PublicClientPortalOverview {
  portal: {
    token: string;
    allowXmlDownload: boolean;
    accessCount: number;
    todayIso: string;
  };
  supplier: PublicPortalSupplierInfo;
  client: {
    id: number | null;
    name: string;
    cui: string | null;
    regCom: string | null;
    address: string | null;
    city: string | null;
    country: string | null;
    email: string | null;
    phone: string | null;
  };
  kpis: {
    unpaidByCurrency: CurrencyTotalEntry[];
    unpaidInvoicesCount: number;
    paidByCurrency: CurrencyTotalEntry[];
    paidInvoicesCount: number;
    activeSubscriptionsByCurrency: CurrencyTotalEntry[];
    activeSubscriptionsCount: number;
    latestInvoice: {
      id: number;
      displayNumber: string;
      issueDate: string;
      total: number;
      currency: string;
      paymentState: "paid" | "partial" | "unpaid" | "cancelled";
    } | null;
  };
  subscriptions: PublicPortalSubscriptionRow[];
  invoices: PublicPortalInvoiceRow[];
  proformas: PublicPortalProformaRow[];
}

// ─── Internal Helpers & Rate Limiting ─────────────────────────────────────────

const _ensuredPortalDbs = new WeakSet<object>();

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

export function generateClientPortalToken(): string {
  return `cp_${crypto.randomBytes(24).toString("hex")}`;
}

export function isValidClientPortalTokenFormat(raw?: string | null): boolean {
  if (!raw) return false;
  const trimmed = String(raw).trim();
  return /^cp_[0-9a-f]{32,80}$/i.test(trimmed);
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const publicPortalRateBuckets = new Map<string, RateBucket>();
const PORTAL_VIEW_MAX_PER_MIN = 90;
const PORTAL_FAIL_MAX_PER_MIN = 15;
const PORTAL_RATE_WINDOW_MS = 60_000;

function pruneRateBuckets(now: number): void {
  if (publicPortalRateBuckets.size < 500) return;
  for (const [key, bucket] of Array.from(publicPortalRateBuckets.entries())) {
    if (now >= bucket.resetAt) {
      publicPortalRateBuckets.delete(key);
    }
  }
}

export function extractRequestIp(req?: Request | any): string {
  const fwd = req?.headers?.["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.trim()) {
    return fwd.split(",")[0].trim().slice(0, 64);
  }
  const remote = req?.socket?.remoteAddress || req?.ip || "unknown";
  return String(remote).trim().slice(0, 64) || "unknown";
}

function checkRateLimitBucket(
  bucketKey: string,
  maxAllowed: number,
  now = Date.now()
): boolean {
  pruneRateBuckets(now);
  const existing = publicPortalRateBuckets.get(bucketKey);
  if (!existing || now >= existing.resetAt) {
    publicPortalRateBuckets.set(bucketKey, {
      count: 1,
      resetAt: now + PORTAL_RATE_WINDOW_MS,
    });
    return true;
  }
  if (existing.count >= maxAllowed) {
    return false;
  }
  existing.count += 1;
  return true;
}

function recordFailedPortalLookup(ip: string, now = Date.now()): void {
  const key = `fail:${ip}`;
  const existing = publicPortalRateBuckets.get(key);
  if (!existing || now >= existing.resetAt) {
    publicPortalRateBuckets.set(key, {
      count: 1,
      resetAt: now + PORTAL_RATE_WINDOW_MS,
    });
  } else {
    existing.count += 1;
  }
}

function isIpBlockedForFailedLookups(ip: string, now = Date.now()): boolean {
  const existing = publicPortalRateBuckets.get(`fail:${ip}`);
  return Boolean(
    existing && now < existing.resetAt && existing.count >= PORTAL_FAIL_MAX_PER_MIN
  );
}

function formatDisplayDocNumber(
  series?: string | null,
  number?: string | null,
  fallbackPrefix = "FACT",
  fallbackId?: number
): string {
  const cleanNum = String(number || "").trim();
  const cleanSer = String(series || "").trim();
  if (cleanNum) {
    if (
      !cleanSer ||
      cleanSer.toUpperCase() === "EXT" ||
      cleanNum.toUpperCase().startsWith(cleanSer.toUpperCase())
    ) {
      return cleanNum;
    }
    return `${cleanSer}-${cleanNum}`;
  }
  return cleanSer
    ? `${cleanSer}-${fallbackId || ""}`
    : `${fallbackPrefix}-${fallbackId || ""}`;
}

function sanitizeSafeHexColor(raw?: unknown, fallback = "#0071e3"): string {
  const val = String(raw || "").trim();
  if (/^#[0-9a-fA-F]{6}$/.test(val) || /^#[0-9a-fA-F]{3}$/.test(val)) {
    return val;
  }
  const namedMap: Record<string, string> = {
    blue: "#0071e3",
    teal: "#0d9488",
    green: "#16a34a",
    rose: "#e11d48",
    violet: "#7c3aed",
    navy: "#003366",
  };
  return namedMap[val.toLowerCase()] || fallback;
}

function sanitizePublicLogoUrl(raw?: unknown): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const compact = trimmed.replace(/\s+/g, "");
  if (
    /^data:image\/(?:png|jpeg|jpg|gif|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(
      compact
    )
  ) {
    return compact;
  }
  if (/^https:\/\/[^\s"'<>]+$/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function sanitizeAttachmentFilename(raw: string, ext: string): string {
  const base =
    String(raw || "Document")
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 90) || "Document";
  const cleanExt = ext.startsWith(".") ? ext : `.${ext}`;
  return base.toLowerCase().endsWith(cleanExt.toLowerCase())
    ? base
    : `${base}${cleanExt}`;
}

function mapPortalLinkRow(row: any): ClientPortalLinkRecord {
  const token = String(row.token || "").trim();
  return {
    id: Number(row.id),
    tenantId: Number(row.tenantId),
    clientId:
      row.clientId !== null && row.clientId !== undefined && Number(row.clientId) > 0
        ? Number(row.clientId)
        : null,
    clientName: String(row.clientName || "").trim(),
    clientCUI: row.clientCUI ? String(row.clientCUI).trim() : null,
    clientEmail: row.clientEmail ? String(row.clientEmail).trim() : null,
    clientPhone: row.clientPhone ? String(row.clientPhone).trim() : null,
    token,
    urlPath: `/portal-client/${token}`,
    isEnabled: Number(row.isEnabled ?? 1) === 1,
    allowXmlDownload: Number(row.allowXmlDownload ?? 1) === 1,
    accessCount: Number(row.accessCount ?? 0) || 0,
    lastAccessedAt: row.lastAccessedAt
      ? new Date(row.lastAccessedAt).toISOString()
      : null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
  };
}

function mapTotalsMapToOrderedEntries(
  totalsByCur: Map<string, number>,
  defaultIfEmpty = "RON"
): CurrencyTotalEntry[] {
  const priority = ["RON", "EUR", "USD", "GBP"];
  const entries = Array.from(totalsByCur.entries())
    .map(([currency, amount]) => ({
      currency,
      amount: round2(amount),
    }))
    .filter((e) => Math.abs(e.amount) > 0.004);

  if (entries.length === 0) {
    return [{ currency: defaultIfEmpty, amount: 0 }];
  }

  entries.sort((a, b) => {
    const ia = priority.indexOf(a.currency);
    const ib = priority.indexOf(b.currency);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.currency.localeCompare(b.currency);
  });

  return entries;
}

// ─── 1. Idempotent Table Migration ────────────────────────────────────────────

export async function ensureClientPortalTables(db: any): Promise<void> {
  if (!db) return;
  if (typeof db === "object" && _ensuredPortalDbs.has(db)) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS clientPortalLinks (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      clientId INT NULL,
      clientName VARCHAR(255) NOT NULL,
      clientCUI VARCHAR(64) NULL,
      clientEmail VARCHAR(255) NULL,
      clientPhone VARCHAR(64) NULL,
      token VARCHAR(96) NOT NULL UNIQUE,
      isEnabled TINYINT(1) NOT NULL DEFAULT 1,
      allowXmlDownload TINYINT(1) NOT NULL DEFAULT 1,
      accessCount INT NOT NULL DEFAULT 0,
      lastAccessedAt TIMESTAMP NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_cp_tenant_client (tenantId, clientId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  if (typeof db === "object") {
    _ensuredPortalDbs.add(db);
  }
}

// ─── 2. Admin Functions (Strictly Tenant-Scoped) ──────────────────────────────

export async function getOrCreateClientPortalLink(
  db: any,
  tenantId: number,
  input: ClientPortalLinkInput
): Promise<ClientPortalLinkRecord> {
  await ensureClientPortalTables(db);

  let resolvedClientId: number | null =
    input.clientId && Number(input.clientId) > 0 ? Number(input.clientId) : null;
  let resolvedName = String(input.clientName || "").trim();
  let resolvedCui = input.clientCUI ? String(input.clientCUI).trim() : null;
  let resolvedEmail = input.clientEmail
    ? String(input.clientEmail).trim().slice(0, 255)
    : null;
  let resolvedPhone = input.clientPhone
    ? String(input.clientPhone).trim().slice(0, 64)
    : null;

  // Verify ownership if clientId provided, or match existing tenant client by CUI/name
  const tenantClients = await db
    .select()
    .from(clients)
    .where(eq(clients.tenantId, tenantId));

  let matchedClient: any = null;
  if (resolvedClientId) {
    matchedClient = tenantClients.find(
      (c: any) => Number(c.id) === resolvedClientId
    );
    if (!matchedClient) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Clientul selectat nu aparține firmei curente.",
      });
    }
  } else {
    matchedClient = tenantClients.find((c: any) =>
      doesTariffMatchClient(
        {
          clientId: c.id,
          clientCUI: c.cui || null,
          clientName: c.name || "",
        },
        {
          clientId: null,
          clientCUI: resolvedCui,
          clientName: resolvedName,
        }
      )
    );
  }

  if (matchedClient) {
    resolvedClientId = Number(matchedClient.id);
    if (!resolvedName && matchedClient.name) {
      resolvedName = String(matchedClient.name).trim();
    }
    if (!resolvedCui && matchedClient.cui) {
      resolvedCui = String(matchedClient.cui).trim();
    }
    if (!resolvedEmail && matchedClient.email) {
      resolvedEmail = String(matchedClient.email).trim().slice(0, 255);
    }
    if (!resolvedPhone && matchedClient.phone) {
      resolvedPhone = String(matchedClient.phone).trim().slice(0, 64);
    }
  }

  if (!resolvedName) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Numele clientului este obligatoriu pentru generarea portalului.",
    });
  }

  // Search existing links strictly inside tenantId
  const existingRes = await db.execute(sql`
    SELECT *
    FROM clientPortalLinks
    WHERE tenantId = ${tenantId}
    ORDER BY id ASC
  `);
  const existingLinks = unwrapSqlRows<any>(existingRes);

  let foundRow: any = null;
  if (resolvedClientId) {
    foundRow = existingLinks.find(
      (row: any) =>
        row.clientId && Number(row.clientId) === Number(resolvedClientId)
    );
  }
  if (!foundRow) {
    foundRow = existingLinks.find((row: any) =>
      doesTariffMatchClient(
        {
          clientId: row.clientId ? Number(row.clientId) : null,
          clientCUI: row.clientCUI || null,
          clientName: row.clientName || "",
        },
        {
          clientId: resolvedClientId,
          clientCUI: resolvedCui,
          clientName: resolvedName,
        }
      )
    );
  }

  if (foundRow) {
    const nextClientId = foundRow.clientId
      ? Number(foundRow.clientId)
      : resolvedClientId;
    const nextCui = resolvedCui || foundRow.clientCUI || null;
    const nextEmail = resolvedEmail || foundRow.clientEmail || null;
    const nextPhone = resolvedPhone || foundRow.clientPhone || null;
    const nextName = resolvedName || String(foundRow.clientName || "").trim();

    const needsMetaSync =
      nextClientId !== (foundRow.clientId ? Number(foundRow.clientId) : null) ||
      nextCui !== (foundRow.clientCUI || null) ||
      nextEmail !== (foundRow.clientEmail || null) ||
      nextPhone !== (foundRow.clientPhone || null);

    if (needsMetaSync) {
      await db.execute(sql`
        UPDATE clientPortalLinks
        SET clientId = ${nextClientId},
            clientName = ${nextName},
            clientCUI = ${nextCui},
            clientEmail = ${nextEmail},
            clientPhone = ${nextPhone}
        WHERE id = ${Number(foundRow.id)} AND tenantId = ${tenantId}
      `);
      return mapPortalLinkRow({
        ...foundRow,
        clientId: nextClientId,
        clientName: nextName,
        clientCUI: nextCui,
        clientEmail: nextEmail,
        clientPhone: nextPhone,
      });
    }

    return mapPortalLinkRow(foundRow);
  }

  const token = generateClientPortalToken();
  const insertRes = await db.execute(sql`
    INSERT INTO clientPortalLinks (
      tenantId, clientId, clientName, clientCUI, clientEmail, clientPhone,
      token, isEnabled, allowXmlDownload, accessCount
    ) VALUES (
      ${tenantId},
      ${resolvedClientId},
      ${resolvedName.slice(0, 255)},
      ${resolvedCui ? resolvedCui.slice(0, 64) : null},
      ${resolvedEmail},
      ${resolvedPhone},
      ${token},
      1,
      1,
      0
    )
  `);

  const insertedId = unwrapSqlInsertId(insertRes);
  const reloadRes = await db.execute(sql`
    SELECT *
    FROM clientPortalLinks
    WHERE id = ${insertedId} AND tenantId = ${tenantId}
    LIMIT 1
  `);
  const createdRow = unwrapSqlRows<any>(reloadRes)[0];
  if (createdRow) {
    return mapPortalLinkRow(createdRow);
  }

  return {
    id: insertedId,
    tenantId,
    clientId: resolvedClientId,
    clientName: resolvedName,
    clientCUI: resolvedCui,
    clientEmail: resolvedEmail,
    clientPhone: resolvedPhone,
    token,
    urlPath: `/portal-client/${token}`,
    isEnabled: true,
    allowXmlDownload: true,
    accessCount: 0,
    lastAccessedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export async function regenerateClientPortalLink(
  db: any,
  tenantId: number,
  linkId: number
): Promise<ClientPortalLinkRecord> {
  await ensureClientPortalTables(db);
  const findRes = await db.execute(sql`
    SELECT *
    FROM clientPortalLinks
    WHERE id = ${linkId} AND tenantId = ${tenantId}
    LIMIT 1
  `);
  const existing = unwrapSqlRows<any>(findRes)[0];
  if (!existing) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Link-ul de portal client nu a fost găsit pentru firma curentă.",
    });
  }

  const freshToken = generateClientPortalToken();
  await db.execute(sql`
    UPDATE clientPortalLinks
    SET token = ${freshToken},
        isEnabled = 1
    WHERE id = ${linkId} AND tenantId = ${tenantId}
  `);

  const updatedRes = await db.execute(sql`
    SELECT *
    FROM clientPortalLinks
    WHERE id = ${linkId} AND tenantId = ${tenantId}
    LIMIT 1
  `);
  return mapPortalLinkRow(unwrapSqlRows<any>(updatedRes)[0]);
}

export async function toggleClientPortalLink(
  db: any,
  tenantId: number,
  linkId: number,
  isEnabled: boolean,
  allowXmlDownload?: boolean
): Promise<ClientPortalLinkRecord> {
  await ensureClientPortalTables(db);
  const findRes = await db.execute(sql`
    SELECT *
    FROM clientPortalLinks
    WHERE id = ${linkId} AND tenantId = ${tenantId}
    LIMIT 1
  `);
  const existing = unwrapSqlRows<any>(findRes)[0];
  if (!existing) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Link-ul de portal client nu a fost găsit pentru firma curentă.",
    });
  }

  const nextXml =
    allowXmlDownload !== undefined
      ? allowXmlDownload
        ? 1
        : 0
      : Number(existing.allowXmlDownload ?? 1) === 1
        ? 1
        : 0;

  await db.execute(sql`
    UPDATE clientPortalLinks
    SET isEnabled = ${isEnabled ? 1 : 0},
        allowXmlDownload = ${nextXml}
    WHERE id = ${linkId} AND tenantId = ${tenantId}
  `);

  const updatedRes = await db.execute(sql`
    SELECT *
    FROM clientPortalLinks
    WHERE id = ${linkId} AND tenantId = ${tenantId}
    LIMIT 1
  `);
  return mapPortalLinkRow(unwrapSqlRows<any>(updatedRes)[0]);
}

export async function listClientPortalLinks(
  db: any,
  tenantId: number
): Promise<ClientPortalLinkRecord[]> {
  await ensureClientPortalTables(db);
  const res = await db.execute(sql`
    SELECT *
    FROM clientPortalLinks
    WHERE tenantId = ${tenantId}
    ORDER BY updatedAt DESC, id DESC
  `);
  return unwrapSqlRows<any>(res).map(mapPortalLinkRow);
}

// ─── 3. Public Self-Service Resolution & Token Validation ─────────────────────

async function resolveActivePortalLinkByToken(
  db: any,
  rawToken: string,
  clientIp = "unknown"
): Promise<ClientPortalLinkRecord> {
  if (isIpBlockedForFailedLookups(clientIp)) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Prea multe încercări. Te rugăm să aștepți un minut.",
    });
  }
  if (!checkRateLimitBucket(`view:${clientIp}`, PORTAL_VIEW_MAX_PER_MIN)) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Limita de cereri pe minut a fost atinsă. Încearcă din nou în câteva secunde.",
    });
  }

  const cleanToken = String(rawToken || "").trim();
  if (!isValidClientPortalTokenFormat(cleanToken)) {
    recordFailedPortalLookup(clientIp);
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Link-ul portalului client este invalid sau a expirat.",
    });
  }

  await ensureClientPortalTables(db);
  const res = await db.execute(sql`
    SELECT *
    FROM clientPortalLinks
    WHERE token = ${cleanToken}
    LIMIT 1
  `);
  const row = unwrapSqlRows<any>(res)[0];

  if (!row) {
    recordFailedPortalLookup(clientIp);
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Link-ul portalului client nu a fost găsit sau a fost regenerat.",
    });
  }

  const mapped = mapPortalLinkRow(row);
  if (!mapped.isEnabled) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Accesul la acest portal client este momentan dezactivat de furnizor.",
    });
  }

  return mapped;
}

async function collectTenantBankAccountsAndPaymentConfig(
  db: any,
  tenantId: number,
  tenantRow: any,
  settings: Record<string, any>
): Promise<{
  bankAccounts: PortalBankAccountInfo[];
  byCurrency: Map<string, PortalBankAccountInfo>;
  stripeEnabled: boolean;
  stripeSecretKey: string | null;
}> {
  await ensureBillingAutomationTables(db);

  const [cfgRes, stmtRows] = await Promise.all([
    db
      .execute(sql`
        SELECT enableStripe, stripeSecretKey, defaultIbanRon, defaultIbanEur
        FROM tenantPaymentLinksConfig
        WHERE tenantId = ${tenantId}
        LIMIT 1
      `)
      .catch(() => null),
    db
      .select({
        iban: bankStatements.iban,
        bankName: bankStatements.bankName,
        currency: bankStatements.currency,
      })
      .from(bankStatements)
      .where(eq(bankStatements.tenantId, tenantId))
      .orderBy(desc(bankStatements.id))
      .limit(40)
      .catch(() => []),
  ]);

  const cfg = cfgRes ? unwrapSqlRows<any>(cfgRes)[0] : null;
  const seenIbans = new Set<string>();
  const bankAccounts: PortalBankAccountInfo[] = [];
  const byCurrency = new Map<string, PortalBankAccountInfo>();

  const pushAccount = (
    rawIban?: string | null,
    rawBank?: string | null,
    rawCurrency?: string | null
  ) => {
    const cleanIban = normalizeIban(rawIban);
    if (!cleanIban || cleanIban.length < 14) return;
    const currency =
      String(rawCurrency || (cleanIban.startsWith("RO") ? "RON" : "EUR"))
        .trim()
        .toUpperCase() || "RON";
    const bank = String(rawBank || "").trim();
    const info: PortalBankAccountInfo = { iban: cleanIban, bank, currency };

    if (!byCurrency.has(currency)) {
      byCurrency.set(currency, info);
    }
    if (!seenIbans.has(cleanIban)) {
      seenIbans.add(cleanIban);
      bankAccounts.push(info);
    }
  };

  pushAccount(cfg?.defaultIbanRon, settings.bank || "", "RON");
  pushAccount(cfg?.defaultIbanEur, settings.bankEur || "", "EUR");

  if (Array.isArray(settings.bankAccounts)) {
    for (const acc of settings.bankAccounts) {
      pushAccount(acc?.iban, acc?.bank, acc?.currency);
    }
  }

  pushAccount(settings.iban, settings.bank, "RON");
  pushAccount(settings.ibanEur, settings.bankEur, "EUR");

  if ((tenantRow as any)?.iban) {
    pushAccount((tenantRow as any).iban, (tenantRow as any).bank, "RON");
  }

  for (const st of stmtRows) {
    pushAccount(st.iban, st.bankName, st.currency);
  }

  const stripeSecretKey = cfg?.stripeSecretKey
    ? String(cfg.stripeSecretKey).trim()
    : "";
  const stripeEnabled = Boolean(
    cfg && Number(cfg.enableStripe) === 1 && stripeSecretKey.length > 8
  );

  return {
    bankAccounts,
    byCurrency,
    stripeEnabled,
    stripeSecretKey: stripeEnabled ? stripeSecretKey : null,
  };
}

async function loadEmittedInvoicePartialPaymentsMap(
  db: any,
  tenantId: number
): Promise<Map<number, Array<{ amount: number }>>> {
  const map = new Map<number, Array<{ amount: number }>>();
  const seenKey = new Set<string>();

  const pushPayment = (invoiceId: number, amount: number, dedupeTag: string) => {
    if (!Number.isFinite(invoiceId) || invoiceId <= 0 || amount <= 0) return;
    if (seenKey.has(dedupeTag)) return;
    seenKey.add(dedupeTag);
    const arr = map.get(invoiceId) || [];
    arr.push({ amount: round2(amount) });
    map.set(invoiceId, arr);
  };

  // 1. Primary partial payments table (`invoicePayments`)
  try {
    await ensureBillingAutomationTables(db);
    const res = await db.execute(sql`
      SELECT id, targetId, amount, paymentDate, reference
      FROM invoicePayments
      WHERE tenantId = ${tenantId}
        AND targetType = 'emitted'
    `);
    for (const r of unwrapSqlRows<any>(res)) {
      const targetId = Number(r.targetId);
      const amt = parseFloat(String(r.amount || "0")) || 0;
      const sig = `${targetId}:${amt.toFixed(2)}:${String(r.paymentDate || "")}:${String(r.reference || r.id)}`;
      pushPayment(targetId, amt, sig);
    }
  } catch {
    /* ignore if unavailable */
  }

  // 2. Optional `invoicePartialPayments` table if present in DB
  try {
    const partialColsRes = await db.execute(
      sql`SHOW COLUMNS FROM invoicePartialPayments`
    );
    const partialCols = unwrapSqlRows<any>(partialColsRes).map((c) =>
      String(c.Field)
    );
    const invFk = partialCols.includes("emittedInvoiceId")
      ? "emittedInvoiceId"
      : partialCols.includes("invoiceId")
        ? "invoiceId"
        : partialCols.includes("targetId")
          ? "targetId"
          : null;
    if (invFk && partialCols.includes("tenantId") && partialCols.includes("amount")) {
      const pRes = await db.execute(
        sql`SELECT * FROM invoicePartialPayments WHERE tenantId = ${tenantId}`
      );
      for (const r of unwrapSqlRows<any>(pRes)) {
        const targetId = Number(r[invFk]);
        const amt = parseFloat(String(r.amount || "0")) || 0;
        const sig = `ipp:${targetId}:${amt.toFixed(2)}:${String(r.paymentDate || "")}:${String(r.id || "")}`;
        pushPayment(targetId, amt, sig);
      }
    }
  } catch {
    /* invoicePartialPayments table does not exist */
  }

  return map;
}

async function loadExistingStripeLinksMap(
  db: any,
  tenantId: number
): Promise<Map<number, string>> {
  const urlByInvoiceId = new Map<number, string>();
  try {
    const colsRes = await db.execute(sql`SHOW COLUMNS FROM billingPaymentLinks`);
    const cols = unwrapSqlRows<any>(colsRes).map((c) => String(c.Field));
    if (!cols.includes("tenantId")) return urlByInvoiceId;

    const invCol = cols.includes("emittedInvoiceId")
      ? "emittedInvoiceId"
      : cols.includes("invoiceId")
        ? "invoiceId"
        : cols.includes("targetId")
          ? "targetId"
          : null;
    const urlCol = cols.includes("url")
      ? "url"
      : cols.includes("paymentUrl")
        ? "paymentUrl"
        : cols.includes("checkoutUrl")
          ? "checkoutUrl"
          : null;

    if (!invCol || !urlCol) return urlByInvoiceId;

    const rowsRes = await db.execute(
      sql`SELECT * FROM billingPaymentLinks WHERE tenantId = ${tenantId} ORDER BY id DESC`
    );
    for (const r of unwrapSqlRows<any>(rowsRes)) {
      const isInactive =
        ("isActive" in r && Number(r.isActive) === 0) ||
        ("status" in r &&
          ["expired", "cancelled", "inactive", "completed"].includes(
            String(r.status || "").toLowerCase()
          ));
      if (isInactive) continue;
      const invId = Number(r[invCol]);
      const url = String(r[urlCol] || "").trim();
      if (invId > 0 && /^https:\/\/checkout\.stripe\.com\/|^https:\/\/buy\.stripe\.com\//i.test(url)) {
        if (!urlByInvoiceId.has(invId)) {
          urlByInvoiceId.set(invId, url);
        }
      }
    }
  } catch {
    /* billingPaymentLinks table does not exist */
  }
  return urlByInvoiceId;
}

export async function getPublicClientPortalOverview(
  db: any,
  rawToken: string,
  clientIp = "unknown"
): Promise<PublicClientPortalOverview> {
  const link = await resolveActivePortalLinkByToken(db, rawToken, clientIp);

  // Atomically increment accessCount & update lastAccessedAt
  await db.execute(sql`
    UPDATE clientPortalLinks
    SET accessCount = COALESCE(accessCount, 0) + 1,
        lastAccessedAt = CURRENT_TIMESTAMP
    WHERE id = ${link.id} AND tenantId = ${link.tenantId}
  `);
  const currentAccessCount = link.accessCount + 1;

  const [tenantRow] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, link.tenantId))
    .limit(1);

  if (!tenantRow) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Furnizorul asociat portalului nu a fost găsit.",
    });
  }

  const settings = parseSettingsJson(tenantRow.settings);
  const bankAndPay = await collectTenantBankAccountsAndPaymentConfig(
    db,
    link.tenantId,
    tenantRow,
    settings
  );

  // Load canonical client details from tenant's `clients` table if present
  const tenantClients = await db
    .select()
    .from(clients)
    .where(eq(clients.tenantId, link.tenantId));

  const clientFilter = {
    clientId: link.clientId,
    clientCUI: link.clientCUI,
    clientName: link.clientName,
  };

  const matchedClient =
    (link.clientId
      ? tenantClients.find((c: any) => Number(c.id) === Number(link.clientId))
      : null) ||
    tenantClients.find((c: any) =>
      doesTariffMatchClient(
        {
          clientId: c.id,
          clientCUI: c.cui || null,
          clientName: c.name || "",
        },
        clientFilter
      )
    );

  const effectiveClientFilter = {
    clientId: matchedClient ? Number(matchedClient.id) : link.clientId,
    clientCUI: matchedClient?.cui || link.clientCUI,
    clientName: matchedClient?.name || link.clientName,
  };

  const matchesPortalClient = (candidate: {
    clientId?: number | null;
    clientCUI?: string | null;
    clientName?: string | null;
  }): boolean => {
    return (
      doesTariffMatchClient(
        {
          clientId: candidate.clientId ?? null,
          clientCUI: candidate.clientCUI ?? null,
          clientName: candidate.clientName || "",
        },
        clientFilter
      ) ||
      doesTariffMatchClient(
        {
          clientId: candidate.clientId ?? null,
          clientCUI: candidate.clientCUI ?? null,
          clientName: candidate.clientName || "",
        },
        effectiveClientFilter
      )
    );
  };

  const todayIso = todayIsoBucharest();

  // 1. Load Emitted Fiscal Invoices (`emittedInvoices` + `reInvoices` + `invoiceArchive` `direction = 'out'`, omitting heavy rawXml blobs)
  const { rawXml: _omitRawXml, ...emittedListCols } =
    getTableColumns(emittedInvoices);
  const { rawXml: _omitReinvXml, ...reinvoiceListCols } =
    getTableColumns(reInvoices);
  const { rawXml: _omitArchXml, ...archiveListCols } =
    getTableColumns(invoiceArchive);

  const [
    allTenantInvoices,
    allTenantReInvoices,
    allTenantArchiveOut,
    archiveWithXmlRows,
    paymentsMap,
    stripeLinksMap,
    bankReconMaps,
  ] = await Promise.all([
    db
      .select(emittedListCols)
      .from(emittedInvoices)
      .where(eq(emittedInvoices.tenantId, link.tenantId))
      .orderBy(desc(emittedInvoices.issueDate), desc(emittedInvoices.id)),
    db
      .select(reinvoiceListCols)
      .from(reInvoices)
      .where(eq(reInvoices.tenantId, link.tenantId))
      .orderBy(desc(reInvoices.issueDate), desc(reInvoices.id)),
    db
      .select(archiveListCols)
      .from(invoiceArchive)
      .where(
        and(
          eq(invoiceArchive.tenantId, link.tenantId),
          eq(invoiceArchive.direction, "out")
        )
      )
      .orderBy(desc(invoiceArchive.issueDate), desc(invoiceArchive.id)),
    db
      .select({ id: invoiceArchive.id })
      .from(invoiceArchive)
      .where(
        and(
          eq(invoiceArchive.tenantId, link.tenantId),
          eq(invoiceArchive.direction, "out"),
          sql`${invoiceArchive.rawXml} IS NOT NULL AND LENGTH(TRIM(${invoiceArchive.rawXml})) > 0`
        )
      ),
    loadEmittedInvoicePartialPaymentsMap(db, link.tenantId),
    loadExistingStripeLinksMap(db, link.tenantId),
    getTenantBankReconciliationMaps(db, link.tenantId).catch(() => ({
      byInvoiceKey: new Map<string, any>(),
    })),
  ]);

  const byBankInvoiceKey = bankReconMaps.byInvoiceKey;
  const archiveXmlIdSet = new Set<number>(
    archiveWithXmlRows.map((r: any) => Number(r.id))
  );

  const isTrueDraftDoc = (doc: {
    status?: string | null;
    spvIndex?: string | null;
    spvStatus?: string | null;
  }): boolean => {
    const raw = String(doc.status || "").toLowerCase();
    if (raw !== "draft") return false;
    const hasSpvSent =
      Boolean(String(doc.spvIndex || "").trim()) ||
      doc.spvStatus === "validat" ||
      doc.spvStatus === "in_procesare";
    return !hasSpvSent;
  };

  const normDocDedupKey = (num?: string | null): string =>
    String(num || "")
      .trim()
      .toUpperCase()
      .replace(/[\s\-_/]+/g, "");

  const seenSpvIndexes = new Set<string>();
  const seenDocNumbers = new Set<string>();

  const clientEmittedInvoices = allTenantInvoices.filter((inv: any) => {
    if (isTrueDraftDoc(inv)) return false;
    return matchesPortalClient({
      clientId: inv.clientId,
      clientCUI: inv.clientCUI,
      clientName: inv.clientName,
    });
  });

  for (const inv of clientEmittedInvoices) {
    const spvIdx = String(inv.spvIndex || "").trim();
    if (spvIdx) seenSpvIndexes.add(spvIdx);
    const disp = formatDisplayDocNumber(
      inv.series,
      inv.number,
      "FACT",
      inv.id
    );
    const nk1 = normDocDedupKey(disp);
    const nk2 = normDocDedupKey(inv.number);
    if (nk1) seenDocNumbers.add(nk1);
    if (nk2) seenDocNumbers.add(nk2);
  }

  const clientReInvoices = allTenantReInvoices.filter((rInv: any) => {
    if (isTrueDraftDoc(rInv)) return false;
    if (
      !matchesPortalClient({
        clientId: rInv.clientId,
        clientCUI: rInv.clientCUI,
        clientName: rInv.clientName,
      })
    ) {
      return false;
    }
    const spvIdx = String(rInv.spvIndex || "").trim();
    const nk = normDocDedupKey(rInv.number);
    if ((spvIdx && seenSpvIndexes.has(spvIdx)) || (nk && seenDocNumbers.has(nk))) {
      return false;
    }
    if (spvIdx) seenSpvIndexes.add(spvIdx);
    if (nk) seenDocNumbers.add(nk);
    return true;
  });

  const clientArchiveOutInvoices = allTenantArchiveOut.filter((arch: any) => {
    if (
      !matchesPortalClient({
        clientId: null,
        clientCUI: arch.supplierCUI,
        clientName: arch.supplierName,
      })
    ) {
      return false;
    }
    const spvIdx = String(arch.spvIndex || "").trim();
    const nk = normDocDedupKey(arch.invoiceNumber);
    if ((spvIdx && seenSpvIndexes.has(spvIdx)) || (nk && seenDocNumbers.has(nk))) {
      return false;
    }
    if (spvIdx) seenSpvIndexes.add(spvIdx);
    if (nk) seenDocNumbers.add(nk);
    return true;
  });

  const unpaidMap = new Map<string, number>();
  const paidMap = new Map<string, number>();
  let unpaidInvoicesCount = 0;
  let paidInvoicesCount = 0;

  const encodedToken = encodeURIComponent(link.token);

  const buildPortalInvoiceEntry = async (opts: {
    id: number;
    source: "emitted" | "reinvoice" | "archive";
    series: string;
    number: string;
    displayNumber: string;
    issueDate: string;
    dueDate: string | null;
    currency: string;
    subtotal: number;
    totalVAT: number;
    total: number;
    rawStatus: string;
    isBankReconciled: boolean;
    partialList: Array<{ amount: number }>;
    spvStatus: string | null;
    spvIndex: string | null;
    notes: string | null;
    companyIBAN?: string | null;
    companyBank?: string | null;
    existingStripeUrl: string | null;
    allowStripe: boolean;
    pdfPreviewUrl: string;
    pdfDownloadUrl: string;
    xmlDownloadUrl: string | null;
  }): Promise<PublicPortalInvoiceRow> => {
    const {
      id,
      source,
      series,
      number,
      displayNumber,
      issueDate,
      dueDate,
      currency,
      subtotal,
      totalVAT,
      total,
      rawStatus,
      isBankReconciled,
      partialList,
      spvStatus,
      spvIndex,
      notes,
      companyIBAN,
      companyBank,
      existingStripeUrl,
      allowStripe,
      pdfPreviewUrl,
      pdfDownloadUrl,
      xmlDownloadUrl,
    } = opts;

    let paidAmount = 0;
    let remainingAmount = 0;
    let paymentState: "paid" | "partial" | "unpaid" | "cancelled" = "unpaid";

    const isPaidStatus =
      rawStatus === "paid" ||
      (source === "archive" && rawStatus === "processed");

    if (rawStatus === "cancelled") {
      paymentState = "cancelled";
      paidAmount = 0;
      remainingAmount = 0;
    } else if (total <= 0) {
      paymentState = "paid";
      paidAmount = total;
      remainingAmount = 0;
    } else if (isPaidStatus || isBankReconciled) {
      paidAmount = total;
      remainingAmount = 0;
      paymentState = "paid";
    } else if (partialList.length > 0) {
      const prog = computeInvoicePaymentProgress(total, partialList);
      paidAmount = prog.paidAmount;
      remainingAmount = prog.remainingAmount;
      paymentState = prog.state;
    } else {
      paidAmount = 0;
      remainingAmount = total;
      paymentState = "unpaid";
    }

    if (paymentState !== "cancelled") {
      if (paidAmount > 0.004) {
        paidMap.set(currency, round2((paidMap.get(currency) || 0) + paidAmount));
      }
      if (paymentState === "paid" && total > 0) {
        paidInvoicesCount += 1;
      }
      if (remainingAmount > 0.004) {
        unpaidMap.set(
          currency,
          round2((unpaidMap.get(currency) || 0) + remainingAmount)
        );
        unpaidInvoicesCount += 1;
      }
    }

    const fallbackAcc =
      bankAndPay.byCurrency.get(currency) ||
      bankAndPay.byCurrency.get("RON") ||
      bankAndPay.bankAccounts[0] ||
      null;

    const resolvedIban =
      normalizeIban(companyIBAN) || fallbackAcc?.iban || "";
    const resolvedBank =
      String(companyBank || fallbackAcc?.bank || "").trim();
    const paymentReference = `Plata factura ${displayNumber}`;

    let epcQrDataUrl: string | null = null;
    if (
      paymentState !== "paid" &&
      paymentState !== "cancelled" &&
      remainingAmount > 0.05 &&
      resolvedIban
    ) {
      try {
        const epcPayload = buildEpcQrPayload({
          beneficiaryName: tenantRow.name || "Furnizor",
          iban: resolvedIban,
          amount: remainingAmount,
          currency,
          invoiceNumber: displayNumber,
        });
        epcQrDataUrl = await QRCode.toDataURL(epcPayload, {
          errorCorrectionLevel: "M",
          margin: 1,
          width: 280,
        });
      } catch {
        epcQrDataUrl = null;
      }
    }

    const isOverdue = Boolean(
      paymentState !== "paid" &&
        paymentState !== "cancelled" &&
        remainingAmount > 0.05 &&
        (rawStatus === "overdue" || (dueDate && dueDate < todayIso))
    );

    const canPay =
      paymentState !== "paid" &&
      paymentState !== "cancelled" &&
      remainingAmount > 0.05;

    return {
      id,
      source,
      series,
      number,
      displayNumber,
      issueDate,
      dueDate,
      currency,
      subtotal,
      totalVAT,
      total,
      paidAmount,
      remainingAmount,
      paymentState,
      status: paymentState === "paid" ? "paid" : rawStatus,
      isOverdue,
      spvStatus,
      spvIndex,
      notes,
      beneficiaryName: String(tenantRow.name || ""),
      iban: resolvedIban,
      bank: resolvedBank,
      paymentReference,
      epcQrDataUrl,
      stripePaymentUrl: canPay && allowStripe ? existingStripeUrl : null,
      canCreateStripeCheckout: Boolean(
        canPay && allowStripe && bankAndPay.stripeEnabled
      ),
      allowXmlDownload: link.allowXmlDownload,
      pdfPreviewUrl,
      pdfDownloadUrl,
      xmlDownloadUrl,
    };
  };

  const portalInvoicesUnsorted: PublicPortalInvoiceRow[] = await Promise.all([
    ...clientEmittedInvoices.map((inv: any) => {
      const currency =
        String(inv.currency || "RON").trim().toUpperCase() || "RON";
      const total = round2(parseFloat(String(inv.total || "0")) || 0);
      const subtotal = round2(parseFloat(String(inv.subtotal || "0")) || 0);
      const totalVAT = round2(parseFloat(String(inv.totalVAT || "0")) || 0);
      const rawStatus =
        String(inv.status || "").toLowerCase() === "draft"
          ? "sent"
          : String(inv.status || "sent").toLowerCase();
      const displayNumber = formatDisplayDocNumber(
        inv.series,
        inv.number,
        "FACT",
        inv.id
      );
      return buildPortalInvoiceEntry({
        id: Number(inv.id),
        source: "emitted",
        series: String(inv.series || "FACT"),
        number: String(inv.number || displayNumber),
        displayNumber,
        issueDate: String(inv.issueDate || "").slice(0, 10),
        dueDate: inv.dueDate ? String(inv.dueDate).slice(0, 10) : null,
        currency,
        subtotal,
        totalVAT,
        total,
        rawStatus,
        isBankReconciled: byBankInvoiceKey.has(`emitted:${inv.id}`),
        partialList: paymentsMap.get(Number(inv.id)) || [],
        spvStatus: inv.spvStatus ? String(inv.spvStatus) : null,
        spvIndex: inv.spvIndex ? String(inv.spvIndex) : null,
        notes: inv.notes ? String(inv.notes) : null,
        companyIBAN: inv.companyIBAN,
        companyBank: inv.companyBank,
        existingStripeUrl: stripeLinksMap.get(Number(inv.id)) || null,
        allowStripe: true,
        pdfPreviewUrl: `/api/client-portal/${encodedToken}/invoice/${inv.id}/pdf`,
        pdfDownloadUrl: `/api/client-portal/${encodedToken}/invoice/${inv.id}/pdf?download=1`,
        xmlDownloadUrl: link.allowXmlDownload
          ? `/api/client-portal/${encodedToken}/invoice/${inv.id}/xml`
          : null,
      });
    }),
    ...clientReInvoices.map((rInv: any) => {
      const currency =
        String(rInv.currency || "RON").trim().toUpperCase() || "RON";
      const total = round2(parseFloat(String(rInv.total || "0")) || 0);
      const subtotal = round2(parseFloat(String(rInv.subtotal || "0")) || 0);
      const totalVAT = round2(parseFloat(String(rInv.totalVAT || "0")) || 0);
      const rawStatus =
        String(rInv.status || "").toLowerCase() === "draft"
          ? "sent"
          : String(rInv.status || "sent").toLowerCase();
      const displayNumber =
        String(rInv.number || "").trim() || `RF-${rInv.id}`;
      return buildPortalInvoiceEntry({
        id: Number(rInv.id),
        source: "reinvoice",
        series: "RF",
        number: displayNumber,
        displayNumber,
        issueDate: String(rInv.issueDate || "").slice(0, 10),
        dueDate: rInv.dueDate ? String(rInv.dueDate).slice(0, 10) : null,
        currency,
        subtotal,
        totalVAT,
        total,
        rawStatus,
        isBankReconciled: byBankInvoiceKey.has(`reinvoice:${rInv.id}`),
        partialList: [],
        spvStatus: rInv.spvStatus ? String(rInv.spvStatus) : null,
        spvIndex: rInv.spvIndex ? String(rInv.spvIndex) : null,
        notes: rInv.notes ? String(rInv.notes) : null,
        companyIBAN: null,
        companyBank: null,
        existingStripeUrl: null,
        allowStripe: false,
        pdfPreviewUrl: `/api/client-portal/${encodedToken}/reinvoice/${rInv.id}/pdf`,
        pdfDownloadUrl: `/api/client-portal/${encodedToken}/reinvoice/${rInv.id}/pdf?download=1`,
        xmlDownloadUrl: link.allowXmlDownload
          ? `/api/client-portal/${encodedToken}/reinvoice/${rInv.id}/xml`
          : null,
      });
    }),
    ...clientArchiveOutInvoices.map((arch: any) => {
      const currency =
        String(arch.currency || "RON").trim().toUpperCase() || "RON";
      const total = round2(parseFloat(String(arch.total || "0")) || 0);
      const totalVAT = round2(parseFloat(String(arch.totalVAT || "0")) || 0);
      const subtotal = round2(total - totalVAT);
      const rawStatus = String(arch.status || "sent").toLowerCase();
      const displayNumber =
        String(arch.invoiceNumber || "").trim() || `FACT-SPV-${arch.id}`;
      const hasXml = archiveXmlIdSet.has(Number(arch.id));
      return buildPortalInvoiceEntry({
        id: Number(arch.id),
        source: "archive",
        series: "SPV",
        number: displayNumber,
        displayNumber,
        issueDate: String(arch.issueDate || "").slice(0, 10),
        dueDate: arch.dueDate ? String(arch.dueDate).slice(0, 10) : null,
        currency,
        subtotal,
        totalVAT,
        total,
        rawStatus,
        isBankReconciled: byBankInvoiceKey.has(`archive:${arch.id}`),
        partialList: [],
        spvStatus: arch.spvIndex ? "validat" : null,
        spvIndex: arch.spvIndex ? String(arch.spvIndex) : null,
        notes: arch.notes ? String(arch.notes) : null,
        companyIBAN: null,
        companyBank: null,
        existingStripeUrl: null,
        allowStripe: false,
        pdfPreviewUrl: `/api/client-portal/${encodedToken}/archive/${arch.id}/pdf`,
        pdfDownloadUrl: `/api/client-portal/${encodedToken}/archive/${arch.id}/pdf?download=1`,
        xmlDownloadUrl:
          link.allowXmlDownload && hasXml
            ? `/api/client-portal/${encodedToken}/archive/${arch.id}/xml`
            : null,
      });
    }),
  ]);

  const portalInvoices = portalInvoicesUnsorted.sort((a, b) => {
    const cmp = (b.issueDate || "").localeCompare(a.issueDate || "");
    return cmp !== 0 ? cmp : b.id - a.id;
  });

  // 2. Load Proforme from `commercialDocuments` (docType = 'proforma', status != 'draft')
  await ensureCommercialDocsTables(db);
  const proformasRes = await db.execute(sql`
    SELECT *
    FROM commercialDocuments
    WHERE tenantId = ${link.tenantId}
      AND docType = 'proforma'
      AND status != 'draft'
    ORDER BY issueDate DESC, id DESC
  `);

  const clientProformaRows = unwrapSqlRows<any>(proformasRes).filter(
    (doc: any) =>
      String(doc.status || "").toLowerCase() !== "draft" &&
      matchesPortalClient({
        clientId: doc.clientId ? Number(doc.clientId) : null,
        clientCUI: doc.clientCUI || null,
        clientName: doc.clientName || "",
      })
  );

  const portalProformas: PublicPortalProformaRow[] = await Promise.all(
    clientProformaRows.map(async (doc: any) => {
      const currency = String(doc.currency || "RON").trim().toUpperCase() || "RON";
      const subtotal = round2(parseFloat(String(doc.subtotal || "0")) || 0);
      const totalVAT = round2(parseFloat(String(doc.totalVAT || "0")) || 0);
      const total = round2(parseFloat(String(doc.total || "0")) || 0);
      const status = String(doc.status || "sent").toLowerCase();
      const displayNumber = formatDisplayDocNumber(
        doc.series,
        doc.number,
        "PROF",
        doc.id
      );

      const fallbackAcc =
        bankAndPay.byCurrency.get(currency) ||
        bankAndPay.byCurrency.get("RON") ||
        bankAndPay.bankAccounts[0] ||
        null;

      const resolvedIban =
        normalizeIban(doc.companyIBAN) || fallbackAcc?.iban || "";
      const resolvedBank =
        String(doc.companyBank || fallbackAcc?.bank || "").trim();
      const paymentReference = `Plata factura ${displayNumber}`;

      let epcQrDataUrl: string | null = null;
      if (
        status !== "converted" &&
        status !== "cancelled" &&
        total > 0.05 &&
        resolvedIban
      ) {
        try {
          const epcPayload = buildEpcQrPayload({
            beneficiaryName: tenantRow.name || "Furnizor",
            iban: resolvedIban,
            amount: total,
            currency,
            invoiceNumber: displayNumber,
          });
          epcQrDataUrl = await QRCode.toDataURL(epcPayload, {
            errorCorrectionLevel: "M",
            margin: 1,
            width: 280,
          });
        } catch {
          epcQrDataUrl = null;
        }
      }

      return {
        id: Number(doc.id),
        series: String(doc.series || "PROF"),
        number: String(doc.number || displayNumber),
        displayNumber,
        issueDate: String(doc.issueDate || "").slice(0, 10),
        dueDate: doc.dueDate ? String(doc.dueDate).slice(0, 10) : null,
        validUntil: doc.validUntil ? String(doc.validUntil).slice(0, 10) : null,
        currency,
        subtotal,
        totalVAT,
        total,
        status,
        convertedEmittedInvoiceId: doc.convertedEmittedInvoiceId
          ? Number(doc.convertedEmittedInvoiceId)
          : null,
        notes: doc.notes ? String(doc.notes) : null,
        beneficiaryName: String(tenantRow.name || ""),
        iban: resolvedIban,
        bank: resolvedBank,
        paymentReference,
        epcQrDataUrl,
        pdfPreviewUrl: `/api/client-portal/${encodedToken}/proforma/${doc.id}/pdf`,
        pdfDownloadUrl: `/api/client-portal/${encodedToken}/proforma/${doc.id}/pdf?download=1`,
      };
    })
  );

  // Subscriptions are intentionally omitted from the public Client Portal
  const portalSubscriptions: PublicPortalSubscriptionRow[] = [];

  const latestInv =
    portalInvoices.find((i) => i.paymentState !== "cancelled") ||
    portalInvoices[0] ||
    null;

  const preferredFallbackCur =
    portalInvoices[0]?.currency ||
    portalProformas[0]?.currency ||
    "RON";

  return {
    portal: {
      token: link.token,
      allowXmlDownload: link.allowXmlDownload,
      accessCount: currentAccessCount,
      todayIso,
    },
    supplier: {
      name: String(tenantRow.name || "Furnizor"),
      cui: String(tenantRow.cui || ""),
      regCom: String(settings.regCom || ""),
      address: String(tenantRow.address || ""),
      city: String(settings.city || ""),
      county: String(settings.county || ""),
      country: String(settings.country || "RO"),
      phone: String(tenantRow.phone || settings.phone || ""),
      email: String(tenantRow.email || settings.email || ""),
      themeColor: sanitizeSafeHexColor(
        settings.themeColor || settings.theme,
        "#0071e3"
      ),
      logoUrl: sanitizePublicLogoUrl(settings.logoBase64),
      logoHasBackground: Boolean(settings.logoHasBackground),
      logoBgColor: sanitizeSafeHexColor(settings.logoBgColor, "#0f172a"),
      bankAccounts: bankAndPay.bankAccounts,
      stripeEnabled: bankAndPay.stripeEnabled,
    },
    client: {
      id: matchedClient ? Number(matchedClient.id) : link.clientId,
      name: String(matchedClient?.name || link.clientName || "Client"),
      cui: matchedClient?.cui || link.clientCUI || null,
      regCom: matchedClient?.regCom || null,
      address: matchedClient?.address || null,
      city: matchedClient?.city || null,
      country: matchedClient?.country || null,
      email: matchedClient?.email || link.clientEmail || null,
      phone: matchedClient?.phone || link.clientPhone || null,
    },
    kpis: {
      unpaidByCurrency: mapTotalsMapToOrderedEntries(
        unpaidMap,
        preferredFallbackCur
      ),
      unpaidInvoicesCount,
      paidByCurrency: mapTotalsMapToOrderedEntries(
        paidMap,
        preferredFallbackCur
      ),
      paidInvoicesCount,
      activeSubscriptionsByCurrency: [],
      activeSubscriptionsCount: 0,
      latestInvoice: latestInv
        ? {
            id: latestInv.id,
            displayNumber: latestInv.displayNumber,
            issueDate: latestInv.issueDate,
            total: latestInv.total,
            currency: latestInv.currency,
            paymentState: latestInv.paymentState,
          }
        : null,
    },
    subscriptions: portalSubscriptions,
    invoices: portalInvoices,
    proformas: portalProformas,
  };
}

// ─── 4. Public Portal Stripe Checkout Session Generator ───────────────────────

export async function createPublicPortalStripeCheckout(
  db: any,
  rawToken: string,
  invoiceId: number,
  rawOriginUrl?: string | null,
  clientIp = "unknown"
): Promise<{ url: string; sessionId: string; amount: number; currency: string }> {
  const link = await resolveActivePortalLinkByToken(db, rawToken, clientIp);

  const [inv] = await db
    .select()
    .from(emittedInvoices)
    .where(
      and(
        eq(emittedInvoices.id, invoiceId),
        eq(emittedInvoices.tenantId, link.tenantId)
      )
    )
    .limit(1);

  const invRawStatus = String(inv.status || "").toLowerCase();
  const invIsTrueDraft =
    invRawStatus === "draft" &&
    !String(inv.spvIndex || "").trim() &&
    inv.spvStatus !== "validat" &&
    inv.spvStatus !== "in_procesare";

  if (!inv || invIsTrueDraft || invRawStatus === "cancelled") {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Factura selectată nu este disponibilă pentru plată.",
    });
  }

  const belongsToClient = await verifyPortalClientOwnsRecord(db, link, {
    clientId: inv.clientId ?? null,
    clientCUI: inv.clientCUI ?? null,
    clientName: inv.clientName || "",
  });
  if (!belongsToClient) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Factura nu aparține acestui portal client.",
    });
  }

  // Check if an existing active link already exists in `billingPaymentLinks`
  const [existingStripeMap, paymentsMap, bankReconMaps] = await Promise.all([
    loadExistingStripeLinksMap(db, link.tenantId),
    loadEmittedInvoicePartialPaymentsMap(db, link.tenantId),
    getTenantBankReconciliationMaps(db, link.tenantId).catch(() => ({
      byInvoiceKey: new Map<string, any>(),
    })),
  ]);
  const existingUrl = existingStripeMap.get(Number(inv.id));
  const total = Math.max(0, round2(parseFloat(String(inv.total || "0")) || 0));
  const prog = computeInvoicePaymentProgress(
    total,
    paymentsMap.get(Number(inv.id)) || []
  );
  const remaining =
    invRawStatus === "paid" ||
    bankReconMaps.byInvoiceKey.has(`emitted:${inv.id}`) ||
    prog.state === "paid"
      ? 0
      : prog.remainingAmount;

  if (remaining <= 0.05) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Factura este deja achitată integral.",
    });
  }

  if (existingUrl) {
    return {
      url: existingUrl,
      sessionId: "existing",
      amount: remaining,
      currency: String(inv.currency || "RON").toUpperCase(),
    };
  }

  await ensureBillingAutomationTables(db);
  const cfgRes = await db.execute(sql`
    SELECT enableStripe, stripeSecretKey
    FROM tenantPaymentLinksConfig
    WHERE tenantId = ${link.tenantId}
    LIMIT 1
  `);
  const cfg = unwrapSqlRows<any>(cfgRes)[0];
  const secretKey = String(cfg?.stripeSecretKey || "").trim();

  if (!cfg || Number(cfg.enableStripe) !== 1 || !secretKey) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Plata cu cardul prin Stripe nu este activă pentru acest furnizor.",
    });
  }

  const [tenantRow] = await db
    .select({ name: tenants.name })
    .from(tenants)
    .where(eq(tenants.id, link.tenantId))
    .limit(1);

  let cleanOrigin = "https://facturaspv.ro";
  if (rawOriginUrl) {
    try {
      const parsed = new URL(String(rawOriginUrl).trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        cleanOrigin = parsed.origin;
      }
    } catch {
      /* fallback to default origin */
    }
  }

  const returnBase = `${cleanOrigin}/portal-client/${encodeURIComponent(link.token)}`;
  const unitAmountCents = Math.round(remaining * 100);
  const currency = String(inv.currency || "RON").trim().toLowerCase();
  const displayNum = formatDisplayDocNumber(
    inv.series,
    inv.number,
    "FACT",
    inv.id
  );

  const body = new URLSearchParams();
  body.set("mode", "payment");
  body.set(
    "success_url",
    `${returnBase}?stripe=success&invoice=${encodeURIComponent(String(inv.id))}`
  );
  body.set(
    "cancel_url",
    `${returnBase}?stripe=cancel&invoice=${encodeURIComponent(String(inv.id))}`
  );
  body.set("client_reference_id", `${link.tenantId}:${inv.id}`);
  const customerEmail = inv.clientEmail || link.clientEmail || "";
  if (customerEmail && String(customerEmail).includes("@")) {
    body.set("customer_email", String(customerEmail).trim());
  }
  body.set("line_items[0][quantity]", "1");
  body.set("line_items[0][price_data][currency]", currency);
  body.set("line_items[0][price_data][unit_amount]", String(unitAmountCents));
  body.set(
    "line_items[0][price_data][product_data][name]",
    `Factura ${displayNum} — ${tenantRow?.name || "Furnizor"}`
  );
  body.set("metadata[tenantId]", String(link.tenantId));
  body.set("metadata[emittedInvoiceId]", String(inv.id));
  body.set("metadata[invoiceNumber]", displayNum);

  const stripeRes = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
  });

  const data: any = await stripeRes.json().catch(() => null);
  if (!stripeRes.ok || !data?.url || !data?.id) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        data?.error?.message ||
        "Nu s-a putut inițializa sesiunea de plată Stripe.",
    });
  }

  return {
    url: String(data.url),
    sessionId: String(data.id),
    amount: remaining,
    currency: currency.toUpperCase(),
  };
}

// ─── 5. Public Express Download Routes (PDF & e-Factura UBL XML) ──────────────

async function verifyPortalClientOwnsRecord(
  db: any,
  link: ClientPortalLinkRecord,
  record: {
    clientId?: number | null;
    clientCUI?: string | null;
    clientName?: string | null;
  }
): Promise<boolean> {
  const linkFilter = {
    clientId: link.clientId,
    clientCUI: link.clientCUI,
    clientName: link.clientName,
  };
  if (
    doesTariffMatchClient(
      {
        clientId: record.clientId ?? null,
        clientCUI: record.clientCUI ?? null,
        clientName: record.clientName || "",
      },
      linkFilter
    )
  ) {
    return true;
  }

  const tenantClients = await db
    .select({
      id: clients.id,
      cui: clients.cui,
      name: clients.name,
    })
    .from(clients)
    .where(eq(clients.tenantId, link.tenantId));

  const matchedClient =
    (link.clientId
      ? tenantClients.find((c: any) => Number(c.id) === Number(link.clientId))
      : null) ||
    tenantClients.find((c: any) =>
      doesTariffMatchClient(
        {
          clientId: c.id,
          clientCUI: c.cui || null,
          clientName: c.name || "",
        },
        linkFilter
      )
    );

  if (
    matchedClient &&
    doesTariffMatchClient(
      {
        clientId: record.clientId ?? null,
        clientCUI: record.clientCUI ?? null,
        clientName: record.clientName || "",
      },
      {
        clientId: matchedClient.id,
        clientCUI: matchedClient.cui || null,
        clientName: matchedClient.name || "",
      }
    )
  ) {
    return true;
  }

  return false;
}

export function registerClientPortalPublicRoutes(app: Express): void {
  // 1. Fiscal Invoice PDF Download / Inline Preview
  app.get(
    "/api/client-portal/:token/invoice/:invoiceId/pdf",
    async (req: Request, res: Response) => {
      try {
        const db = await getDb();
        if (!db) {
          res.status(503).json({ error: "Baza de date nu este disponibilă." });
          return;
        }

        const ip = extractRequestIp(req);
        const link = await resolveActivePortalLinkByToken(
          db,
          String(req.params.token || ""),
          ip
        );

        const invoiceId = parseInt(String(req.params.invoiceId || ""), 10);
        if (!Number.isFinite(invoiceId) || invoiceId <= 0) {
          res.status(400).json({ error: "ID factură invalid." });
          return;
        }

        const [inv] = await db
          .select({
            id: emittedInvoices.id,
            tenantId: emittedInvoices.tenantId,
            series: emittedInvoices.series,
            number: emittedInvoices.number,
            status: emittedInvoices.status,
            spvIndex: emittedInvoices.spvIndex,
            spvStatus: emittedInvoices.spvStatus,
            clientId: emittedInvoices.clientId,
            clientCUI: emittedInvoices.clientCUI,
            clientName: emittedInvoices.clientName,
          })
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.id, invoiceId),
              eq(emittedInvoices.tenantId, link.tenantId)
            )
          )
          .limit(1);

        const isTrueDraft =
          String(inv?.status || "").toLowerCase() === "draft" &&
          !String(inv?.spvIndex || "").trim() &&
          inv?.spvStatus !== "validat" &&
          inv?.spvStatus !== "in_procesare";

        if (!inv || isTrueDraft) {
          res.status(404).json({ error: "Factura nu a fost găsită." });
          return;
        }

        const isOwner = await verifyPortalClientOwnsRecord(db, link, {
          clientId: inv.clientId,
          clientCUI: inv.clientCUI,
          clientName: inv.clientName,
        });
        if (!isOwner) {
          res.status(403).json({ error: "Acces neautorizat la această factură." });
          return;
        }

        const pdfPkg = await generateEmittedInvoicePdfBuffer(
          inv.id,
          link.tenantId
        );
        const safeFilename = sanitizeAttachmentFilename(
          pdfPkg.filename || `Factura_${inv.number || inv.id}`,
          ".pdf"
        );
        const disposition =
          String(req.query.download || "") === "1" ? "attachment" : "inline";

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `${disposition}; filename="${safeFilename}"`
        );
        res.setHeader("Cache-Control", "private, no-store");
        res.send(pdfPkg.buffer);
      } catch (err: any) {
        const status =
          err instanceof TRPCError
            ? err.code === "TOO_MANY_REQUESTS"
              ? 429
              : err.code === "FORBIDDEN"
                ? 403
                : err.code === "NOT_FOUND"
                  ? 404
                  : 400
            : 500;
        res
          .status(status)
          .json({ error: err?.message || "Eroare la generarea PDF-ului facturii." });
      }
    }
  );

  // 2. Fiscal Invoice UBL 2.1 CIUS-RO e-Factura XML Download
  app.get(
    "/api/client-portal/:token/invoice/:invoiceId/xml",
    async (req: Request, res: Response) => {
      try {
        const db = await getDb();
        if (!db) {
          res.status(503).json({ error: "Baza de date nu este disponibilă." });
          return;
        }

        const ip = extractRequestIp(req);
        const link = await resolveActivePortalLinkByToken(
          db,
          String(req.params.token || ""),
          ip
        );

        if (!link.allowXmlDownload) {
          res.status(403).json({
            error: "Descărcarea fișierelor XML e-Factura este dezactivată pe acest portal.",
          });
          return;
        }

        const invoiceId = parseInt(String(req.params.invoiceId || ""), 10);
        if (!Number.isFinite(invoiceId) || invoiceId <= 0) {
          res.status(400).json({ error: "ID factură invalid." });
          return;
        }

        const [inv] = await db
          .select()
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.id, invoiceId),
              eq(emittedInvoices.tenantId, link.tenantId)
            )
          )
          .limit(1);

        const isTrueDraftXml =
          String(inv?.status || "").toLowerCase() === "draft" &&
          !String(inv?.spvIndex || "").trim() &&
          inv?.spvStatus !== "validat" &&
          inv?.spvStatus !== "in_procesare";

        if (!inv || isTrueDraftXml) {
          res.status(404).json({ error: "Factura nu a fost găsită." });
          return;
        }

        const isOwner = await verifyPortalClientOwnsRecord(db, link, {
          clientId: inv.clientId,
          clientCUI: inv.clientCUI,
          clientName: inv.clientName,
        });
        if (!isOwner) {
          res.status(403).json({ error: "Acces neautorizat la această factură." });
          return;
        }

        let xmlContent = String(inv.rawXml || "").trim();
        if (!xmlContent) {
          const [invLines, [tenantRow]] = await Promise.all([
            db
              .select()
              .from(emittedInvoiceLines)
              .where(eq(emittedInvoiceLines.emittedInvoiceId, inv.id))
              .orderBy(
                asc(emittedInvoiceLines.lineOrder),
                asc(emittedInvoiceLines.id)
              ),
            db
              .select()
              .from(tenants)
              .where(eq(tenants.id, link.tenantId))
              .limit(1),
          ]);

          if (!tenantRow) {
            res.status(404).json({ error: "Datele emitentului lipsesc." });
            return;
          }

          xmlContent = generateUblXml(
            inv as any,
            invLines as any,
            tenantRow as any
          );
        }

        const displayNum = formatDisplayDocNumber(
          inv.series,
          inv.number,
          "FACT",
          inv.id
        );
        const safeXmlFilename = sanitizeAttachmentFilename(
          `eFactura_${displayNum}`,
          ".xml"
        );

        res.setHeader("Content-Type", "application/xml; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${safeXmlFilename}"`
        );
        res.setHeader("Cache-Control", "private, no-store");
        res.send(Buffer.from(xmlContent, "utf8"));
      } catch (err: any) {
        const status =
          err instanceof TRPCError
            ? err.code === "TOO_MANY_REQUESTS"
              ? 429
              : err.code === "FORBIDDEN"
                ? 403
                : err.code === "NOT_FOUND"
                  ? 404
                  : 400
            : 500;
        res
          .status(status)
          .json({ error: err?.message || "Eroare la generarea XML-ului e-Factura." });
      }
    }
  );

  // 3. Proforma PDF Download / Inline Preview
  app.get(
    "/api/client-portal/:token/proforma/:docId/pdf",
    async (req: Request, res: Response) => {
      try {
        const db = await getDb();
        if (!db) {
          res.status(503).json({ error: "Baza de date nu este disponibilă." });
          return;
        }

        const ip = extractRequestIp(req);
        const link = await resolveActivePortalLinkByToken(
          db,
          String(req.params.token || ""),
          ip
        );

        const docId = parseInt(String(req.params.docId || ""), 10);
        if (!Number.isFinite(docId) || docId <= 0) {
          res.status(400).json({ error: "ID proformă invalid." });
          return;
        }

        const commDoc = await getCommercialDocById(db, link.tenantId, docId);
        if (
          !commDoc ||
          commDoc.docType !== "proforma" ||
          String(commDoc.status || "").toLowerCase() === "draft"
        ) {
          res.status(404).json({ error: "Proforma nu a fost găsită." });
          return;
        }

        const isOwner = await verifyPortalClientOwnsRecord(db, link, {
          clientId: commDoc.clientId,
          clientCUI: commDoc.clientCUI,
          clientName: commDoc.clientName,
        });
        if (!isOwner) {
          res.status(403).json({ error: "Acces neautorizat la această proformă." });
          return;
        }

        const pdfBuffer = await generateCommercialDocPdfBuffer(
          db,
          link.tenantId,
          commDoc.id
        );
        const displayNum = formatDisplayDocNumber(
          commDoc.series,
          commDoc.number,
          "PROF",
          commDoc.id
        );
        const safeFilename = sanitizeAttachmentFilename(
          `Proforma_${displayNum}`,
          ".pdf"
        );
        const disposition =
          String(req.query.download || "") === "1" ? "attachment" : "inline";

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `${disposition}; filename="${safeFilename}"`
        );
        res.setHeader("Cache-Control", "private, no-store");
        res.send(pdfBuffer);
      } catch (err: any) {
        const status =
          err instanceof TRPCError
            ? err.code === "TOO_MANY_REQUESTS"
              ? 429
              : err.code === "FORBIDDEN"
                ? 403
                : err.code === "NOT_FOUND"
                  ? 404
                  : 400
            : 500;
        res
          .status(status)
          .json({ error: err?.message || "Eroare la generarea PDF-ului proformei." });
      }
    }
  );

  // 4. Re-Invoice PDF & XML Download / Inline Preview
  app.get(
    "/api/client-portal/:token/reinvoice/:reinvoiceId/pdf",
    async (req: Request, res: Response) => {
      try {
        const db = await getDb();
        if (!db) {
          res.status(503).json({ error: "Baza de date nu este disponibilă." });
          return;
        }
        const ip = extractRequestIp(req);
        const link = await resolveActivePortalLinkByToken(
          db,
          String(req.params.token || ""),
          ip
        );
        const reinvoiceId = parseInt(String(req.params.reinvoiceId || ""), 10);
        if (!Number.isFinite(reinvoiceId) || reinvoiceId <= 0) {
          res.status(400).json({ error: "ID factură invalid." });
          return;
        }
        const [ri] = await db
          .select({
            id: reInvoices.id,
            tenantId: reInvoices.tenantId,
            status: reInvoices.status,
            spvIndex: reInvoices.spvIndex,
            spvStatus: reInvoices.spvStatus,
            clientId: reInvoices.clientId,
            clientCUI: reInvoices.clientCUI,
            clientName: reInvoices.clientName,
          })
          .from(reInvoices)
          .where(
            and(
              eq(reInvoices.id, reinvoiceId),
              eq(reInvoices.tenantId, link.tenantId)
            )
          )
          .limit(1);

        const isDraft =
          String(ri?.status || "").toLowerCase() === "draft" &&
          !String(ri?.spvIndex || "").trim() &&
          ri?.spvStatus !== "validat" &&
          ri?.spvStatus !== "in_procesare";
        if (!ri || isDraft) {
          res.status(404).json({ error: "Factura nu a fost găsită." });
          return;
        }
        const isOwner = await verifyPortalClientOwnsRecord(db, link, {
          clientId: ri.clientId,
          clientCUI: ri.clientCUI,
          clientName: ri.clientName,
        });
        if (!isOwner) {
          res
            .status(403)
            .json({ error: "Acces neautorizat la această factură." });
          return;
        }
        await streamReinvoicePdfById(req, res, ri.id);
      } catch (err: any) {
        const status =
          err instanceof TRPCError
            ? err.code === "TOO_MANY_REQUESTS"
              ? 429
              : err.code === "FORBIDDEN"
                ? 403
                : err.code === "NOT_FOUND"
                  ? 404
                  : 400
            : 500;
        if (!res.headersSent) {
          res
            .status(status)
            .json({ error: err?.message || "Eroare la generarea PDF-ului." });
        }
      }
    }
  );

  app.get(
    "/api/client-portal/:token/reinvoice/:reinvoiceId/xml",
    async (req: Request, res: Response) => {
      try {
        const db = await getDb();
        if (!db) {
          res.status(503).json({ error: "Baza de date nu este disponibilă." });
          return;
        }
        const ip = extractRequestIp(req);
        const link = await resolveActivePortalLinkByToken(
          db,
          String(req.params.token || ""),
          ip
        );
        if (!link.allowXmlDownload) {
          res.status(403).json({
            error:
              "Descărcarea fișierelor XML e-Factura este dezactivată pe acest portal.",
          });
          return;
        }
        const reinvoiceId = parseInt(String(req.params.reinvoiceId || ""), 10);
        if (!Number.isFinite(reinvoiceId) || reinvoiceId <= 0) {
          res.status(400).json({ error: "ID factură invalid." });
          return;
        }
        const [ri] = await db
          .select()
          .from(reInvoices)
          .where(
            and(
              eq(reInvoices.id, reinvoiceId),
              eq(reInvoices.tenantId, link.tenantId)
            )
          )
          .limit(1);

        const isDraft =
          String(ri?.status || "").toLowerCase() === "draft" &&
          !String(ri?.spvIndex || "").trim() &&
          ri?.spvStatus !== "validat" &&
          ri?.spvStatus !== "in_procesare";
        if (!ri || isDraft) {
          res.status(404).json({ error: "Factura nu a fost găsită." });
          return;
        }
        const isOwner = await verifyPortalClientOwnsRecord(db, link, {
          clientId: ri.clientId,
          clientCUI: ri.clientCUI,
          clientName: ri.clientName,
        });
        if (!isOwner) {
          res
            .status(403)
            .json({ error: "Acces neautorizat la această factură." });
          return;
        }
        let xmlContent = String((ri as any).rawXml || "").trim();
        if (!xmlContent) {
          const [riLines, [tenantRow]] = await Promise.all([
            db
              .select()
              .from(reInvoiceLines)
              .where(eq(reInvoiceLines.reInvoiceId, ri.id))
              .orderBy(asc(reInvoiceLines.id)),
            db
              .select()
              .from(tenants)
              .where(eq(tenants.id, link.tenantId))
              .limit(1),
          ]);
          if (!tenantRow) {
            res.status(404).json({ error: "Datele emitentului lipsesc." });
            return;
          }
          xmlContent = generateUblXml(
            ri as any,
            riLines as any,
            tenantRow as any
          );
        }
        const safeXmlFilename = sanitizeAttachmentFilename(
          `eFactura_${ri.number || `RF-${ri.id}`}`,
          ".xml"
        );
        res.setHeader("Content-Type", "application/xml; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${safeXmlFilename}"`
        );
        res.setHeader("Cache-Control", "private, no-store");
        res.send(Buffer.from(xmlContent, "utf8"));
      } catch (err: any) {
        const status =
          err instanceof TRPCError
            ? err.code === "TOO_MANY_REQUESTS"
              ? 429
              : err.code === "FORBIDDEN"
                ? 403
                : err.code === "NOT_FOUND"
                  ? 404
                  : 400
            : 500;
        res.status(status).json({
          error: err?.message || "Eroare la generarea XML-ului e-Factura.",
        });
      }
    }
  );

  // 5. Archived / SPV Outgoing Invoice PDF & XML Download / Inline Preview
  app.get(
    "/api/client-portal/:token/archive/:archiveId/pdf",
    async (req: Request, res: Response) => {
      try {
        const db = await getDb();
        if (!db) {
          res.status(503).json({ error: "Baza de date nu este disponibilă." });
          return;
        }
        const ip = extractRequestIp(req);
        const link = await resolveActivePortalLinkByToken(
          db,
          String(req.params.token || ""),
          ip
        );
        const archiveId = parseInt(String(req.params.archiveId || ""), 10);
        if (!Number.isFinite(archiveId) || archiveId <= 0) {
          res.status(400).json({ error: "ID factură invalid." });
          return;
        }
        const [arch] = await db
          .select({
            id: invoiceArchive.id,
            tenantId: invoiceArchive.tenantId,
            direction: invoiceArchive.direction,
            supplierCUI: invoiceArchive.supplierCUI,
            supplierName: invoiceArchive.supplierName,
          })
          .from(invoiceArchive)
          .where(
            and(
              eq(invoiceArchive.id, archiveId),
              eq(invoiceArchive.tenantId, link.tenantId),
              eq(invoiceArchive.direction, "out")
            )
          )
          .limit(1);

        if (!arch) {
          res.status(404).json({ error: "Factura nu a fost găsită." });
          return;
        }
        const isOwner = await verifyPortalClientOwnsRecord(db, link, {
          clientId: null,
          clientCUI: arch.supplierCUI,
          clientName: arch.supplierName,
        });
        if (!isOwner) {
          res
            .status(403)
            .json({ error: "Acces neautorizat la această factură." });
          return;
        }
        (req as any).fileAuth = {
          accountId: 0,
          tenantId: link.tenantId,
          role: "accountant",
        };
        await streamArchiveInvoicePdfById(req, res, arch.id);
      } catch (err: any) {
        const status =
          err instanceof TRPCError
            ? err.code === "TOO_MANY_REQUESTS"
              ? 429
              : err.code === "FORBIDDEN"
                ? 403
                : err.code === "NOT_FOUND"
                  ? 404
                  : 400
            : 500;
        if (!res.headersSent) {
          res
            .status(status)
            .json({ error: err?.message || "Eroare la generarea PDF-ului." });
        }
      }
    }
  );

  app.get(
    "/api/client-portal/:token/archive/:archiveId/xml",
    async (req: Request, res: Response) => {
      try {
        const db = await getDb();
        if (!db) {
          res.status(503).json({ error: "Baza de date nu este disponibilă." });
          return;
        }
        const ip = extractRequestIp(req);
        const link = await resolveActivePortalLinkByToken(
          db,
          String(req.params.token || ""),
          ip
        );
        if (!link.allowXmlDownload) {
          res.status(403).json({
            error:
              "Descărcarea fișierelor XML e-Factura este dezactivată pe acest portal.",
          });
          return;
        }
        const archiveId = parseInt(String(req.params.archiveId || ""), 10);
        if (!Number.isFinite(archiveId) || archiveId <= 0) {
          res.status(400).json({ error: "ID factură invalid." });
          return;
        }
        const [arch] = await db
          .select({
            id: invoiceArchive.id,
            invoiceNumber: invoiceArchive.invoiceNumber,
            supplierCUI: invoiceArchive.supplierCUI,
            supplierName: invoiceArchive.supplierName,
            rawXml: invoiceArchive.rawXml,
          })
          .from(invoiceArchive)
          .where(
            and(
              eq(invoiceArchive.id, archiveId),
              eq(invoiceArchive.tenantId, link.tenantId),
              eq(invoiceArchive.direction, "out")
            )
          )
          .limit(1);

        if (!arch || !String(arch.rawXml || "").trim()) {
          res.status(404).json({ error: "Fișierul XML nu a fost găsit." });
          return;
        }
        const isOwner = await verifyPortalClientOwnsRecord(db, link, {
          clientId: null,
          clientCUI: arch.supplierCUI,
          clientName: arch.supplierName,
        });
        if (!isOwner) {
          res
            .status(403)
            .json({ error: "Acces neautorizat la această factură." });
          return;
        }
        const safeXmlFilename = sanitizeAttachmentFilename(
          `eFactura_${arch.invoiceNumber || `SPV-${arch.id}`}`,
          ".xml"
        );
        res.setHeader("Content-Type", "application/xml; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${safeXmlFilename}"`
        );
        res.setHeader("Cache-Control", "private, no-store");
        res.send(Buffer.from(String(arch.rawXml), "utf8"));
      } catch (err: any) {
        const status =
          err instanceof TRPCError
            ? err.code === "TOO_MANY_REQUESTS"
              ? 429
              : err.code === "FORBIDDEN"
                ? 403
                : err.code === "NOT_FOUND"
                  ? 404
                  : 400
            : 500;
        res.status(status).json({
          error: err?.message || "Eroare la descărcarea XML-ului e-Factura.",
        });
      }
    }
  );
}
