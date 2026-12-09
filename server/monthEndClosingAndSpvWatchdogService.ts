import fs from "fs";
import path from "path";
import JSZip from "jszip";
import * as XLSX from "xlsx";
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import {
  bankStatements,
  emittedInvoices,
  invoiceArchive,
  reInvoices,
  tenants,
} from "../drizzle/schema";
import { ensurePartnerRiskTables } from "./anafPartnerRiskService";
import { ensureBankStatementsTable } from "./bankStatementsRouter";
import { ensureTenantStatementsIndexed } from "./bankStatementTransactions";
import {
  addDaysIso,
  diffDaysIso,
  normalizeIsoDate,
  todayIsoBucharest,
  unwrapSqlRows,
} from "./billingAutomationService";
import { getBnrRateForDate } from "./bnrService";
import { readStoredFileBuffer } from "./fileStore";
import { ensureFiscalAndTransportTables } from "./fiscalReceiptsAndETransportService";
import {
  analyzeTenantMissingBankDocuments,
  ensureMissingBankDocsTables,
} from "./missingReceiptsDetectorService";
import { generateSagaExportXML, toSagaXmlBuffer } from "./sagaXmlGenerator";

// ─── Types & Interfaces ───────────────────────────────────────────────────────

export type MonthClosingOverallStatus = "ready" | "attention" | "blocked";
export type ChecklistItemStatus = "ok" | "warning" | "blocked";

export interface BankAccountContinuitySummary {
  accountKey: string;
  bankName: string;
  iban: string | null;
  currency: string;
  statementsCount: number;
  openingBalance: number | null;
  closingBalance: number | null;
  totalDebit: number;
  totalCredit: number;
  netDiff: number;
  prevMonthClosingBalance: number | null;
  isContinuous: boolean;
  gapNotes: string[];
}

export interface ForeignCurrencySummaryRow {
  currency: string;
  docsCount: number;
  originalTotal: number;
  avgBnrRate: number;
  ronTotal: number;
}

export interface MonthClosingChecklistItem {
  key:
    | "bank_continuity"
    | "missing_bank_docs"
    | "spv_emitted_validation"
    | "fx_and_receipts"
    | "saga_and_summary";
  title: string;
  status: ChecklistItemStatus;
  summary: string;
  targetHref: string;
  metrics: Record<string, any>;
}

export interface AccountingMonthClosureState {
  status: "open" | "closed";
  closedAt: string | null;
  closedByEmail: string | null;
  notes: string | null;
  updatedAt: string | null;
}

export interface MonthEndClosingEvaluation {
  monthKey: string;
  prevMonthKey: string;
  availableMonths: string[];
  readinessScore: number;
  overallStatus: MonthClosingOverallStatus;
  closure: AccountingMonthClosureState;
  checklist: MonthClosingChecklistItem[];
  bankAccounts: BankAccountContinuitySummary[];
  summary: {
    emittedNetRon: number;
    emittedVatRon: number;
    emittedGrossRon: number;
    emittedCount: number;
    emittedByCurrency: Record<string, number>;
    receivedNetRon: number;
    receivedVatRon: number;
    receivedGrossRon: number;
    receivedCount: number;
    receivedSpvCount: number;
    receivedExternalCount: number;
    receivedByCurrency: Record<string, number>;
    fiscalReceiptsGrossRon: number;
    fiscalReceiptsVatRon: number;
    fiscalReceiptsCount: number;
    bankStatementsCount: number;
    missingBankDocsCount: number;
    missingBankDocsRonApprox: number;
    bankCoveragePercent: number;
  };
}

export type SpvWatchdogState =
  | "validated"
  | "in_processing"
  | "draft_warning"
  | "spv_error"
  | "breached"
  | "due_today"
  | "urgent"
  | "within_window";

export interface SpvFiveDayWatchdogItem {
  id: number;
  series: string;
  number: string;
  fullNumber: string;
  clientName: string;
  clientCUI: string | null;
  clientCountry: string;
  issueDate: string;
  legalDeadlineDate: string;
  daysRemaining: number;
  currency: string;
  subtotal: number;
  totalVAT: number;
  total: number;
  totalRon: number;
  status: string;
  spvStatus: string;
  spvIndex: string | null;
  spvError: string | null;
  spvSentAt: string | null;
  watchdogState: SpvWatchdogState;
  canTransmitToSpv: boolean;
}

export interface SpvFiveDayWatchdogResult {
  todayIso: string;
  items: SpvFiveDayWatchdogItem[];
  kpis: {
    breachedCount: number;
    dueTodayCount: number;
    urgentCount: number;
    errorCount: number;
    inProcessingCount: number;
    draftCount: number;
    withinWindowCount: number;
    validatedThisMonthCount: number;
    totalAtRiskRon: number;
    atRiskByCurrency: Record<string, number>;
  };
}

// ─── Internal Helpers ─────────────────────────────────────────────────────────

const _ensuredMonthClosingDbs = new WeakSet<object>();

export async function ensureMonthClosingTables(db: any): Promise<void> {
  if (!db) return;
  if (typeof db === "object" && _ensuredMonthClosingDbs.has(db)) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS accountingMonthClosures (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      monthKey VARCHAR(7) NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'open',
      closedAt TIMESTAMP NULL,
      closedByEmail VARCHAR(255) NULL,
      notes TEXT NULL,
      checklistSnapshotJson TEXT NULL,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uniq_tenant_month_close (tenantId, monthKey),
      INDEX idx_tenant_month_close_status (tenantId, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  if (typeof db === "object") {
    _ensuredMonthClosingDbs.add(db);
  }
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round4(n: number): number {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

function parseFiniteNum(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : parseFloat(String(raw));
  return Number.isFinite(n) ? round2(n) : null;
}

export function currentMonthBucharest(): string {
  return todayIsoBucharest().slice(0, 7);
}

export function normalizeMonthKey(raw?: string | null): string {
  const clean = String(raw || "").trim();
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(clean)) {
    return clean;
  }
  return currentMonthBucharest();
}

export function previousMonthKey(monthKey: string): string {
  const [yStr, mStr] = monthKey.split("-");
  const y = parseInt(yStr, 10);
  const m = parseInt(mStr, 10);
  if (!Number.isFinite(y) || !Number.isFinite(m)) {
    return monthKey;
  }
  if (m === 1) {
    return `${y - 1}-12`;
  }
  return `${y}-${String(m - 1).padStart(2, "0")}`;
}

function extractMonthFromDateLike(raw?: string | null): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(s)) {
    return s;
  }
  const iso = normalizeIsoDate(s, "");
  if (iso && /^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(iso)) {
    return iso.slice(0, 7);
  }
  const prefixMatch = s.match(/^(\d{4})-(0[1-9]|1[0-2])/);
  if (prefixMatch) {
    return `${prefixMatch[1]}-${prefixMatch[2]}`;
  }
  return null;
}

function normalizeIbanCompact(raw?: string | null): string {
  return String(raw || "")
    .replace(/[\s-]+/g, "")
    .toUpperCase()
    .trim();
}

function normalizeCurrencyCode(raw?: string | null): string {
  const clean = String(raw || "RON")
    .trim()
    .toUpperCase();
  if (!clean || clean === "LEI") return "RON";
  return clean.slice(0, 3);
}

export function isDomesticRomanianInvoice(params: {
  clientCountry?: string | null;
  clientCUI?: string | null;
  spvStatus?: string | null;
}): boolean {
  const spvSt = String(params.spvStatus || "nesincronizat")
    .trim()
    .toLowerCase();
  if (spvSt === "extern") return false;

  const country = String(params.clientCountry || "")
    .trim()
    .toUpperCase();
  if (
    country &&
    country !== "RO" &&
    country !== "ROMANIA" &&
    country !== "ROMÂNIA"
  ) {
    return false;
  }

  const compactCui = String(params.clientCUI || "")
    .trim()
    .replace(/[\s.\-/]+/g, "");
  if (
    /^[A-Za-z]{2}/.test(compactCui) &&
    !compactCui.toUpperCase().startsWith("RO")
  ) {
    return false;
  }

  return true;
}

function formatFullEmittedNumber(series?: string | null, num?: string | null): string {
  const s = String(series || "").trim();
  const n = String(num || "").trim();
  if (!s) return n || "—";
  if (!n) return s;
  if (n.toUpperCase().startsWith(s.toUpperCase())) return n;
  return `${s} ${n}`;
}

function createBnrRateResolver() {
  const cache = new Map<
    string,
    { rate: number; date: string; source: string; resolved: boolean }
  >();

  return async (
    rawDate: string | null | undefined,
    rawCurrency: string | null | undefined
  ): Promise<{ rate: number; date: string; source: string; resolved: boolean }> => {
    const cur = normalizeCurrencyCode(rawCurrency);
    const isoDate = normalizeIsoDate(rawDate || "", todayIsoBucharest());
    if (cur === "RON") {
      return { rate: 1, date: isoDate, source: "RON", resolved: true };
    }
    const key = `${isoDate}|${cur}`;
    const hit = cache.get(key);
    if (hit) return hit;

    try {
      const bnr = await getBnrRateForDate(isoDate, cur);
      const rate = Number(bnr?.rate);
      if (Number.isFinite(rate) && rate > 0) {
        const entry = {
          rate: round4(rate),
          date: bnr.date || isoDate,
          source: bnr.source || "BNR",
          resolved: true,
        };
        cache.set(key, entry);
        return entry;
      }
    } catch {
      // fall through
    }

    const fallback = {
      rate: cur === "EUR" ? 5.0 : cur === "USD" ? 4.6 : 1,
      date: isoDate,
      source: "Fallback",
      resolved: false,
    };
    cache.set(key, fallback);
    return fallback;
  };
}

function sanitizeFileSegment(raw: string, fallback = "Document"): string {
  const clean = String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return (clean || fallback).slice(0, 90);
}

function uniqueZipPath(usedPaths: Set<string>, folder: string, fileName: string): string {
  const ext = path.extname(fileName);
  const base = fileName.slice(0, fileName.length - ext.length) || "Fisier";
  let candidate = `${folder}/${base}${ext}`;
  let idx = 2;
  while (usedPaths.has(candidate.toLowerCase())) {
    candidate = `${folder}/${base}_${idx}${ext}`;
    idx += 1;
  }
  usedPaths.add(candidate.toLowerCase());
  return candidate;
}

function isPathInsideDirs(filePath: string, allowedDirs: string[]): boolean {
  const resolved = path.resolve(filePath);
  return allowedDirs.some(
    (dir) => resolved === dir || resolved.startsWith(dir + path.sep)
  );
}

async function readRealTenantUploadBuffer(
  tenantId: number,
  rawUrlOrKey?: string | null
): Promise<{ buffer: Buffer; fileName: string; ext: string } | null> {
  const clean = String(rawUrlOrKey || "").trim();
  if (
    !clean ||
    clean === "spv_import" ||
    clean.startsWith("psd2://") ||
    clean.includes("..") ||
    clean.includes("\0") ||
    clean.includes("\\")
  ) {
    return null;
  }

  const normalizedUrl = clean.startsWith("/") ? clean : `/${clean}`;
  if (!normalizedUrl.startsWith("/uploads/")) {
    return null;
  }

  const baseName = path.basename(normalizedUrl);
  if (/^t(\d+)-/.test(baseName) && !baseName.startsWith(`t${tenantId}-`)) {
    return null;
  }

  const stored = await readStoredFileBuffer({
    tenantId,
    fileUrl: normalizedUrl,
  }).catch(() => null);

  if (stored && stored.buffer.length > 0) {
    const ext =
      path.extname(stored.fileName || baseName).toLowerCase() || ".pdf";
    return {
      buffer: stored.buffer,
      fileName: stored.fileName || baseName,
      ext,
    };
  }

  // Safe local disk fallback strictly inside workspace upload directories
  const allowedUploadRoots = [
    path.resolve(process.cwd(), "dist", "public", "uploads"),
    path.resolve(process.cwd(), "client", "public", "uploads"),
    path.resolve(process.cwd(), "public", "uploads"),
    path.resolve(process.cwd(), "uploads"),
  ];
  const rel = normalizedUrl.replace(/^\/+/, "");
  const diskCandidates = [
    path.resolve(process.cwd(), "dist", "public", rel),
    path.resolve(process.cwd(), "client", "public", rel),
    path.resolve(process.cwd(), "public", rel),
    path.resolve(process.cwd(), rel),
  ];

  for (const candidate of diskCandidates) {
    if (!isPathInsideDirs(candidate, allowedUploadRoots)) continue;
    try {
      const st = await fs.promises.stat(candidate);
      if (st.isFile() && st.size > 0 && st.size <= 50 * 1024 * 1024) {
        const buffer = await fs.promises.readFile(candidate);
        return {
          buffer,
          fileName: baseName,
          ext: path.extname(baseName).toLowerCase() || ".pdf",
        };
      }
    } catch {
      // ignore missing file on disk
    }
  }

  return null;
}

function escapeCsvCell(val: unknown): string {
  const s = val === null || val === undefined ? "" : String(val);
  if (/[",\r\n;]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

// ─── 1. Month-End Accounting Closing Assistant ────────────────────────────────

const { rawXml: _omitEmittedXml, ...emittedColsNoXml } =
  getTableColumns(emittedInvoices);
const { rawXml: _omitReInvXml, ...reInvoiceColsNoXml } =
  getTableColumns(reInvoices);
const { rawXml: _omitArchiveXml, ...archiveColsNoXml } =
  getTableColumns(invoiceArchive);

export async function evaluateMonthEndClosing(
  db: any,
  tenantId: number,
  rawMonthKey?: string | null
): Promise<MonthEndClosingEvaluation> {
  const monthKey = normalizeMonthKey(rawMonthKey);
  const prevMonthKey = previousMonthKey(monthKey);

  if (!db || !tenantId) {
    return {
      monthKey,
      prevMonthKey,
      availableMonths: [monthKey],
      readinessScore: 100,
      overallStatus: "ready",
      closure: {
        status: "open",
        closedAt: null,
        closedByEmail: null,
        notes: null,
        updatedAt: null,
      },
      checklist: [],
      bankAccounts: [],
      summary: {
        emittedNetRon: 0,
        emittedVatRon: 0,
        emittedGrossRon: 0,
        emittedCount: 0,
        emittedByCurrency: {},
        receivedNetRon: 0,
        receivedVatRon: 0,
        receivedGrossRon: 0,
        receivedCount: 0,
        receivedSpvCount: 0,
        receivedExternalCount: 0,
        receivedByCurrency: {},
        fiscalReceiptsGrossRon: 0,
        fiscalReceiptsVatRon: 0,
        fiscalReceiptsCount: 0,
        bankStatementsCount: 0,
        missingBankDocsCount: 0,
        missingBankDocsRonApprox: 0,
        bankCoveragePercent: 100,
      },
    };
  }

  await ensureMonthClosingTables(db);
  await ensureBankStatementsTable(db);
  await ensureTenantStatementsIndexed(db, tenantId);
  await ensureFiscalAndTransportTables(db);
  await ensureMissingBankDocsTables(db);

  const resolveBnr = createBnrRateResolver();

  const [
    allBankStmts,
    allEmitted,
    allReInvoices,
    allArchive,
    receiptsExec,
    closureExec,
    missingDocsAnalysis,
  ] = await Promise.all([
    db
      .select()
      .from(bankStatements)
      .where(eq(bankStatements.tenantId, tenantId)),
    db
      .select(emittedColsNoXml)
      .from(emittedInvoices)
      .where(eq(emittedInvoices.tenantId, tenantId)),
    db
      .select(reInvoiceColsNoXml)
      .from(reInvoices)
      .where(eq(reInvoices.tenantId, tenantId)),
    db
      .select(archiveColsNoXml)
      .from(invoiceArchive)
      .where(eq(invoiceArchive.tenantId, tenantId)),
    db.execute(
      sql`SELECT * FROM fiscalReceipts WHERE tenantId = ${tenantId} ORDER BY receiptDate DESC, id DESC`
    ),
    db.execute(
      sql`SELECT * FROM accountingMonthClosures WHERE tenantId = ${tenantId} AND monthKey = ${monthKey} LIMIT 1`
    ),
    analyzeTenantMissingBankDocuments(db, tenantId, { month: monthKey }),
  ]);

  const allReceipts = unwrapSqlRows<any>(receiptsExec);
  const closureRow = unwrapSqlRows<any>(closureExec)[0] || null;

  const availableMonthsSet = new Set<string>([
    currentMonthBucharest(),
    monthKey,
  ]);

  for (const s of allBankStmts) {
    const m =
      extractMonthFromDateLike(s.statementMonth) ||
      extractMonthFromDateLike(s.periodStart);
    if (m) availableMonthsSet.add(m);
  }
  for (const inv of allEmitted) {
    const m = extractMonthFromDateLike(inv.issueDate);
    if (m) availableMonthsSet.add(m);
  }
  for (const rinv of allReInvoices) {
    const m = extractMonthFromDateLike(rinv.issueDate);
    if (m) availableMonthsSet.add(m);
  }
  for (const arch of allArchive) {
    const m = extractMonthFromDateLike(arch.issueDate);
    if (m) availableMonthsSet.add(m);
  }
  for (const rec of allReceipts) {
    const m =
      extractMonthFromDateLike(rec.receiptMonth) ||
      extractMonthFromDateLike(rec.receiptDate);
    if (m) availableMonthsSet.add(m);
  }

  const availableMonths = Array.from(availableMonthsSet).sort((a, b) =>
    b.localeCompare(a)
  );

  // ── Check 1: Bank Statements Continuity ──────────────────────────────────
  const resolveStmtMonth = (s: any): string | null =>
    extractMonthFromDateLike(s.statementMonth) ||
    extractMonthFromDateLike(s.periodStart) ||
    extractMonthFromDateLike(s.periodEnd);

  const currBankStmts = allBankStmts.filter(
    (s: any) => resolveStmtMonth(s) === monthKey
  );
  const prevBankStmts = allBankStmts.filter(
    (s: any) => resolveStmtMonth(s) === prevMonthKey
  );

  const makeAccountKey = (s: any): string => {
    const ibanNorm = normalizeIbanCompact(s.iban);
    const cur = normalizeCurrencyCode(s.currency);
    const bankLabel = String(s.bankName || "Cont Bancar")
      .trim()
      .toUpperCase();
    return `${ibanNorm || bankLabel}|${cur}`;
  };

  const sortStatementsChronologically = (list: any[]): any[] =>
    [...list].sort((a, b) => {
      const aStart = normalizeIsoDate(a.periodStart || "", "") || "";
      const bStart = normalizeIsoDate(b.periodStart || "", "") || "";
      if (aStart !== bStart) return aStart.localeCompare(bStart);
      const aEnd = normalizeIsoDate(a.periodEnd || "", "") || "";
      const bEnd = normalizeIsoDate(b.periodEnd || "", "") || "";
      if (aEnd !== bEnd) return aEnd.localeCompare(bEnd);
      return Number(a.id) - Number(b.id);
    });

  const accountMetaMap = new Map<
    string,
    { bankName: string; iban: string | null; currency: string }
  >();
  for (const s of [...prevBankStmts, ...currBankStmts]) {
    const key = makeAccountKey(s);
    const prevMeta = accountMetaMap.get(key);
    accountMetaMap.set(key, {
      bankName: String(s.bankName || prevMeta?.bankName || "Cont Bancar"),
      iban: s.iban ? String(s.iban).trim() : prevMeta?.iban || null,
      currency: normalizeCurrencyCode(s.currency || prevMeta?.currency),
    });
  }

  const bankAccounts: BankAccountContinuitySummary[] = [];
  let discontinuousAccountsCount = 0;
  let missingStatementAccountsCount = 0;

  for (const [accKey, meta] of Array.from(accountMetaMap.entries())) {
    const currList = sortStatementsChronologically(
      currBankStmts.filter((s: any) => makeAccountKey(s) === accKey)
    );
    const prevList = sortStatementsChronologically(
      prevBankStmts.filter((s: any) => makeAccountKey(s) === accKey)
    );

    let prevMonthClosingBalance: number | null = null;
    for (let i = prevList.length - 1; i >= 0; i--) {
      const val = parseFiniteNum(prevList[i].closingBalance);
      if (val !== null) {
        prevMonthClosingBalance = val;
        break;
      }
    }

    const gapNotes: string[] = [];
    let isContinuous = true;
    let openingBalance: number | null = null;
    let closingBalance: number | null = null;
    let totalDebit = 0;
    let totalCredit = 0;

    if (currList.length === 0) {
      isContinuous = false;
      missingStatementAccountsCount += 1;
      gapNotes.push(
        `Lipsește extrasul bancar pentru ${monthKey} (sold final ${prevMonthKey}: ${
          prevMonthClosingBalance !== null
            ? `${prevMonthClosingBalance.toFixed(2)} ${meta.currency}`
            : "nespecificat"
        }).`
      );
    } else {
      for (const st of currList) {
        const op = parseFiniteNum(st.openingBalance);
        const cl = parseFiniteNum(st.closingBalance);
        if (openingBalance === null && op !== null) openingBalance = op;
        if (cl !== null) closingBalance = cl;
        totalDebit = round2(totalDebit + (parseFiniteNum(st.totalDebit) || 0));
        totalCredit = round2(totalCredit + (parseFiniteNum(st.totalCredit) || 0));
      }

      if (prevMonthClosingBalance !== null && openingBalance !== null) {
        const diffPrev = round2(Math.abs(openingBalance - prevMonthClosingBalance));
        if (diffPrev > 0.05) {
          isContinuous = false;
          gapNotes.push(
            `Soldul inițial (${openingBalance.toFixed(2)} ${meta.currency}) diferă de soldul final din ${prevMonthKey} (${prevMonthClosingBalance.toFixed(2)} ${meta.currency}) cu ${diffPrev.toFixed(2)} ${meta.currency}.`
          );
        }
      }

      for (let i = 1; i < currList.length; i++) {
        const prevSt = currList[i - 1];
        const nextSt = currList[i];
        const prevClose = parseFiniteNum(prevSt.closingBalance);
        const nextOpen = parseFiniteNum(nextSt.openingBalance);
        if (prevClose !== null && nextOpen !== null) {
          const seqDiff = round2(Math.abs(nextOpen - prevClose));
          if (seqDiff > 0.05) {
            isContinuous = false;
            const prevLabel = prevSt.periodEnd || prevSt.statementNumber || `#${prevSt.id}`;
            const nextLabel = nextSt.periodStart || nextSt.statementNumber || `#${nextSt.id}`;
            gapNotes.push(
              `Discontinuitate între extrase (${prevLabel} → ${nextLabel}): sold final ${prevClose.toFixed(2)} ≠ sold inițial ${nextOpen.toFixed(2)} ${meta.currency}.`
            );
          }
        }
      }

      if (!isContinuous) {
        discontinuousAccountsCount += 1;
      }
    }

    const netDiff =
      openingBalance !== null && closingBalance !== null
        ? round2(closingBalance - openingBalance)
        : round2(totalCredit - totalDebit);

    bankAccounts.push({
      accountKey: accKey,
      bankName: meta.bankName,
      iban: meta.iban,
      currency: meta.currency,
      statementsCount: currList.length,
      openingBalance,
      closingBalance,
      totalDebit,
      totalCredit,
      netDiff,
      prevMonthClosingBalance,
      isContinuous,
      gapNotes,
    });
  }

  let bankContinuityStatus: ChecklistItemStatus = "ok";
  let bankContinuitySummary = "";
  if (discontinuousAccountsCount > 0) {
    bankContinuityStatus = "blocked";
    bankContinuitySummary = `${discontinuousAccountsCount} ${
      discontinuousAccountsCount === 1 ? "cont bancar prezintă" : "conturi bancare prezintă"
    } diferențe de sold între extrase.`;
  } else if (currBankStmts.length === 0 || missingStatementAccountsCount > 0) {
    bankContinuityStatus = "warning";
    bankContinuitySummary =
      missingStatementAccountsCount > 0
        ? `Lipsesc extrasele pentru ${missingStatementAccountsCount} ${
            missingStatementAccountsCount === 1 ? "cont activ" : "conturi active"
          } din luna precedentă.`
        : `Niciun extras de cont încărcat pentru luna ${monthKey}.`;
  } else {
    bankContinuitySummary = `${currBankStmts.length} ${
      currBankStmts.length === 1 ? "extras verificat" : "extrase verificate"
    } pe ${bankAccounts.length} ${
      bankAccounts.length === 1 ? "cont" : "conturi"
    } — solduri continue 100%.`;
  }

  // ── Check 2: Missing Bank Supporting Documents ───────────────────────────
  const missingSummary = missingDocsAnalysis.summary;
  const missingBankStatus: ChecklistItemStatus =
    missingSummary.missingCount > 0 ? "warning" : "ok";
  const missingBankSummaryText =
    missingSummary.missingCount > 0
      ? `${missingSummary.missingCount} plăți comerciale (${missingSummary.missingTotalRonApprox.toLocaleString(
          "ro-RO",
          { minimumFractionDigits: 2, maximumFractionDigits: 2 }
        )} RON) nu au factură sau bon atașat.`
      : missingSummary.totalCommercialCount > 0
        ? `Toate cele ${missingSummary.totalCommercialCount} plăți comerciale au document justificativ (${missingSummary.coveragePercent}% acoperire).`
        : "Nicio plată comercială fără document justificativ în această lună.";

  // ── Check 3: SPV Validation of Emitted Invoices ──────────────────────────
  const monthEmittedAll = allEmitted.filter(
    (inv: any) => extractMonthFromDateLike(inv.issueDate) === monthKey
  );
  const monthReInvoicesAll = allReInvoices.filter(
    (rinv: any) => extractMonthFromDateLike(rinv.issueDate) === monthKey
  );

  let draftCount = 0;
  let totalEmittedFinalized = 0;
  let totalDomestic = 0;
  let externalEmittedCount = 0;
  let validatedCount = 0;
  let unsentCount = 0;
  let errorCount = 0;
  let inProcessingCount = 0;

  const inspectIssuedDoc = (doc: {
    status?: string | null;
    clientCountry?: string | null;
    clientCUI?: string | null;
    spvStatus?: string | null;
    spvIndex?: string | null;
  }) => {
    const st = String(doc.status || "draft").toLowerCase();
    if (st === "cancelled") return;
    if (st === "draft") {
      draftCount += 1;
      return;
    }
    totalEmittedFinalized += 1;
    const domestic = isDomesticRomanianInvoice({
      clientCountry: doc.clientCountry,
      clientCUI: doc.clientCUI,
      spvStatus: doc.spvStatus,
    });
    if (!domestic) {
      externalEmittedCount += 1;
      return;
    }
    totalDomestic += 1;
    const spvSt = String(doc.spvStatus || "nesincronizat").toLowerCase();
    const hasIdx = Boolean(String(doc.spvIndex || "").trim());

    if (spvSt === "validat" || (hasIdx && spvSt !== "eroare" && spvSt !== "in_procesare")) {
      validatedCount += 1;
    } else if (spvSt === "eroare") {
      errorCount += 1;
    } else if (spvSt === "in_procesare") {
      inProcessingCount += 1;
    } else {
      unsentCount += 1;
    }
  };

  for (const inv of monthEmittedAll) inspectIssuedDoc(inv);
  for (const rinv of monthReInvoicesAll) {
    inspectIssuedDoc({
      status: rinv.status,
      clientCountry: "RO",
      clientCUI: rinv.clientCUI,
      spvStatus: rinv.spvStatus,
      spvIndex: rinv.spvIndex,
    });
  }

  let spvChecklistStatus: ChecklistItemStatus = "ok";
  let spvChecklistSummary = "";
  if (errorCount > 0 || unsentCount > 0) {
    spvChecklistStatus = "blocked";
    const parts: string[] = [];
    if (errorCount > 0) parts.push(`${errorCount} cu eroare ANAF`);
    if (unsentCount > 0) parts.push(`${unsentCount} netransmise în SPV`);
    spvChecklistSummary = `Din ${totalDomestic} facturi interne: ${parts.join(", ")}.`;
  } else if (inProcessingCount > 0 || draftCount > 0) {
    spvChecklistStatus = "warning";
    const parts: string[] = [];
    if (inProcessingCount > 0) parts.push(`${inProcessingCount} în procesare ANAF`);
    if (draftCount > 0) parts.push(`${draftCount} ciorne nefinalizate`);
    spvChecklistSummary = `${validatedCount}/${totalDomestic} validate SPV · ${parts.join(" · ")}.`;
  } else if (totalDomestic > 0) {
    spvChecklistSummary = `Toate cele ${totalDomestic} facturi interne din ${monthKey} sunt validate în SPV ANAF.`;
  } else {
    spvChecklistSummary =
      externalEmittedCount > 0
        ? `${externalEmittedCount} facturi externe emise (scutite de RO e-Factura).`
        : "Nicio factură internă emisă în această lună.";
  }

  // ── Check 4 & 5: FX BNR Rates, Fiscal Receipts & SAGA Accounting Totals ──
  const monthReceived = allArchive.filter(
    (a: any) =>
      a.direction !== "out" &&
      extractMonthFromDateLike(a.issueDate) === monthKey
  );
  const monthReceipts = allReceipts.filter((r: any) => {
    const m =
      extractMonthFromDateLike(r.receiptMonth) ||
      extractMonthFromDateLike(r.receiptDate);
    return m === monthKey;
  });

  let foreignInvoicesCount = 0;
  let fxResolvedCount = 0;
  let unresolvedFxCount = 0;
  const fxAggByCur = new Map<
    string,
    { docsCount: number; originalTotal: number; weightedRateSum: number; ronTotal: number }
  >();

  let emittedNetRon = 0;
  let emittedVatRon = 0;
  let emittedGrossRon = 0;
  let emittedCount = 0;
  const emittedByCurrency: Record<string, number> = {};

  const accumulateForeignStat = (
    cur: string,
    grossVal: number,
    rateInfo: { rate: number; resolved: boolean },
    ronGross: number
  ) => {
    foreignInvoicesCount += 1;
    if (rateInfo.resolved) {
      fxResolvedCount += 1;
    } else {
      unresolvedFxCount += 1;
    }
    const prev = fxAggByCur.get(cur) || {
      docsCount: 0,
      originalTotal: 0,
      weightedRateSum: 0,
      ronTotal: 0,
    };
    prev.docsCount += 1;
    prev.originalTotal = round2(prev.originalTotal + grossVal);
    prev.weightedRateSum += rateInfo.rate;
    prev.ronTotal = round2(prev.ronTotal + ronGross);
    fxAggByCur.set(cur, prev);
  };

  const finalizedIssuedDocs = [
    ...monthEmittedAll.filter(
      (i: any) => !["draft", "cancelled"].includes(String(i.status || "").toLowerCase())
    ),
    ...monthReInvoicesAll.filter(
      (i: any) => !["draft", "cancelled"].includes(String(i.status || "").toLowerCase())
    ),
  ];

  for (const doc of finalizedIssuedDocs) {
    const cur = normalizeCurrencyCode(doc.currency);
    const net = parseFiniteNum(doc.subtotal) || 0;
    const vat = parseFiniteNum(doc.totalVAT) || 0;
    const gross = parseFiniteNum(doc.total) ?? round2(net + vat);
    const rateInfo = await resolveBnr(doc.issueDate, cur);

    const netRon = round2(net * rateInfo.rate);
    const vatRon = round2(vat * rateInfo.rate);
    const grossRon = round2(gross * rateInfo.rate);

    emittedCount += 1;
    emittedNetRon = round2(emittedNetRon + netRon);
    emittedVatRon = round2(emittedVatRon + vatRon);
    emittedGrossRon = round2(emittedGrossRon + grossRon);
    emittedByCurrency[cur] = round2((emittedByCurrency[cur] || 0) + gross);

    if (cur !== "RON") {
      accumulateForeignStat(cur, gross, rateInfo, grossRon);
    }
  }

  let receivedNetRon = 0;
  let receivedVatRon = 0;
  let receivedGrossRon = 0;
  let receivedCount = 0;
  let receivedSpvCount = 0;
  let receivedExternalCount = 0;
  const receivedByCurrency: Record<string, number> = {};

  for (const arch of monthReceived) {
    const cur = normalizeCurrencyCode(arch.currency);
    const gross = parseFiniteNum(arch.total) || 0;
    const vat = parseFiniteNum(arch.totalVAT) || 0;
    const net = round2(gross - vat);
    const rateInfo = await resolveBnr(arch.issueDate, cur);

    const netRon = round2(net * rateInfo.rate);
    const vatRon = round2(vat * rateInfo.rate);
    const grossRon = round2(gross * rateInfo.rate);

    receivedCount += 1;
    const isSpv =
      arch.source === "spv_anaf" ||
      arch.source === "efactura" ||
      Boolean(String(arch.spvIndex || "").trim());
    if (isSpv) {
      receivedSpvCount += 1;
    } else {
      receivedExternalCount += 1;
    }

    receivedNetRon = round2(receivedNetRon + netRon);
    receivedVatRon = round2(receivedVatRon + vatRon);
    receivedGrossRon = round2(receivedGrossRon + grossRon);
    receivedByCurrency[cur] = round2((receivedByCurrency[cur] || 0) + gross);

    if (cur !== "RON") {
      accumulateForeignStat(cur, gross, rateInfo, grossRon);
    }
  }

  let fiscalReceiptsGrossRon = 0;
  let fiscalReceiptsVatRon = 0;
  let fiscalReceiptsWithCuiCount = 0;

  for (const rec of monthReceipts) {
    const cur = normalizeCurrencyCode(rec.currency);
    const gross = parseFiniteNum(rec.total) || 0;
    const vat = parseFiniteNum(rec.vatAmount) || 0;
    const rateInfo = await resolveBnr(rec.receiptDate, cur);
    fiscalReceiptsGrossRon = round2(
      fiscalReceiptsGrossRon + round2(gross * rateInfo.rate)
    );
    fiscalReceiptsVatRon = round2(
      fiscalReceiptsVatRon + round2(vat * rateInfo.rate)
    );
    if (Number(rec.hasBuyerCui ?? 0) === 1) {
      fiscalReceiptsWithCuiCount += 1;
    }
  }

  const foreignByCurrency: ForeignCurrencySummaryRow[] = Array.from(
    fxAggByCur.entries()
  ).map(([currency, agg]) => ({
    currency,
    docsCount: agg.docsCount,
    originalTotal: agg.originalTotal,
    avgBnrRate:
      agg.docsCount > 0 ? round4(agg.weightedRateSum / agg.docsCount) : 1,
    ronTotal: agg.ronTotal,
  }));

  const fxChecklistStatus: ChecklistItemStatus =
    unresolvedFxCount > 0 ? "warning" : "ok";
  const fxChecklistSummary =
    foreignInvoicesCount > 0
      ? `${fxResolvedCount}/${foreignInvoicesCount} facturi în valută evaluate la curs oficial BNR · ${monthReceipts.length} bonuri fiscale înregistrate.`
      : `Nicio factură în valută în ${monthKey} · ${monthReceipts.length} bonuri fiscale cu/fără CUI înregistrate.`;

  const totalDocsInMonth =
    emittedCount + receivedCount + monthReceipts.length + currBankStmts.length;
  const sagaStatus: ChecklistItemStatus =
    totalDocsInMonth > 0 ? "ok" : "warning";
  const sagaSummaryText =
    totalDocsInMonth > 0
      ? `Pregătit pentru export SAGA Windows-1250 & Borderou Excel: ${emittedCount} emise, ${receivedCount} primite, ${currBankStmts.length} extrase.`
      : `Nu există încă documente contabile înregistrate în luna ${monthKey}.`;

  const checklist: MonthClosingChecklistItem[] = [
    {
      key: "bank_continuity",
      title: "Continuitate Extrase Bancare",
      status: bankContinuityStatus,
      summary: bankContinuitySummary,
      targetHref: "/extrase-cont",
      metrics: {
        statementsCount: currBankStmts.length,
        accountsCount: bankAccounts.length,
        discontinuousAccountsCount,
        missingStatementAccountsCount,
      },
    },
    {
      key: "missing_bank_docs",
      title: "Documente Justificative Bancă",
      status: missingBankStatus,
      summary: missingBankSummaryText,
      targetHref: "/documente-lipsa-banca",
      metrics: {
        totalCommercialCount: missingSummary.totalCommercialCount,
        missingCount: missingSummary.missingCount,
        matchedCount: missingSummary.matchedCount,
        exemptCount: missingSummary.exemptCount,
        missingCardCount: missingSummary.missingCardCount,
        coveragePercent: missingSummary.coveragePercent,
        missingTotalRonApprox: missingSummary.missingTotalRonApprox,
        missingByCurrency: missingSummary.missingByCurrency,
      },
    },
    {
      key: "spv_emitted_validation",
      title: "Validare RO e-Factura (SPV)",
      status: spvChecklistStatus,
      summary: spvChecklistSummary,
      targetHref: "/inchidere-luna-spv?tab=watchdog",
      metrics: {
        totalEmittedFinalized,
        totalDomestic,
        externalEmittedCount,
        draftCount,
        validatedCount,
        unsentCount,
        errorCount,
        inProcessingCount,
      },
    },
    {
      key: "fx_and_receipts",
      title: "Reevaluare Valută BNR & Bonuri",
      status: fxChecklistStatus,
      summary: fxChecklistSummary,
      targetHref: "/facturi-externe",
      metrics: {
        foreignInvoicesCount,
        fxResolvedCount,
        unresolvedFxCount,
        foreignByCurrency,
        fiscalReceiptsCount: monthReceipts.length,
        fiscalReceiptsWithCuiCount,
        fiscalReceiptsGrossRon,
      },
    },
    {
      key: "saga_and_summary",
      title: "Export SAGA XML & Dosar ZIP",
      status: sagaStatus,
      summary: sagaSummaryText,
      targetHref: "/saga",
      metrics: {
        emittedCount,
        receivedCount,
        bankStatementsCount: currBankStmts.length,
        fiscalReceiptsCount: monthReceipts.length,
        emittedGrossRon,
        receivedGrossRon,
      },
    },
  ];

  // Readiness score 0..100
  let score = 100;
  if (bankContinuityStatus === "blocked") score -= 30;
  else if (bankContinuityStatus === "warning") score -= 12;

  if (missingSummary.missingCount > 0) {
    score -= Math.min(25, missingSummary.missingCount * 5);
  }

  if (spvChecklistStatus === "blocked") score -= 35;
  else if (spvChecklistStatus === "warning") score -= 10;

  if (unresolvedFxCount > 0) score -= 10;
  if (totalDocsInMonth === 0) score = Math.min(score, 80);

  const readinessScore = Math.max(0, Math.min(100, Math.round(score)));

  const hasBlocked = checklist.some((c) => c.status === "blocked");
  const hasWarning = checklist.some((c) => c.status === "warning");
  const overallStatus: MonthClosingOverallStatus = hasBlocked
    ? "blocked"
    : hasWarning
      ? "attention"
      : "ready";

  const closure: AccountingMonthClosureState = {
    status:
      String(closureRow?.status || "open").toLowerCase() === "closed"
        ? "closed"
        : "open",
    closedAt: closureRow?.closedAt
      ? closureRow.closedAt instanceof Date
        ? closureRow.closedAt.toISOString()
        : String(closureRow.closedAt)
      : null,
    closedByEmail: closureRow?.closedByEmail
      ? String(closureRow.closedByEmail)
      : null,
    notes: closureRow?.notes ? String(closureRow.notes) : null,
    updatedAt: closureRow?.updatedAt
      ? closureRow.updatedAt instanceof Date
        ? closureRow.updatedAt.toISOString()
        : String(closureRow.updatedAt)
      : null,
  };

  return {
    monthKey,
    prevMonthKey,
    availableMonths,
    readinessScore,
    overallStatus,
    closure,
    checklist,
    bankAccounts,
    summary: {
      emittedNetRon,
      emittedVatRon,
      emittedGrossRon,
      emittedCount,
      emittedByCurrency,
      receivedNetRon,
      receivedVatRon,
      receivedGrossRon,
      receivedCount,
      receivedSpvCount,
      receivedExternalCount,
      receivedByCurrency,
      fiscalReceiptsGrossRon,
      fiscalReceiptsVatRon,
      fiscalReceiptsCount: monthReceipts.length,
      bankStatementsCount: currBankStmts.length,
      missingBankDocsCount: missingSummary.missingCount,
      missingBankDocsRonApprox: missingSummary.missingTotalRonApprox,
      bankCoveragePercent: missingSummary.coveragePercent,
    },
  };
}

export async function setAccountingMonthClosureStatus(
  db: any,
  tenantId: number,
  input: {
    monthKey: string;
    action: "close" | "reopen";
    notes?: string | null;
    userEmail?: string | null;
  }
): Promise<MonthEndClosingEvaluation> {
  await ensureMonthClosingTables(db);
  const monthKey = normalizeMonthKey(input.monthKey);
  const currentEval = await evaluateMonthEndClosing(db, tenantId, monthKey);

  const snapshotJson = JSON.stringify({
    evaluatedAt: new Date().toISOString(),
    readinessScore: currentEval.readinessScore,
    overallStatus: currentEval.overallStatus,
    summary: currentEval.summary,
  });

  const cleanEmail = input.userEmail
    ? String(input.userEmail).trim().slice(0, 255)
    : null;
  const cleanNotes =
    input.notes !== undefined && input.notes !== null
      ? String(input.notes).trim().slice(0, 2000) || null
      : null;

  if (input.action === "close") {
    await db.execute(sql`
      INSERT INTO accountingMonthClosures (
        tenantId, monthKey, status, closedAt, closedByEmail, notes, checklistSnapshotJson
      ) VALUES (
        ${tenantId}, ${monthKey}, 'closed', NOW(), ${cleanEmail}, ${cleanNotes}, ${snapshotJson}
      )
      ON DUPLICATE KEY UPDATE
        status = 'closed',
        closedAt = NOW(),
        closedByEmail = VALUES(closedByEmail),
        notes = VALUES(notes),
        checklistSnapshotJson = VALUES(checklistSnapshotJson)
    `);
  } else {
    await db.execute(sql`
      INSERT INTO accountingMonthClosures (
        tenantId, monthKey, status, closedAt, closedByEmail, notes, checklistSnapshotJson
      ) VALUES (
        ${tenantId}, ${monthKey}, 'open', NULL, ${cleanEmail}, ${cleanNotes}, ${snapshotJson}
      )
      ON DUPLICATE KEY UPDATE
        status = 'open',
        closedAt = NULL,
        closedByEmail = VALUES(closedByEmail),
        notes = VALUES(notes),
        checklistSnapshotJson = VALUES(checklistSnapshotJson)
    `);
  }

  return evaluateMonthEndClosing(db, tenantId, monthKey);
}

// ─── 2. One-Click Monthly Accounting ZIP Dossier ──────────────────────────────

export async function buildMonthEndAccountingZipBuffer(
  db: any,
  tenantId: number,
  rawMonthKey: string
): Promise<{
  buffer: Buffer;
  filename: string;
  stats: {
    filesAdded: number;
    emittedFilesCount: number;
    receivedSpvFilesCount: number;
    externalAndReceiptFilesCount: number;
    bankFilesCount: number;
  };
}> {
  const monthKey = normalizeMonthKey(rawMonthKey);
  const [yearStr, monthStr] = monthKey.split("-");
  const yearNum = parseInt(yearStr, 10);
  const monthNum = parseInt(monthStr, 10);

  const evaluation = await evaluateMonthEndClosing(db, tenantId, monthKey);
  const resolveBnr = createBnrRateResolver();

  const [tenantRow] = await db
    .select({ name: tenants.name, cui: tenants.cui })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const companyName = String(tenantRow?.name || `Firma_${tenantId}`).trim();
  const companyCui = String(tenantRow?.cui || "").trim();
  const safeCompany = sanitizeFileSegment(companyName, `Firma_${tenantId}`).slice(
    0,
    45
  );

  const zip = new JSZip();
  const folder01 = "01_Facturi_Emise";
  const folder02 = "02_Facturi_Primite_SPV";
  const folder03 = "03_Facturi_Externe_si_Bonuri";
  const folder04 = "04_Extrase_Bancare";
  const folder05 = "05_SAGA_si_Borderou_Excel";

  zip.folder(folder01);
  zip.folder(folder02);
  zip.folder(folder03);
  zip.folder(folder04);
  zip.folder(folder05);

  const usedPaths = new Set<string>();
  let filesAdded = 0;
  let emittedFilesCount = 0;
  let receivedSpvFilesCount = 0;
  let externalAndReceiptFilesCount = 0;
  let bankFilesCount = 0;

  // Load full month documents (including real rawXml & stored file URLs)
  const [allEmittedFull, allReInvFull, allArchiveFull, allStmtsFull, receiptsExec, bankTxExec] =
    await Promise.all([
      db
        .select()
        .from(emittedInvoices)
        .where(eq(emittedInvoices.tenantId, tenantId)),
      db
        .select()
        .from(reInvoices)
        .where(eq(reInvoices.tenantId, tenantId)),
      db
        .select()
        .from(invoiceArchive)
        .where(eq(invoiceArchive.tenantId, tenantId)),
      db
        .select()
        .from(bankStatements)
        .where(eq(bankStatements.tenantId, tenantId)),
      db.execute(
        sql`SELECT * FROM fiscalReceipts WHERE tenantId = ${tenantId} ORDER BY receiptDate ASC, id ASC`
      ),
      db.execute(sql`
        SELECT
          t.id,
          t.txDate,
          t.statementMonth,
          t.bankName,
          t.accountIban,
          t.direction,
          t.operationType,
          t.amount,
          t.currency,
          t.runningBalance,
          t.counterparty,
          t.counterpartyCui,
          t.counterpartyIban,
          t.reference,
          t.rawDescription,
          bs.bankName AS stmtBankName,
          bs.iban AS stmtIban,
          bs.currency AS stmtCurrency
        FROM bankStatementTransactions t
        INNER JOIN bankStatements bs
          ON bs.id = t.statementId AND bs.tenantId = t.tenantId
        WHERE t.tenantId = ${tenantId}
        ORDER BY t.txDate ASC, t.id ASC
      `),
    ]);

  const monthEmittedDocs = allEmittedFull.filter(
    (inv: any) =>
      extractMonthFromDateLike(inv.issueDate) === monthKey &&
      String(inv.status || "").toLowerCase() !== "cancelled"
  );
  const monthReInvDocs = allReInvFull.filter(
    (rinv: any) =>
      extractMonthFromDateLike(rinv.issueDate) === monthKey &&
      String(rinv.status || "").toLowerCase() !== "cancelled"
  );

  // ── 01_Facturi_Emise ─────────────────────────────────────────────────────
  for (const inv of monthEmittedDocs) {
    const fullNum = formatFullEmittedNumber(inv.series, inv.number);
    const baseTag = sanitizeFileSegment(
      `${inv.issueDate || monthKey}_${fullNum}_${inv.clientName || "Client"}`,
      `Factura_Emisa_${inv.id}`
    );

    if (inv.rawXml && String(inv.rawXml).trim().length > 0) {
      const p = uniqueZipPath(usedPaths, folder01, `${baseTag}_UBL.xml`);
      zip.file(p, Buffer.from(String(inv.rawXml), "utf8"));
      filesAdded += 1;
      emittedFilesCount += 1;
    }

    const storedPdf = await readRealTenantUploadBuffer(tenantId, inv.pdfUrl);
    if (storedPdf) {
      const p = uniqueZipPath(
        usedPaths,
        folder01,
        `${baseTag}${storedPdf.ext || ".pdf"}`
      );
      zip.file(p, storedPdf.buffer);
      filesAdded += 1;
      emittedFilesCount += 1;
    }
  }

  for (const rinv of monthReInvDocs) {
    const baseTag = sanitizeFileSegment(
      `${rinv.issueDate || monthKey}_Refactura_${rinv.number}_${rinv.clientName || "Client"}`,
      `Refactura_${rinv.id}`
    );

    if (rinv.rawXml && String(rinv.rawXml).trim().length > 0) {
      const p = uniqueZipPath(usedPaths, folder01, `${baseTag}_UBL.xml`);
      zip.file(p, Buffer.from(String(rinv.rawXml), "utf8"));
      filesAdded += 1;
      emittedFilesCount += 1;
    }

    const storedPdf = await readRealTenantUploadBuffer(tenantId, rinv.pdfUrl);
    if (storedPdf) {
      const p = uniqueZipPath(
        usedPaths,
        folder01,
        `${baseTag}${storedPdf.ext || ".pdf"}`
      );
      zip.file(p, storedPdf.buffer);
      filesAdded += 1;
      emittedFilesCount += 1;
    }
  }

  // ── 02_Facturi_Primite_SPV & 03_Facturi_Externe_si_Bonuri ────────────────
  const monthReceivedDocs = allArchiveFull.filter(
    (a: any) =>
      a.direction !== "out" &&
      extractMonthFromDateLike(a.issueDate) === monthKey
  );

  for (const arch of monthReceivedDocs) {
    const isSpvSource =
      arch.source === "spv_anaf" || arch.source === "efactura";
    const targetFolder = isSpvSource ? folder02 : folder03;
    const baseTag = sanitizeFileSegment(
      `${arch.issueDate || monthKey}_${arch.supplierName || "Furnizor"}_${arch.invoiceNumber || arch.id}`,
      `Factura_Primita_${arch.id}`
    );

    let addedXmlFromRaw = false;
    if (arch.rawXml && String(arch.rawXml).trim().length > 0) {
      const p = uniqueZipPath(usedPaths, targetFolder, `${baseTag}.xml`);
      zip.file(p, Buffer.from(String(arch.rawXml), "utf8"));
      filesAdded += 1;
      addedXmlFromRaw = true;
      if (isSpvSource) receivedSpvFilesCount += 1;
      else externalAndReceiptFilesCount += 1;
    }

    const storedOrig =
      (await readRealTenantUploadBuffer(tenantId, arch.fileUrl)) ||
      (await readRealTenantUploadBuffer(tenantId, arch.fileKey));

    if (storedOrig) {
      const isDuplicateXml =
        addedXmlFromRaw && storedOrig.ext.toLowerCase() === ".xml";
      if (!isDuplicateXml) {
        const p = uniqueZipPath(
          usedPaths,
          targetFolder,
          `${baseTag}_original${storedOrig.ext}`
        );
        zip.file(p, storedOrig.buffer);
        filesAdded += 1;
        if (isSpvSource) receivedSpvFilesCount += 1;
        else externalAndReceiptFilesCount += 1;
      }
    }
  }

  const monthReceipts = unwrapSqlRows<any>(receiptsExec).filter((r: any) => {
    const m =
      extractMonthFromDateLike(r.receiptMonth) ||
      extractMonthFromDateLike(r.receiptDate);
    return m === monthKey;
  });

  for (const rec of monthReceipts) {
    const storedReceipt = await readRealTenantUploadBuffer(
      tenantId,
      rec.fileUrl
    );
    if (storedReceipt) {
      const baseTag = sanitizeFileSegment(
        `Bon_${rec.receiptDate || monthKey}_${rec.supplierName || "Comerciant"}_${rec.receiptNumber || rec.id}`,
        `Bon_${rec.id}`
      );
      const p = uniqueZipPath(
        usedPaths,
        folder03,
        `${baseTag}${storedReceipt.ext}`
      );
      zip.file(p, storedReceipt.buffer);
      filesAdded += 1;
      externalAndReceiptFilesCount += 1;
    }
  }

  // ── 04_Extrase_Bancare ───────────────────────────────────────────────────
  const monthStmts = allStmtsFull.filter((s: any) => {
    const m =
      extractMonthFromDateLike(s.statementMonth) ||
      extractMonthFromDateLike(s.periodStart) ||
      extractMonthFromDateLike(s.periodEnd);
    return m === monthKey;
  });

  for (const stmt of monthStmts) {
    if (String(stmt.fileType || "").toLowerCase() === "psd2") continue;
    const storedStmt =
      (await readRealTenantUploadBuffer(tenantId, stmt.fileUrl)) ||
      (await readRealTenantUploadBuffer(tenantId, stmt.fileKey));
    if (storedStmt) {
      const baseTag = sanitizeFileSegment(
        `Extras_${stmt.bankName || "Banca"}_${stmt.currency || "RON"}_${stmt.statementNumber || stmt.id}`,
        `Extras_${stmt.id}`
      );
      const p = uniqueZipPath(
        usedPaths,
        folder04,
        `${baseTag}${storedStmt.ext}`
      );
      zip.file(p, storedStmt.buffer);
      filesAdded += 1;
      bankFilesCount += 1;
    }
  }

  const monthBankTxs = unwrapSqlRows<any>(bankTxExec).filter((tx: any) => {
    const txM =
      extractMonthFromDateLike(tx.txDate) ||
      extractMonthFromDateLike(tx.statementMonth);
    return txM === monthKey;
  });

  const csvHeader = [
    "Data",
    "Banca",
    "Cont_Bancar",
    "Directie",
    "Tip_Operatiune",
    "Suma",
    "Moneda",
    "Sold_Dupa_Tranzactie",
    "Partener",
    "CUI_Partener",
    "Cont_Partener",
    "Referinta",
    "Explicatie",
  ];
  const csvLines: string[] = [csvHeader.join(",")];
  for (const tx of monthBankTxs) {
    csvLines.push(
      [
        normalizeIsoDate(tx.txDate || "", ""),
        tx.bankName || tx.stmtBankName || "",
        tx.accountIban || tx.stmtIban || "",
        tx.direction === "credit" ? "INCASARE" : "PLATA",
        tx.operationType || "",
        (parseFiniteNum(tx.amount) || 0).toFixed(2),
        normalizeCurrencyCode(tx.currency || tx.stmtCurrency),
        tx.runningBalance !== null && tx.runningBalance !== undefined
          ? Number(tx.runningBalance).toFixed(2)
          : "",
        tx.counterparty || "",
        tx.counterpartyCui || "",
        tx.counterpartyIban || "",
        tx.reference || "",
        tx.rawDescription || "",
      ]
        .map(escapeCsvCell)
        .join(",")
    );
  }
  const csvBuffer = Buffer.from(`\uFEFF${csvLines.join("\r\n")}\r\n`, "utf8");
  const csvZipPath = uniqueZipPath(
    usedPaths,
    folder04,
    `Registru_Tranzactii_Bancare_${monthKey}.csv`
  );
  zip.file(csvZipPath, csvBuffer);
  filesAdded += 1;
  bankFilesCount += 1;

  // ── 05_SAGA_si_Borderou_Excel ────────────────────────────────────────────
  let sagaXmlBuffer: Buffer;
  try {
    const sagaXmlStr = await generateSagaExportXML(tenantId, monthNum, yearNum);
    sagaXmlBuffer = toSagaXmlBuffer(sagaXmlStr);
  } catch {
    sagaXmlBuffer = toSagaXmlBuffer(
      `<?xml version="1.0" encoding="Windows-1250"?>\n<Facturi>\n</Facturi>\n`
    );
  }
  const sagaPath = uniqueZipPath(
    usedPaths,
    folder05,
    `SAGA_Facturi_${monthKey}.xml`
  );
  zip.file(sagaPath, sagaXmlBuffer);
  filesAdded += 1;

  // Build 4-sheet Borderou_Contabil_${monthKey}.xlsx with explicit !cols and zero formula errors
  const wb = XLSX.utils.book_new();

  // Sheet 1: Sumar_Luna
  const s1Data: any[][] = [
    ["DOSAR CONTABIL LUNAR — SUMAR DE ÎNCHIDERE", "", "", "", ""],
    ["Societate", companyName, "CUI", companyCui || "—", ""],
    [
      "Luna Contabilă",
      monthKey,
      "Statut Perioadă",
      evaluation.closure.status === "closed" ? "ÎNCHISĂ" : "DESCHISĂ",
      "",
    ],
    [
      "Scor Pregătire",
      `${evaluation.readinessScore}%`,
      "Generat la",
      todayIsoBucharest(),
      "",
    ],
    [],
    [
      "Categorie Documente",
      "Nr. Documente",
      "Bază Impozabilă (RON BNR)",
      "TVA (RON BNR)",
      "Total Brut (RON BNR)",
    ],
    [
      "Facturi Emise (Vânzări Finalizate)",
      evaluation.summary.emittedCount,
      evaluation.summary.emittedNetRon,
      evaluation.summary.emittedVatRon,
      evaluation.summary.emittedGrossRon,
    ],
    [
      "Facturi Primite (SPV + Externe)",
      evaluation.summary.receivedCount,
      evaluation.summary.receivedNetRon,
      evaluation.summary.receivedVatRon,
      evaluation.summary.receivedGrossRon,
    ],
    [
      "Bonuri Fiscale & Deconturi",
      evaluation.summary.fiscalReceiptsCount,
      round2(
        evaluation.summary.fiscalReceiptsGrossRon -
          evaluation.summary.fiscalReceiptsVatRon
      ),
      evaluation.summary.fiscalReceiptsVatRon,
      evaluation.summary.fiscalReceiptsGrossRon,
    ],
    [
      "Balanță TVA Estimată (Colectat - Deductibil)",
      "",
      "",
      { f: "D7-D8-D9" },
      { f: "E7-E8-E9" },
    ],
    [],
    ["VERIFICĂRI AUTOMATE ÎNCHIDERE LUNĂ", "Stare", "Detalii", "", ""],
    ...evaluation.checklist.map((item) => [
      item.title,
      item.status === "ok"
        ? "CONFORM"
        : item.status === "warning"
          ? "ATENȚIE"
          : "BLOCAJ",
      item.summary,
      "",
      "",
    ]),
  ];
  const wsSumar = XLSX.utils.aoa_to_sheet(s1Data);
  wsSumar["!cols"] = [
    { wch: 40 },
    { wch: 18 },
    { wch: 48 },
    { wch: 18 },
    { wch: 22 },
  ];
  XLSX.utils.book_append_sheet(wb, wsSumar, "Sumar_Luna");

  // Sheet 2: Facturi_Emise
  const s2Header = [
    "Nr. Crt.",
    "Tip",
    "Număr Factură",
    "Dată Emitere",
    "Scadență",
    "Client",
    "CUI Client",
    "Țară",
    "Monedă",
    "Curs BNR",
    "Bază (Valută)",
    "TVA (Valută)",
    "Total (Valută)",
    "Bază (RON BNR)",
    "TVA (RON BNR)",
    "Total (RON BNR)",
    "Stare Factură",
    "Stare SPV",
    "Index SPV",
  ];
  const s2Rows: any[][] = [s2Header];
  const combinedEmittedForXlsx = [
    ...monthEmittedDocs
      .filter((d: any) => String(d.status || "").toLowerCase() !== "draft")
      .map((d: any) => ({
        kind: "Factură",
        fullNumber: formatFullEmittedNumber(d.series, d.number),
        issueDate: normalizeIsoDate(d.issueDate, ""),
        dueDate: d.dueDate ? normalizeIsoDate(d.dueDate, "") : "",
        clientName: d.clientName || "",
        clientCUI: d.clientCUI || "",
        clientCountry: d.clientCountry || "RO",
        currency: normalizeCurrencyCode(d.currency),
        subtotal: parseFiniteNum(d.subtotal) || 0,
        totalVAT: parseFiniteNum(d.totalVAT) || 0,
        total: parseFiniteNum(d.total) || 0,
        status: d.status || "",
        spvStatus: d.spvStatus || "nesincronizat",
        spvIndex: d.spvIndex || "",
      })),
    ...monthReInvDocs
      .filter((d: any) => String(d.status || "").toLowerCase() !== "draft")
      .map((d: any) => ({
        kind: "Refactură",
        fullNumber: String(d.number || ""),
        issueDate: normalizeIsoDate(d.issueDate, ""),
        dueDate: d.dueDate ? normalizeIsoDate(d.dueDate, "") : "",
        clientName: d.clientName || "",
        clientCUI: d.clientCUI || "",
        clientCountry: "RO",
        currency: normalizeCurrencyCode(d.currency),
        subtotal: parseFiniteNum(d.subtotal) || 0,
        totalVAT: parseFiniteNum(d.totalVAT) || 0,
        total: parseFiniteNum(d.total) || 0,
        status: d.status || "",
        spvStatus: d.spvStatus || "nesincronizat",
        spvIndex: d.spvIndex || "",
      })),
  ];

  for (let idx = 0; idx < combinedEmittedForXlsx.length; idx++) {
    const row = combinedEmittedForXlsx[idx];
    const rInfo = await resolveBnr(row.issueDate, row.currency);
    s2Rows.push([
      idx + 1,
      row.kind,
      row.fullNumber,
      row.issueDate,
      row.dueDate,
      row.clientName,
      row.clientCUI,
      row.clientCountry,
      row.currency,
      rInfo.rate,
      row.subtotal,
      row.totalVAT,
      row.total,
      round2(row.subtotal * rInfo.rate),
      round2(row.totalVAT * rInfo.rate),
      round2(row.total * rInfo.rate),
      row.status,
      row.spvStatus,
      row.spvIndex,
    ]);
  }
  if (combinedEmittedForXlsx.length > 0) {
    const lastEmittedRow = combinedEmittedForXlsx.length + 1;
    s2Rows.push([
      "",
      "TOTAL RON",
      "",
      "",
      "",
      "",
      "",
      "",
      "RON",
      "",
      "",
      "",
      "",
      { f: `SUM(N2:N${lastEmittedRow})` },
      { f: `SUM(O2:O${lastEmittedRow})` },
      { f: `SUM(P2:P${lastEmittedRow})` },
      "",
      "",
      "",
    ]);
  } else {
    s2Rows.push([
      "",
      "TOTAL RON",
      "",
      "",
      "",
      "",
      "",
      "",
      "RON",
      "",
      0,
      0,
      0,
      0,
      0,
      0,
      "",
      "",
      "",
    ]);
  }
  const wsEmise = XLSX.utils.aoa_to_sheet(s2Rows);
  wsEmise["!cols"] = [
    { wch: 8 },
    { wch: 12 },
    { wch: 18 },
    { wch: 13 },
    { wch: 13 },
    { wch: 32 },
    { wch: 16 },
    { wch: 8 },
    { wch: 9 },
    { wch: 11 },
    { wch: 15 },
    { wch: 14 },
    { wch: 15 },
    { wch: 16 },
    { wch: 15 },
    { wch: 17 },
    { wch: 13 },
    { wch: 15 },
    { wch: 16 },
  ];
  XLSX.utils.book_append_sheet(wb, wsEmise, "Facturi_Emise");

  // Sheet 3: Facturi_Primite
  const s3Header = [
    "Nr. Crt.",
    "Sursă",
    "Număr Factură",
    "Dată Emitere",
    "Scadență",
    "Furnizor",
    "CUI Furnizor",
    "Monedă",
    "Curs BNR",
    "Bază (Valută)",
    "TVA (Valută)",
    "Total (Valută)",
    "Bază (RON BNR)",
    "TVA (RON BNR)",
    "Total (RON BNR)",
    "Index SPV",
  ];
  const s3Rows: any[][] = [s3Header];
  for (let idx = 0; idx < monthReceivedDocs.length; idx++) {
    const arch = monthReceivedDocs[idx];
    const cur = normalizeCurrencyCode(arch.currency);
    const isoDate = normalizeIsoDate(arch.issueDate || "", "");
    const rInfo = await resolveBnr(isoDate, cur);
    const gross = parseFiniteNum(arch.total) || 0;
    const vat = parseFiniteNum(arch.totalVAT) || 0;
    const net = round2(gross - vat);
    const isSpv =
      arch.source === "spv_anaf" ||
      arch.source === "efactura" ||
      Boolean(String(arch.spvIndex || "").trim());

    s3Rows.push([
      idx + 1,
      isSpv ? "SPV ANAF" : String(arch.source || "Extern / Manual"),
      arch.invoiceNumber || `#${arch.id}`,
      isoDate,
      arch.dueDate ? normalizeIsoDate(arch.dueDate, "") : "",
      arch.supplierName || "",
      arch.supplierCUI || "",
      cur,
      rInfo.rate,
      net,
      vat,
      gross,
      round2(net * rInfo.rate),
      round2(vat * rInfo.rate),
      round2(gross * rInfo.rate),
      arch.spvIndex || "",
    ]);
  }
  if (monthReceivedDocs.length > 0) {
    const lastRecRow = monthReceivedDocs.length + 1;
    s3Rows.push([
      "",
      "TOTAL RON",
      "",
      "",
      "",
      "",
      "",
      "RON",
      "",
      "",
      "",
      "",
      { f: `SUM(M2:M${lastRecRow})` },
      { f: `SUM(N2:N${lastRecRow})` },
      { f: `SUM(O2:O${lastRecRow})` },
      "",
    ]);
  } else {
    s3Rows.push([
      "",
      "TOTAL RON",
      "",
      "",
      "",
      "",
      "",
      "RON",
      "",
      0,
      0,
      0,
      0,
      0,
      0,
      "",
    ]);
  }
  const wsPrimite = XLSX.utils.aoa_to_sheet(s3Rows);
  wsPrimite["!cols"] = [
    { wch: 8 },
    { wch: 16 },
    { wch: 20 },
    { wch: 13 },
    { wch: 13 },
    { wch: 34 },
    { wch: 16 },
    { wch: 9 },
    { wch: 11 },
    { wch: 15 },
    { wch: 14 },
    { wch: 15 },
    { wch: 16 },
    { wch: 15 },
    { wch: 17 },
    { wch: 16 },
  ];
  XLSX.utils.book_append_sheet(wb, wsPrimite, "Facturi_Primite");

  // Sheet 4: Conturi_si_Extrase
  const s4Header = [
    "Nr. Crt.",
    "Bancă",
    "Cont Bancar",
    "Monedă",
    "Nr. Extrase",
    "Sold Final Luna Precedentă",
    "Sold Inițial Lună",
    "Total Rulaj Debit",
    "Total Rulaj Credit",
    "Sold Final Lună",
    "Continuitate Solduri",
    "Observații",
  ];
  const s4Rows: any[][] = [s4Header];
  evaluation.bankAccounts.forEach((acc, idx) => {
    s4Rows.push([
      idx + 1,
      acc.bankName,
      acc.iban || "—",
      acc.currency,
      acc.statementsCount,
      acc.prevMonthClosingBalance ?? "",
      acc.openingBalance ?? "",
      acc.totalDebit,
      acc.totalCredit,
      acc.closingBalance ?? "",
      acc.isContinuous ? "CONTINUU" : "ATENȚIE / LIPSEȘTE",
      acc.gapNotes.join(" | ") || "Solduri verificate",
    ]);
  });
  const wsExtrase = XLSX.utils.aoa_to_sheet(s4Rows);
  wsExtrase["!cols"] = [
    { wch: 8 },
    { wch: 24 },
    { wch: 28 },
    { wch: 9 },
    { wch: 12 },
    { wch: 24 },
    { wch: 18 },
    { wch: 18 },
    { wch: 18 },
    { wch: 18 },
    { wch: 20 },
    { wch: 48 },
  ];
  XLSX.utils.book_append_sheet(wb, wsExtrase, "Conturi_si_Extrase");

  const xlsxRaw = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const xlsxBuffer = Buffer.isBuffer(xlsxRaw) ? xlsxRaw : Buffer.from(xlsxRaw);
  const xlsxPath = uniqueZipPath(
    usedPaths,
    folder05,
    `Borderou_Contabil_${monthKey}.xlsx`
  );
  zip.file(xlsxPath, xlsxBuffer);
  filesAdded += 1;

  const zipBuffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });

  return {
    buffer: zipBuffer,
    filename: `Dosar_Contabil_${safeCompany}_${monthKey}.zip`,
    stats: {
      filesAdded,
      emittedFilesCount,
      receivedSpvFilesCount,
      externalAndReceiptFilesCount,
      bankFilesCount,
    },
  };
}

// ─── 3. SPV 5-Day Legal Transmission Deadline Watchdog ────────────────────────

function watchdogPriorityRank(state: SpvWatchdogState): number {
  switch (state) {
    case "spv_error":
      return 1;
    case "due_today":
      return 2;
    case "breached":
      return 3;
    case "urgent":
      return 4;
    case "within_window":
      return 5;
    case "in_processing":
      return 6;
    case "draft_warning":
      return 7;
    case "validated":
      return 8;
    default:
      return 9;
  }
}

export async function listSpvFiveDayWatchdog(
  db: any,
  tenantId: number
): Promise<SpvFiveDayWatchdogResult> {
  const todayIso = todayIsoBucharest();
  const currentMonth = todayIso.slice(0, 7);

  if (!db || !tenantId) {
    return {
      todayIso,
      items: [],
      kpis: {
        breachedCount: 0,
        dueTodayCount: 0,
        urgentCount: 0,
        errorCount: 0,
        inProcessingCount: 0,
        draftCount: 0,
        withinWindowCount: 0,
        validatedThisMonthCount: 0,
        totalAtRiskRon: 0,
        atRiskByCurrency: {},
      },
    };
  }

  const resolveBnr = createBnrRateResolver();

  const rawRows = await db
    .select(emittedColsNoXml)
    .from(emittedInvoices)
    .where(
      and(
        eq(emittedInvoices.tenantId, tenantId),
        sql`${emittedInvoices.status} NOT IN ('cancelled')`,
        sql`COALESCE(${emittedInvoices.spvStatus}, 'nesincronizat') <> 'extern'`,
        sql`UPPER(TRIM(COALESCE(${emittedInvoices.clientCountry}, 'RO'))) IN ('', 'RO', 'ROMANIA', 'ROMÂNIA')`
      )
    );

  let breachedCount = 0;
  let dueTodayCount = 0;
  let urgentCount = 0;
  let errorCount = 0;
  let inProcessingCount = 0;
  let draftCount = 0;
  let withinWindowCount = 0;
  let validatedThisMonthCount = 0;
  let totalAtRiskRon = 0;
  const atRiskByCurrency: Record<string, number> = {};

  const actionableAndRecentItems: SpvFiveDayWatchdogItem[] = [];

  for (const inv of rawRows) {
    if (
      !isDomesticRomanianInvoice({
        clientCountry: inv.clientCountry,
        clientCUI: inv.clientCUI,
        spvStatus: inv.spvStatus,
      })
    ) {
      continue;
    }

    const issueDateIso = normalizeIsoDate(inv.issueDate, todayIso);
    const legalDeadlineDate = addDaysIso(issueDateIso, 5);
    const daysRemaining = diffDaysIso(todayIso, legalDeadlineDate);

    const rawStatus = String(inv.status || "draft").toLowerCase();
    const rawSpvStatus = String(inv.spvStatus || "nesincronizat").toLowerCase();
    const cleanSpvIndex = String(inv.spvIndex || "").trim() || null;

    let watchdogState: SpvWatchdogState;
    if (
      rawSpvStatus === "validat" ||
      (Boolean(cleanSpvIndex) &&
        rawSpvStatus !== "eroare" &&
        rawSpvStatus !== "in_procesare")
    ) {
      watchdogState = "validated";
    } else if (rawSpvStatus === "in_procesare") {
      watchdogState = "in_processing";
    } else if (rawStatus === "draft") {
      watchdogState = "draft_warning";
    } else if (rawSpvStatus === "eroare") {
      watchdogState = "spv_error";
    } else if (daysRemaining < 0) {
      watchdogState = "breached";
    } else if (daysRemaining === 0) {
      watchdogState = "due_today";
    } else if (daysRemaining > 0 && daysRemaining <= 2) {
      watchdogState = "urgent";
    } else {
      watchdogState = "within_window";
    }

    const currency = normalizeCurrencyCode(inv.currency);
    const subtotal = parseFiniteNum(inv.subtotal) || 0;
    const totalVAT = parseFiniteNum(inv.totalVAT) || 0;
    const total = parseFiniteNum(inv.total) ?? round2(subtotal + totalVAT);
    const rateInfo = await resolveBnr(issueDateIso, currency);
    const totalRon = round2(total * rateInfo.rate);

    if (watchdogState === "validated") {
      if (issueDateIso.slice(0, 7) === currentMonth) {
        validatedThisMonthCount += 1;
      }
    } else if (watchdogState === "in_processing") {
      inProcessingCount += 1;
    } else if (watchdogState === "draft_warning") {
      draftCount += 1;
    } else if (watchdogState === "spv_error") {
      errorCount += 1;
      totalAtRiskRon = round2(totalAtRiskRon + totalRon);
      atRiskByCurrency[currency] = round2((atRiskByCurrency[currency] || 0) + total);
    } else if (watchdogState === "breached") {
      breachedCount += 1;
      totalAtRiskRon = round2(totalAtRiskRon + totalRon);
      atRiskByCurrency[currency] = round2((atRiskByCurrency[currency] || 0) + total);
    } else if (watchdogState === "due_today") {
      dueTodayCount += 1;
      totalAtRiskRon = round2(totalAtRiskRon + totalRon);
      atRiskByCurrency[currency] = round2((atRiskByCurrency[currency] || 0) + total);
    } else if (watchdogState === "urgent") {
      urgentCount += 1;
      totalAtRiskRon = round2(totalAtRiskRon + totalRon);
      atRiskByCurrency[currency] = round2((atRiskByCurrency[currency] || 0) + total);
    } else if (watchdogState === "within_window") {
      withinWindowCount += 1;
      totalAtRiskRon = round2(totalAtRiskRon + totalRon);
      atRiskByCurrency[currency] = round2((atRiskByCurrency[currency] || 0) + total);
    }

    // Keep all non-validated actionable items + current month's validated items
    if (
      watchdogState !== "validated" ||
      issueDateIso.slice(0, 7) === currentMonth
    ) {
      const canTransmitToSpv =
        watchdogState !== "validated" &&
        watchdogState !== "in_processing" &&
        rawStatus !== "draft";

      actionableAndRecentItems.push({
        id: Number(inv.id),
        series: String(inv.series || "FACT"),
        number: String(inv.number || ""),
        fullNumber: formatFullEmittedNumber(inv.series, inv.number),
        clientName: String(inv.clientName || "Client"),
        clientCUI: inv.clientCUI ? String(inv.clientCUI) : null,
        clientCountry: String(inv.clientCountry || "RO"),
        issueDate: issueDateIso,
        legalDeadlineDate,
        daysRemaining,
        currency,
        subtotal,
        totalVAT,
        total,
        totalRon,
        status: rawStatus,
        spvStatus: rawSpvStatus,
        spvIndex: cleanSpvIndex,
        spvError: inv.spvError ? String(inv.spvError) : null,
        spvSentAt: inv.spvSentAt
          ? inv.spvSentAt instanceof Date
            ? inv.spvSentAt.toISOString()
            : String(inv.spvSentAt)
          : null,
        watchdogState,
        canTransmitToSpv,
      });
    }
  }

  actionableAndRecentItems.sort((a, b) => {
    const rankDiff =
      watchdogPriorityRank(a.watchdogState) -
      watchdogPriorityRank(b.watchdogState);
    if (rankDiff !== 0) return rankDiff;
    if (a.daysRemaining !== b.daysRemaining) {
      return a.daysRemaining - b.daysRemaining;
    }
    return b.issueDate.localeCompare(a.issueDate);
  });

  return {
    todayIso,
    items: actionableAndRecentItems,
    kpis: {
      breachedCount,
      dueTodayCount,
      urgentCount,
      errorCount,
      inProcessingCount,
      draftCount,
      withinWindowCount,
      validatedThisMonthCount,
      totalAtRiskRon,
      atRiskByCurrency,
    },
  };
}

// ─── 4. Smart Alerts Sync for SPV 5-Day Watchdog ──────────────────────────────

async function upsertWatchdogSmartAlert(
  db: any,
  params: {
    tenantId: number;
    alertKey: string;
    severity: "critical" | "warning" | "info";
    title: string;
    summary: string;
    targetHref: string;
  }
): Promise<void> {
  const existingExec = await db.execute(sql`
    SELECT id, severity, isRead
    FROM tenantSmartAlerts
    WHERE tenantId = ${params.tenantId}
      AND alertKey = ${params.alertKey}
    LIMIT 1
  `);
  const existing = unwrapSqlRows<any>(existingExec)[0];
  const cleanTitle = String(params.title || "").slice(0, 255);
  const cleanSummary = String(params.summary || "").slice(0, 500);
  const cleanHref = String(
    params.targetHref || "/inchidere-luna-spv?tab=watchdog"
  ).slice(0, 255);

  if (!existing) {
    await db.execute(sql`
      INSERT INTO tenantSmartAlerts (
        tenantId, alertKey, category, severity, title, summary, targetHref, isRead
      ) VALUES (
        ${params.tenantId},
        ${params.alertKey},
        'spv_deadline',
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

  const prevSev = String(existing.severity || "warning");
  const escalatedToCritical =
    params.severity === "critical" && prevSev !== "critical";
  const nextIsRead = escalatedToCritical ? 0 : Number(existing.isRead ?? 0);

  await db.execute(sql`
    UPDATE tenantSmartAlerts
    SET category = 'spv_deadline',
        severity = ${params.severity},
        title = ${cleanTitle},
        summary = ${cleanSummary},
        targetHref = ${cleanHref},
        isRead = ${nextIsRead}
    WHERE id = ${Number(existing.id)}
      AND tenantId = ${params.tenantId}
  `);
}

export async function syncTenantSpvDeadlineSmartAlerts(
  db: any,
  tenantId: number
): Promise<{ syncedCount: number }> {
  if (!db || !tenantId) return { syncedCount: 0 };

  await ensurePartnerRiskTables(db);
  const watchdog = await listSpvFiveDayWatchdog(db, tenantId);
  const todayIso = watchdog.todayIso;
  const targetHref = "/inchidere-luna-spv?tab=watchdog";

  // Only finalized non-validated invoices with spv_error, breached, due_today, or urgent
  const finalizedRiskItems = watchdog.items.filter(
    (it) =>
      it.status !== "draft" &&
      (it.watchdogState === "spv_error" ||
        it.watchdogState === "breached" ||
        it.watchdogState === "due_today" ||
        it.watchdogState === "urgent")
  );

  const recentRiskItems: SpvFiveDayWatchdogItem[] = [];
  const historicalBreachedItems: SpvFiveDayWatchdogItem[] = [];

  for (const item of finalizedRiskItems) {
    const ageDays = diffDaysIso(item.issueDate, todayIso);
    if (item.watchdogState === "breached" && ageDays > 45) {
      historicalBreachedItems.push(item);
    } else {
      recentRiskItems.push(item);
    }
  }

  const maxIndividualSlots = historicalBreachedItems.length > 0 ? 9 : 10;
  const selectedIndividual = recentRiskItems.slice(0, maxIndividualSlots);
  const activeAlertKeys = new Set<string>();

  for (const inv of selectedIndividual) {
    const alertKey = `spv_deadline:${inv.id}`;
    activeAlertKeys.add(alertKey);

    const amountStr = `${inv.total.toLocaleString("ro-RO", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} ${inv.currency}`;

    let severity: "critical" | "warning" = "critical";
    let title = "";
    let summary = "";

    if (inv.watchdogState === "spv_error") {
      severity = "critical";
      title = `Eroare SPV e-Factura: ${inv.fullNumber} — ${inv.clientName}`;
      const errDetail = inv.spvError
        ? ` • Motiv ANAF: ${inv.spvError.slice(0, 180)}`
        : "";
      summary = `Emisă ${inv.issueDate} (limită 5 zile: ${inv.legalDeadlineDate}) • ${amountStr}${errDetail}`;
    } else if (inv.watchdogState === "due_today") {
      severity = "critical";
      title = `Limită SPV 5 zile ASTĂZI: ${inv.fullNumber} — ${inv.clientName}`;
      summary = `Factura din ${inv.issueDate} (${amountStr}) trebuie transmisă în SPV până la sfârșitul zilei (${inv.legalDeadlineDate}).`;
    } else if (inv.watchdogState === "breached") {
      severity = "critical";
      const overdue = Math.abs(inv.daysRemaining);
      title = `Termen SPV depășit (${overdue} ${overdue === 1 ? "zi" : "zile"}): ${inv.fullNumber}`;
      summary = `${inv.clientName} • Emisă ${inv.issueDate}, termen legal ${inv.legalDeadlineDate} • ${amountStr}. Transmite urgent în SPV.`;
    } else {
      severity = "warning";
      title = `Termen SPV în ${inv.daysRemaining} ${inv.daysRemaining === 1 ? "zi" : "zile"}: ${inv.fullNumber}`;
      summary = `${inv.clientName} • Emisă ${inv.issueDate}, limită legală ${inv.legalDeadlineDate} • ${amountStr}.`;
    }

    await upsertWatchdogSmartAlert(db, {
      tenantId,
      alertKey,
      severity,
      title,
      summary,
      targetHref,
    });
  }

  if (historicalBreachedItems.length > 0) {
    const consolidatedKey = "spv_deadline:historical_consolidated";
    activeAlertKeys.add(consolidatedKey);
    const totalHistRon = historicalBreachedItems.reduce(
      (acc, it) => round2(acc + it.totalRon),
      0
    );
    await upsertWatchdogSmartAlert(db, {
      tenantId,
      alertKey: consolidatedKey,
      severity: "warning",
      title: `${historicalBreachedItems.length} facturi mai vechi de 45 zile fără index SPV`,
      summary: `Valoare cumulată ≈ ${totalHistRon.toLocaleString("ro-RO", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })} RON. Verifică lista completă în Watchdog 5 Zile SPV.`,
      targetHref,
    });
  }

  // Clean up resolved or outdated spv_deadline:% alerts for this tenant
  const existingAlertsExec = await db.execute(sql`
    SELECT id, alertKey
    FROM tenantSmartAlerts
    WHERE tenantId = ${tenantId}
      AND alertKey LIKE 'spv_deadline:%'
  `);
  for (const row of unwrapSqlRows<any>(existingAlertsExec)) {
    const key = String(row.alertKey || "");
    if (!activeAlertKeys.has(key)) {
      await db.execute(sql`
        DELETE FROM tenantSmartAlerts
        WHERE id = ${Number(row.id)}
          AND tenantId = ${tenantId}
      `);
    }
  }

  return { syncedCount: activeAlertKeys.size };
}
