import crypto from "crypto";
import fs from "fs";
import path from "path";
import express, { type Express, type Request, type Response } from "express";
import multer, { type FileFilterCallback } from "multer";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import {
  emittedInvoiceLines,
  emittedInvoices,
  invoiceArchive,
  invoiceArchiveLines,
  nir,
  nirLines,
  tenants,
} from "../drizzle/schema";
import { protectedProcedure, router } from "./_core/trpc";
import { getDb, getUserRole } from "./db";
import {
  canAccessTenantOwner,
  requireFileAuth,
  requireUserAuth,
  type FileAuthInfo,
} from "./fileAuth";
import { saveStoredFile } from "./fileStore";
import { ensureBankStatementsTable } from "./bankStatementsRouter";
import { ensureTenantStatementsIndexed } from "./bankStatementTransactions";
import {
  todayIsoBucharest,
  unwrapSqlInsertId,
  unwrapSqlRows,
} from "./billingAutomationService";
import {
  ensureMissingBankDocsTables,
  normalizeDocIsoDate,
} from "./missingReceiptsDetectorService";
import {
  findMatchingBankTransactionsForScannedDoc,
  scanReceiptBufferWithAiOcr,
  type TargetTransactionOcrContext,
} from "./receiptAiOcrService";
import { tenantOf } from "./tenant";
import {
  computeInventoryDifferences,
  confirmETransportInAnaf,
  ensureFiscalAndTransportTables,
  extractPdfTextFromReceiptBuffer,
  extractReceiptMetadataFromText,
  generateExpenseReportPdfBuffer,
  generateExpenseReportXlsxBuffer,
  generateInventorySessionPdfBuffer,
  generateInventorySessionXlsxBuffer,
  generateRoETransportXml,
  generateSagaFiscalReceiptsXml,
  generateStockTransferPdfBuffer,
  processIncomingEcommerceOrder,
  submitETransportToAnaf,
  verifyShopifyHmac,
  verifyWooCommerceHmac,
} from "./fiscalReceiptsAndETransportService";

// ============================================================================
// RBAC WRITE GUARD (BLOCKS VIEWER ROLE STRICTLY PER TENANT)
// ============================================================================

async function assertWriteAccess(ctx: any, tenantId: number): Promise<void> {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Neautentificat." });
  }
  if (ctx.user.role === "superadmin") return;
  const memberRole = await getUserRole(ctx.user.id, tenantId);
  if (!memberRole || memberRole === "viewer") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Contul are rol doar de vizualizare (viewer) și nu poate efectua modificări.",
    });
  }
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

const EU_COUNTRIES = new Set([
  "AT",
  "BE",
  "BG",
  "CY",
  "CZ",
  "DE",
  "DK",
  "EE",
  "ES",
  "FI",
  "FR",
  "GR",
  "EL",
  "HR",
  "HU",
  "IE",
  "IT",
  "LT",
  "LU",
  "LV",
  "MT",
  "NL",
  "PL",
  "PT",
  "SE",
  "SI",
  "SK",
]);

const eTransportItemSchema = z.object({
  ncCode: z.string().min(4).max(16),
  name: z.string().min(1).max(255),
  quantity: z.number().positive(),
  unit: z.string().min(1).max(20).default("buc"),
  netWeightKg: z.number().nonnegative(),
  grossWeightKg: z.number().nonnegative(),
  valueWithoutVat: z.number().nonnegative(),
});

// ============================================================================
// tRPC ROUTER: fiscalAndTransportRouter
// ============================================================================

export const fiscalAndTransportRouter = router({
  // ── 1. BONURI FISCALE & DECONTURI ─────────────────────────────────────────

  listReceipts: protectedProcedure
    .input(
      z
        .object({
          month: z.string().optional(),
          category: z.string().optional(),
        })
        .optional()
    )
    .query(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      const db = await getDb();
      if (!db) return [];
      await ensureFiscalAndTransportTables(db);

      const month = input?.month?.trim();
      const category = input?.category?.trim();

      const [rowsResult]: any = await db.execute(
        sql`SELECT * FROM fiscalReceipts
            WHERE tenantId = ${tenantId}
              AND (${!month || month === "all" ? sql`1=1` : sql`receiptMonth = ${month}`})
              AND (${!category || category === "all" ? sql`1=1` : sql`category = ${category}`})
            ORDER BY receiptDate DESC, id DESC`
      );
      const rows: any[] = Array.isArray(rowsResult) ? rowsResult : [];
      return rows.map((r) => ({
        ...r,
        id: Number(r.id),
        tenantId: Number(r.tenantId),
        total: Number(r.total) || 0,
        vatAmount: Number(r.vatAmount) || 0,
        vatRate: Number(r.vatRate ?? 21),
        hasBuyerCui: Number(r.hasBuyerCui) === 1,
      }));
    }),

  createReceipt: protectedProcedure
    .input(
      z.object({
        supplierName: z.string().min(1).max(255),
        supplierCui: z.string().max(32).nullable().optional(),
        receiptNumber: z.string().max(80).nullable().optional(),
        receiptDate: z.string().min(8).max(20),
        total: z.number().positive(),
        vatAmount: z.number().nonnegative().default(0),
        vatRate: z.number().nonnegative().default(21),
        currency: z.string().min(3).max(10).default("RON"),
        hasBuyerCui: z.boolean().default(true),
        paymentMethod: z.enum(["card", "cash", "decont"]).default("card"),
        employeeName: z.string().max(160).nullable().optional(),
        category: z
          .enum([
            "combustibil",
            "protocol",
            "deplasare",
            "consumabile",
            "auto",
            "altele",
          ])
          .default("combustibil"),
        fileUrl: z.string().max(512).nullable().optional(),
        fileName: z.string().max(255).nullable().optional(),
        fileType: z.string().max(40).nullable().optional(),
        notes: z.string().max(500).nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      await ensureFiscalAndTransportTables(db);

      const receiptMonth = input.receiptDate.slice(0, 7);
      const [res]: any = await db.execute(
        sql`INSERT INTO fiscalReceipts
            (tenantId, supplierName, supplierCui, receiptNumber, receiptDate, receiptMonth,
             total, vatAmount, vatRate, currency, hasBuyerCui, paymentMethod, employeeName,
             category, fileUrl, fileName, fileType, notes)
            VALUES (
              ${tenantId},
              ${input.supplierName.trim()},
              ${input.supplierCui?.trim() || null},
              ${input.receiptNumber?.trim() || null},
              ${input.receiptDate.trim()},
              ${receiptMonth},
              ${round2(input.total).toFixed(2)},
              ${round2(input.vatAmount).toFixed(2)},
              ${round2(input.vatRate).toFixed(2)},
              ${input.currency.trim().toUpperCase()},
              ${input.hasBuyerCui ? 1 : 0},
              ${input.paymentMethod},
              ${input.employeeName?.trim() || null},
              ${input.category},
              ${input.fileUrl || null},
              ${input.fileName || null},
              ${input.fileType || null},
              ${input.notes?.trim() || null}
            )`
      );

      return { id: Number(res?.insertId || 0), success: true };
    }),

  updateReceipt: protectedProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        supplierName: z.string().min(1).max(255),
        supplierCui: z.string().max(32).nullable().optional(),
        receiptNumber: z.string().max(80).nullable().optional(),
        receiptDate: z.string().min(8).max(20),
        total: z.number().positive(),
        vatAmount: z.number().nonnegative().default(0),
        vatRate: z.number().nonnegative().default(21),
        currency: z.string().min(3).max(10).default("RON"),
        hasBuyerCui: z.boolean().default(true),
        paymentMethod: z.enum(["card", "cash", "decont"]).default("card"),
        employeeName: z.string().max(160).nullable().optional(),
        category: z.enum([
          "combustibil",
          "protocol",
          "deplasare",
          "consumabile",
          "auto",
          "altele",
        ]),
        notes: z.string().max(500).nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      const receiptMonth = input.receiptDate.slice(0, 7);
      await db.execute(
        sql`UPDATE fiscalReceipts
            SET supplierName = ${input.supplierName.trim()},
                supplierCui = ${input.supplierCui?.trim() || null},
                receiptNumber = ${input.receiptNumber?.trim() || null},
                receiptDate = ${input.receiptDate.trim()},
                receiptMonth = ${receiptMonth},
                total = ${round2(input.total).toFixed(2)},
                vatAmount = ${round2(input.vatAmount).toFixed(2)},
                vatRate = ${round2(input.vatRate).toFixed(2)},
                currency = ${input.currency.trim().toUpperCase()},
                hasBuyerCui = ${input.hasBuyerCui ? 1 : 0},
                paymentMethod = ${input.paymentMethod},
                employeeName = ${input.employeeName?.trim() || null},
                category = ${input.category},
                notes = ${input.notes?.trim() || null}
            WHERE id = ${input.id} AND tenantId = ${tenantId}`
      );
      return { success: true };
    }),

  deleteReceipt: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      await db.execute(
        sql`DELETE FROM fiscalReceipts WHERE id = ${input.id} AND tenantId = ${tenantId}`
      );
      return { success: true };
    }),

  exportSagaReceiptsXml: protectedProcedure
    .input(z.object({ month: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);

      const month = input.month.trim();
      const [rowsResult]: any = await db.execute(
        sql`SELECT * FROM fiscalReceipts
            WHERE tenantId = ${tenantId}
              AND hasBuyerCui = 1
              AND (${!month || month === "all" ? sql`1=1` : sql`receiptMonth = ${month}`})
            ORDER BY receiptDate ASC, id ASC`
      );
      const rows: any[] = Array.isArray(rowsResult) ? rowsResult : [];
      const xml = generateSagaFiscalReceiptsXml(rows, tenant?.cui || "");
      const safeMonth = month && month !== "all" ? month : "toate";
      return {
        xml,
        count: rows.length,
        filename: `SAGA_Bonuri_Fiscale_CUI_${safeMonth}.xml`,
      };
    }),

  scanReceiptAiOcr: protectedProcedure
    .input(
      z.object({
        fileName: z.string().min(1).max(255),
        mimeType: z.string().max(120).optional(),
        fileBase64: z.string().min(16),
        targetTransactionId: z.number().int().positive().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }

      let cleanB64 = input.fileBase64.trim();
      const dataUriMatch = cleanB64.match(/^data:([^;]+);base64,([\s\S]+)$/i);
      if (dataUriMatch) {
        cleanB64 = dataUriMatch[2].trim();
      }

      let buffer: Buffer;
      try {
        buffer = Buffer.from(cleanB64, "base64");
      } catch {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Fișierul codificat base64 este invalid.",
        });
      }

      if (!buffer || buffer.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Fișierul încărcat este gol.",
        });
      }
      if (buffer.length > 20 * 1024 * 1024) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Fișierul depășește limita maximă de 20 MB.",
        });
      }

      const isPdf =
        buffer.length >= 4 &&
        buffer.subarray(0, 4).toString("ascii") === "%PDF";
      const isJpeg =
        buffer.length >= 3 &&
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff;
      const isPng =
        buffer.length >= 4 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47;
      const isWebp =
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
        buffer.subarray(8, 12).toString("ascii") === "WEBP";

      if (!isPdf && !isJpeg && !isPng && !isWebp) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Format fișier neacceptat. Încarcă o fotografie (JPG, PNG, WEBP) sau un document PDF.",
        });
      }

      const detectedExt = isPdf
        ? ".pdf"
        : isPng
          ? ".png"
          : isWebp
            ? ".webp"
            : ".jpg";
      const resolvedMime = isPdf
        ? "application/pdf"
        : isPng
          ? "image/png"
          : isWebp
            ? "image/webp"
            : "image/jpeg";
      const fileType = isPdf ? "pdf" : "image";

      const rawStem =
        path
          .basename(input.fileName || `document${detectedExt}`)
          .replace(/\.[^.]+$/, "")
          .replace(/[^A-Za-z0-9._-]/g, "_")
          .replace(/^_+|_+$/g, "")
          .slice(0, 80) || "document";
      const safeFileName = `${rawStem}${detectedExt}`;
      const storedFilename = `t${tenantId}-ocr-${Date.now()}-${safeFileName}`;
      const fileUrl = `/uploads/invoices/${storedFilename}`;

      const savedInDb = await saveStoredFile({
        tenantId,
        fileUrl,
        fileName: safeFileName,
        mimeType: resolvedMime,
        buffer,
      });
      if (!savedInDb) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Nu s-a putut salva fișierul în arhiva securizată.",
        });
      }

      try {
        const clientInvoicesDir = path.resolve(
          process.cwd(),
          "client/public/uploads/invoices"
        );
        fs.mkdirSync(clientInvoicesDir, { recursive: true });
        fs.writeFileSync(path.join(clientInvoicesDir, storedFilename), buffer);

        const distPublicDir = path.resolve(process.cwd(), "dist/public");
        if (fs.existsSync(distPublicDir)) {
          const distInvoicesDir = path.join(distPublicDir, "uploads/invoices");
          fs.mkdirSync(distInvoicesDir, { recursive: true });
          fs.writeFileSync(path.join(distInvoicesDir, storedFilename), buffer);
        }
      } catch {
        // DB fileStore guarantees retrieval via requireUploadAccess hydration
      }

      const [tenant] = await db
        .select({ cui: tenants.cui })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);

      let targetTransaction: TargetTransactionOcrContext | null = null;
      if (input.targetTransactionId) {
        await ensureBankStatementsTable(db);
        await ensureTenantStatementsIndexed(db, tenantId);
        const txExec = await db.execute(sql`
          SELECT id, txDate, currency, amount, counterparty, rawDescription, operationType
          FROM bankStatementTransactions
          WHERE tenantId = ${tenantId} AND id = ${input.targetTransactionId}
          LIMIT 1
        `);
        const txRow = unwrapSqlRows(txExec)[0];
        if (txRow) {
          targetTransaction = {
            id: Number(txRow.id),
            txDate: String(txRow.txDate || ""),
            amount: Number(txRow.amount || 0),
            currency: String(txRow.currency || "RON"),
            counterparty: txRow.counterparty ? String(txRow.counterparty) : null,
            rawDescription: txRow.rawDescription
              ? String(txRow.rawDescription)
              : null,
            operationType: txRow.operationType
              ? String(txRow.operationType)
              : null,
          };
        }
      }

      const extracted = await scanReceiptBufferWithAiOcr({
        buffer,
        mimeType: resolvedMime,
        fileName: safeFileName,
        buyerTenantCui: tenant?.cui || null,
        targetTransaction,
      });

      const { matchedTransactions, bestMatch } =
        await findMatchingBankTransactionsForScannedDoc(
          db,
          tenantId,
          extracted,
          input.targetTransactionId
        );

      return {
        fileUrl,
        fileName: safeFileName,
        fileType,
        extracted,
        matchedTransactions,
        bestMatch,
      };
    }),

  saveScannedDocAndCoupleBank: protectedProcedure
    .input(
      z.object({
        docKind: z
          .enum(["fiscal_receipt", "external_invoice"])
          .default("fiscal_receipt"),
        supplierName: z.string().min(1).max(255),
        supplierCui: z.string().max(32).nullable().optional(),
        receiptNumber: z.string().max(80).nullable().optional(),
        receiptDate: z.string().min(8).max(20),
        total: z.number().positive(),
        vatAmount: z.number().nonnegative().default(0),
        vatRate: z.number().nonnegative().default(21),
        currency: z.string().min(3).max(10).default("RON"),
        hasBuyerCui: z.boolean().default(true),
        paymentMethod: z.enum(["card", "cash", "decont"]).default("card"),
        employeeName: z.string().max(160).nullable().optional(),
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
        fileUrl: z.string().max(500),
        fileName: z.string().max(255),
        fileType: z.string().max(64).nullable().optional(),
        notes: z.string().max(500).nullable().optional(),
        coupleTransactionId: z.number().int().positive().nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }

      const cleanFileUrl = input.fileUrl.trim();
      const expectedPrefix = `/uploads/invoices/t${tenantId}-`;
      if (
        !cleanFileUrl.startsWith(expectedPrefix) ||
        cleanFileUrl.includes("..") ||
        cleanFileUrl.includes("\\") ||
        cleanFileUrl.includes("\0") ||
        !/^\/uploads\/invoices\/t\d+-[A-Za-z0-9._-]+$/.test(cleanFileUrl)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Fișierul atașat nu aparține firmei active.",
        });
      }

      if (input.coupleTransactionId) {
        await ensureBankStatementsTable(db);
        await ensureTenantStatementsIndexed(db, tenantId);
        const txCheck = await db.execute(sql`
          SELECT id FROM bankStatementTransactions
          WHERE tenantId = ${tenantId} AND id = ${input.coupleTransactionId}
          LIMIT 1
        `);
        if (unwrapSqlRows(txCheck).length === 0) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tranzacția bancară selectată nu aparține firmei active.",
          });
        }
      }

      await ensureFiscalAndTransportTables(db);

      const isoDate =
        normalizeDocIsoDate(input.receiptDate) || todayIsoBucharest();
      const receiptMonth = isoDate.slice(0, 7);
      const cleanCurrency =
        input.currency.trim().toUpperCase().slice(0, 3) || "RON";
      const cleanSupplier = input.supplierName.trim().slice(0, 255);
      const cleanCui = input.supplierCui?.trim()
        ? input.supplierCui.trim().toUpperCase()
        : null;
      const cleanNumber = input.receiptNumber?.trim()
        ? input.receiptNumber.trim().slice(0, 80)
        : null;
      const cleanFileName =
        input.fileName.trim().slice(0, 255) || path.basename(cleanFileUrl);
      const cleanNotes = input.notes?.trim()
        ? input.notes.trim().slice(0, 500)
        : null;

      let createdDocId = 0;

      if (input.docKind === "fiscal_receipt") {
        const insertRecRes = await db.execute(
          sql`INSERT INTO fiscalReceipts
              (tenantId, supplierName, supplierCui, receiptNumber, receiptDate, receiptMonth,
               total, vatAmount, vatRate, currency, hasBuyerCui, paymentMethod, employeeName,
               category, fileUrl, fileName, fileType, notes)
              VALUES (
                ${tenantId},
                ${cleanSupplier},
                ${cleanCui ? cleanCui.slice(0, 32) : null},
                ${cleanNumber},
                ${isoDate},
                ${receiptMonth},
                ${round2(input.total).toFixed(2)},
                ${round2(input.vatAmount).toFixed(2)},
                ${round2(input.vatRate).toFixed(2)},
                ${cleanCurrency},
                ${input.hasBuyerCui ? 1 : 0},
                ${input.paymentMethod},
                ${input.employeeName?.trim() || null},
                ${input.category},
                ${cleanFileUrl},
                ${cleanFileName},
                ${input.fileType?.trim().slice(0, 40) || null},
                ${cleanNotes}
              )`
        );
        createdDocId = unwrapSqlInsertId(insertRecRes);
      } else {
        const isPdf =
          input.fileType === "pdf" || /\.pdf$/i.test(cleanFileName);
        const archiveFileType = isPdf ? ("pdf" as const) : ("other" as const);

        const insertArchRes = await db.insert(invoiceArchive).values({
          tenantId,
          fileKey: path.basename(cleanFileUrl),
          fileUrl: cleanFileUrl,
          fileName: cleanFileName,
          fileType: archiveFileType,
          invoiceNumber: (cleanNumber || `EXT-${isoDate}`).slice(0, 100),
          supplierName: cleanSupplier,
          supplierCUI: cleanCui ? cleanCui.slice(0, 20) : "",
          issueDate: isoDate,
          dueDate: isoDate,
          total: String(round2(input.total).toFixed(2)),
          totalVAT: String(round2(input.vatAmount).toFixed(2)),
          currency: cleanCurrency,
          source: "pdf_manual",
          direction: "in",
          status: "processed",
          notes: cleanNotes,
        });
        createdDocId = unwrapSqlInsertId(insertArchRes);
      }

      if (input.coupleTransactionId && createdDocId > 0) {
        await ensureMissingBankDocsTables(db);
        const resolutionType =
          input.docKind === "external_invoice"
            ? "linked_archive"
            : "linked_receipt";
        const coupleNote = "Cuplat automat prin Scanare AI OCR";

        await db.execute(sql`
          INSERT INTO bankTxDocResolutions (
            tenantId, transactionId, resolutionType, linkedDocId, note
          ) VALUES (
            ${tenantId},
            ${input.coupleTransactionId},
            ${resolutionType},
            ${createdDocId},
            ${coupleNote}
          )
          ON DUPLICATE KEY UPDATE
            resolutionType = VALUES(resolutionType),
            linkedDocId = VALUES(linkedDocId),
            note = VALUES(note)
        `);
      }

      return {
        success: true,
        docKind: input.docKind,
        docId: createdDocId,
        coupledTransactionId: input.coupleTransactionId || null,
      };
    }),

  // ── 2. RO E-TRANSPORT ANAF (CODURI UIT) ───────────────────────────────────

  listETransport: protectedProcedure.query(async ({ ctx }) => {
    const tenantId = tenantOf(ctx);
    const db = await getDb();
    if (!db) return [];
    await ensureFiscalAndTransportTables(db);

    const [rowsResult]: any = await db.execute(
      sql`SELECT * FROM eTransportDeclarations
          WHERE tenantId = ${tenantId}
          ORDER BY transportDate DESC, id DESC`
    );
    const rows: any[] = Array.isArray(rowsResult) ? rowsResult : [];
    return rows.map((r) => {
      let items: any[] = [];
      try {
        items = r.itemsJson ? JSON.parse(r.itemsJson) : [];
      } catch {}
      return {
        ...r,
        id: Number(r.id),
        tenantId: Number(r.tenantId),
        totalNetWeightKg: Number(r.totalNetWeightKg) || 0,
        totalGrossWeightKg: Number(r.totalGrossWeightKg) || 0,
        totalValue: Number(r.totalValue) || 0,
        items,
      };
    });
  }),

  prefillFromDocument: protectedProcedure
    .input(
      z.object({
        sourceType: z.enum(["emitted", "received", "aviz"]),
        sourceId: z.number().int().positive(),
      })
    )
    .query(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });

      if (input.sourceType === "emitted") {
        const [inv] = await db
          .select()
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.id, input.sourceId),
              eq(emittedInvoices.tenantId, tenantId)
            )
          )
          .limit(1);
        if (!inv) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Factura emisă nu a fost găsită." });
        }

        const lines = await db
          .select()
          .from(emittedInvoiceLines)
          .where(eq(emittedInvoiceLines.emittedInvoiceId, inv.id));

        const country = String(inv.clientCountry || "RO").trim().toUpperCase();
        const operationType =
          country === "RO" ? "TTN" : EU_COUNTRIES.has(country) ? "LIC" : "EXP";

        return {
          sourceDocType: "emitted" as const,
          sourceDocId: inv.id,
          operationType,
          docNumber: inv.number || `${inv.series || "FACT"}-${inv.id}`,
          docDate: inv.issueDate || new Date().toISOString().slice(0, 10),
          partnerName: inv.clientName || "",
          partnerCui: inv.clientCUI || "",
          partnerCountry: country,
          endCity: inv.clientCity || "",
          endAddress: inv.clientAddress || "",
          currency: inv.currency || "RON",
          items: lines.map((ln) => {
            const qty = Number(ln.quantity) || 1;
            const unitVal = Number(ln.unitPrice) || 0;
            const isKg = /^kg/i.test(String(ln.unit || ""));
            return {
              ncCode: "00000000",
              name: ln.description || "Marfă facturată",
              quantity: qty,
              unit: ln.unit || "buc",
              netWeightKg: isKg ? qty : 0,
              grossWeightKg: isKg ? qty : 0,
              valueWithoutVat: round2(Number(ln.total) || qty * unitVal),
            };
          }),
        };
      }

      if (input.sourceType === "received") {
        const [inv] = await db
          .select()
          .from(invoiceArchive)
          .where(
            and(
              eq(invoiceArchive.id, input.sourceId),
              eq(invoiceArchive.tenantId, tenantId)
            )
          )
          .limit(1);
        if (!inv) {
          throw new TRPCError({ code: "NOT_FOUND", message: "Factura primită nu a fost găsită." });
        }

        const lines = await db
          .select()
          .from(invoiceArchiveLines)
          .where(eq(invoiceArchiveLines.invoiceArchiveId, inv.id));

        const cuiPrefix = String(inv.supplierCUI || "")
          .trim()
          .toUpperCase()
          .match(/^([A-Z]{2})/)?.[1];
        const partnerCountry = cuiPrefix && cuiPrefix !== "RO" ? cuiPrefix : "RO";
        const operationType =
          partnerCountry === "RO"
            ? "TTN"
            : EU_COUNTRIES.has(partnerCountry)
              ? "AIC"
              : "IMP";

        const mappedLines =
          lines.length > 0
            ? lines.map((ln) => {
                const qty = Number(ln.quantity) || 1;
                const unitVal = Number(ln.unitPrice) || 0;
                const isKg = /^kg/i.test(String(ln.unit || ""));
                return {
                  ncCode: "00000000",
                  name: ln.description || "Bunuri recepționate",
                  quantity: qty,
                  unit: ln.unit || "buc",
                  netWeightKg: isKg ? qty : 0,
                  grossWeightKg: isKg ? qty : 0,
                  valueWithoutVat: round2(Number(ln.total) || qty * unitVal),
                };
              })
            : [
                {
                  ncCode: "00000000",
                  name: `Bunuri conform factură ${inv.invoiceNumber || inv.id}`,
                  quantity: 1,
                  unit: "buc",
                  netWeightKg: 0,
                  grossWeightKg: 0,
                  valueWithoutVat: round2(
                    Math.max(0, (Number(inv.total) || 0) - (Number(inv.totalVAT) || 0))
                  ),
                },
              ];

        return {
          sourceDocType: "received" as const,
          sourceDocId: inv.id,
          operationType,
          docNumber: inv.invoiceNumber || `IN-${inv.id}`,
          docDate: inv.issueDate || new Date().toISOString().slice(0, 10),
          partnerName: inv.supplierName || "",
          partnerCui: inv.supplierCUI || "",
          partnerCountry,
          endCity: "",
          endAddress: "",
          currency: inv.currency || "RON",
          items: mappedLines,
        };
      }

      // sourceType === 'aviz': check dynamic avize / deliveryNotes table if present, else fallback to NIR
      try {
        const [tblRows]: any = await db.execute(sql`SHOW TABLES LIKE 'avize'`);
        if (Array.isArray(tblRows) && tblRows.length > 0) {
          const [avRows]: any = await db.execute(
            sql`SELECT * FROM avize WHERE id = ${input.sourceId} AND tenantId = ${tenantId} LIMIT 1`
          );
          const av = Array.isArray(avRows) ? avRows[0] : null;
          if (av) {
            let avItems: any[] = [];
            try {
              if (av.itemsJson) avItems = JSON.parse(av.itemsJson);
            } catch {}
            return {
              sourceDocType: "aviz" as const,
              sourceDocId: Number(av.id),
              operationType: "TTN" as const,
              docNumber: String(av.number || av.avizNumber || `AVIZ-${av.id}`),
              docDate: String(av.issueDate || av.date || new Date().toISOString().slice(0, 10)),
              partnerName: String(av.clientName || av.partnerName || ""),
              partnerCui: String(av.clientCUI || av.partnerCui || ""),
              partnerCountry: "RO",
              endCity: String(av.clientCity || av.deliveryCity || ""),
              endAddress: String(av.clientAddress || av.deliveryAddress || ""),
              currency: String(av.currency || "RON"),
              items: avItems.map((it: any) => ({
                ncCode: String(it.ncCode || "00000000"),
                name: String(it.description || it.name || "Marfă avizată"),
                quantity: Number(it.quantity) || 1,
                unit: String(it.unit || "buc"),
                netWeightKg: Number(it.netWeightKg) || 0,
                grossWeightKg: Number(it.grossWeightKg) || 0,
                valueWithoutVat: round2(Number(it.total) || (Number(it.quantity) || 1) * (Number(it.unitPrice) || 0)),
              })),
            };
          }
        }
      } catch {}

      const [nirRow] = await db
        .select()
        .from(nir)
        .where(and(eq(nir.id, input.sourceId), eq(nir.tenantId, tenantId)))
        .limit(1);
      if (!nirRow) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Avizul selectat nu a fost găsit." });
      }
      const nLines = await db.select().from(nirLines).where(eq(nirLines.nirId, nirRow.id));

      return {
        sourceDocType: "aviz" as const,
        sourceDocId: nirRow.id,
        operationType: "TTN" as const,
        docNumber: nirRow.avizNumber || nirRow.nirNumber,
        docDate: nirRow.receiptDate,
        partnerName: nirRow.supplierName || "",
        partnerCui: nirRow.supplierCUI || "",
        partnerCountry: "RO",
        endCity: "",
        endAddress: nirRow.supplierAddress || "",
        currency: nirRow.currency || "RON",
        items: nLines.map((ln) => ({
          ncCode: "00000000",
          name: ln.description,
          quantity: Number(ln.cantitateReceptionata) || 1,
          unit: ln.unit || "buc",
          netWeightKg: 0,
          grossWeightKg: 0,
          valueWithoutVat: round2(Number(ln.total) || 0),
        })),
      };
    }),

  createETransport: protectedProcedure
    .input(
      z.object({
        operationType: z.enum(["AIC", "LIC", "TTN", "IMP", "EXP"]).default("TTN"),
        sourceDocType: z.enum(["emitted", "received", "aviz"]).nullable().optional(),
        sourceDocId: z.number().int().positive().nullable().optional(),
        docNumber: z.string().min(1).max(100),
        docDate: z.string().min(8).max(20),
        partnerName: z.string().min(1).max(255),
        partnerCui: z.string().max(40).nullable().optional(),
        partnerCountry: z.string().min(2).max(10).default("RO"),
        carrierName: z.string().min(1).max(255),
        carrierCui: z.string().max(40).nullable().optional(),
        carrierCountry: z.string().min(2).max(10).default("RO"),
        vehicleNumber: z.string().min(2).max(30),
        trailerNumber: z.string().max(30).nullable().optional(),
        transportDate: z.string().min(8).max(20),
        startCounty: z.string().max(60).nullable().optional(),
        startCity: z.string().min(1).max(100),
        startAddress: z.string().max(255).nullable().optional(),
        borderPoint: z.string().max(80).nullable().optional(),
        endCounty: z.string().max(60).nullable().optional(),
        endCity: z.string().min(1).max(100),
        endAddress: z.string().max(255).nullable().optional(),
        currency: z.string().min(3).max(10).default("RON"),
        items: z.array(eTransportItemSchema).min(1),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);

      const totalNetWeightKg = round2(
        input.items.reduce((s, it) => s + (Number(it.netWeightKg) || 0), 0)
      );
      const totalGrossWeightKg = round2(
        input.items.reduce((s, it) => s + (Number(it.grossWeightKg) || 0), 0)
      );
      const totalValue = round2(
        input.items.reduce((s, it) => s + (Number(it.valueWithoutVat) || 0), 0)
      );

      const itemsJson = JSON.stringify(input.items);
      const rawXml = generateRoETransportXml(
        { ...input, items: input.items },
        tenant?.cui || ""
      );

      const [res]: any = await db.execute(
        sql`INSERT INTO eTransportDeclarations
            (tenantId, operationType, sourceDocType, sourceDocId, docNumber, docDate,
             partnerName, partnerCui, partnerCountry, carrierName, carrierCui, carrierCountry,
             vehicleNumber, trailerNumber, transportDate, startCounty, startCity, startAddress,
             borderPoint, endCounty, endCity, endAddress, itemsJson, totalNetWeightKg,
             totalGrossWeightKg, totalValue, currency, status, rawXml)
            VALUES (
              ${tenantId},
              ${input.operationType},
              ${input.sourceDocType || null},
              ${input.sourceDocId || null},
              ${input.docNumber.trim()},
              ${input.docDate.trim()},
              ${input.partnerName.trim()},
              ${input.partnerCui?.trim() || null},
              ${input.partnerCountry.trim().toUpperCase()},
              ${input.carrierName.trim()},
              ${input.carrierCui?.trim() || null},
              ${input.carrierCountry.trim().toUpperCase()},
              ${input.vehicleNumber.trim().toUpperCase()},
              ${input.trailerNumber?.trim().toUpperCase() || null},
              ${input.transportDate.trim()},
              ${input.startCounty?.trim() || null},
              ${input.startCity.trim()},
              ${input.startAddress?.trim() || null},
              ${input.borderPoint?.trim() || null},
              ${input.endCounty?.trim() || null},
              ${input.endCity.trim()},
              ${input.endAddress?.trim() || null},
              ${itemsJson},
              ${totalNetWeightKg.toFixed(2)},
              ${totalGrossWeightKg.toFixed(2)},
              ${totalValue.toFixed(2)},
              ${input.currency.trim().toUpperCase()},
              'draft',
              ${rawXml}
            )`
      );

      return { id: Number(res?.insertId || 0), success: true };
    }),

  updateETransport: protectedProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        operationType: z.enum(["AIC", "LIC", "TTN", "IMP", "EXP"]),
        sourceDocType: z.enum(["emitted", "received", "aviz"]).nullable().optional(),
        sourceDocId: z.number().int().positive().nullable().optional(),
        docNumber: z.string().min(1).max(100),
        docDate: z.string().min(8).max(20),
        partnerName: z.string().min(1).max(255),
        partnerCui: z.string().max(40).nullable().optional(),
        partnerCountry: z.string().min(2).max(10).default("RO"),
        carrierName: z.string().min(1).max(255),
        carrierCui: z.string().max(40).nullable().optional(),
        carrierCountry: z.string().min(2).max(10).default("RO"),
        vehicleNumber: z.string().min(2).max(30),
        trailerNumber: z.string().max(30).nullable().optional(),
        transportDate: z.string().min(8).max(20),
        startCounty: z.string().max(60).nullable().optional(),
        startCity: z.string().min(1).max(100),
        startAddress: z.string().max(255).nullable().optional(),
        borderPoint: z.string().max(80).nullable().optional(),
        endCounty: z.string().max(60).nullable().optional(),
        endCity: z.string().min(1).max(100),
        endAddress: z.string().max(255).nullable().optional(),
        currency: z.string().min(3).max(10).default("RON"),
        items: z.array(eTransportItemSchema).min(1),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);

      const totalNetWeightKg = round2(
        input.items.reduce((s, it) => s + (Number(it.netWeightKg) || 0), 0)
      );
      const totalGrossWeightKg = round2(
        input.items.reduce((s, it) => s + (Number(it.grossWeightKg) || 0), 0)
      );
      const totalValue = round2(
        input.items.reduce((s, it) => s + (Number(it.valueWithoutVat) || 0), 0)
      );
      const itemsJson = JSON.stringify(input.items);
      const rawXml = generateRoETransportXml(
        { ...input, items: input.items },
        tenant?.cui || ""
      );

      await db.execute(
        sql`UPDATE eTransportDeclarations
            SET operationType = ${input.operationType},
                sourceDocType = ${input.sourceDocType || null},
                sourceDocId = ${input.sourceDocId || null},
                docNumber = ${input.docNumber.trim()},
                docDate = ${input.docDate.trim()},
                partnerName = ${input.partnerName.trim()},
                partnerCui = ${input.partnerCui?.trim() || null},
                partnerCountry = ${input.partnerCountry.trim().toUpperCase()},
                carrierName = ${input.carrierName.trim()},
                carrierCui = ${input.carrierCui?.trim() || null},
                carrierCountry = ${input.carrierCountry.trim().toUpperCase()},
                vehicleNumber = ${input.vehicleNumber.trim().toUpperCase()},
                trailerNumber = ${input.trailerNumber?.trim().toUpperCase() || null},
                transportDate = ${input.transportDate.trim()},
                startCounty = ${input.startCounty?.trim() || null},
                startCity = ${input.startCity.trim()},
                startAddress = ${input.startAddress?.trim() || null},
                borderPoint = ${input.borderPoint?.trim() || null},
                endCounty = ${input.endCounty?.trim() || null},
                endCity = ${input.endCity.trim()},
                endAddress = ${input.endAddress?.trim() || null},
                itemsJson = ${itemsJson},
                totalNetWeightKg = ${totalNetWeightKg.toFixed(2)},
                totalGrossWeightKg = ${totalGrossWeightKg.toFixed(2)},
                totalValue = ${totalValue.toFixed(2)},
                currency = ${input.currency.trim().toUpperCase()},
                rawXml = ${rawXml}
            WHERE id = ${input.id} AND tenantId = ${tenantId}`
      );

      return { success: true };
    }),

  deleteETransport: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      await db.execute(
        sql`DELETE FROM eTransportDeclarations WHERE id = ${input.id} AND tenantId = ${tenantId}`
      );
      return { success: true };
    }),

  downloadETransportXml: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      const [rowsResult]: any = await db.execute(
        sql`SELECT * FROM eTransportDeclarations WHERE id = ${input.id} AND tenantId = ${tenantId} LIMIT 1`
      );
      const decl = Array.isArray(rowsResult) ? rowsResult[0] : null;
      if (!decl) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Notificarea nu a fost găsită." });
      }
      const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
      const xml = generateRoETransportXml(decl, tenant?.cui || "");
      const safeDoc = String(decl.docNumber || decl.id).replace(/[^A-Za-z0-9_-]/g, "_");
      return {
        xml,
        filename: `RO_eTransport_v2_${decl.operationType}_${safeDoc}.xml`,
      };
    }),

  submitETransportSpv: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });

      return submitETransportToAnaf(db, tenantId, input.id);
    }),

  confirmETransportSpv: protectedProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        confirmationState: z.enum(["confirmat", "confirmat_partial", "infirmat"]),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });

      return confirmETransportInAnaf(db, tenantId, input.id, input.confirmationState);
    }),

  // ── 3. MULTI-GESTIUNE, TRANSFERURI & PROCES-VERBAL INVENTAR ───────────────

  listWarehouses: protectedProcedure.query(async ({ ctx }) => {
    const tenantId = tenantOf(ctx);
    const db = await getDb();
    if (!db) return [];
    await ensureFiscalAndTransportTables(db);

    const [rowsResult]: any = await db.execute(
      sql`SELECT * FROM warehouses WHERE tenantId = ${tenantId} ORDER BY isDefault DESC, id ASC`
    );
    const rows: any[] = Array.isArray(rowsResult) ? rowsResult : [];
    return rows.map((w) => ({
      ...w,
      id: Number(w.id),
      tenantId: Number(w.tenantId),
      isDefault: Number(w.isDefault) === 1,
    }));
  }),

  createWarehouse: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1).max(160),
        code: z.string().min(1).max(32),
        warehouseType: z
          .enum(["cantitativ_valoric", "global_valoric", "punct_lucru"])
          .default("cantitativ_valoric"),
        address: z.string().max(255).nullable().optional(),
        managerName: z.string().max(120).nullable().optional(),
        isDefault: z.boolean().default(false),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      if (input.isDefault) {
        await db.execute(sql`UPDATE warehouses SET isDefault = 0 WHERE tenantId = ${tenantId}`);
      }

      const [res]: any = await db.execute(
        sql`INSERT INTO warehouses
            (tenantId, name, code, warehouseType, address, managerName, isDefault)
            VALUES (
              ${tenantId},
              ${input.name.trim()},
              ${input.code.trim().toUpperCase()},
              ${input.warehouseType},
              ${input.address?.trim() || null},
              ${input.managerName?.trim() || null},
              ${input.isDefault ? 1 : 0}
            )`
      );
      return { id: Number(res?.insertId || 0), success: true };
    }),

  deleteWarehouse: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      await db.execute(
        sql`DELETE FROM warehouses WHERE id = ${input.id} AND tenantId = ${tenantId}`
      );
      return { success: true };
    }),

  listTransfers: protectedProcedure.query(async ({ ctx }) => {
    const tenantId = tenantOf(ctx);
    const db = await getDb();
    if (!db) return [];
    await ensureFiscalAndTransportTables(db);

    const [trRows]: any = await db.execute(
      sql`SELECT * FROM stockTransfers WHERE tenantId = ${tenantId} ORDER BY transferDate DESC, id DESC`
    );
    const transfers: any[] = Array.isArray(trRows) ? trRows : [];
    if (transfers.length === 0) return [];

    const [lineRows]: any = await db.execute(
      sql`SELECT * FROM stockTransferLines WHERE tenantId = ${tenantId} ORDER BY id ASC`
    );
    const lines: any[] = Array.isArray(lineRows) ? lineRows : [];
    const byTransfer = new Map<number, any[]>();
    for (const ln of lines) {
      const tid = Number(ln.transferId);
      if (!byTransfer.has(tid)) byTransfer.set(tid, []);
      byTransfer.get(tid)!.push({
        ...ln,
        id: Number(ln.id),
        transferId: tid,
        quantity: Number(ln.quantity) || 0,
        unitCost: Number(ln.unitCost) || 0,
        lineValue: Number(ln.lineValue) || 0,
      });
    }

    return transfers.map((tr) => ({
      ...tr,
      id: Number(tr.id),
      tenantId: Number(tr.tenantId),
      fromWarehouseId: Number(tr.fromWarehouseId),
      toWarehouseId: Number(tr.toWarehouseId),
      totalValue: Number(tr.totalValue) || 0,
      lines: byTransfer.get(Number(tr.id)) || [],
    }));
  }),

  createTransfer: protectedProcedure
    .input(
      z.object({
        transferNumber: z.string().min(1).max(80).optional(),
        transferDate: z.string().min(8).max(20),
        fromWarehouseId: z.number().int().positive(),
        toWarehouseId: z.number().int().positive(),
        status: z.enum(["draft", "finalized"]).default("finalized"),
        notes: z.string().max(500).nullable().optional(),
        lines: z
          .array(
            z.object({
              inventoryItemId: z.number().int().positive().nullable().optional(),
              productName: z.string().min(1).max(255),
              sku: z.string().max(80).nullable().optional(),
              unit: z.string().min(1).max(20).default("buc"),
              quantity: z.number().positive(),
              unitCost: z.number().nonnegative(),
            })
          )
          .min(1),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      if (input.fromWarehouseId === input.toWarehouseId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Gestiunea predătoare și cea primitoare trebuie să fie diferite.",
        });
      }
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      const [whRows]: any = await db.execute(
        sql`SELECT id, name FROM warehouses
            WHERE tenantId = ${tenantId}
              AND id IN (${input.fromWarehouseId}, ${input.toWarehouseId})`
      );
      const foundWh: any[] = Array.isArray(whRows) ? whRows : [];
      const fromWh = foundWh.find((w) => Number(w.id) === input.fromWarehouseId);
      const toWh = foundWh.find((w) => Number(w.id) === input.toWarehouseId);
      if (!fromWh || !toWh) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Gestiunile selectate nu aparțin firmei curente.",
        });
      }

      let transferNumber = input.transferNumber?.trim() || "";
      if (!transferNumber) {
        const [cntRows]: any = await db.execute(
          sql`SELECT COUNT(*) AS cnt FROM stockTransfers WHERE tenantId = ${tenantId}`
        );
        const nextIdx = (Number(cntRows?.[0]?.cnt) || 0) + 1;
        transferNumber = `NT-${String(nextIdx).padStart(4, "0")}`;
      }

      const totalValue = round2(
        input.lines.reduce(
          (sum, ln) => sum + round2((Number(ln.quantity) || 0) * (Number(ln.unitCost) || 0)),
          0
        )
      );

      const [hdrRes]: any = await db.execute(
        sql`INSERT INTO stockTransfers
            (tenantId, transferNumber, transferDate, fromWarehouseId, fromWarehouseName,
             toWarehouseId, toWarehouseName, totalValue, status, notes)
            VALUES (
              ${tenantId},
              ${transferNumber},
              ${input.transferDate.trim()},
              ${input.fromWarehouseId},
              ${String(fromWh.name)},
              ${input.toWarehouseId},
              ${String(toWh.name)},
              ${totalValue.toFixed(2)},
              ${input.status},
              ${input.notes?.trim() || null}
            )`
      );
      const transferId = Number(hdrRes?.insertId || 0);

      for (const ln of input.lines) {
        const lineValue = round2((Number(ln.quantity) || 0) * (Number(ln.unitCost) || 0));
        await db.execute(
          sql`INSERT INTO stockTransferLines
              (tenantId, transferId, inventoryItemId, productName, sku, unit, quantity, unitCost, lineValue)
              VALUES (
                ${tenantId},
                ${transferId},
                ${ln.inventoryItemId || null},
                ${ln.productName.trim()},
                ${ln.sku?.trim() || null},
                ${ln.unit.trim()},
                ${round2(ln.quantity).toFixed(2)},
                ${round2(ln.unitCost).toFixed(2)},
                ${lineValue.toFixed(2)}
              )`
        );
      }

      return { id: transferId, transferNumber, success: true };
    }),

  listInventorySessions: protectedProcedure.query(async ({ ctx }) => {
    const tenantId = tenantOf(ctx);
    const db = await getDb();
    if (!db) return [];
    await ensureFiscalAndTransportTables(db);

    const [sessRows]: any = await db.execute(
      sql`SELECT * FROM inventorySessions WHERE tenantId = ${tenantId} ORDER BY sessionDate DESC, id DESC`
    );
    const sessions: any[] = Array.isArray(sessRows) ? sessRows : [];
    if (sessions.length === 0) return [];

    const [lineRows]: any = await db.execute(
      sql`SELECT * FROM inventorySessionLines WHERE tenantId = ${tenantId} ORDER BY id ASC`
    );
    const lines: any[] = Array.isArray(lineRows) ? lineRows : [];
    const bySession = new Map<number, any[]>();
    for (const ln of lines) {
      const sid = Number(ln.sessionId);
      if (!bySession.has(sid)) bySession.set(sid, []);
      bySession.get(sid)!.push({
        ...ln,
        id: Number(ln.id),
        sessionId: sid,
        inventoryItemId: ln.inventoryItemId ? Number(ln.inventoryItemId) : null,
        unitPrice: Number(ln.unitPrice) || 0,
        scripticQty: Number(ln.scripticQty) || 0,
        fapticQty: Number(ln.fapticQty) || 0,
        diffQty: Number(ln.diffQty) || 0,
        diffValue: Number(ln.diffValue) || 0,
      });
    }

    return sessions.map((s) => ({
      ...s,
      id: Number(s.id),
      tenantId: Number(s.tenantId),
      warehouseId: s.warehouseId ? Number(s.warehouseId) : null,
      totalScripticValue: Number(s.totalScripticValue) || 0,
      totalFapticValue: Number(s.totalFapticValue) || 0,
      totalDiffValue: Number(s.totalDiffValue) || 0,
      lines: bySession.get(Number(s.id)) || [],
    }));
  }),

  createInventorySession: protectedProcedure
    .input(
      z.object({
        sessionNumber: z.string().max(80).optional(),
        sessionDate: z.string().min(8).max(20),
        warehouseId: z.number().int().positive().nullable().optional(),
        warehouseName: z.string().max(160).optional(),
        commissionMembers: z.string().max(400).nullable().optional(),
        notes: z.string().max(1000).nullable().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      let warehouseName = input.warehouseName?.trim() || "Gestiune Principală";
      if (input.warehouseId) {
        const [whRows]: any = await db.execute(
          sql`SELECT name FROM warehouses WHERE id = ${input.warehouseId} AND tenantId = ${tenantId} LIMIT 1`
        );
        if (Array.isArray(whRows) && whRows[0]?.name) {
          warehouseName = String(whRows[0].name);
        }
      }

      let sessionNumber = input.sessionNumber?.trim() || "";
      if (!sessionNumber) {
        const [cntRows]: any = await db.execute(
          sql`SELECT COUNT(*) AS cnt FROM inventorySessions WHERE tenantId = ${tenantId}`
        );
        const nextIdx = (Number(cntRows?.[0]?.cnt) || 0) + 1;
        sessionNumber = `PV-INV-${String(nextIdx).padStart(4, "0")}`;
      }

      // 1. Auto-populate lines from tenant's inventoryItems
      const [invItemRows]: any = await db.execute(
        sql`SELECT * FROM inventoryItems WHERE tenantId = ${tenantId} AND status = 'active' ORDER BY id ASC`
      );
      const rawInvItems: any[] = Array.isArray(invItemRows) ? invItemRows : [];

      const seedLines: Array<{
        inventoryItemId: number | null;
        productName: string;
        unit: string;
        unitPrice: number;
        scripticQty: number;
        fapticQty: number;
      }> = rawInvItems.map((it) => {
        const qty = round2(Number(it.quantity) || 0);
        return {
          inventoryItemId: Number(it.id),
          productName: String(it.description || it.name || it.serialNumber || "Articol"),
          unit: String(it.unit || "buc"),
          unitPrice: round2(Number(it.unitPrice) || 0),
          scripticQty: qty,
          fapticQty: qty,
        };
      });

      // 2. If inventoryItems is empty for this tenant, also check active NIR stock for tenantId
      if (seedLines.length === 0) {
        const nirStockRows = await db
          .select({
            description: nirLines.description,
            unit: nirLines.unit,
            unitPrice: nirLines.unitPrice,
            gestiune: nir.gestiune,
            initialQty: nirLines.cantitateReceptionata,
            consumedQty: nirLines.consumedQty,
          })
          .from(nirLines)
          .innerJoin(nir, eq(nir.id, nirLines.nirId))
          .where(
            sql`${nir.tenantId} = ${tenantId} AND ${nirLines.cantitateReceptionata} > ${nirLines.consumedQty}`
          );

        for (const nr of nirStockRows) {
          if (
            input.warehouseId &&
            nr.gestiune &&
            nr.gestiune.trim().toLowerCase() !== warehouseName.trim().toLowerCase()
          ) {
            continue;
          }
          const avail = round2(
            (Number(nr.initialQty) || 0) - (Number(nr.consumedQty) || 0)
          );
          if (avail > 0) {
            seedLines.push({
              inventoryItemId: null,
              productName: String(nr.description || "Produs NIR").slice(0, 250),
              unit: String(nr.unit || "buc").slice(0, 20),
              unitPrice: round2(Number(nr.unitPrice) || 0),
              scripticQty: avail,
              fapticQty: avail,
            });
          }
        }
      }

      const diffSummary = computeInventoryDifferences(seedLines);

      const [hdrRes]: any = await db.execute(
        sql`INSERT INTO inventorySessions
            (tenantId, sessionNumber, sessionDate, warehouseId, warehouseName,
             commissionMembers, status, totalScripticValue, totalFapticValue, totalDiffValue, notes)
            VALUES (
              ${tenantId},
              ${sessionNumber},
              ${input.sessionDate.trim()},
              ${input.warehouseId || null},
              ${warehouseName},
              ${input.commissionMembers?.trim() || null},
              'open',
              ${diffSummary.totalScripticValue.toFixed(2)},
              ${diffSummary.totalFapticValue.toFixed(2)},
              ${diffSummary.netDiffValue.toFixed(2)},
              ${input.notes?.trim() || null}
            )`
      );
      const sessionId = Number(hdrRes?.insertId || 0);

      for (const ln of diffSummary.enrichedLines) {
        await db.execute(
          sql`INSERT INTO inventorySessionLines
              (tenantId, sessionId, inventoryItemId, productName, unit, unitPrice,
               scripticQty, fapticQty, diffQty, diffValue)
              VALUES (
                ${tenantId},
                ${sessionId},
                ${ln.inventoryItemId || null},
                ${ln.productName},
                ${ln.unit},
                ${ln.unitPrice.toFixed(2)},
                ${ln.scripticQty.toFixed(2)},
                ${ln.fapticQty.toFixed(2)},
                ${ln.diffQty.toFixed(2)},
                ${ln.diffValue.toFixed(2)}
              )`
        );
      }

      return {
        id: sessionId,
        sessionNumber,
        linesCount: diffSummary.enrichedLines.length,
        success: true,
      };
    }),

  updateInventorySessionLines: protectedProcedure
    .input(
      z.object({
        sessionId: z.number().int().positive(),
        lines: z.array(
          z.object({
            id: z.number().int().positive().optional(),
            inventoryItemId: z.number().int().positive().nullable().optional(),
            productName: z.string().min(1).max(255),
            unit: z.string().min(1).max(20).default("buc"),
            unitPrice: z.number().nonnegative(),
            scripticQty: z.number().nonnegative(),
            fapticQty: z.number().nonnegative(),
          })
        ),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      const [sessRows]: any = await db.execute(
        sql`SELECT id, status FROM inventorySessions
            WHERE id = ${input.sessionId} AND tenantId = ${tenantId}
            LIMIT 1`
      );
      const session = Array.isArray(sessRows) ? sessRows[0] : null;
      if (!session) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Sesiunea nu a fost găsită." });
      }
      if (session.status === "finalized") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Sesiunea de inventar este deja finalizată și nu mai poate fi modificată.",
        });
      }

      const diffSummary = computeInventoryDifferences(input.lines);

      for (const ln of diffSummary.enrichedLines) {
        if (ln.id) {
          await db.execute(
            sql`UPDATE inventorySessionLines
                SET productName = ${ln.productName.trim()},
                    unit = ${ln.unit.trim()},
                    unitPrice = ${ln.unitPrice.toFixed(2)},
                    scripticQty = ${ln.scripticQty.toFixed(2)},
                    fapticQty = ${ln.fapticQty.toFixed(2)},
                    diffQty = ${ln.diffQty.toFixed(2)},
                    diffValue = ${ln.diffValue.toFixed(2)}
                WHERE id = ${ln.id}
                  AND sessionId = ${input.sessionId}
                  AND tenantId = ${tenantId}`
          );
        } else {
          await db.execute(
            sql`INSERT INTO inventorySessionLines
                (tenantId, sessionId, inventoryItemId, productName, unit, unitPrice,
                 scripticQty, fapticQty, diffQty, diffValue)
                VALUES (
                  ${tenantId},
                  ${input.sessionId},
                  ${ln.inventoryItemId || null},
                  ${ln.productName.trim()},
                  ${ln.unit.trim()},
                  ${ln.unitPrice.toFixed(2)},
                  ${ln.scripticQty.toFixed(2)},
                  ${ln.fapticQty.toFixed(2)},
                  ${ln.diffQty.toFixed(2)},
                  ${ln.diffValue.toFixed(2)}
                )`
          );
        }
      }

      await db.execute(
        sql`UPDATE inventorySessions
            SET totalScripticValue = ${diffSummary.totalScripticValue.toFixed(2)},
                totalFapticValue = ${diffSummary.totalFapticValue.toFixed(2)},
                totalDiffValue = ${diffSummary.netDiffValue.toFixed(2)}
            WHERE id = ${input.sessionId} AND tenantId = ${tenantId}`
      );

      return {
        success: true,
        totalScripticValue: diffSummary.totalScripticValue,
        totalFapticValue: diffSummary.totalFapticValue,
        totalPlusValue: diffSummary.totalPlusValue,
        totalMinusValue: diffSummary.totalMinusValue,
        netDiffValue: diffSummary.netDiffValue,
      };
    }),

  finalizeInventorySession: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      const [sessRows]: any = await db.execute(
        sql`SELECT * FROM inventorySessions WHERE id = ${input.id} AND tenantId = ${tenantId} LIMIT 1`
      );
      const session = Array.isArray(sessRows) ? sessRows[0] : null;
      if (!session) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Sesiunea nu a fost găsită." });
      }
      if (session.status === "finalized") {
        return { success: true, alreadyFinalized: true };
      }

      const [lineRows]: any = await db.execute(
        sql`SELECT * FROM inventorySessionLines WHERE sessionId = ${input.id} AND tenantId = ${tenantId}`
      );
      const lines: any[] = Array.isArray(lineRows) ? lineRows : [];
      const diffSummary = computeInventoryDifferences(
        lines.map((l) => ({
          ...l,
          scripticQty: Number(l.scripticQty) || 0,
          fapticQty: Number(l.fapticQty) || 0,
          unitPrice: Number(l.unitPrice) || 0,
        }))
      );

      // Sync inventoryItems.quantity to fapticQty strictly for tenantId
      for (const ln of diffSummary.enrichedLines) {
        if (ln.inventoryItemId) {
          const nextQty = Math.max(0, Math.round(ln.fapticQty));
          await db.execute(
            sql`UPDATE inventoryItems
                SET quantity = ${nextQty},
                    totalPrice = ${(nextQty * ln.unitPrice).toFixed(2)}
                WHERE id = ${Number(ln.inventoryItemId)}
                  AND tenantId = ${tenantId}`
          );
        }
      }

      await db.execute(
        sql`UPDATE inventorySessions
            SET status = 'finalized',
                totalScripticValue = ${diffSummary.totalScripticValue.toFixed(2)},
                totalFapticValue = ${diffSummary.totalFapticValue.toFixed(2)},
                totalDiffValue = ${diffSummary.netDiffValue.toFixed(2)}
            WHERE id = ${input.id} AND tenantId = ${tenantId}`
      );

      return { success: true };
    }),

  // ── 4. E-COMMERCE CONNECTORS (WOOCOMMERCE & SHOPIFY PER TENANT) ──────────

  listEcommerceConnectors: protectedProcedure.query(async ({ ctx }) => {
    const tenantId = tenantOf(ctx);
    const db = await getDb();
    if (!db) return [];
    await ensureFiscalAndTransportTables(db);

    const [rowsResult]: any = await db.execute(
      sql`SELECT * FROM ecommerceConnectors WHERE tenantId = ${tenantId} ORDER BY id DESC`
    );
    const rows: any[] = Array.isArray(rowsResult) ? rowsResult : [];
    return rows.map((c) => ({
      ...c,
      id: Number(c.id),
      tenantId: Number(c.tenantId),
      defaultVatRate: Number(c.defaultVatRate ?? 21),
      autoSendEmail: Number(c.autoSendEmail) === 1,
      deductStock: Number(c.deductStock) === 1,
      isActive: Number(c.isActive) === 1,
      ordersCount: Number(c.ordersCount) || 0,
      webhookPath: `/api/webhooks/${c.platform}/${c.webhookToken}`,
    }));
  }),

  createEcommerceConnector: protectedProcedure
    .input(
      z.object({
        platform: z.enum(["woocommerce", "shopify"]),
        storeName: z.string().min(1).max(160),
        storeUrl: z.string().max(300).nullable().optional(),
        webhookSecret: z.string().min(6).max(200).optional(),
        invoiceSeries: z.string().min(1).max(20).default("FACT"),
        defaultVatRate: z.number().nonnegative().default(21),
        autoSendEmail: z.boolean().default(true),
        deductStock: z.boolean().default(true),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      const webhookToken = crypto.randomBytes(20).toString("hex");
      const webhookSecret =
        input.webhookSecret?.trim() || crypto.randomBytes(24).toString("hex");

      const [res]: any = await db.execute(
        sql`INSERT INTO ecommerceConnectors
            (tenantId, platform, storeName, storeUrl, webhookToken, webhookSecret,
             invoiceSeries, defaultVatRate, autoSendEmail, deductStock, isActive)
            VALUES (
              ${tenantId},
              ${input.platform},
              ${input.storeName.trim()},
              ${input.storeUrl?.trim() || null},
              ${webhookToken},
              ${webhookSecret},
              ${input.invoiceSeries.trim().toUpperCase()},
              ${round2(input.defaultVatRate).toFixed(2)},
              ${input.autoSendEmail ? 1 : 0},
              ${input.deductStock ? 1 : 0},
              1
            )`
      );

      return {
        id: Number(res?.insertId || 0),
        webhookToken,
        webhookSecret,
        webhookPath: `/api/webhooks/${input.platform}/${webhookToken}`,
        success: true,
      };
    }),

  toggleEcommerceConnector: protectedProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        isActive: z.boolean(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      await db.execute(
        sql`UPDATE ecommerceConnectors
            SET isActive = ${input.isActive ? 1 : 0}
            WHERE id = ${input.id} AND tenantId = ${tenantId}`
      );
      return { success: true };
    }),

  deleteEcommerceConnector: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibilă." });
      await ensureFiscalAndTransportTables(db);

      await db.execute(
        sql`DELETE FROM ecommerceWebhookLogs WHERE connectorId = ${input.id} AND tenantId = ${tenantId}`
      );
      await db.execute(
        sql`DELETE FROM ecommerceConnectors WHERE id = ${input.id} AND tenantId = ${tenantId}`
      );
      return { success: true };
    }),

  listEcommerceOrderLogs: protectedProcedure
    .input(z.object({ connectorId: z.number().int().positive().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const tenantId = tenantOf(ctx);
      const db = await getDb();
      if (!db) return [];
      await ensureFiscalAndTransportTables(db);

      const [rowsResult]: any = await db.execute(
        sql`SELECT * FROM ecommerceWebhookLogs
            WHERE tenantId = ${tenantId}
              AND (${!input?.connectorId ? sql`1=1` : sql`connectorId = ${input.connectorId}`})
            ORDER BY id DESC
            LIMIT 200`
      );
      const rows: any[] = Array.isArray(rowsResult) ? rowsResult : [];
      return rows.map((r) => ({
        ...r,
        id: Number(r.id),
        tenantId: Number(r.tenantId),
        connectorId: Number(r.connectorId),
        total: Number(r.total) || 0,
        emittedInvoiceId: r.emittedInvoiceId ? Number(r.emittedInvoiceId) : null,
      }));
    }),
});

// ============================================================================
// EXPRESS HTTP ROUTES: UPLOAD, PDF/XLSX EXPORTS & E-COMMERCE WEBHOOKS
// ============================================================================

const receiptUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB
  fileFilter: (
    _req: Request,
    file: Express.Multer.File,
    cb: FileFilterCallback
  ) => {
    const extOk = /\.(pdf|png|jpg|jpeg|webp|heic|heif)$/i.test(file.originalname);
    if (extOk) {
      cb(null, true);
    } else {
      cb(
        new Error(
          "Sunt acceptate doar fișiere PDF sau fotografii ale bonului (JPG, PNG, WEBP, HEIC)."
        )
      );
    }
  },
});

async function resolveVerifiedTenantForFileRoute(
  req: Request,
  db: any
): Promise<number | null> {
  const auth = (req as any).fileAuth as FileAuthInfo | undefined;
  if (!auth?.tenantId) return null;

  const rawQ = req.query?.tenantId;
  const qTid = rawQ !== undefined ? parseInt(String(rawQ), 10) : NaN;
  if (Number.isFinite(qTid) && qTid > 0 && qTid !== auth.tenantId) {
    if (await canAccessTenantOwner(db, auth, qTid)) {
      return qTid;
    }
    return null;
  }
  return auth.tenantId;
}

export function registerFiscalTransportAndEcommerceRoutes(app: Express): void {
  // ── 1. Upload Bon Fiscal (PDF / Camera Photo) ────────────────────────────
  app.post(
    "/api/upload-fiscal-receipt",
    requireUserAuth,
    (req: Request, res: Response, next) => {
      receiptUpload.single("file")(req, res, (err: any) => {
        if (err) {
          res.status(400).json({ error: err?.message || "Fișier invalid." });
          return;
        }
        next();
      });
    },
    async (req: Request, res: Response) => {
      try {
        const auth = (req as any).fileAuth as FileAuthInfo | undefined;
        if (!auth?.tenantId || !auth?.accountId) {
          res.status(401).json({ error: "Neautentificat." });
          return;
        }
        const db = await getDb();
        if (!db) {
          res.status(500).json({ error: "Baza de date nu este disponibilă." });
          return;
        }

        if (auth.role !== "superadmin") {
          const memberRole = await getUserRole(auth.accountId, auth.tenantId);
          if (!memberRole || memberRole === "viewer") {
            res.status(403).json({
              error: "Contul cu rol viewer nu poate încărca documente.",
            });
            return;
          }
        }

        const file = req.file;
        if (!file || !file.buffer) {
          res.status(400).json({ error: "Niciun fișier încărcat." });
          return;
        }

        const safeOriginal = path
          .basename(file.originalname || "bon.jpg")
          .replace(/[^A-Za-z0-9._-]/g, "_")
          .slice(-100);
        const storedFilename = `t${auth.tenantId}-${Date.now()}-${safeOriginal}`;

        const clientReceiptDir = path.resolve(
          process.cwd(),
          "client/public/uploads/fiscal-receipts"
        );
        fs.mkdirSync(clientReceiptDir, { recursive: true });
        fs.writeFileSync(path.join(clientReceiptDir, storedFilename), file.buffer);

        const distPublicDir = path.resolve(process.cwd(), "dist/public");
        if (fs.existsSync(distPublicDir)) {
          const distReceiptDir = path.join(
            distPublicDir,
            "uploads/fiscal-receipts"
          );
          fs.mkdirSync(distReceiptDir, { recursive: true });
          fs.writeFileSync(path.join(distReceiptDir, storedFilename), file.buffer);
        }

        const ext = path.extname(safeOriginal).toLowerCase();
        const isPdf = ext === ".pdf" || file.mimetype === "application/pdf";
        const fileType = isPdf ? "pdf" : "image";
        const fileUrl = `/uploads/fiscal-receipts/${storedFilename}`;

        const [tenant] = await db
          .select({ cui: tenants.cui })
          .from(tenants)
          .where(eq(tenants.id, auth.tenantId))
          .limit(1);

        let extracted = extractReceiptMetadataFromText("", tenant?.cui);
        if (isPdf) {
          const pdfText = await extractPdfTextFromReceiptBuffer(file.buffer);
          extracted = extractReceiptMetadataFromText(pdfText, tenant?.cui);
        }

        res.json({
          fileUrl,
          fileName: file.originalname,
          fileType,
          extracted,
        });
      } catch (err: any) {
        res.status(500).json({
          error: err?.message || "Eroare la încărcarea bonului fiscal.",
        });
      }
    }
  );

  // ── 2. Protected Static Serving for /uploads/fiscal-receipts/:filename ───
  app.get(
    "/uploads/fiscal-receipts/:filename",
    requireFileAuth,
    async (req: Request, res: Response) => {
      try {
        const rawName = String(req.params.filename || "");
        if (
          !rawName ||
          rawName.includes("/") ||
          rawName.includes("\\") ||
          rawName.includes("..")
        ) {
          res.status(400).json({ error: "Nume fișier invalid." });
          return;
        }

        const db = await getDb();
        const auth = (req as any).fileAuth as FileAuthInfo | undefined;
        if (!db || !auth) {
          res.status(401).json({ error: "Neautentificat." });
          return;
        }

        const prefixMatch = rawName.match(/^t(\d+)-/);
        const ownerTenantId = prefixMatch ? parseInt(prefixMatch[1], 10) : NaN;
        if (!Number.isFinite(ownerTenantId) || ownerTenantId <= 0) {
          res.status(404).json({ error: "Fișierul nu a fost găsit." });
          return;
        }

        if (!(await canAccessTenantOwner(db, auth, ownerTenantId))) {
          res.status(404).json({ error: "Fișierul nu a fost găsit." });
          return;
        }

        const candidates = [
          path.resolve(process.cwd(), "dist/public/uploads/fiscal-receipts", rawName),
          path.resolve(process.cwd(), "client/public/uploads/fiscal-receipts", rawName),
        ];

        for (const candidate of candidates) {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            res.sendFile(candidate);
            return;
          }
        }
        res.status(404).json({ error: "Fișierul nu a fost găsit." });
      } catch {
        res.status(500).json({ error: "Eroare la citirea fișierului." });
      }
    }
  );

  // ── 3. PDF Routes (/api/pdf/decont-bonuri, nota-transfer, proces-verbal-inventar) ──
  const fiscalPdfRouter = express.Router();

  fiscalPdfRouter.get(
    "/decont-bonuri",
    requireFileAuth,
    async (req: Request, res: Response) => {
      try {
        const db = await getDb();
        if (!db) {
          res.status(500).json({ error: "DB indisponibilă." });
          return;
        }
        const tenantId = await resolveVerifiedTenantForFileRoute(req, db);
        if (!tenantId) {
          res.status(403).json({ error: "Acces interzis." });
          return;
        }
        const month = String(req.query.month || "all").trim();
        const pdfBuf = await generateExpenseReportPdfBuffer(db, tenantId, month);
        const disp = req.query.download === "1" ? "attachment" : "inline";
        const safeMonth = month.replace(/[^0-9A-Za-z_-]/g, "_");
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `${disp}; filename="Decont_Bonuri_${safeMonth}.pdf"`
        );
        res.send(pdfBuf);
      } catch (err: any) {
        res.status(500).json({ error: err?.message || "Eroare generare PDF decont." });
      }
    }
  );

  fiscalPdfRouter.get(
    "/nota-transfer/:id",
    requireFileAuth,
    async (req: Request, res: Response) => {
      try {
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id) || id <= 0) {
          res.status(400).json({ error: "ID invalid." });
          return;
        }
        const db = await getDb();
        if (!db) {
          res.status(500).json({ error: "DB indisponibilă." });
          return;
        }
        await ensureFiscalAndTransportTables(db);
        const [rows]: any = await db.execute(
          sql`SELECT tenantId, transferNumber FROM stockTransfers WHERE id = ${id} LIMIT 1`
        );
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) {
          res.status(404).json({ error: "Nota de transfer nu a fost găsită." });
          return;
        }
        const auth = (req as any).fileAuth as FileAuthInfo;
        const ownerTenantId = Number(row.tenantId);
        if (!(await canAccessTenantOwner(db, auth, ownerTenantId))) {
          res.status(404).json({ error: "Nota de transfer nu a fost găsită." });
          return;
        }

        const pdfBuf = await generateStockTransferPdfBuffer(db, ownerTenantId, id);
        const disp = req.query.download === "1" ? "attachment" : "inline";
        const safeNum = String(row.transferNumber || id).replace(/[^0-9A-Za-z_-]/g, "_");
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `${disp}; filename="Nota_Transfer_${safeNum}.pdf"`
        );
        res.send(pdfBuf);
      } catch (err: any) {
        res.status(500).json({ error: err?.message || "Eroare generare PDF transfer." });
      }
    }
  );

  fiscalPdfRouter.get(
    "/proces-verbal-inventar/:id",
    requireFileAuth,
    async (req: Request, res: Response) => {
      try {
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id) || id <= 0) {
          res.status(400).json({ error: "ID invalid." });
          return;
        }
        const db = await getDb();
        if (!db) {
          res.status(500).json({ error: "DB indisponibilă." });
          return;
        }
        await ensureFiscalAndTransportTables(db);
        const [rows]: any = await db.execute(
          sql`SELECT tenantId, sessionNumber FROM inventorySessions WHERE id = ${id} LIMIT 1`
        );
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) {
          res.status(404).json({ error: "Procesul-verbal nu a fost găsit." });
          return;
        }
        const auth = (req as any).fileAuth as FileAuthInfo;
        const ownerTenantId = Number(row.tenantId);
        if (!(await canAccessTenantOwner(db, auth, ownerTenantId))) {
          res.status(404).json({ error: "Procesul-verbal nu a fost găsit." });
          return;
        }

        const pdfBuf = await generateInventorySessionPdfBuffer(db, ownerTenantId, id);
        const disp = req.query.download === "1" ? "attachment" : "inline";
        const safeNum = String(row.sessionNumber || id).replace(/[^0-9A-Za-z_-]/g, "_");
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `${disp}; filename="PV_Inventar_${safeNum}.pdf"`
        );
        res.send(pdfBuf);
      } catch (err: any) {
        res.status(500).json({ error: err?.message || "Eroare generare PDF inventar." });
      }
    }
  );

  app.use("/api/pdf", fiscalPdfRouter);
  // Ensure fiscalPdfRouter precedes the catch-all requirePdfAccess router if registerPdfRoute was registered earlier
  const stack: any[] | undefined = (app as any)?._router?.stack;
  if (Array.isArray(stack) && stack.length >= 2) {
    const newlyAddedIdx = stack.length - 1;
    const firstApiPdfIdx = stack.findIndex(
      (layer, idx) =>
        idx < newlyAddedIdx &&
        layer?.name === "router" &&
        String(layer?.regexp || "").includes("api\\/pdf")
    );
    if (firstApiPdfIdx >= 0) {
      const [layer] = stack.splice(newlyAddedIdx, 1);
      stack.splice(firstApiPdfIdx, 0, layer);
    }
  }

  // ── 4. XLSX Export Routes ────────────────────────────────────────────────
  app.get(
    "/api/export/decont-bonuri.xlsx",
    requireFileAuth,
    async (req: Request, res: Response) => {
      try {
        const db = await getDb();
        if (!db) {
          res.status(500).json({ error: "DB indisponibilă." });
          return;
        }
        const tenantId = await resolveVerifiedTenantForFileRoute(req, db);
        if (!tenantId) {
          res.status(403).json({ error: "Acces interzis." });
          return;
        }
        const month = String(req.query.month || "all").trim();
        const xlsxBuf = await generateExpenseReportXlsxBuffer(db, tenantId, month);
        const safeMonth = month.replace(/[^0-9A-Za-z_-]/g, "_");
        res.setHeader(
          "Content-Type",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        );
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="Decont_Bonuri_${safeMonth}.xlsx"`
        );
        res.send(xlsxBuf);
      } catch (err: any) {
        res.status(500).json({ error: err?.message || "Eroare export Excel decont." });
      }
    }
  );

  app.get(
    "/api/export/proces-verbal-inventar/:id.xlsx",
    requireFileAuth,
    async (req: Request, res: Response) => {
      try {
        const id = parseInt(req.params.id, 10);
        if (!Number.isFinite(id) || id <= 0) {
          res.status(400).json({ error: "ID invalid." });
          return;
        }
        const db = await getDb();
        if (!db) {
          res.status(500).json({ error: "DB indisponibilă." });
          return;
        }
        await ensureFiscalAndTransportTables(db);
        const [rows]: any = await db.execute(
          sql`SELECT tenantId, sessionNumber FROM inventorySessions WHERE id = ${id} LIMIT 1`
        );
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) {
          res.status(404).json({ error: "Procesul-verbal nu a fost găsit." });
          return;
        }
        const auth = (req as any).fileAuth as FileAuthInfo;
        const ownerTenantId = Number(row.tenantId);
        if (!(await canAccessTenantOwner(db, auth, ownerTenantId))) {
          res.status(404).json({ error: "Procesul-verbal nu a fost găsit." });
          return;
        }

        const xlsxBuf = await generateInventorySessionXlsxBuffer(db, ownerTenantId, id);
        const safeNum = String(row.sessionNumber || id).replace(/[^0-9A-Za-z_-]/g, "_");
        res.setHeader(
          "Content-Type",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        );
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="PV_Inventar_${safeNum}.xlsx"`
        );
        res.send(xlsxBuf);
      } catch (err: any) {
        res.status(500).json({ error: err?.message || "Eroare export Excel inventar." });
      }
    }
  );

  // ── 5. WooCommerce & Shopify HMAC-Verified Webhooks ──────────────────────
  const handleEcommerceWebhook =
    (platform: "woocommerce" | "shopify") =>
    async (req: Request, res: Response) => {
      try {
        const token = String(req.params.webhookToken || "").trim();
        if (!token) {
          res.status(400).json({ error: "Token webhook lipsă." });
          return;
        }
        const db = await getDb();
        if (!db) {
          res.status(500).json({ error: "DB indisponibilă." });
          return;
        }
        await ensureFiscalAndTransportTables(db);

        const [connRows]: any = await db.execute(
          sql`SELECT * FROM ecommerceConnectors
              WHERE webhookToken = ${token} AND platform = ${platform}
              LIMIT 1`
        );
        const connector = Array.isArray(connRows) ? connRows[0] : null;
        if (!connector) {
          res.status(404).json({ error: "Conector necunoscut." });
          return;
        }
        if (Number(connector.isActive) !== 1) {
          res.status(403).json({ error: "Conectorul este dezactivat." });
          return;
        }

        const signature =
          platform === "woocommerce"
            ? String(req.headers["x-wc-webhook-signature"] || "")
            : String(req.headers["x-shopify-hmac-sha256"] || "");

        const rawPayload: Buffer | string =
          (req as any).rawBody ||
          (Buffer.isBuffer(req.body)
            ? req.body
            : typeof req.body === "string"
              ? req.body
              : JSON.stringify(req.body ?? {}));

        const validSig =
          platform === "woocommerce"
            ? verifyWooCommerceHmac(rawPayload, signature, String(connector.webhookSecret))
            : verifyShopifyHmac(rawPayload, signature, String(connector.webhookSecret));

        if (!validSig) {
          res.status(401).json({ error: "Semnătură HMAC invalidă." });
          return;
        }

        const parsedBody =
          typeof req.body === "object" && req.body !== null && !Buffer.isBuffer(req.body)
            ? req.body
            : JSON.parse(String(rawPayload));

        const outcome = await processIncomingEcommerceOrder(db, connector, parsedBody);
        if (!outcome.success) {
          res.status(422).json(outcome);
          return;
        }
        res.status(200).json(outcome);
      } catch (err: any) {
        res.status(500).json({
          error: err?.message || "Eroare procesare webhook e-Commerce.",
        });
      }
    };

  app.post("/api/webhooks/woocommerce/:webhookToken", handleEcommerceWebhook("woocommerce"));
  app.post("/api/webhooks/shopify/:webhookToken", handleEcommerceWebhook("shopify"));
}
