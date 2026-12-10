import path from "path";
import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { invoiceArchive } from "../drizzle/schema";
import { protectedProcedure as baseProtectedProcedure, router } from "./_core/trpc";
import { assertBankingAndPnlAccess } from "./webauthnPasskeysAndTeamService";

const protectedProcedure = baseProtectedProcedure.use(async ({ ctx, next }) => {
  await assertBankingAndPnlAccess(ctx);
  return next({ ctx });
});
import {
  normalizeIsoDate,
  todayIsoBucharest,
  unwrapSqlInsertId,
  unwrapSqlRows,
} from "./billingAutomationService";
import { getDb, getUserRole } from "./db";
import { ensureFiscalAndTransportTables } from "./fiscalReceiptsAndETransportService";
import {
  analyzeTenantMissingBankDocuments,
  ensureMissingBankDocsTables,
} from "./missingReceiptsDetectorService";
import { tenantOf } from "./tenant";
import { computeTenantVatAndCashFlowRadar } from "./vatAndCashFlowRadarService";

async function assertFinanceWriteAccess(
  ctx: any,
  tenantId: number
): Promise<void> {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Neautentificat." });
  }
  if (ctx.user.role === "superadmin") return;
  const memberRole = await getUserRole(ctx.user.id, tenantId);
  if (!memberRole || memberRole === "viewer") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Contul cu rol de vizualizare (viewer) nu poate modifica documentele asociate.",
    });
  }
}

async function assertBankTransactionOwnedByTenant(
  db: any,
  tenantId: number,
  transactionId: number
): Promise<{ id: number; txDate: string; currency: string; amount: number }> {
  const execRes = await db.execute(sql`
    SELECT id, txDate, currency, amount
    FROM bankStatementTransactions
    WHERE tenantId = ${tenantId} AND id = ${transactionId}
    LIMIT 1
  `);
  const row = unwrapSqlRows(execRes)[0];
  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Tranzacția bancară nu a fost găsită pentru firma activă.",
    });
  }
  return {
    id: Number(row.id),
    txDate: String(row.txDate || ""),
    currency: String(row.currency || "RON"),
    amount: Number(row.amount || 0),
  };
}

async function assertSafeUploadedDocUrl(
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
    !/^\/uploads\/invoices\/[A-Za-z0-9._\- ()]+$/.test(clean)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Calea fișierului încărcat este invalidă.",
    });
  }

  const baseName = path.basename(clean);
  const prefixMatch = baseName.match(/^t(\d+)-/);
  if (prefixMatch && parseInt(prefixMatch[1], 10) !== tenantId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Fișierul încărcat nu aparține firmei active.",
    });
  }

  const [otherArchiveOwner] = await db
    .select({ id: invoiceArchive.id })
    .from(invoiceArchive)
    .where(
      and(
        eq(invoiceArchive.fileUrl, clean),
        sql`${invoiceArchive.tenantId} != ${tenantId}`
      )
    )
    .limit(1);

  if (otherArchiveOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Fișierul aparține unei alte firme.",
    });
  }

  const otherReceiptExec = await db.execute(sql`
    SELECT id FROM fiscalReceipts
    WHERE fileUrl = ${clean} AND tenantId != ${tenantId}
    LIMIT 1
  `);
  if (unwrapSqlRows(otherReceiptExec).length > 0) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Fișierul aparține unei alte firme.",
    });
  }

  return clean;
}

export const missingBankDocsRouter = router({
  list: protectedProcedure
    .input(
      z
        .object({
          month: z.string().max(16).optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      const tenantId = tenantOf(ctx);
      return analyzeTenantMissingBankDocuments(db, tenantId, {
        month: input?.month,
      });
    }),

  resolveTransaction: protectedProcedure
    .input(
      z.object({
        transactionId: z.number().int().positive(),
        resolutionType: z.enum(["linked_archive", "linked_receipt", "exempt"]),
        linkedDocId: z.number().int().positive().nullable().optional(),
        note: z.string().max(255).nullable().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertFinanceWriteAccess(ctx, tenantId);
      await ensureMissingBankDocsTables(db);
      await ensureFiscalAndTransportTables(db);
      await assertBankTransactionOwnedByTenant(db, tenantId, input.transactionId);

      let linkedId: number | null = null;

      if (input.resolutionType === "linked_archive") {
        if (!input.linkedDocId) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Selectează factura pentru asociere.",
          });
        }
        const [arch] = await db
          .select({ id: invoiceArchive.id, status: invoiceArchive.status })
          .from(invoiceArchive)
          .where(
            and(
              eq(invoiceArchive.id, input.linkedDocId),
              eq(invoiceArchive.tenantId, tenantId)
            )
          )
          .limit(1);
        if (!arch) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Factura selectată nu aparține firmei active.",
          });
        }
        linkedId = arch.id;

        if (arch.status === "pending") {
          await db
            .update(invoiceArchive)
            .set({ status: "processed" })
            .where(
              and(
                eq(invoiceArchive.id, arch.id),
                eq(invoiceArchive.tenantId, tenantId)
              )
            );
        }
      } else if (input.resolutionType === "linked_receipt") {
        if (!input.linkedDocId) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Selectează bonul fiscal pentru asociere.",
          });
        }
        const recExec = await db.execute(sql`
          SELECT id FROM fiscalReceipts
          WHERE id = ${input.linkedDocId} AND tenantId = ${tenantId}
          LIMIT 1
        `);
        const recRow = unwrapSqlRows(recExec)[0];
        if (!recRow) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Bonul fiscal selectat nu aparține firmei active.",
          });
        }
        linkedId = Number(recRow.id);
      }

      const cleanNote = input.note?.trim() ? input.note.trim().slice(0, 255) : null;

      await db.execute(sql`
        INSERT INTO bankTxDocResolutions (
          tenantId, transactionId, resolutionType, linkedDocId, note
        ) VALUES (
          ${tenantId},
          ${input.transactionId},
          ${input.resolutionType},
          ${linkedId},
          ${cleanNote}
        )
        ON DUPLICATE KEY UPDATE
          resolutionType = VALUES(resolutionType),
          linkedDocId = VALUES(linkedDocId),
          note = VALUES(note)
      `);

      return { success: true };
    }),

  unresolveTransaction: protectedProcedure
    .input(
      z.object({
        transactionId: z.number().int().positive(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertFinanceWriteAccess(ctx, tenantId);
      await ensureMissingBankDocsTables(db);

      await db.execute(sql`
        DELETE FROM bankTxDocResolutions
        WHERE tenantId = ${tenantId}
          AND transactionId = ${input.transactionId}
      `);

      return { success: true };
    }),

  quickUploadAndLinkReceipt: protectedProcedure
    .input(
      z.object({
        transactionId: z.number().int().positive(),
        targetKind: z.enum(["external_invoice", "fiscal_receipt"]),
        fileUrl: z.string().min(1).max(512),
        fileKey: z.string().max(512).optional(),
        fileName: z.string().min(1).max(255),
        fileType: z.enum(["pdf", "xml", "other"]).default("pdf"),
        fileSize: z.number().int().nonnegative().optional(),
        partnerName: z.string().min(1).max(255),
        partnerCui: z.string().max(32).nullable().optional(),
        docNumber: z.string().max(100).nullable().optional(),
        docDate: z.string().min(8).max(20),
        total: z.number().positive(),
        vatAmount: z.number().nonnegative().default(0),
        vatRate: z.number().min(0).max(100).default(21),
        currency: z.string().min(3).max(10).default("RON"),
        hasBuyerCui: z.boolean().default(true),
        category: z
          .enum([
            "combustibil",
            "protocol",
            "deplasare",
            "auto",
            "consumabile",
            "altele",
          ])
          .default("altele"),
        notes: z.string().max(500).nullable().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertFinanceWriteAccess(ctx, tenantId);
      await ensureMissingBankDocsTables(db);
      await ensureFiscalAndTransportTables(db);

      const txInfo = await assertBankTransactionOwnedByTenant(
        db,
        tenantId,
        input.transactionId
      );
      const safeFileUrl = await assertSafeUploadedDocUrl(
        db,
        input.fileUrl,
        tenantId
      );

      const isoDate = normalizeIsoDate(
        input.docDate,
        txInfo.txDate || todayIsoBucharest()
      );
      const docMonth = isoDate.slice(0, 7);
      const cleanCur = input.currency.trim().toUpperCase().slice(0, 3) || "RON";
      const cleanPartner = input.partnerName.trim().slice(0, 255);
      const cleanCui = input.partnerCui?.trim()
        ? input.partnerCui.trim().toUpperCase().slice(0, 20)
        : null;
      const cleanNumber = input.docNumber?.trim()
        ? input.docNumber.trim().slice(0, 100)
        : null;
      const cleanNotes = input.notes?.trim()
        ? input.notes.trim().slice(0, 500)
        : null;

      if (input.targetKind === "fiscal_receipt") {
        const insertRes = await db.execute(sql`
          INSERT INTO fiscalReceipts (
            tenantId, supplierName, supplierCui, receiptNumber,
            receiptDate, receiptMonth, total, vatAmount, vatRate,
            currency, hasBuyerCui, paymentMethod, category,
            fileUrl, fileName, fileType, notes
          ) VALUES (
            ${tenantId},
            ${cleanPartner},
            ${cleanCui},
            ${cleanNumber},
            ${isoDate},
            ${docMonth},
            ${input.total.toFixed(2)},
            ${input.vatAmount.toFixed(2)},
            ${input.vatRate.toFixed(2)},
            ${cleanCur},
            ${input.hasBuyerCui ? 1 : 0},
            'card',
            ${input.category},
            ${safeFileUrl},
            ${input.fileName.trim().slice(0, 255)},
            ${input.fileType},
            ${cleanNotes}
          )
        `);
        const newReceiptId = unwrapSqlInsertId(insertRes);

        await db.execute(sql`
          INSERT INTO bankTxDocResolutions (
            tenantId, transactionId, resolutionType, linkedDocId, note
          ) VALUES (
            ${tenantId},
            ${input.transactionId},
            'linked_receipt',
            ${newReceiptId},
            ${cleanNotes ? cleanNotes.slice(0, 255) : null}
          )
          ON DUPLICATE KEY UPDATE
            resolutionType = 'linked_receipt',
            linkedDocId = VALUES(linkedDocId),
            note = VALUES(note)
        `);

        return {
          success: true,
          docKind: "receipt" as const,
          createdDocId: newReceiptId,
        };
      }

      // External / supplier invoice -> insert into `invoiceArchive` and mark reconciled
      const safeFileKey =
        input.fileKey?.trim() || path.basename(safeFileUrl);
      const sourceKind =
        input.fileType === "xml" ? ("xml_manual" as const) : ("pdf_manual" as const);

      const insertArchRes = await db
        .insert(invoiceArchive)
        .values({
          tenantId,
          fileKey: safeFileKey,
          fileUrl: safeFileUrl,
          fileName: input.fileName.trim().slice(0, 255),
          fileType: input.fileType,
          fileSize: input.fileSize ?? null,
          invoiceNumber: cleanNumber,
          supplierName: cleanPartner,
          supplierCUI: cleanCui,
          issueDate: isoDate,
          dueDate: isoDate,
          total: input.total.toFixed(2),
          totalVAT: input.vatAmount.toFixed(2),
          currency: cleanCur,
          source: sourceKind,
          direction: "in",
          status: "processed",
          notes: cleanNotes,
        });

      const newArchiveId = unwrapSqlInsertId(insertArchRes);

      await db.execute(sql`
        INSERT INTO bankTxDocResolutions (
          tenantId, transactionId, resolutionType, linkedDocId, note
        ) VALUES (
          ${tenantId},
          ${input.transactionId},
          'linked_archive',
          ${newArchiveId},
          ${cleanNotes ? cleanNotes.slice(0, 255) : null}
        )
        ON DUPLICATE KEY UPDATE
          resolutionType = 'linked_archive',
          linkedDocId = VALUES(linkedDocId),
          note = VALUES(note)
      `);

      return {
        success: true,
        docKind: "archive" as const,
        createdDocId: newArchiveId,
      };
    }),
});

export const vatCashFlowRadarRouter = router({
  getRadar: protectedProcedure
    .input(
      z
        .object({
          vatMonth: z.string().max(16).optional(),
          horizonDays: z
            .union([z.literal(30), z.literal(60)])
            .optional()
            .default(30),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      const tenantId = tenantOf(ctx);
      return computeTenantVatAndCashFlowRadar(db, tenantId, {
        vatMonth: input?.vatMonth,
        horizonDays: input?.horizonDays === 60 ? 60 : 30,
      });
    }),
});

export const smartFinanceRadarRoutes = {
  missingBankDocs: missingBankDocsRouter,
  vatCashFlowRadar: vatCashFlowRadarRouter,
};

export const smartFinanceRadarRouter = router(smartFinanceRadarRoutes);
