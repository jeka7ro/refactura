import { and, eq, sql } from "drizzle-orm";
import { clients, contracts, tenants } from "../drizzle/schema";
import {
  diffDaysIso,
  normalizeIsoDate,
  todayIsoBucharest,
  unwrapSqlRows,
} from "./billingAutomationService";
import { getBnrRateForDate } from "./bnrService";

export type PartnerRiskLevel = "critical" | "warning" | "info" | "ok";
export type SmartAlertCategory =
  | "anaf_risk"
  | "contract_expiry"
  | "spv_deadline"
  | "supplier_hike"
  | "iban_guard";
export type SmartAlertSeverity = "critical" | "warning" | "info";

export interface PartnerFiscalRiskRow {
  id: number;
  tenantId: number;
  cuiNumeric: string;
  cuiFormatted: string;
  partnerName: string;
  clientId: number | null;
  isSupplier: boolean;
  nrRegCom: string | null;
  isInactive: boolean;
  inactiveDate: string | null;
  reactivationDate: string | null;
  deregistrationDate: string | null;
  scpTVA: boolean;
  vatCancelDate: string | null;
  tvaLaIncasare: boolean;
  splitTva: boolean;
  riskLevel: PartnerRiskLevel;
  riskReasons: string[];
  spvInvoicesCount: number;
  spvTotalRon: number;
  lastSpvInvoiceDate: string | null;
  lastSpvInvoiceNumber: string | null;
  checkedAt: string | null;
}

export interface PartnerFiscalRiskStats {
  totalChecked: number;
  criticalCount: number;
  warningCount: number;
  deductibilityAlertsCount: number;
  tvaLaIncasareCount: number;
  vatPayersCount: number;
  nonVatPayersCount: number;
  riskSpvTotalRon: number;
  riskSpvInvoicesCount: number;
}

export interface TenantSmartAlertRow {
  id: number;
  tenantId: number;
  alertKey: string;
  category: SmartAlertCategory;
  severity: SmartAlertSeverity;
  title: string;
  summary: string;
  targetHref: string;
  isRead: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface EvaluatedAnafRiskResult {
  cuiNumeric: string;
  cuiFormatted: string;
  partnerName: string;
  nrRegCom: string | null;
  isInactive: boolean;
  inactiveDate: string | null;
  reactivationDate: string | null;
  deregistrationDate: string | null;
  scpTVA: boolean;
  vatCancelDate: string | null;
  tvaLaIncasare: boolean;
  splitTva: boolean;
  riskLevel: PartnerRiskLevel;
  reasons: string[];
}

const ANAF_V9_URL = "https://webservicesp.anaf.ro/api/PlatitorTvaRest/v9/tva";
const ANAF_CACHE_TTL_MS = 12 * 3600 * 1000;
const ANAF_BATCH_SIZE = 100;

const _ensuredPartnerRiskDbs = new WeakSet<object>();

export async function ensurePartnerRiskTables(db: any): Promise<void> {
  if (!db) return;
  if (typeof db === "object" && _ensuredPartnerRiskDbs.has(db)) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS partnerFiscalRiskChecks (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      cuiNumeric VARCHAR(20) NOT NULL,
      cuiFormatted VARCHAR(24) NOT NULL,
      partnerName VARCHAR(255) NOT NULL,
      clientId INT NULL,
      isSupplier TINYINT(1) NOT NULL DEFAULT 0,
      nrRegCom VARCHAR(64) NULL,
      isInactive TINYINT(1) NOT NULL DEFAULT 0,
      inactiveDate VARCHAR(30) NULL,
      reactivationDate VARCHAR(30) NULL,
      deregistrationDate VARCHAR(30) NULL,
      scpTVA TINYINT(1) NOT NULL DEFAULT 0,
      vatCancelDate VARCHAR(30) NULL,
      tvaLaIncasare TINYINT(1) NOT NULL DEFAULT 0,
      splitTva TINYINT(1) NOT NULL DEFAULT 0,
      riskLevel VARCHAR(16) NOT NULL DEFAULT 'ok',
      riskReasonsJson TEXT NULL,
      spvInvoicesCount INT NOT NULL DEFAULT 0,
      spvTotalRon DECIMAL(14,2) NOT NULL DEFAULT 0.00,
      lastSpvInvoiceDate VARCHAR(20) NULL,
      lastSpvInvoiceNumber VARCHAR(100) NULL,
      checkedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_tenant_cui_risk (tenantId, cuiNumeric),
      INDEX idx_tenant_risk_level (tenantId, riskLevel)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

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

  if (typeof db === "object") {
    _ensuredPartnerRiskDbs.add(db);
  }
}

function cleanAnafDate(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (
    !trimmed ||
    trimmed === "-" ||
    trimmed === "—" ||
    trimmed.toLowerCase() === "null" ||
    trimmed.toLowerCase() === "undefined"
  ) {
    return null;
  }
  return trimmed.slice(0, 30);
}

/**
 * Extracts a valid 2..10 digit Romanian numeric CUI.
 * Skips foreign EU VAT IDs (e.g. BE0785292895, IE6388047V, DE123456789) and 13-digit CNPs.
 */
export function extractValidRomanianNumericCui(
  rawCui?: string | null,
  country?: string | null
): string | null {
  if (!rawCui) return null;
  const cleanCountry = String(country || "")
    .trim()
    .toUpperCase();
  if (
    cleanCountry &&
    cleanCountry !== "RO" &&
    cleanCountry !== "ROMANIA" &&
    cleanCountry !== "ROMÂNIA"
  ) {
    return null;
  }

  const compact = String(rawCui)
    .trim()
    .replace(/[\s.\-/]+/g, "");
  if (!compact) return null;

  const prefixMatch = compact.match(/^([A-Za-z]{2,3})(.*)$/);
  if (prefixMatch) {
    if (prefixMatch[1].toUpperCase() !== "RO") {
      return null;
    }
  }

  const digits = compact.replace(/^RO/i, "");
  if (!/^\d{2,10}$/.test(digits)) {
    return null;
  }

  const numeric = Number(digits);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }

  const normalized = String(Math.trunc(numeric));
  if (!/^\d{2,10}$/.test(normalized)) {
    return null;
  }

  return normalized;
}

function riskRank(level: PartnerRiskLevel): number {
  switch (level) {
    case "critical":
      return 3;
    case "warning":
      return 2;
    case "info":
      return 1;
    default:
      return 0;
  }
}

function escalateRisk(
  current: PartnerRiskLevel,
  candidate: PartnerRiskLevel
): PartnerRiskLevel {
  return riskRank(candidate) > riskRank(current) ? candidate : current;
}

/**
 * Pure helper evaluating an ANAF PlatitorTvaRest v9 record + SPV context.
 * Exported for unit testing.
 */
export function evaluateAnafV9RecordRisk(
  foundRecord: any,
  spvContext: { spvInvoicesCount: number; hasSpvWithVat: boolean }
): EvaluatedAnafRiskResult {
  const dg = foundRecord?.date_generale || foundRecord || {};
  const stareInactiv = foundRecord?.stare_inactiv || {};
  const scopTva = foundRecord?.inregistrare_scop_Tva || {};
  const rtvai = foundRecord?.inregistrare_RTVAI || {};
  const split = foundRecord?.inregistrare_SplitTVA || {};

  const rawCuiNum = String(dg?.cui ?? foundRecord?.cui ?? "")
    .trim()
    .replace(/\D+/g, "");
  const partnerName = String(dg?.denumire || "").trim();
  const nrRegCom = cleanAnafDate(dg?.nrRegCom)
    ? String(dg.nrRegCom).trim().slice(0, 64)
    : null;

  const isInactive = stareInactiv?.statusInactivi === true;
  const inactiveDate = cleanAnafDate(stareInactiv?.dataInactivare);
  const reactivationDate = cleanAnafDate(stareInactiv?.dataReactivare);
  const deregistrationDate = cleanAnafDate(stareInactiv?.dataRadiere);

  const scpTVA = scopTva?.scpTVA === true;

  let vatCancelDate: string | null =
    cleanAnafDate(scopTva?.data_anulare_imp) ||
    cleanAnafDate(scopTva?.data_anul_imp_ScpTVA);

  const rawPeriods = scopTva?.perioade_TVA;
  const periodsList = Array.isArray(rawPeriods)
    ? rawPeriods
    : rawPeriods && typeof rawPeriods === "object"
      ? [rawPeriods]
      : [];

  for (const period of periodsList) {
    const candidate =
      cleanAnafDate(period?.data_anulare_imp) ||
      cleanAnafDate(period?.data_anul_imp_ScpTVA);
    if (candidate) {
      if (!vatCancelDate || candidate > vatCancelDate) {
        vatCancelDate = candidate;
      }
    }
  }

  const splitTva = split?.statusSplitTVA === true;
  const tvaLaIncasare = rtvai?.statusTvaIncasare === true;

  let riskLevel: PartnerRiskLevel = "ok";
  const reasons: string[] = [];

  if (isInactive) {
    riskLevel = escalateRisk(riskLevel, "critical");
    const suffixParts: string[] = [];
    if (inactiveDate) suffixParts.push(`din ${inactiveDate}`);
    if (deregistrationDate) suffixParts.push(`radiat ${deregistrationDate}`);
    reasons.push(
      suffixParts.length > 0
        ? `Contribuabil declarat INACTIV fiscal la ANAF (${suffixParts.join(", ")})`
        : "Contribuabil declarat INACTIV fiscal la ANAF"
    );
  }

  if (deregistrationDate) {
    riskLevel = escalateRisk(riskLevel, "critical");
    reasons.push(`Contribuabil RADIAT (${deregistrationDate})`);
  }

  if (!scpTVA && (Boolean(vatCancelDate) || spvContext.hasSpvWithVat === true)) {
    riskLevel = escalateRisk(riskLevel, "critical");
    if (vatCancelDate && spvContext.hasSpvWithVat) {
      reasons.push(
        `Cod de TVA anulat / neplătitor TVA cu facturi purtătoare de TVA (anulat din ${vatCancelDate})`
      );
    } else if (vatCancelDate) {
      reasons.push(
        `Cod de TVA anulat / neplătitor TVA cu facturi purtătoare de TVA (anulare din ${vatCancelDate})`
      );
    } else {
      reasons.push(
        "Cod de TVA anulat / neplătitor TVA cu facturi purtătoare de TVA"
      );
    }
  }

  if (splitTva) {
    riskLevel = escalateRisk(riskLevel, "warning");
    reasons.push("Mecanism plată defalcată TVA");
  }

  if (tvaLaIncasare) {
    riskLevel = escalateRisk(riskLevel, "info");
    reasons.push(
      "Aplică sistemul TVA la încasare (deducere la data plății)"
    );
  }

  const cuiFormatted = scpTVA && rawCuiNum ? `RO${rawCuiNum}` : rawCuiNum;

  return {
    cuiNumeric: rawCuiNum,
    cuiFormatted,
    partnerName,
    nrRegCom,
    isInactive,
    inactiveDate,
    reactivationDate,
    deregistrationDate,
    scpTVA,
    vatCancelDate,
    tvaLaIncasare,
    splitTva,
    riskLevel,
    reasons,
  };
}

function parseReasonsJson(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || "").trim()).filter(Boolean);
  }
  try {
    const parsed = JSON.parse(String(raw));
    if (Array.isArray(parsed)) {
      return parsed.map((x) => String(x || "").trim()).filter(Boolean);
    }
  } catch {}
  return [];
}

function normalizeRiskLevel(raw: unknown): PartnerRiskLevel {
  const s = String(raw || "ok")
    .trim()
    .toLowerCase();
  if (s === "critical" || s === "warning" || s === "info" || s === "ok") {
    return s;
  }
  return "ok";
}

function mapRawPartnerRiskRow(row: any): PartnerFiscalRiskRow {
  const checkedAtVal = row.checkedAt
    ? row.checkedAt instanceof Date
      ? row.checkedAt.toISOString()
      : String(row.checkedAt)
    : null;

  return {
    id: Number(row.id),
    tenantId: Number(row.tenantId),
    cuiNumeric: String(row.cuiNumeric || ""),
    cuiFormatted: String(row.cuiFormatted || row.cuiNumeric || ""),
    partnerName: String(row.partnerName || ""),
    clientId: row.clientId ? Number(row.clientId) : null,
    isSupplier: Number(row.isSupplier ?? 0) === 1,
    nrRegCom: row.nrRegCom ? String(row.nrRegCom) : null,
    isInactive: Number(row.isInactive ?? 0) === 1,
    inactiveDate: row.inactiveDate ? String(row.inactiveDate) : null,
    reactivationDate: row.reactivationDate ? String(row.reactivationDate) : null,
    deregistrationDate: row.deregistrationDate
      ? String(row.deregistrationDate)
      : null,
    scpTVA: Number(row.scpTVA ?? 0) === 1,
    vatCancelDate: row.vatCancelDate ? String(row.vatCancelDate) : null,
    tvaLaIncasare: Number(row.tvaLaIncasare ?? 0) === 1,
    splitTva: Number(row.splitTva ?? 0) === 1,
    riskLevel: normalizeRiskLevel(row.riskLevel),
    riskReasons: parseReasonsJson(row.riskReasonsJson),
    spvInvoicesCount: Number(row.spvInvoicesCount ?? 0) || 0,
    spvTotalRon:
      Math.round((Number(row.spvTotalRon ?? 0) || 0) * 100) / 100,
    lastSpvInvoiceDate: row.lastSpvInvoiceDate
      ? String(row.lastSpvInvoiceDate)
      : null,
    lastSpvInvoiceNumber: row.lastSpvInvoiceNumber
      ? String(row.lastSpvInvoiceNumber)
      : null,
    checkedAt: checkedAtVal,
  };
}

export function computePartnerRiskStats(
  rows: PartnerFiscalRiskRow[]
): PartnerFiscalRiskStats {
  let criticalCount = 0;
  let warningCount = 0;
  let tvaLaIncasareCount = 0;
  let vatPayersCount = 0;
  let nonVatPayersCount = 0;
  let riskSpvTotalRon = 0;
  let riskSpvInvoicesCount = 0;

  for (const r of rows) {
    if (r.riskLevel === "critical") criticalCount += 1;
    if (r.riskLevel === "warning") warningCount += 1;
    if (r.tvaLaIncasare) tvaLaIncasareCount += 1;
    if (r.scpTVA) vatPayersCount += 1;
    else nonVatPayersCount += 1;

    if (r.riskLevel === "critical" || r.riskLevel === "warning") {
      riskSpvTotalRon += Number(r.spvTotalRon) || 0;
      riskSpvInvoicesCount += Number(r.spvInvoicesCount) || 0;
    }
  }

  return {
    totalChecked: rows.length,
    criticalCount,
    warningCount,
    deductibilityAlertsCount: criticalCount + warningCount,
    tvaLaIncasareCount,
    vatPayersCount,
    nonVatPayersCount,
    riskSpvTotalRon: Math.round(riskSpvTotalRon * 100) / 100,
    riskSpvInvoicesCount,
  };
}

export async function listTenantPartnerRiskChecks(
  db: any,
  tenantId: number
): Promise<{
  rows: PartnerFiscalRiskRow[];
  stats: PartnerFiscalRiskStats;
  lastCheckedAt: string | null;
}> {
  await ensurePartnerRiskTables(db);
  const res = await db.execute(sql`
    SELECT *
    FROM partnerFiscalRiskChecks
    WHERE tenantId = ${tenantId}
    ORDER BY
      FIELD(riskLevel, 'critical', 'warning', 'info', 'ok') ASC,
      spvTotalRon DESC,
      partnerName ASC
  `);
  const rows = unwrapSqlRows<any>(res).map(mapRawPartnerRiskRow);
  let latestMs = 0;
  let lastCheckedAt: string | null = null;
  for (const r of rows) {
    if (!r.checkedAt) continue;
    const ms = new Date(r.checkedAt).getTime();
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      lastCheckedAt = r.checkedAt;
    }
  }
  return {
    rows,
    stats: computePartnerRiskStats(rows),
    lastCheckedAt,
  };
}

function formatRonSummary(val: number): string {
  return (Number(val) || 0).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

async function upsertSmartAlert(
  db: any,
  params: {
    tenantId: number;
    alertKey: string;
    category: SmartAlertCategory;
    severity: SmartAlertSeverity;
    title: string;
    summary: string;
    targetHref: string;
  }
): Promise<void> {
  const existingRes = await db.execute(sql`
    SELECT id, severity, isRead
    FROM tenantSmartAlerts
    WHERE tenantId = ${params.tenantId}
      AND alertKey = ${params.alertKey}
    LIMIT 1
  `);
  const existing = unwrapSqlRows<any>(existingRes)[0];
  const cleanTitle = String(params.title || "").slice(0, 255);
  const cleanSummary = String(params.summary || "").slice(0, 500);
  const cleanHref = String(params.targetHref || "/dashboard").slice(0, 255);

  if (!existing) {
    await db.execute(sql`
      INSERT INTO tenantSmartAlerts (
        tenantId, alertKey, category, severity, title, summary, targetHref, isRead
      ) VALUES (
        ${params.tenantId},
        ${params.alertKey},
        ${params.category},
        ${params.severity},
        ${cleanTitle},
        ${cleanSummary},
        ${cleanHref},
        0
      )
      ON DUPLICATE KEY UPDATE
        severity = VALUES(severity),
        title = VALUES(title),
        summary = VALUES(summary),
        targetHref = VALUES(targetHref)
    `);
    return;
  }

  // Reset unread state only if severity escalated to critical
  const prevSev = String(existing.severity || "warning");
  const escalatedToCritical =
    params.severity === "critical" && prevSev !== "critical";
  const nextIsRead = escalatedToCritical ? 0 : Number(existing.isRead ?? 0);

  await db.execute(sql`
    UPDATE tenantSmartAlerts
    SET severity = ${params.severity},
        title = ${cleanTitle},
        summary = ${cleanSummary},
        targetHref = ${cleanHref},
        isRead = ${nextIsRead}
    WHERE id = ${Number(existing.id)}
      AND tenantId = ${params.tenantId}
  `);
}

interface CollectedPartnerCandidate {
  cuiNumeric: string;
  fallbackName: string;
  fallbackFormattedCui: string;
  clientId: number | null;
  isSupplier: boolean;
  isActiveClient: boolean;
  fallbackRegCom: string | null;
  spvInvoicesCount: number;
  spvTotalRon: number;
  lastSpvInvoiceDate: string | null;
  lastSpvInvoiceNumber: string | null;
  hasSpvWithVat: boolean;
}

/**
 * Scans all Romanian numeric CUIs from `clients` and incoming `invoiceArchive` for `tenantId`
 * against the official public ANAF v9 webservice (`PlatitorTvaRest/v9/tva`),
 * caching checks for 12h unless `forceRefresh: true`, and syncing `tenantSmartAlerts`.
 */
export async function scanTenantPartnersAnafRisk(
  db: any,
  tenantId: number,
  options?: {
    forceRefresh?: boolean;
    onlyCui?: string;
    fetchImpl?: typeof fetch;
  }
): Promise<{
  rows: PartnerFiscalRiskRow[];
  stats: PartnerFiscalRiskStats;
  lastCheckedAt: string | null;
  scannedCount: number;
  liveQueriedCount: number;
  alertsSyncedCount: number;
  anafReachable: boolean;
}> {
  await ensurePartnerRiskTables(db);

  const [tenantRow] = await db
    .select({ cui: tenants.cui })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const ownTenantCui = extractValidRomanianNumericCui(tenantRow?.cui, "RO");

  const onlyCuiNormalized = options?.onlyCui
    ? extractValidRomanianNumericCui(options.onlyCui, "RO")
    : null;

  // 1. Collect partners from `clients`
  const clientRows = await db
    .select({
      id: clients.id,
      name: clients.name,
      cui: clients.cui,
      regCom: clients.regCom,
      country: clients.country,
      tva: clients.tva,
      isSupplier: clients.isSupplier,
      isActive: clients.isActive,
    })
    .from(clients)
    .where(eq(clients.tenantId, tenantId));

  const candidates = new Map<string, CollectedPartnerCandidate>();

  for (const c of clientRows) {
    const cuiNum = extractValidRomanianNumericCui(c.cui, c.country);
    if (!cuiNum) continue;
    if (ownTenantCui && cuiNum === ownTenantCui) continue;
    if (onlyCuiNormalized && cuiNum !== onlyCuiNormalized) continue;

    const existing = candidates.get(cuiNum);
    const isSupp = Number(c.isSupplier ?? 0) === 1;
    const isAct = Number(c.isActive ?? 1) === 1;
    const formatted =
      Number(c.tva ?? 0) === 1 || /^RO/i.test(String(c.cui || "").trim())
        ? `RO${cuiNum}`
        : cuiNum;

    if (!existing) {
      candidates.set(cuiNum, {
        cuiNumeric: cuiNum,
        fallbackName: String(c.name || "").trim() || `Partener CUI ${cuiNum}`,
        fallbackFormattedCui: formatted,
        clientId: Number(c.id),
        isSupplier: isSupp,
        isActiveClient: isAct,
        fallbackRegCom: c.regCom ? String(c.regCom).trim() : null,
        spvInvoicesCount: 0,
        spvTotalRon: 0,
        lastSpvInvoiceDate: null,
        lastSpvInvoiceNumber: null,
        hasSpvWithVat: false,
      });
    } else {
      existing.clientId = existing.clientId || Number(c.id);
      existing.isSupplier = existing.isSupplier || isSupp;
      existing.isActiveClient = existing.isActiveClient || isAct;
      if (!existing.fallbackRegCom && c.regCom) {
        existing.fallbackRegCom = String(c.regCom).trim();
      }
    }
  }

  // 2. Collect incoming SPV / received invoices from `invoiceArchive`
  const archiveRes = await db.execute(sql`
    SELECT
      ia.id,
      ia.invoiceNumber,
      ia.supplierName,
      ia.supplierCUI,
      ia.issueDate,
      ia.total,
      ia.totalVAT,
      ia.currency,
      (
        SELECT MAX(COALESCE(ial.vatRate, 0))
        FROM invoiceArchiveLines ial
        WHERE ial.invoiceArchiveId = ia.id
      ) AS maxLineVatRate
    FROM invoiceArchive ia
    WHERE ia.tenantId = ${tenantId}
      AND (ia.direction = 'in' OR ia.direction IS NULL)
      AND ia.supplierCUI IS NOT NULL
      AND TRIM(ia.supplierCUI) != ''
  `);
  const archiveRows = unwrapSqlRows<any>(archiveRes);

  const todayIso = todayIsoBucharest();
  const fxCache = new Map<string, number>([["RON", 1]]);
  const getRateToRon = async (currencyRaw: string): Promise<number> => {
    const cur = String(currencyRaw || "RON")
      .trim()
      .toUpperCase();
    if (!cur || cur === "RON" || cur === "LEI") return 1;
    if (fxCache.has(cur)) return fxCache.get(cur)!;
    let rate = cur === "EUR" ? 5.0 : cur === "USD" ? 4.6 : 1;
    try {
      const bnr = await getBnrRateForDate(todayIso, cur);
      if (bnr && Number(bnr.rate) > 0) rate = Number(bnr.rate);
    } catch {}
    fxCache.set(cur, rate);
    return rate;
  };

  for (const inv of archiveRows) {
    const cuiNum = extractValidRomanianNumericCui(inv.supplierCUI, null);
    if (!cuiNum) continue;
    if (ownTenantCui && cuiNum === ownTenantCui) continue;
    if (onlyCuiNormalized && cuiNum !== onlyCuiNormalized) continue;

    let cand = candidates.get(cuiNum);
    if (!cand) {
      const rawSupCui = String(inv.supplierCUI || "").trim();
      cand = {
        cuiNumeric: cuiNum,
        fallbackName:
          String(inv.supplierName || "").trim() || `Furnizor CUI ${cuiNum}`,
        fallbackFormattedCui: /^RO/i.test(rawSupCui) ? `RO${cuiNum}` : cuiNum,
        clientId: null,
        isSupplier: true,
        isActiveClient: false,
        fallbackRegCom: null,
        spvInvoicesCount: 0,
        spvTotalRon: 0,
        lastSpvInvoiceDate: null,
        lastSpvInvoiceNumber: null,
        hasSpvWithVat: false,
      };
      candidates.set(cuiNum, cand);
    } else {
      cand.isSupplier = true;
      if (
        (!cand.fallbackName || cand.fallbackName.startsWith("Partener CUI")) &&
        inv.supplierName
      ) {
        cand.fallbackName = String(inv.supplierName).trim();
      }
    }

    const totalVal = Number(inv.total ?? 0) || 0;
    const totalVatVal = Number(inv.totalVAT ?? 0) || 0;
    const rate = await getRateToRon(inv.currency || "RON");
    const amountRon = Math.round(totalVal * rate * 100) / 100;

    cand.spvInvoicesCount += 1;
    cand.spvTotalRon = Math.round((cand.spvTotalRon + amountRon) * 100) / 100;

    if (Math.abs(totalVatVal) > 0.5) {
      cand.hasSpvWithVat = true;
    }

    const invDate = inv.issueDate
      ? normalizeIsoDate(String(inv.issueDate), "")
      : "";
    if (
      invDate &&
      (!cand.lastSpvInvoiceDate || invDate >= cand.lastSpvInvoiceDate)
    ) {
      cand.lastSpvInvoiceDate = invDate;
      if (inv.invoiceNumber) {
        cand.lastSpvInvoiceNumber = String(inv.invoiceNumber)
          .trim()
          .slice(0, 100);
      }
    } else if (!cand.lastSpvInvoiceNumber && inv.invoiceNumber) {
      cand.lastSpvInvoiceNumber = String(inv.invoiceNumber)
        .trim()
        .slice(0, 100);
    }
  }

  // If single CUI requested wasn't in clients/archive yet, still allow ad-hoc check if already in partnerFiscalRiskChecks
  const existingChecksRes = await db.execute(sql`
    SELECT * FROM partnerFiscalRiskChecks WHERE tenantId = ${tenantId}
  `);
  const existingByCui = new Map<string, PartnerFiscalRiskRow>();
  for (const rawRow of unwrapSqlRows<any>(existingChecksRes)) {
    const mapped = mapRawPartnerRiskRow(rawRow);
    existingByCui.set(mapped.cuiNumeric, mapped);
    if (
      onlyCuiNormalized &&
      mapped.cuiNumeric === onlyCuiNormalized &&
      !candidates.has(onlyCuiNormalized)
    ) {
      candidates.set(onlyCuiNormalized, {
        cuiNumeric: mapped.cuiNumeric,
        fallbackName: mapped.partnerName,
        fallbackFormattedCui: mapped.cuiFormatted,
        clientId: mapped.clientId,
        isSupplier: mapped.isSupplier,
        isActiveClient: true,
        fallbackRegCom: mapped.nrRegCom,
        spvInvoicesCount: mapped.spvInvoicesCount,
        spvTotalRon: mapped.spvTotalRon,
        lastSpvInvoiceDate: mapped.lastSpvInvoiceDate,
        lastSpvInvoiceNumber: mapped.lastSpvInvoiceNumber,
        hasSpvWithVat: false,
      });
    }
  }

  const nowMs = Date.now();
  const forceRefresh = Boolean(options?.forceRefresh || onlyCuiNormalized);
  const cuisToQuery: string[] = [];

  for (const [cuiNum] of candidates.entries()) {
    if (forceRefresh) {
      cuisToQuery.push(cuiNum);
      continue;
    }
    const cached = existingByCui.get(cuiNum);
    if (!cached || !cached.checkedAt) {
      cuisToQuery.push(cuiNum);
      continue;
    }
    const checkedMs = new Date(cached.checkedAt).getTime();
    if (!Number.isFinite(checkedMs) || nowMs - checkedMs > ANAF_CACHE_TTL_MS) {
      cuisToQuery.push(cuiNum);
    }
  }

  const anafFoundByCui = new Map<string, any>();
  let anafReachable = true;
  const fetchFn = options?.fetchImpl || globalThis.fetch;

  if (cuisToQuery.length > 0) {
    for (let i = 0; i < cuisToQuery.length; i += ANAF_BATCH_SIZE) {
      const chunk = cuisToQuery.slice(i, i + ANAF_BATCH_SIZE);
      const payload = chunk.map((cuiStr) => ({
        cui: Number(cuiStr),
        data: todayIso,
      }));

      try {
        const res = await fetchFn(ANAF_V9_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(12000),
        });

        if (!res.ok) {
          anafReachable = false;
          console.warn(
            `[ANAF Partner Risk] Webservice returned HTTP ${res.status} for chunk of ${chunk.length} CUIs`
          );
          break;
        }

        const data: any = await res.json();
        const foundList = Array.isArray(data?.found) ? data.found : [];
        for (const rec of foundList) {
          const dg = rec?.date_generale || rec;
          const recCui = String(dg?.cui ?? rec?.cui ?? "")
            .trim()
            .replace(/\D+/g, "");
          if (recCui) {
            anafFoundByCui.set(recCui, rec);
          }
        }
      } catch (err: any) {
        anafReachable = false;
        console.warn(
          "[ANAF Partner Risk] Fallback to cached partner checks:",
          err?.message || err
        );
        break;
      }
    }
  }

  let alertsSyncedCount = 0;

  for (const [cuiNum, cand] of candidates.entries()) {
    const liveRec = anafFoundByCui.get(cuiNum);
    const cached = existingByCui.get(cuiNum);

    if (liveRec) {
      const evaluated = evaluateAnafV9RecordRisk(liveRec, {
        spvInvoicesCount: cand.spvInvoicesCount,
        hasSpvWithVat: cand.hasSpvWithVat,
      });

      const resolvedName =
        (evaluated.partnerName || cand.fallbackName).slice(0, 255) ||
        `Partener CUI ${cuiNum}`;
      const resolvedRegCom = evaluated.nrRegCom || cand.fallbackRegCom || null;
      const reasonsJson = JSON.stringify(evaluated.reasons);

      await db.execute(sql`
        INSERT INTO partnerFiscalRiskChecks (
          tenantId, cuiNumeric, cuiFormatted, partnerName, clientId, isSupplier,
          nrRegCom, isInactive, inactiveDate, reactivationDate, deregistrationDate,
          scpTVA, vatCancelDate, tvaLaIncasare, splitTva, riskLevel, riskReasonsJson,
          spvInvoicesCount, spvTotalRon, lastSpvInvoiceDate, lastSpvInvoiceNumber, checkedAt
        ) VALUES (
          ${tenantId},
          ${cuiNum},
          ${evaluated.cuiFormatted || cand.fallbackFormattedCui},
          ${resolvedName},
          ${cand.clientId},
          ${cand.isSupplier ? 1 : 0},
          ${resolvedRegCom},
          ${evaluated.isInactive ? 1 : 0},
          ${evaluated.inactiveDate},
          ${evaluated.reactivationDate},
          ${evaluated.deregistrationDate},
          ${evaluated.scpTVA ? 1 : 0},
          ${evaluated.vatCancelDate},
          ${evaluated.tvaLaIncasare ? 1 : 0},
          ${evaluated.splitTva ? 1 : 0},
          ${evaluated.riskLevel},
          ${reasonsJson},
          ${cand.spvInvoicesCount},
          ${cand.spvTotalRon.toFixed(2)},
          ${cand.lastSpvInvoiceDate},
          ${cand.lastSpvInvoiceNumber},
          CURRENT_TIMESTAMP
        )
        ON DUPLICATE KEY UPDATE
          cuiFormatted = VALUES(cuiFormatted),
          partnerName = VALUES(partnerName),
          clientId = VALUES(clientId),
          isSupplier = VALUES(isSupplier),
          nrRegCom = VALUES(nrRegCom),
          isInactive = VALUES(isInactive),
          inactiveDate = VALUES(inactiveDate),
          reactivationDate = VALUES(reactivationDate),
          deregistrationDate = VALUES(deregistrationDate),
          scpTVA = VALUES(scpTVA),
          vatCancelDate = VALUES(vatCancelDate),
          tvaLaIncasare = VALUES(tvaLaIncasare),
          splitTva = VALUES(splitTva),
          riskLevel = VALUES(riskLevel),
          riskReasonsJson = VALUES(riskReasonsJson),
          spvInvoicesCount = VALUES(spvInvoicesCount),
          spvTotalRon = VALUES(spvTotalRon),
          lastSpvInvoiceDate = VALUES(lastSpvInvoiceDate),
          lastSpvInvoiceNumber = VALUES(lastSpvInvoiceNumber),
          checkedAt = CURRENT_TIMESTAMP
      `);

      const alertKey = `anaf_risk:${cuiNum}`;
      const shouldAlert =
        (evaluated.riskLevel === "critical" ||
          evaluated.riskLevel === "warning") &&
        (cand.spvInvoicesCount > 0 || cand.isActiveClient || cand.isSupplier);

      if (shouldAlert) {
        const spvDetail =
          cand.spvInvoicesCount > 0
            ? ` • ${cand.spvInvoicesCount} facturi SPV (${formatRonSummary(cand.spvTotalRon)} RON)`
            : "";
        await upsertSmartAlert(db, {
          tenantId,
          alertKey,
          category: "anaf_risk",
          severity: evaluated.riskLevel as SmartAlertSeverity,
          title: `Risc fiscal ANAF: ${resolvedName} (${evaluated.cuiFormatted})`,
          summary: `${evaluated.reasons.join(" • ")}${spvDetail}`,
          targetHref: `/risc-fiscal-parteneri?search=${encodeURIComponent(cuiNum)}`,
        });
        alertsSyncedCount += 1;
      } else {
        await db.execute(sql`
          DELETE FROM tenantSmartAlerts
          WHERE tenantId = ${tenantId}
            AND alertKey = ${alertKey}
        `);
      }
    } else if (cached) {
      const wasFalsePositiveNonVat =
        !cached.isInactive &&
        !cached.deregistrationDate &&
        !cached.scpTVA &&
        !cached.vatCancelDate &&
        !cand.hasSpvWithVat &&
        cached.riskLevel === "critical";

      const effectiveRiskLevel = wasFalsePositiveNonVat
        ? "ok"
        : cached.riskLevel;
      const effectiveReasons = wasFalsePositiveNonVat
        ? []
        : cached.riskReasons;

      // Keep cached ANAF flags intact, but refresh SPV invoice counts, totals & client linkage
      await db.execute(sql`
        UPDATE partnerFiscalRiskChecks
        SET clientId = ${cand.clientId ?? cached.clientId},
            isSupplier = ${cand.isSupplier || cached.isSupplier ? 1 : 0},
            riskLevel = ${effectiveRiskLevel},
            riskReasonsJson = ${JSON.stringify(effectiveReasons)},
            spvInvoicesCount = ${cand.spvInvoicesCount},
            spvTotalRon = ${cand.spvTotalRon.toFixed(2)},
            lastSpvInvoiceDate = ${cand.lastSpvInvoiceDate ?? cached.lastSpvInvoiceDate},
            lastSpvInvoiceNumber = ${cand.lastSpvInvoiceNumber ?? cached.lastSpvInvoiceNumber}
        WHERE tenantId = ${tenantId}
          AND cuiNumeric = ${cuiNum}
      `);

      if (
        effectiveRiskLevel === "critical" ||
        effectiveRiskLevel === "warning"
      ) {
        const spvDetail =
          cand.spvInvoicesCount > 0
            ? ` • ${cand.spvInvoicesCount} facturi SPV (${formatRonSummary(cand.spvTotalRon)} RON)`
            : "";
        await upsertSmartAlert(db, {
          tenantId,
          alertKey: `anaf_risk:${cuiNum}`,
          category: "anaf_risk",
          severity: effectiveRiskLevel as SmartAlertSeverity,
          title: `Risc fiscal ANAF: ${cached.partnerName} (${cached.cuiFormatted})`,
          summary: `${effectiveReasons.join(" • ") || "Risc fiscal ANAF detectat"}${spvDetail}`,
          targetHref: `/risc-fiscal-parteneri?search=${encodeURIComponent(cuiNum)}`,
        });
        alertsSyncedCount += 1;
      } else if (wasFalsePositiveNonVat) {
        await db.execute(sql`
          DELETE FROM tenantSmartAlerts
          WHERE tenantId = ${tenantId}
            AND alertKey = ${`anaf_risk:${cuiNum}`}
        `);
      }
    } else if (!anafReachable) {
      // ANAF temporarily unreachable on first scan: store partner inventory row with old checkedAt so next scan retries
      await db.execute(sql`
        INSERT IGNORE INTO partnerFiscalRiskChecks (
          tenantId, cuiNumeric, cuiFormatted, partnerName, clientId, isSupplier,
          nrRegCom, riskLevel, riskReasonsJson,
          spvInvoicesCount, spvTotalRon, lastSpvInvoiceDate, lastSpvInvoiceNumber, checkedAt
        ) VALUES (
          ${tenantId},
          ${cuiNum},
          ${cand.fallbackFormattedCui},
          ${cand.fallbackName.slice(0, 255)},
          ${cand.clientId},
          ${cand.isSupplier ? 1 : 0},
          ${cand.fallbackRegCom},
          'ok',
          '[]',
          ${cand.spvInvoicesCount},
          ${cand.spvTotalRon.toFixed(2)},
          ${cand.lastSpvInvoiceDate},
          ${cand.lastSpvInvoiceNumber},
          '2000-01-01 00:00:00'
        )
      `);
    }
  }

  const finalState = await listTenantPartnerRiskChecks(db, tenantId);
  return {
    ...finalState,
    scannedCount: candidates.size,
    liveQueriedCount: anafReachable ? cuisToQuery.length : 0,
    alertsSyncedCount,
    anafReachable,
  };
}

/**
 * Checks active `contracts` for `tenantId` expiring within <= 30 days (or already past `validUntil` while still `activ`)
 * and syncs `tenantSmartAlerts` (`category = 'contract_expiry'`).
 */
export async function syncTenantContractExpiryAlerts(
  db: any,
  tenantId: number
): Promise<{ syncedCount: number }> {
  await ensurePartnerRiskTables(db);

  const activeContracts = await db
    .select({
      id: contracts.id,
      number: contracts.number,
      title: contracts.title,
      validUntil: contracts.validUntil,
      status: contracts.status,
      partnerName: clients.name,
    })
    .from(contracts)
    .leftJoin(
      clients,
      and(
        eq(contracts.partnerId, clients.id),
        eq(clients.tenantId, tenantId)
      )
    )
    .where(
      and(
        eq(contracts.tenantId, tenantId),
        eq(contracts.status, "activ"),
        sql`${contracts.validUntil} IS NOT NULL AND TRIM(${contracts.validUntil}) != ''`
      )
    );

  const todayIso = todayIsoBucharest();
  const activeAlertKeys = new Set<string>();
  let syncedCount = 0;

  for (const ctr of activeContracts) {
    const rawUntil = String(ctr.validUntil || "").trim();
    const normalizedUntil = normalizeIsoDate(rawUntil, "");
    if (!normalizedUntil || !/^\d{4}-\d{2}-\d{2}$/.test(normalizedUntil)) {
      continue;
    }

    const daysRemaining = diffDaysIso(todayIso, normalizedUntil);
    if (daysRemaining > 30) continue;

    const alertKey = `contract_expiry:${ctr.id}`;
    activeAlertKeys.add(alertKey);

    const severity: SmartAlertSeverity =
      daysRemaining <= 7 ? "critical" : "warning";
    const partnerLabel = ctr.partnerName
      ? ` — ${String(ctr.partnerName).trim()}`
      : "";

    let title: string;
    let timingText: string;
    if (daysRemaining < 0) {
      const overdueDays = Math.abs(daysRemaining);
      title = `Contract expirat (marcat activ): Nr. ${ctr.number}${partnerLabel}`;
      timingText = `Termenul de valabilitate (${normalizedUntil}) a fost depășit cu ${overdueDays} ${overdueDays === 1 ? "zi" : "zile"}.`;
    } else if (daysRemaining === 0) {
      title = `Contractul Nr. ${ctr.number} expiră astăzi${partnerLabel}`;
      timingText = `Data expirării: astăzi (${normalizedUntil}).`;
    } else {
      title = `Contractul Nr. ${ctr.number} expiră în ${daysRemaining} ${daysRemaining === 1 ? "zi" : "zile"}${partnerLabel}`;
      timingText = `Valabil până la ${normalizedUntil} (${daysRemaining} ${daysRemaining === 1 ? "zi rămasă" : "zile rămase"}).`;
    }

    await upsertSmartAlert(db, {
      tenantId,
      alertKey,
      category: "contract_expiry",
      severity,
      title,
      summary: `${ctr.title} • ${timingText}`,
      targetHref: `/contracte/${ctr.id}`,
    });
    syncedCount += 1;
  }

  // Clean up resolved contract_expiry alerts (extended > 30 days, archived, or deleted)
  const existingContractAlertsRes = await db.execute(sql`
    SELECT id, alertKey
    FROM tenantSmartAlerts
    WHERE tenantId = ${tenantId}
      AND category = 'contract_expiry'
  `);
  for (const row of unwrapSqlRows<any>(existingContractAlertsRes)) {
    const key = String(row.alertKey || "");
    if (!activeAlertKeys.has(key)) {
      await db.execute(sql`
        DELETE FROM tenantSmartAlerts
        WHERE id = ${Number(row.id)}
          AND tenantId = ${tenantId}
      `);
    }
  }

  return { syncedCount };
}

function mapRawSmartAlertRow(row: any): TenantSmartAlertRow {
  const rawCat = String(row.category || "anaf_risk");
  const category: SmartAlertCategory =
    rawCat === "contract_expiry" ||
    rawCat === "spv_deadline" ||
    rawCat === "supplier_hike" ||
    rawCat === "iban_guard"
      ? rawCat
      : "anaf_risk";
  const rawSev = String(row.severity || "warning");
  const severity: SmartAlertSeverity =
    rawSev === "critical" || rawSev === "info" ? rawSev : "warning";

  return {
    id: Number(row.id),
    tenantId: Number(row.tenantId),
    alertKey: String(row.alertKey || ""),
    category,
    severity,
    title: String(row.title || ""),
    summary: String(row.summary || ""),
    targetHref: String(row.targetHref || "/dashboard"),
    isRead: Number(row.isRead ?? 0) === 1,
    createdAt: row.createdAt
      ? row.createdAt instanceof Date
        ? row.createdAt.toISOString()
        : String(row.createdAt)
      : null,
    updatedAt: row.updatedAt
      ? row.updatedAt instanceof Date
        ? row.updatedAt.toISOString()
        : String(row.updatedAt)
      : null,
  };
}

export async function listTenantSmartAlerts(
  db: any,
  tenantId: number,
  options?: { limit?: number; unreadOnly?: boolean }
): Promise<{
  items: TenantSmartAlertRow[];
  alerts: TenantSmartAlertRow[];
  unreadCount: number;
  criticalUnreadCount: number;
}> {
  await ensurePartnerRiskTables(db);
  await syncTenantContractExpiryAlerts(db, tenantId);

  // Self-heal any cached non-VAT suppliers that have totalVAT = 0 on SPV invoices
  await db.execute(sql`
    UPDATE partnerFiscalRiskChecks p
    SET p.riskLevel = 'ok',
        p.riskReasonsJson = '[]'
    WHERE p.tenantId = ${tenantId}
      AND p.riskLevel = 'critical'
      AND p.isInactive = 0
      AND (p.deregistrationDate IS NULL OR p.deregistrationDate = '')
      AND p.scpTVA = 0
      AND (p.vatCancelDate IS NULL OR p.vatCancelDate = '')
      AND NOT EXISTS (
        SELECT 1 FROM invoiceArchive ia
        WHERE ia.tenantId = p.tenantId
          AND (ia.direction = 'in' OR ia.direction IS NULL)
          AND REPLACE(UPPER(TRIM(COALESCE(ia.supplierCUI, ''))), 'RO', '') = p.cuiNumeric
          AND ABS(COALESCE(ia.totalVAT, 0)) > 0.5
      )
  `);
  await db.execute(sql`
    DELETE sa FROM tenantSmartAlerts sa
    INNER JOIN partnerFiscalRiskChecks p
      ON p.tenantId = sa.tenantId
     AND sa.alertKey = CONCAT('anaf_risk:', p.cuiNumeric)
    WHERE sa.tenantId = ${tenantId}
      AND sa.category = 'anaf_risk'
      AND p.riskLevel NOT IN ('critical', 'warning')
  `);

  const safeLimit = Math.min(100, Math.max(1, Number(options?.limit) || 30));

  const countsRes = await db.execute(sql`
    SELECT
      SUM(CASE WHEN isRead = 0 THEN 1 ELSE 0 END) AS unreadCount,
      SUM(CASE WHEN isRead = 0 AND severity = 'critical' THEN 1 ELSE 0 END) AS criticalUnreadCount
    FROM tenantSmartAlerts
    WHERE tenantId = ${tenantId}
  `);
  const countRow = unwrapSqlRows<any>(countsRes)[0] || {};
  const unreadCount = Number(countRow.unreadCount ?? 0) || 0;
  const criticalUnreadCount = Number(countRow.criticalUnreadCount ?? 0) || 0;

  const listRes = options?.unreadOnly
    ? await db.execute(sql`
        SELECT *
        FROM tenantSmartAlerts
        WHERE tenantId = ${tenantId}
          AND isRead = 0
        ORDER BY
          FIELD(severity, 'critical', 'warning', 'info') ASC,
          updatedAt DESC
        LIMIT ${sql.raw(String(safeLimit))}
      `)
    : await db.execute(sql`
        SELECT *
        FROM tenantSmartAlerts
        WHERE tenantId = ${tenantId}
        ORDER BY
          isRead ASC,
          FIELD(severity, 'critical', 'warning', 'info') ASC,
          updatedAt DESC
        LIMIT ${sql.raw(String(safeLimit))}
      `);

  const items = unwrapSqlRows<any>(listRes).map(mapRawSmartAlertRow);
  return {
    items,
    alerts: items,
    unreadCount,
    criticalUnreadCount,
  };
}

export async function markTenantSmartAlertsRead(
  db: any,
  tenantId: number,
  input?: { id?: number; markAll?: boolean }
): Promise<{ success: true }> {
  await ensurePartnerRiskTables(db);
  if (input?.id && !input?.markAll) {
    await db.execute(sql`
      UPDATE tenantSmartAlerts
      SET isRead = 1
      WHERE id = ${Number(input.id)}
        AND tenantId = ${tenantId}
    `);
  } else {
    await db.execute(sql`
      UPDATE tenantSmartAlerts
      SET isRead = 1
      WHERE tenantId = ${tenantId}
        AND isRead = 0
    `);
  }
  return { success: true };
}
