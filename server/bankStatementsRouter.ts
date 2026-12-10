import { TRPCError } from "@trpc/server";
import { z } from "zod";
import fs from "fs";
import path from "path";
import { eq, and, desc, sql, inArray } from "drizzle-orm";
import { protectedProcedure as baseProtectedProcedure, router } from "./_core/trpc";
import { assertBankingAndPnlAccess } from "./webauthnPasskeysAndTeamService";

const protectedProcedure = baseProtectedProcedure.use(async ({ ctx, next }) => {
  await assertBankingAndPnlAccess(ctx);
  return next({ ctx });
});
import { tenantOf } from "./tenant";
import { getDb, getUserRole } from "./db";
import { bankStatements, tenants } from "../drizzle/schema";
import { readStoredFileBuffer, deleteStoredFile } from "./fileStore";
import {
  ensureBankStatementTransactionsTable,
  ensureTenantStatementsIndexed,
  syncStatementTransactions,
  deleteTransactionsForStatements,
  parseBankStatementContent,
} from "./bankStatementTransactions";
import {
  getTenantBankReconciliationMaps,
  reconcileTenantBankTransactions,
  rollbackReconciliationsForStatements,
} from "./bankInvoiceReconciliation";
import {
  applyTenantSmartReconciliationProposal,
  detectTenantSmartReconciliationProposals,
} from "./smartMultiInvoiceAndFxReconciliationService";

let _bankStatementsTableEnsured = false;

export async function ensureBankStatementsTable(db: any): Promise<void> {
  if (_bankStatementsTableEnsured || !db) return;
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS bankStatements (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenantId INT NOT NULL,
        bankName VARCHAR(150) NOT NULL,
        iban VARCHAR(64) NULL,
        currency VARCHAR(10) NOT NULL DEFAULT 'RON',
        statementNumber VARCHAR(100) NULL,
        statementMonth VARCHAR(20) NOT NULL,
        periodStart VARCHAR(20) NULL,
        periodEnd VARCHAR(20) NULL,
        openingBalance DECIMAL(14, 2) NULL,
        closingBalance DECIMAL(14, 2) NULL,
        totalDebit DECIMAL(14, 2) NULL,
        totalCredit DECIMAL(14, 2) NULL,
        transactionsCount INT NULL,
        fileKey VARCHAR(512) NOT NULL,
        fileUrl VARCHAR(512) NOT NULL,
        fileName VARCHAR(255) NOT NULL,
        fileType VARCHAR(20) NOT NULL DEFAULT 'pdf',
        fileSize INT NULL,
        notes TEXT NULL,
        createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_bank_statements_tenant_month (tenantId, statementMonth)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    _bankStatementsTableEnsured = true;
  } catch (err: any) {
    console.error("[BankStatements] Failed to ensure table:", err?.message || err);
  }
}

async function assertWriteRole(ctx: any, tenantId: number) {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Neautentificat." });
  }
  if (ctx.user.role === "superadmin") return;
  const memberRole = await getUserRole(ctx.user.id, tenantId);
  if (memberRole === "viewer") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Contul are rol doar de vizualizare (viewer) și nu poate efectua modificări.",
    });
  }
}

async function assertSafeBankStatementFileUrl(
  db: any,
  rawUrl: string,
  tenantId: number
): Promise<string> {
  const clean = String(rawUrl || "").trim();
  if (
    !clean ||
    clean.includes("..") ||
    clean.includes("\0") ||
    clean.includes("\\") ||
    !/^\/uploads\/bank_statements\/t(\d+)-[A-Za-z0-9._\- ()]+$/.test(clean)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Calea fișierului extrasului de cont este invalidă.",
    });
  }
  const baseName = path.basename(clean);
  const prefixMatch = baseName.match(/^t(\d+)-/);
  if (!prefixMatch || parseInt(prefixMatch[1], 10) !== tenantId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Fișierul încărcat nu aparține firmei active.",
    });
  }
  const [otherOwner] = await db
    .select({ id: bankStatements.id })
    .from(bankStatements)
    .where(and(eq(bankStatements.fileUrl, clean), sql`${bankStatements.tenantId} != ${tenantId}`))
    .limit(1);
  if (otherOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Fișierul aparține unei alte firme.",
    });
  }
  return clean;
}

export const RO_BIC_BANKS: Record<string, string> = {
  BTRL: "Banca Transilvania",
  INGB: "ING Bank",
  RZBR: "Raiffeisen Bank",
  RNCB: "BCR (Banca Comercială Română)",
  BRDE: "BRD - Groupe Société Générale",
  BACX: "UniCredit Bank",
  CECE: "CEC Bank",
  REVO: "Revolut Bank",
  OTPV: "OTP Bank",
  UGBI: "Garanti BBVA",
  PIRB: "First Bank",
  LIBR: "Libra Internet Bank",
  BREL: "Libra Internet Bank",
  ROIN: "Salt Bank",
  TREZ: "Trezoreria Statului",
  BUCU: "Alpha Bank",
  EGNA: "Vista Bank",
  BFER: "Exim Banca Românească",
  EXIM: "Exim Banca Românească",
  CARP: "Patria Bank",
  MIND: "ProCredit Bank",
};

export function detectBankFromIban(iban?: string | null): string | null {
  const clean = String(iban || "").replace(/\s+/g, "").toUpperCase();
  const roMatch = clean.match(/^RO\d{2}([A-Z]{4})/);
  if (roMatch && RO_BIC_BANKS[roMatch[1]]) {
    return RO_BIC_BANKS[roMatch[1]];
  }
  if (/^LT\d{2}32500/.test(clean) || /^IE\d{2}REVO/.test(clean)) return "Revolut Bank";
  if (/^BE\d{2}967/.test(clean)) return "Wise";
  return null;
}

function normalizeDecimalOrNull(val?: string | number | null): string | null {
  if (val === undefined || val === null || String(val).trim() === "") return null;
  const cleaned = String(val).trim().replace(/\s+/g, "").replace(",", ".");
  const num = parseFloat(cleaned);
  if (isNaN(num)) return null;
  return num.toFixed(2);
}

export interface BankStatementDedupCandidate {
  iban?: string | null;
  bankName?: string | null;
  currency?: string | null;
  statementNumber?: string | null;
  statementMonth?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  openingBalance?: string | number | null;
  closingBalance?: string | number | null;
  fileName?: string | null;
  fileSize?: number | null;
}

const GENERIC_STATEMENT_FILENAMES = new Set([
  "extras.pdf",
  "statement.pdf",
  "extras_cont.pdf",
  "bank_statement.pdf",
  "document.pdf",
  "export.pdf",
  "export.csv",
]);

export function findDuplicateBankStatement<T extends BankStatementDedupCandidate>(
  candidate: BankStatementDedupCandidate,
  existingList: T[]
): T | null {
  const candName = String(candidate.fileName || "").trim().toLowerCase();
  const candSize = Number(candidate.fileSize || 0);
  const candIban = String(candidate.iban || "").replace(/\s+/g, "").toUpperCase();
  const candCur = String(candidate.currency || "RON").trim().toUpperCase();
  const candMonth = String(candidate.statementMonth || "").trim();
  const candStart = String(candidate.periodStart || "").trim();
  const candEnd = String(candidate.periodEnd || "").trim();
  const candNum = String(candidate.statementNumber || "").trim().toLowerCase();
  const candOpen = normalizeDecimalOrNull(candidate.openingBalance);
  const candClose = normalizeDecimalOrNull(candidate.closingBalance);

  for (const ex of existingList) {
    const exName = String(ex.fileName || "").trim().toLowerCase();
    const exSize = Number(ex.fileSize || 0);

    // 1. Exact original filename match (with matching file size when available, or non-generic bank export filename)
    if (candName && exName && candName === exName) {
      if (candSize > 0 && exSize > 0) {
        if (candSize === exSize) return ex;
      } else if (!GENERIC_STATEMENT_FILENAMES.has(candName)) {
        return ex;
      }
    }

    // 2. Semantic accounting identity match (same IBAN + currency + period + balances/statementNumber)
    const exIban = String(ex.iban || "").replace(/\s+/g, "").toUpperCase();
    const exCur = String(ex.currency || "RON").trim().toUpperCase();
    const exMonth = String(ex.statementMonth || "").trim();
    const exStart = String(ex.periodStart || "").trim();
    const exEnd = String(ex.periodEnd || "").trim();

    if (
      candIban &&
      exIban &&
      candIban === exIban &&
      candCur === exCur &&
      candMonth &&
      candMonth === exMonth &&
      candStart &&
      candStart === exStart &&
      candEnd &&
      candEnd === exEnd
    ) {
      const exNum = String(ex.statementNumber || "").trim().toLowerCase();
      if (candNum && exNum && candNum === exNum) {
        return ex;
      }
      const exOpen = normalizeDecimalOrNull(ex.openingBalance);
      const exClose = normalizeDecimalOrNull(ex.closingBalance);
      const hasBalances =
        (candOpen !== null || candClose !== null) &&
        (exOpen !== null || exClose !== null);
      if (hasBalances && candOpen === exOpen && candClose === exClose) {
        return ex;
      }
    }
  }

  return null;
}

async function cleanupUnreferencedStatementUpload(
  db: any,
  tenantId: number,
  fileUrl: string
) {
  if (!fileUrl || !fileUrl.startsWith("/uploads/bank_statements/")) return;
  const [stillRef] = await db
    .select({ id: bankStatements.id })
    .from(bankStatements)
    .where(eq(bankStatements.fileUrl, fileUrl))
    .limit(1);
  if (stillRef) return;

  await deleteStoredFile({ tenantId, fileUrl });
  const baseName = path.basename(fileUrl);
  if (baseName.startsWith(`t${tenantId}-`) && !baseName.includes("..")) {
    for (const rootDir of [
      path.resolve(process.cwd(), "dist", "public", "uploads", "bank_statements"),
      path.resolve(process.cwd(), "client", "public", "uploads", "bank_statements"),
    ]) {
      const cand = path.resolve(rootDir, baseName);
      if (cand.startsWith(rootDir + path.sep) && fs.existsSync(cand)) {
        await fs.promises.unlink(cand).catch(() => {});
      }
    }
  }
}

export function buildBulkBankStatementPatch(input: {
  bankName?: string;
  iban?: string | null;
  currency?: string;
  statementMonth?: string;
  notes?: string | null;
}): Record<string, any> {
  const updateFields: Record<string, any> = {};
  if (input.bankName !== undefined) updateFields.bankName = input.bankName.trim();
  if (input.iban !== undefined) {
    updateFields.iban = input.iban
      ? input.iban.replace(/\s+/g, "").toUpperCase()
      : null;
  }
  if (input.currency !== undefined) {
    updateFields.currency = input.currency.trim().toUpperCase().slice(0, 10);
  }
  if (input.statementMonth !== undefined) {
    updateFields.statementMonth = input.statementMonth.trim();
  }
  if (input.notes !== undefined) {
    updateFields.notes = input.notes?.trim() || null;
  }
  return updateFields;
}

export const bankStatementsRouter = router({
  list: protectedProcedure
    .input(
      z
        .object({
          month: z.string().optional(),
          currency: z.string().optional(),
          search: z.string().optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return { items: [], savedAccounts: [] };
      const tenantId = tenantOf(ctx);
      await ensureBankStatementsTable(db);
      await ensureTenantStatementsIndexed(db, tenantId);
      const { countByStatementId, byTransactionId } =
        await getTenantBankReconciliationMaps(db, tenantId);
      const { evaluateSmartStatementSearch } = await import(
        "../shared/bankSmartSearch"
      );

      const rows = await db
        .select()
        .from(bankStatements)
        .where(eq(bankStatements.tenantId, tenantId))
        .orderBy(desc(bankStatements.statementMonth), desc(bankStatements.periodEnd), desc(bankStatements.id));

      const [txRows]: any = await db.execute(
        sql`SELECT id, statementId, txDate, direction, operationType, amount, debit, credit, runningBalance, counterparty, counterpartyCui, counterpartyIban, counterpartyBank, reference, operationRef, rawDescription FROM bankStatementTransactions WHERE tenantId = ${tenantId} ORDER BY statementId ASC, txIndex ASC`
      );
      const txsByStatementId = new Map<number, any[]>();
      for (const t of txRows || []) {
        const sid = Number(t.statementId);
        const matchedInv = byTransactionId.get(Number(t.id)) || null;
        const entry = {
          id: Number(t.id),
          txDate: String(t.txDate || ""),
          direction: String(t.direction || "debit") as "credit" | "debit",
          operationType: String(t.operationType || "plata"),
          amount: Number(t.amount || 0),
          debit: t.debit !== null && t.debit !== undefined ? Number(t.debit) : null,
          credit: t.credit !== null && t.credit !== undefined ? Number(t.credit) : null,
          runningBalance:
            t.runningBalance !== null && t.runningBalance !== undefined
              ? Number(t.runningBalance)
              : null,
          counterparty: t.counterparty || null,
          counterpartyCui: t.counterpartyCui || null,
          counterpartyIban: t.counterpartyIban || null,
          counterpartyBank: t.counterpartyBank || null,
          reference: t.reference || null,
          operationRef: t.operationRef || null,
          rawDescription: String(t.rawDescription || ""),
          matchedInvoiceNumber:
            matchedInv?.matchedInvoices && matchedInv.matchedInvoices.length > 1
              ? matchedInv.matchedInvoices.map((i) => i.invoiceNumber).join(" + ")
              : matchedInv?.invoiceNumber || null,
          matchedInvoice: matchedInv,
        };
        const arr = txsByStatementId.get(sid);
        if (arr) arr.push(entry);
        else txsByStatementId.set(sid, [entry]);
      }

      let filtered = rows;
      if (input?.month && input.month !== "all") {
        filtered = filtered.filter((r) => r.statementMonth === input.month);
      }
      if (input?.currency && input.currency !== "all") {
        filtered = filtered.filter(
          (r) => String(r.currency || "RON").toUpperCase() === input.currency!.toUpperCase()
        );
      }
      if (input?.search && input.search.trim()) {
        const q = input.search.trim();
        filtered = filtered.filter((r) =>
          evaluateSmartStatementSearch(
            {
              ...r,
              matchedInvoicesCount: countByStatementId.get(r.id) || 0,
              transactions: txsByStatementId.get(r.id) || [],
            },
            q
          ).matches
        );
      }

      // Collect tenant's configured bank accounts for quick 1-click selection
      const savedAccountsMap = new Map<string, { bankName: string; iban: string; currency: string }>();
      const [tenantRow] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);

      const registerAcc = (ibanRaw?: string | null, bankRaw?: string | null, curRaw?: string | null) => {
        const cleanIban = String(ibanRaw || "").replace(/\s+/g, "").toUpperCase();
        if (!cleanIban) return;
        const detectedBank =
          (bankRaw && String(bankRaw).trim()) || detectBankFromIban(cleanIban) || "Cont Bancar";
        let cur = (curRaw && String(curRaw).trim().toUpperCase()) || "";
        if (!cur) {
          if (/EUR/i.test(cleanIban)) cur = "EUR";
          else if (/USD/i.test(cleanIban)) cur = "USD";
          else cur = "RON";
        }
        if (!savedAccountsMap.has(cleanIban)) {
          savedAccountsMap.set(cleanIban, {
            bankName: detectedBank,
            iban: cleanIban,
            currency: cur,
          });
        }
      };

      if (tenantRow?.settings) {
        try {
          const parsed = JSON.parse(tenantRow.settings);
          registerAcc(parsed.iban, parsed.bank, "RON");
          registerAcc(parsed.ibanEur, parsed.bankEur || parsed.bank, "EUR");
          registerAcc(parsed.ibanUsd, parsed.bankUsd || parsed.bank, "USD");
          if (Array.isArray(parsed.bankAccounts)) {
            for (const acc of parsed.bankAccounts) {
              registerAcc(acc?.iban, acc?.bankName || acc?.bank, acc?.currency);
            }
          }
        } catch {}
      }
      for (const r of rows) {
        if (r.iban) {
          registerAcc(r.iban, r.bankName, r.currency);
        }
      }

      return {
        items: filtered.map((r) => ({
          ...r,
          openingBalance: r.openingBalance !== null ? parseFloat(String(r.openingBalance)) : null,
          closingBalance: r.closingBalance !== null ? parseFloat(String(r.closingBalance)) : null,
          totalDebit: r.totalDebit !== null ? parseFloat(String(r.totalDebit)) : null,
          totalCredit: r.totalCredit !== null ? parseFloat(String(r.totalCredit)) : null,
          matchedInvoicesCount: countByStatementId.get(r.id) || 0,
          transactions: txsByStatementId.get(r.id) || [],
          downloadUrl: `/api/pdf/bank-statement/${r.id}`,
        })),
        savedAccounts: Array.from(savedAccountsMap.values()),
      };
    }),

  create: protectedProcedure
    .input(
      z.object({
        bankName: z.string().min(1).max(150),
        iban: z.string().max(64).optional().nullable(),
        currency: z.string().min(1).max(10).default("RON"),
        statementNumber: z.string().max(100).optional().nullable(),
        statementMonth: z.string().regex(/^\d{4}-\d{2}$/, "Luna trebuie să fie în format YYYY-MM"),
        periodStart: z.string().max(20).optional().nullable(),
        periodEnd: z.string().max(20).optional().nullable(),
        openingBalance: z.union([z.string(), z.number()]).optional().nullable(),
        closingBalance: z.union([z.string(), z.number()]).optional().nullable(),
        totalDebit: z.union([z.string(), z.number()]).optional().nullable(),
        totalCredit: z.union([z.string(), z.number()]).optional().nullable(),
        transactionsCount: z.number().int().optional().nullable(),
        fileKey: z.string().min(1).max(512),
        fileUrl: z.string().min(1).max(512),
        fileName: z.string().min(1).max(255),
        fileType: z.string().max(20).default("pdf"),
        fileSize: z.number().int().optional().nullable(),
        notes: z.string().optional().nullable(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
      const tenantId = tenantOf(ctx);
      await assertWriteRole(ctx, tenantId);
      await ensureBankStatementsTable(db);

      const safeFileUrl = await assertSafeBankStatementFileUrl(db, input.fileUrl, tenantId);
      const cleanIban = input.iban ? input.iban.replace(/\s+/g, "").toUpperCase() : null;
      const cleanMonth = input.statementMonth.trim();
      const [mY, mM] = cleanMonth.split("-").map(Number);
      const lastDayOfMonth =
        mY && mM >= 1 && mM <= 12
          ? String(new Date(mY, mM, 0).getDate()).padStart(2, "0")
          : "30";
      const defaultStart = `${cleanMonth}-01`;
      const defaultEnd = `${cleanMonth}-${lastDayOfMonth}`;

      const resolvedCurrency = input.currency.trim().toUpperCase().slice(0, 10) || "RON";
      const resolvedStart = input.periodStart?.trim() || defaultStart;
      const resolvedEnd = input.periodEnd?.trim() || defaultEnd;
      const normOpen = normalizeDecimalOrNull(input.openingBalance);
      const normClose = normalizeDecimalOrNull(input.closingBalance);

      const existingForTenant = await db
        .select()
        .from(bankStatements)
        .where(eq(bankStatements.tenantId, tenantId));

      const duplicate = findDuplicateBankStatement(
        {
          iban: cleanIban,
          bankName: input.bankName.trim(),
          currency: resolvedCurrency,
          statementNumber: input.statementNumber?.trim() || null,
          statementMonth: cleanMonth,
          periodStart: resolvedStart,
          periodEnd: resolvedEnd,
          openingBalance: normOpen,
          closingBalance: normClose,
          fileName: input.fileName.trim(),
          fileSize: input.fileSize ?? null,
        },
        existingForTenant
      );

      if (duplicate) {
        const isExistingPsd2 =
          String(duplicate.fileType || "").toLowerCase() === "psd2";
        const incomingType =
          input.fileType.trim().toLowerCase().slice(0, 20) || "pdf";

        // If an official bank file (PDF/MT940/CSV) is uploaded for a day previously synced via PSD2,
        // upgrade the PSD2 row in-place to the official original bank document without creating duplicates!
        if (isExistingPsd2 && incomingType !== "psd2") {
          await rollbackReconciliationsForStatements(db, tenantId, [duplicate.id]);
          await db
            .update(bankStatements)
            .set({
              bankName: input.bankName.trim(),
              iban: cleanIban,
              currency: resolvedCurrency,
              statementNumber: input.statementNumber?.trim() || null,
              statementMonth: cleanMonth,
              periodStart: resolvedStart,
              periodEnd: resolvedEnd,
              openingBalance: (normOpen ?? duplicate.openingBalance) as any,
              closingBalance: (normClose ?? duplicate.closingBalance) as any,
              totalDebit: (normalizeDecimalOrNull(input.totalDebit) ??
                duplicate.totalDebit) as any,
              totalCredit: (normalizeDecimalOrNull(input.totalCredit) ??
                duplicate.totalCredit) as any,
              transactionsCount:
                input.transactionsCount ?? duplicate.transactionsCount ?? null,
              fileKey: input.fileKey.trim(),
              fileUrl: safeFileUrl,
              fileName: input.fileName.trim(),
              fileType: incomingType,
              fileSize: input.fileSize ?? null,
              notes: input.notes?.trim() || null,
            })
            .where(
              and(
                eq(bankStatements.id, duplicate.id),
                eq(bankStatements.tenantId, tenantId)
              )
            );

          const [upgradedRow] = await db
            .select()
            .from(bankStatements)
            .where(
              and(
                eq(bankStatements.id, duplicate.id),
                eq(bankStatements.tenantId, tenantId)
              )
            )
            .limit(1);
          if (upgradedRow) {
            await syncStatementTransactions(db, upgradedRow).catch(() => {});
          }
          const rec = await reconcileTenantBankTransactions(db, tenantId, {
            focusStatementId: duplicate.id,
          }).catch(() => ({
            totalMatched: 0,
            newlyMarkedCount: 0,
            newlyMarkedForStatement: [],
          }));

          return {
            id: duplicate.id,
            success: true,
            skippedDuplicate: false,
            upgradedFromPsd2: true,
            autoReconciledCount: rec.newlyMarkedCount,
            matchedForStatement: rec.newlyMarkedForStatement,
          };
        }

        if (duplicate.fileUrl !== safeFileUrl) {
          await cleanupUnreferencedStatementUpload(db, tenantId, safeFileUrl);
        }
        return { id: duplicate.id, success: true, skippedDuplicate: true };
      }

      const [res] = await db.insert(bankStatements).values({
        tenantId,
        bankName: input.bankName.trim(),
        iban: cleanIban,
        currency: resolvedCurrency,
        statementNumber: input.statementNumber?.trim() || null,
        statementMonth: cleanMonth,
        periodStart: resolvedStart,
        periodEnd: resolvedEnd,
        openingBalance: normOpen as any,
        closingBalance: normClose as any,
        totalDebit: normalizeDecimalOrNull(input.totalDebit) as any,
        totalCredit: normalizeDecimalOrNull(input.totalCredit) as any,
        transactionsCount: input.transactionsCount ?? null,
        fileKey: input.fileKey.trim(),
        fileUrl: safeFileUrl,
        fileName: input.fileName.trim(),
        fileType: input.fileType.trim().toLowerCase().slice(0, 20) || "pdf",
        fileSize: input.fileSize ?? null,
        notes: input.notes?.trim() || null,
      });

      const newId = Number((res as any).insertId);
      const [createdRow] = await db
        .select()
        .from(bankStatements)
        .where(and(eq(bankStatements.id, newId), eq(bankStatements.tenantId, tenantId)))
        .limit(1);
      if (createdRow) {
        await syncStatementTransactions(db, createdRow).catch(() => {});
      }
      const rec = await reconcileTenantBankTransactions(db, tenantId, {
        focusStatementId: newId,
      }).catch(() => ({
        totalMatched: 0,
        newlyMarkedCount: 0,
        newlyMarkedForStatement: [],
      }));

      return {
        id: newId,
        success: true,
        skippedDuplicate: false,
        autoReconciledCount: rec.newlyMarkedCount,
        matchedForStatement: rec.newlyMarkedForStatement,
      };
    }),

  getDetails: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date indisponibilă",
        });
      }
      const tenantId = tenantOf(ctx);
      await ensureBankStatementsTable(db);
      await ensureBankStatementTransactionsTable(db);

      const [stmt] = await db
        .select()
        .from(bankStatements)
        .where(and(eq(bankStatements.id, input.id), eq(bankStatements.tenantId, tenantId)))
        .limit(1);

      if (!stmt) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Extrasul de cont nu a fost găsit.",
        });
      }

      let headerMeta: {
        companyName: string | null;
        branch: string | null;
        accountType: string | null;
        statementDate: string | null;
      } = {
        companyName: null,
        branch: null,
        accountType: null,
        statementDate: null,
      };

      const fTypeLower = String(stmt.fileType || "").toLowerCase();
      const stored =
        stmt.fileUrl && fTypeLower !== "psd2" && fTypeLower !== "zip"
          ? await readStoredFileBuffer({ tenantId, fileUrl: stmt.fileUrl })
          : null;
      if (stored?.buffer && fTypeLower !== "zip" && fTypeLower !== "psd2") {
        const parsed = parseBankStatementContent(stored.buffer, stmt.fileName, {
          currency: stmt.currency,
          statementMonth: stmt.statementMonth,
          openingBalance: stmt.openingBalance,
          closingBalance: stmt.closingBalance,
        });
        headerMeta = {
          companyName: parsed.header.companyName,
          branch: parsed.header.branch,
          accountType: parsed.header.accountType,
          statementDate: parsed.header.statementDate,
        };
      }

      const [existingTxRows]: any = await db.execute(
        sql`SELECT * FROM bankStatementTransactions WHERE tenantId = ${tenantId} AND statementId = ${stmt.id} ORDER BY txIndex ASC, id ASC`
      );

      let txRows: any[] = existingTxRows || [];
      if (txRows.length === 0 && fTypeLower !== "zip" && fTypeLower !== "psd2") {
        await syncStatementTransactions(db, stmt, stored?.buffer || null);
        const [reloaded]: any = await db.execute(
          sql`SELECT * FROM bankStatementTransactions WHERE tenantId = ${tenantId} AND statementId = ${stmt.id} ORDER BY txIndex ASC, id ASC`
        );
        txRows = reloaded || [];
      }

      const [freshStmt] = await db
        .select()
        .from(bankStatements)
        .where(and(eq(bankStatements.id, input.id), eq(bankStatements.tenantId, tenantId)))
        .limit(1);

      const finalStmt = freshStmt || stmt;
      const { byTransactionId } = await getTenantBankReconciliationMaps(db, tenantId);

      return {
        statement: {
          ...finalStmt,
          openingBalance:
            finalStmt.openingBalance !== null ? Number(finalStmt.openingBalance) : null,
          closingBalance:
            finalStmt.closingBalance !== null ? Number(finalStmt.closingBalance) : null,
          totalDebit:
            finalStmt.totalDebit !== null ? Number(finalStmt.totalDebit) : null,
          totalCredit:
            finalStmt.totalCredit !== null ? Number(finalStmt.totalCredit) : null,
        },
        header: headerMeta,
        transactions: txRows.map((t: any) => ({
          id: Number(t.id),
          txIndex: Number(t.txIndex || 1),
          txDate: String(t.txDate || ""),
          rawDate: String(t.rawDate || t.txDate || ""),
          direction: String(t.direction || "debit") as "credit" | "debit",
          operationType: String(t.operationType || "plata"),
          amount: Number(t.amount || 0),
          debit: t.debit !== null && t.debit !== undefined ? Number(t.debit) : null,
          credit: t.credit !== null && t.credit !== undefined ? Number(t.credit) : null,
          runningBalance:
            t.runningBalance !== null && t.runningBalance !== undefined
              ? Number(t.runningBalance)
              : null,
          counterparty: t.counterparty || null,
          counterpartyCui: t.counterpartyCui || null,
          counterpartyIban: t.counterpartyIban || null,
          counterpartyBank: t.counterpartyBank || null,
          reference: t.reference || null,
          operationRef: t.operationRef || null,
          rawDescription: String(t.rawDescription || ""),
          matchedInvoice: byTransactionId.get(Number(t.id)) || null,
        })),
      };
    }),

  listTransactions: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return { items: [], statements: [] };
    const tenantId = tenantOf(ctx);
    await ensureBankStatementsTable(db);
    await ensureTenantStatementsIndexed(db, tenantId);
    const { byTransactionId } = await getTenantBankReconciliationMaps(db, tenantId);

    const stmts = await db
      .select()
      .from(bankStatements)
      .where(eq(bankStatements.tenantId, tenantId));

    const stmtMap = new Map<number, any>();
    for (const s of stmts) {
      stmtMap.set(s.id, {
        id: s.id,
        bankName: s.bankName,
        iban: s.iban,
        currency: s.currency,
        statementMonth: s.statementMonth,
        periodStart: s.periodStart,
        periodEnd: s.periodEnd,
        openingBalance: s.openingBalance !== null ? Number(s.openingBalance) : null,
        closingBalance: s.closingBalance !== null ? Number(s.closingBalance) : null,
        totalDebit: s.totalDebit !== null ? Number(s.totalDebit) : null,
        totalCredit: s.totalCredit !== null ? Number(s.totalCredit) : null,
        fileName: s.fileName,
        fileType: s.fileType,
        fileUrl: s.fileUrl,
      });
    }

    const [txRows]: any = await db.execute(
      sql`SELECT * FROM bankStatementTransactions WHERE tenantId = ${tenantId} ORDER BY statementMonth DESC, txDate ASC, statementId ASC, txIndex ASC`
    );

    const items = (txRows || []).map((t: any) => {
      const parent = stmtMap.get(Number(t.statementId));
      const matchedInv = byTransactionId.get(Number(t.id)) || null;
      return {
        id: Number(t.id),
        statementId: Number(t.statementId),
        statementMonth: String(parent?.statementMonth || t.statementMonth || ""),
        txIndex: Number(t.txIndex || 1),
        txDate: String(t.txDate || ""),
        rawDate: String(t.rawDate || t.txDate || ""),
        currency: String(parent?.currency || t.currency || "RON").toUpperCase(),
        bankName: String(parent?.bankName || t.bankName || "Cont Bancar"),
        accountIban: parent?.iban || t.accountIban || null,
        direction: String(t.direction || "debit") as "credit" | "debit",
        operationType: String(t.operationType || "plata"),
        amount: Number(t.amount || 0),
        debit: t.debit !== null && t.debit !== undefined ? Number(t.debit) : null,
        credit: t.credit !== null && t.credit !== undefined ? Number(t.credit) : null,
        runningBalance:
          t.runningBalance !== null && t.runningBalance !== undefined
            ? Number(t.runningBalance)
            : null,
        counterparty: t.counterparty || null,
        counterpartyCui: t.counterpartyCui || null,
        counterpartyIban: t.counterpartyIban || null,
        counterpartyBank: t.counterpartyBank || null,
        reference: t.reference || null,
        operationRef: t.operationRef || null,
        rawDescription: String(t.rawDescription || ""),
        statementFileName: parent?.fileName || "",
        statementFileType: parent?.fileType || "pdf",
        matchedInvoiceNumber:
          matchedInv?.matchedInvoices && matchedInv.matchedInvoices.length > 1
            ? matchedInv.matchedInvoices.map((i) => i.invoiceNumber).join(" + ")
            : matchedInv?.invoiceNumber || null,
        matchedInvoice: matchedInv,
      };
    });

    return {
      items,
      statements: Array.from(stmtMap.values()),
    };
  }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.number().int(),
        bankName: z.string().min(1).max(150).optional(),
        iban: z.string().max(64).optional().nullable(),
        currency: z.string().min(1).max(10).optional(),
        statementNumber: z.string().max(100).optional().nullable(),
        statementMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
        periodStart: z.string().max(20).optional().nullable(),
        periodEnd: z.string().max(20).optional().nullable(),
        openingBalance: z.union([z.string(), z.number()]).optional().nullable(),
        closingBalance: z.union([z.string(), z.number()]).optional().nullable(),
        notes: z.string().optional().nullable(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
      const tenantId = tenantOf(ctx);
      await assertWriteRole(ctx, tenantId);
      await ensureBankStatementsTable(db);

      const updateFields: Record<string, any> = {};
      if (input.bankName !== undefined) updateFields.bankName = input.bankName.trim();
      if (input.iban !== undefined)
        updateFields.iban = input.iban ? input.iban.replace(/\s+/g, "").toUpperCase() : null;
      if (input.currency !== undefined)
        updateFields.currency = input.currency.trim().toUpperCase().slice(0, 10);
      if (input.statementNumber !== undefined)
        updateFields.statementNumber = input.statementNumber?.trim() || null;
      if (input.statementMonth !== undefined) updateFields.statementMonth = input.statementMonth.trim();
      if (input.periodStart !== undefined) updateFields.periodStart = input.periodStart?.trim() || null;
      if (input.periodEnd !== undefined) updateFields.periodEnd = input.periodEnd?.trim() || null;
      if (input.openingBalance !== undefined)
        updateFields.openingBalance = normalizeDecimalOrNull(input.openingBalance);
      if (input.closingBalance !== undefined)
        updateFields.closingBalance = normalizeDecimalOrNull(input.closingBalance);
      if (input.notes !== undefined) updateFields.notes = input.notes?.trim() || null;

      await db
        .update(bankStatements)
        .set(updateFields)
        .where(and(eq(bankStatements.id, input.id), eq(bankStatements.tenantId, tenantId)));

      if (
        updateFields.bankName !== undefined ||
        updateFields.iban !== undefined ||
        updateFields.currency !== undefined ||
        updateFields.statementMonth !== undefined
      ) {
        const [updatedStmt] = await db
          .select()
          .from(bankStatements)
          .where(and(eq(bankStatements.id, input.id), eq(bankStatements.tenantId, tenantId)))
          .limit(1);
        if (updatedStmt) {
          await ensureBankStatementTransactionsTable(db);
          await db.execute(sql`
            UPDATE bankStatementTransactions
            SET bankName = ${updatedStmt.bankName},
                accountIban = ${updatedStmt.iban},
                currency = ${updatedStmt.currency},
                statementMonth = ${updatedStmt.statementMonth}
            WHERE tenantId = ${tenantId} AND statementId = ${updatedStmt.id}
          `);
          await reconcileTenantBankTransactions(db, tenantId).catch(() => {});
        }
      }

      return { success: true };
    }),

  bulkUpdate: protectedProcedure
    .input(
      z.object({
        ids: z.array(z.number().int().positive()).min(1).max(500),
        bankName: z.string().min(1).max(150).optional(),
        iban: z.string().max(64).optional().nullable(),
        currency: z.string().min(1).max(10).optional(),
        statementMonth: z.string().regex(/^\d{4}-\d{2}$/).optional(),
        notes: z.string().max(1000).optional().nullable(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date indisponibilă",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertWriteRole(ctx, tenantId);
      await ensureBankStatementsTable(db);

      const uniqueIds = Array.from(new Set(input.ids));
      const updateFields = buildBulkBankStatementPatch(input);

      if (Object.keys(updateFields).length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Completează cel puțin un câmp pentru modificarea în masă.",
        });
      }

      await db
        .update(bankStatements)
        .set(updateFields)
        .where(
          and(
            eq(bankStatements.tenantId, tenantId),
            inArray(bankStatements.id, uniqueIds)
          )
        );

      if (
        updateFields.bankName !== undefined ||
        updateFields.iban !== undefined ||
        updateFields.currency !== undefined ||
        updateFields.statementMonth !== undefined
      ) {
        const updatedRows = await db
          .select()
          .from(bankStatements)
          .where(
            and(
              eq(bankStatements.tenantId, tenantId),
              inArray(bankStatements.id, uniqueIds)
            )
          );
        await ensureBankStatementTransactionsTable(db);
        for (const u of updatedRows) {
          await db.execute(sql`
            UPDATE bankStatementTransactions
            SET bankName = ${u.bankName},
                accountIban = ${u.iban},
                currency = ${u.currency},
                statementMonth = ${u.statementMonth}
            WHERE tenantId = ${tenantId} AND statementId = ${u.id}
          `);
        }
        await reconcileTenantBankTransactions(db, tenantId).catch(() => {});
      }

      return { success: true, updatedCount: uniqueIds.length };
    }),

  bulkDelete: protectedProcedure
    .input(
      z.object({
        ids: z.array(z.number().int().positive()).min(1).max(500),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date indisponibilă",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertWriteRole(ctx, tenantId);
      await ensureBankStatementsTable(db);

      const uniqueIds = Array.from(new Set(input.ids));
      const existingRows = await db
        .select()
        .from(bankStatements)
        .where(
          and(
            eq(bankStatements.tenantId, tenantId),
            inArray(bankStatements.id, uniqueIds)
          )
        );

      if (existingRows.length === 0) {
        return { success: true, deletedCount: 0 };
      }

      const matchingIds = existingRows.map((r: any) => r.id);
      const fileUrls = Array.from(
        new Set(
          existingRows
            .map((r: any) => String(r.fileUrl || ""))
            .filter(Boolean)
        )
      );

      await rollbackReconciliationsForStatements(db, tenantId, matchingIds);
      await db
        .delete(bankStatements)
        .where(
          and(
            eq(bankStatements.tenantId, tenantId),
            inArray(bankStatements.id, matchingIds)
          )
        );
      await deleteTransactionsForStatements(db, tenantId, matchingIds);
      await reconcileTenantBankTransactions(db, tenantId).catch(() => {});

      for (const url of fileUrls) {
        await cleanupUnreferencedStatementUpload(db, tenantId, url);
      }

      return { success: true, deletedCount: matchingIds.length };
    }),

  delete: protectedProcedure
    .input(z.object({ id: z.number().int() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
      const tenantId = tenantOf(ctx);
      await assertWriteRole(ctx, tenantId);
      await ensureBankStatementsTable(db);

      const [existing] = await db
        .select()
        .from(bankStatements)
        .where(and(eq(bankStatements.id, input.id), eq(bankStatements.tenantId, tenantId)))
        .limit(1);

      if (!existing) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Extrasul de cont nu a fost găsit." });
      }

      await rollbackReconciliationsForStatements(db, tenantId, [existing.id]);
      await db
        .delete(bankStatements)
        .where(and(eq(bankStatements.id, input.id), eq(bankStatements.tenantId, tenantId)));
      await deleteTransactionsForStatements(db, tenantId, [existing.id]);
      await reconcileTenantBankTransactions(db, tenantId).catch(() => {});

      // Clean up physical file if no other record points to it
      const [stillReferenced] = await db
        .select({ id: bankStatements.id })
        .from(bankStatements)
        .where(eq(bankStatements.fileUrl, existing.fileUrl))
        .limit(1);

      if (!stillReferenced && existing.fileUrl.startsWith("/uploads/bank_statements/")) {
        await deleteStoredFile({ tenantId, fileUrl: existing.fileUrl });
        const baseName = path.basename(existing.fileUrl);
        if (baseName.startsWith(`t${tenantId}-`) && !baseName.includes("..")) {
          for (const rootDir of [
            path.resolve(process.cwd(), "dist", "public", "uploads", "bank_statements"),
            path.resolve(process.cwd(), "client", "public", "uploads", "bank_statements"),
          ]) {
            const candidate = path.resolve(rootDir, baseName);
            if (candidate.startsWith(rootDir + path.sep) && fs.existsSync(candidate)) {
              await fs.promises.unlink(candidate).catch(() => {});
            }
          }
        }
      }

      return { success: true };
    }),

  unpackZip: protectedProcedure
    .input(z.object({ id: z.number().int() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date indisponibilă",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertWriteRole(ctx, tenantId);
      await ensureBankStatementsTable(db);

      const [existing] = await db
        .select()
        .from(bankStatements)
        .where(
          and(
            eq(bankStatements.id, input.id),
            eq(bankStatements.tenantId, tenantId)
          )
        )
        .limit(1);

      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Extrasul arhivat nu a fost găsit.",
        });
      }

      const isZip =
        String(existing.fileType || "").toLowerCase() === "zip" ||
        String(existing.fileUrl || "").toLowerCase().endsWith(".zip");
      if (!isZip) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Acest extras nu este o arhivă ZIP.",
        });
      }

      const uploadDirs = [
        path.resolve(process.cwd(), "dist", "public", "uploads", "bank_statements"),
        path.resolve(process.cwd(), "client", "public", "uploads", "bank_statements"),
      ];
      for (const d of uploadDirs) {
        await fs.promises.mkdir(d, { recursive: true }).catch(() => {});
      }

      const baseName = path.basename(existing.fileUrl);
      if (!baseName.startsWith(`t${tenantId}-`) || baseName.includes("..")) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Cale de fișier nepermisă.",
        });
      }

      let foundZipPath = "";
      for (const rootDir of uploadDirs) {
        const cand = path.resolve(rootDir, baseName);
        if (cand.startsWith(rootDir + path.sep) && fs.existsSync(cand)) {
          const st = await fs.promises.stat(cand).catch(() => null);
          if (st?.isFile()) {
            foundZipPath = cand;
            break;
          }
        }
      }

      let zipBuf: Buffer | null = null;
      if (foundZipPath) {
        zipBuf = await fs.promises.readFile(foundZipPath);
      } else {
        const storedZip = await readStoredFileBuffer({
          tenantId,
          fileUrl: existing.fileUrl,
          cacheDirs: uploadDirs,
        });
        if (storedZip) {
          zipBuf = storedZip.buffer;
        }
      }

      if (!zipBuf) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Fișierul ZIP original nu a fost găsit pe disc.",
        });
      }

      const { unpackBankStatementZipBuffer } = await import("./uploadRoute");
      const unpackedItems = await unpackBankStatementZipBuffer(
        zipBuf,
        tenantId,
        uploadDirs
      );

      if (unpackedItems.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Arhiva ZIP nu conține extrase PDF/CSV/MT940/XML valide.",
        });
      }

      const existingForTenant = (
        await db
          .select()
          .from(bankStatements)
          .where(eq(bankStatements.tenantId, tenantId))
      ).filter((r: any) => r.id !== existing.id);

      const createdIds: number[] = [];
      let skippedDuplicates = 0;
      for (const item of unpackedItems) {
        const extMeta = item.extracted;
        const resolvedMonth =
          extMeta.statementMonth || existing.statementMonth || "2026-01";
        const [mY, mM] = resolvedMonth.split("-").map(Number);
        const lastDay =
          mY && mM >= 1 && mM <= 12
            ? String(new Date(mY, mM, 0).getDate()).padStart(2, "0")
            : "30";
        const resolvedIban =
          (extMeta.iban || existing.iban || "").replace(/\s+/g, "").toUpperCase() ||
          null;
        const resolvedBank =
          extMeta.bankName ||
          existing.bankName ||
          (resolvedIban ? detectBankFromIban(resolvedIban) : null) ||
          "Cont Bancar";
        const resolvedCurrency = (extMeta.currency || existing.currency || "RON")
          .toUpperCase()
          .slice(0, 10);
        const resolvedStart = extMeta.periodStart || `${resolvedMonth}-01`;
        const resolvedEnd = extMeta.periodEnd || `${resolvedMonth}-${lastDay}`;
        const normOpen = normalizeDecimalOrNull(extMeta.openingBalance);
        const normClose = normalizeDecimalOrNull(extMeta.closingBalance);

        const candObj = {
          iban: resolvedIban,
          bankName: resolvedBank,
          currency: resolvedCurrency,
          statementNumber: extMeta.statementNumber || existing.statementNumber || null,
          statementMonth: resolvedMonth,
          periodStart: resolvedStart,
          periodEnd: resolvedEnd,
          openingBalance: normOpen,
          closingBalance: normClose,
          fileName: item.fileName,
          fileSize: item.fileSize,
        };

        const dup = findDuplicateBankStatement(candObj, existingForTenant);
        if (dup) {
          if (String(dup.fileType || "").toLowerCase() === "psd2") {
            await rollbackReconciliationsForStatements(db, tenantId, [dup.id]);
            await db
              .update(bankStatements)
              .set({
                bankName: resolvedBank,
                iban: resolvedIban,
                currency: resolvedCurrency,
                statementNumber: candObj.statementNumber,
                statementMonth: resolvedMonth,
                periodStart: resolvedStart,
                periodEnd: resolvedEnd,
                openingBalance: (normOpen ?? dup.openingBalance) as any,
                closingBalance: (normClose ?? dup.closingBalance) as any,
                totalDebit: (normalizeDecimalOrNull(extMeta.totalDebit) ??
                  dup.totalDebit) as any,
                totalCredit: (normalizeDecimalOrNull(extMeta.totalCredit) ??
                  dup.totalCredit) as any,
                transactionsCount:
                  extMeta.transactionsCount ?? dup.transactionsCount ?? null,
                fileKey: item.fileKey,
                fileUrl: item.fileUrl,
                fileName: item.fileName,
                fileType: item.fileType,
                fileSize: item.fileSize,
                notes: existing.notes || null,
              })
              .where(
                and(
                  eq(bankStatements.id, dup.id),
                  eq(bankStatements.tenantId, tenantId)
                )
              );
            const [upgradedRow] = await db
              .select()
              .from(bankStatements)
              .where(
                and(
                  eq(bankStatements.id, dup.id),
                  eq(bankStatements.tenantId, tenantId)
                )
              )
              .limit(1);
            if (upgradedRow) {
              await syncStatementTransactions(db, upgradedRow).catch(() => {});
              const idxInPool = existingForTenant.findIndex((x) => x.id === dup.id);
              if (idxInPool >= 0) existingForTenant[idxInPool] = upgradedRow;
            }
            createdIds.push(dup.id);
            continue;
          }
          skippedDuplicates++;
          await cleanupUnreferencedStatementUpload(db, tenantId, item.fileUrl);
          continue;
        }

        const [ins] = await db.insert(bankStatements).values({
          tenantId,
          bankName: resolvedBank,
          iban: resolvedIban,
          currency: resolvedCurrency,
          statementNumber: candObj.statementNumber,
          statementMonth: resolvedMonth,
          periodStart: resolvedStart,
          periodEnd: resolvedEnd,
          openingBalance: normOpen as any,
          closingBalance: normClose as any,
          totalDebit: normalizeDecimalOrNull(extMeta.totalDebit) as any,
          totalCredit: normalizeDecimalOrNull(extMeta.totalCredit) as any,
          transactionsCount: extMeta.transactionsCount ?? null,
          fileKey: item.fileKey,
          fileUrl: item.fileUrl,
          fileName: item.fileName,
          fileType: item.fileType,
          fileSize: item.fileSize,
          notes: existing.notes || null,
        });
        const newId = Number((ins as any).insertId);
        createdIds.push(newId);
        existingForTenant.push({ id: newId, ...candObj, fileUrl: item.fileUrl } as any);
      }

      await db
        .delete(bankStatements)
        .where(
          and(
            eq(bankStatements.id, existing.id),
            eq(bankStatements.tenantId, tenantId)
          )
        );

      const [stillRef] = await db
        .select({ id: bankStatements.id })
        .from(bankStatements)
        .where(eq(bankStatements.fileUrl, existing.fileUrl))
        .limit(1);

      if (!stillRef) {
        await deleteStoredFile({ tenantId, fileUrl: existing.fileUrl });
        for (const rootDir of uploadDirs) {
          const cand = path.resolve(rootDir, baseName);
          if (cand.startsWith(rootDir + path.sep) && fs.existsSync(cand)) {
            await fs.promises.unlink(cand).catch(() => {});
          }
        }
      }

      await ensureTenantStatementsIndexed(db, tenantId).catch(() => {});
      const rec = await reconcileTenantBankTransactions(db, tenantId).catch(() => ({
        totalMatched: 0,
        newlyMarkedCount: 0,
        newlyMarkedForStatement: [],
      }));

      return {
        success: true,
        count: createdIds.length,
        skippedDuplicates,
        createdIds,
        autoReconciledCount: rec.newlyMarkedCount,
      };
    }),

  reconcileInvoices: protectedProcedure.mutation(async ({ ctx }) => {
    const db = await getDb();
    if (!db) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Baza de date indisponibilă",
      });
    }
    const tenantId = tenantOf(ctx);
    await assertWriteRole(ctx, tenantId);
    await ensureBankStatementsTable(db);
    await ensureTenantStatementsIndexed(db, tenantId);
    const res = await reconcileTenantBankTransactions(db, tenantId);
    return {
      success: true,
      totalMatched: res.totalMatched,
      newlyMarkedCount: res.newlyMarkedCount,
    };
  }),

  smartReconciliationProposals: protectedProcedure
    .input(
      z
        .object({
          statementId: z.number().int().positive().optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        return {
          proposals: [],
          summary: { total: 0, multiInvoiceCount: 0, fxDiffCount: 0 },
        };
      }
      const tenantId = tenantOf(ctx);
      await ensureBankStatementsTable(db);
      await ensureTenantStatementsIndexed(db, tenantId);
      const proposals = await detectTenantSmartReconciliationProposals(
        db,
        tenantId,
        input?.statementId ? { statementId: input.statementId } : undefined
      );
      const multiInvoiceCount = proposals.filter(
        (p) => p.kind === "multi_invoice" || p.kind === "multi_invoice_fx"
      ).length;
      const fxDiffCount = proposals.filter(
        (p) => p.kind === "fx_diff" || p.kind === "multi_invoice_fx"
      ).length;

      return {
        proposals,
        summary: {
          total: proposals.length,
          multiInvoiceCount,
          fxDiffCount,
        },
      };
    }),

  applySmartReconciliation: protectedProcedure
    .input(
      z.object({
        transactionId: z.number().int().positive(),
        invoices: z
          .array(
            z.object({
              invoiceTable: z.enum(["emitted", "archive", "reinvoice"]),
              invoiceId: z.number().int().positive(),
            })
          )
          .min(1)
          .max(8),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date indisponibilă",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertWriteRole(ctx, tenantId);
      await ensureBankStatementsTable(db);

      try {
        const res = await applyTenantSmartReconciliationProposal(
          db,
          tenantId,
          input
        );
        return {
          success: true,
          ...res,
        };
      } catch (err: any) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            err?.message || "Eroare la aplicarea reconcilierii inteligente.",
        });
      }
    }),

  applyAllSmartReconciliations: protectedProcedure
    .input(
      z.object({
        proposals: z
          .array(
            z.object({
              transactionId: z.number().int().positive(),
              invoices: z
                .array(
                  z.object({
                    invoiceTable: z.enum(["emitted", "archive", "reinvoice"]),
                    invoiceId: z.number().int().positive(),
                  })
                )
                .min(1)
                .max(8),
            })
          )
          .min(1)
          .max(50),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date indisponibilă",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertWriteRole(ctx, tenantId);
      await ensureBankStatementsTable(db);

      let appliedProposals = 0;
      let reconciledInvoicesCount = 0;
      let newlyMarkedCount = 0;

      try {
        for (const prop of input.proposals) {
          const res = await applyTenantSmartReconciliationProposal(
            db,
            tenantId,
            prop
          );
          appliedProposals++;
          reconciledInvoicesCount += res.reconciledCount;
          newlyMarkedCount += res.newlyMarkedCount;
        }
      } catch (err: any) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            err?.message ||
            "Eroare la aplicarea în lot a reconcilierilor inteligente.",
        });
      }

      return {
        success: true,
        appliedProposals,
        reconciledInvoicesCount,
        newlyMarkedCount,
      };
    }),

  accountBalances: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) {
      return {
        accounts: [] as Array<{
          key: string;
          bankName: string;
          iban: string | null;
          currency: string;
          balance: number;
          source: "psd2" | "statement";
          updatedAt: string | null;
          accountName: string | null;
        }>,
        hasActivePsd2Connection: false,
      };
    }

    const tenantId = tenantOf(ctx);
    await ensureBankStatementsTable(db);

    const accountsMap = new Map<
      string,
      {
        key: string;
        bankName: string;
        iban: string | null;
        currency: string;
        balance: number;
        source: "psd2" | "statement";
        updatedAt: string | null;
        accountName: string | null;
      }
    >();

    let hasActivePsd2Connection = false;

    try {
      const [activeConns]: any = await db.execute(
        sql`SELECT COUNT(*) AS cnt FROM openBankingConnections WHERE tenantId = ${tenantId} AND status = 'active'`
      );
      hasActivePsd2Connection = Number(activeConns?.[0]?.cnt || 0) > 0;

      const [obRows]: any = await db.execute(sql`
        SELECT
          a.id,
          a.iban,
          a.currency,
          a.accountName,
          a.aspspName,
          a.latestBalance,
          a.lastSyncedAt,
          UNIX_TIMESTAMP(a.lastSyncedAt) AS lastSyncedEpoch,
          c.aspspName AS connBankName
        FROM openBankingAccounts a
        INNER JOIN openBankingConnections c
          ON c.id = a.connectionId AND c.tenantId = a.tenantId
        WHERE a.tenantId = ${tenantId}
          AND c.status = 'active'
        ORDER BY a.id ASC
      `);

      for (const a of obRows || []) {
        if (a.latestBalance === null || a.latestBalance === undefined) continue;
        const parsedBal = Number(a.latestBalance);
        if (!Number.isFinite(parsedBal)) continue;

        const cleanIban = String(a.iban || "")
          .replace(/\s+/g, "")
          .toUpperCase();
        const currency = String(a.currency || "RON")
          .trim()
          .toUpperCase();
        const bankName =
          (cleanIban ? detectBankFromIban(cleanIban) : null) ||
          String(a.aspspName || a.connBankName || "Bancă").trim();
        const key = cleanIban
          ? `${cleanIban}|${currency}`
          : `${bankName.toUpperCase()}|${currency}|ob-${a.id}`;

        const epochSec = Number(a.lastSyncedEpoch);
        const syncedIso =
          Number.isFinite(epochSec) && epochSec > 0
            ? new Date(epochSec * 1000).toISOString()
            : a.lastSyncedAt
              ? String(a.lastSyncedAt)
              : null;

        accountsMap.set(key, {
          key,
          bankName,
          iban: cleanIban || null,
          currency,
          balance: Number(parsedBal.toFixed(2)),
          source: "psd2",
          updatedAt: syncedIso,
          accountName: a.accountName ? String(a.accountName).trim() : null,
        });
      }
    } catch {
      // openBanking tables not initialized yet on fresh environment
    }

    const stmtRows = await db
      .select({
        id: bankStatements.id,
        bankName: bankStatements.bankName,
        iban: bankStatements.iban,
        currency: bankStatements.currency,
        closingBalance: bankStatements.closingBalance,
        periodEnd: bankStatements.periodEnd,
        statementMonth: bankStatements.statementMonth,
        fileType: bankStatements.fileType,
      })
      .from(bankStatements)
      .where(
        and(
          eq(bankStatements.tenantId, tenantId),
          sql`${bankStatements.closingBalance} IS NOT NULL`
        )
      )
      .orderBy(
        desc(
          sql`COALESCE(${bankStatements.periodEnd}, CONCAT(${bankStatements.statementMonth}, '-01'))`
        ),
        desc(bankStatements.id)
      );

    for (const s of stmtRows) {
      if (s.closingBalance === null || s.closingBalance === undefined) continue;
      const parsedBal = Number(s.closingBalance);
      if (!Number.isFinite(parsedBal)) continue;

      const cleanIban = String(s.iban || "")
        .replace(/\s+/g, "")
        .toUpperCase();
      const currency = String(s.currency || "RON")
        .trim()
        .toUpperCase();
      const bankName =
        (cleanIban ? detectBankFromIban(cleanIban) : null) ||
        String(s.bankName || "Bancă").trim();
      const key = cleanIban
        ? `${cleanIban}|${currency}`
        : `${bankName.toUpperCase()}|${currency}`;

      if (accountsMap.has(key)) continue;

      accountsMap.set(key, {
        key,
        bankName,
        iban: cleanIban || null,
        currency,
        balance: Number(parsedBal.toFixed(2)),
        source: String(s.fileType || "").toLowerCase() === "psd2" ? "psd2" : "statement",
        updatedAt: s.periodEnd || s.statementMonth || null,
        accountName: null,
      });
    }

    const curRank = (c: string) => {
      if (c === "RON") return 0;
      if (c === "EUR") return 1;
      if (c === "USD") return 2;
      if (c === "GBP") return 3;
      if (c === "CHF") return 4;
      return 10;
    };

    const accounts = Array.from(accountsMap.values()).sort((a, b) => {
      const rDiff = curRank(a.currency) - curRank(b.currency);
      if (rDiff !== 0) return rDiff;
      if (a.currency !== b.currency) return a.currency.localeCompare(b.currency);
      const bDiff = a.bankName.localeCompare(b.bankName);
      if (bDiff !== 0) return bDiff;
      return String(a.iban || "").localeCompare(String(b.iban || ""));
    });

    return {
      accounts,
      hasActivePsd2Connection,
    };
  }),
});
