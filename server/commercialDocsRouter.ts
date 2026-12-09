import type { Express, Request, Response } from "express";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { protectedProcedure, router } from "./_core/trpc";
import { tenantOf } from "./tenant";
import { getDb, getUserRole } from "./db";
import {
  canAccessTenantOwner,
  requireFileAuth,
  type FileAuthInfo,
} from "./fileAuth";
import {
  autoConvertPaidProformasFromBank,
  cancelCashReceiptWithRegisterRollback,
  convertCommercialDocsToEmittedInvoice,
  createCashReceiptWithRegisterEntry,
  createCommercialDoc,
  createManualCashRegisterEntry,
  createStornoEmittedInvoice,
  deleteCommercialDoc,
  deleteManualCashRegisterEntry,
  ensureCommercialDocsTables,
  generateCashReceiptPdfBuffer,
  generateCashRegisterPdfBuffer,
  generateCashRegisterXlsxBuffer,
  generateCommercialDocPdfBuffer,
  getCashRegisterReport,
  getCommercialDocById,
  getNextCashReceiptNumber,
  getNextCommercialDocNumber,
  listCommercialDocs,
  listTenantCashReceipts,
  updateCommercialDoc,
  updateCommercialDocStatus,
} from "./commercialDocsService";

async function requireDb() {
  const db = await getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Baza de date nu este disponibilă.",
    });
  }
  return db;
}

async function assertWriteAccess(
  ctx: { user: { id: number; role: string } },
  tenantId: number
) {
  if (
    ctx.user.role !== "superadmin" &&
    (await getUserRole(ctx.user.id, tenantId)) === "viewer"
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Contul are rol doar de vizualizare și nu poate efectua modificări.",
    });
  }
}

const commercialDocLineSchema = z.object({
  description: z.string().min(1, "Descrierea este obligatorie"),
  quantity: z.number().positive("Cantitatea trebuie să fie pozitivă"),
  unit: z.string().optional().default("buc"),
  unitPrice: z.number().min(0, "Prețul unitar nu poate fi negativ"),
  vatRate: z.number().min(0).max(100).optional().default(21),
  lineOrder: z.number().int().optional(),
});

const commercialDocPayloadSchema = z.object({
  docType: z.enum(["proforma", "aviz"]),
  series: z.string().max(20).optional(),
  number: z.string().max(100).optional(),
  clientId: z.number().int().nullable().optional(),
  clientName: z.string().min(1, "Numele clientului este obligatoriu").max(255),
  clientCUI: z.string().max(32).nullable().optional(),
  clientRegCom: z.string().max(64).nullable().optional(),
  clientAddress: z.string().nullable().optional(),
  clientCity: z.string().max(100).nullable().optional(),
  clientCountry: z.string().max(10).nullable().optional().default("RO"),
  clientEmail: z.string().max(320).nullable().optional(),
  issueDate: z.string().min(1, "Data emiterii este obligatorie"),
  dueDate: z.string().nullable().optional(),
  validUntil: z.string().nullable().optional(),
  currency: z.string().max(10).optional().default("RON"),
  exchangeRate: z.number().positive().optional(),
  companyIBAN: z.string().max(64).nullable().optional(),
  companyBank: z.string().max(120).nullable().optional(),
  showPrices: z.boolean().optional().default(true),
  autoConvertOnPsd2: z.boolean().optional().default(true),
  delegateName: z.string().max(160).nullable().optional(),
  delegateIdCard: z.string().max(80).nullable().optional(),
  vehicleNumber: z.string().max(60).nullable().optional(),
  status: z
    .enum(["draft", "sent", "converted", "cancelled", "expired"])
    .optional()
    .default("sent"),
  notes: z.string().nullable().optional(),
  lines: z
    .array(commercialDocLineSchema)
    .min(1, "Adaugă cel puțin o poziție pe document"),
});

export const commercialDocsRouter = router({
  listDocs: protectedProcedure
    .input(
      z
        .object({
          docType: z.enum(["proforma", "aviz"]).optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await requireDb();
      return listCommercialDocs(db, tenantId, input?.docType);
    }),

  getDocById: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await requireDb();
      return getCommercialDocById(db, tenantId, input.id);
    }),

  nextDocNumber: protectedProcedure
    .input(
      z.object({
        docType: z.enum(["proforma", "aviz"]),
        series: z.string().max(20).optional(),
      })
    )
    .query(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await requireDb();
      return getNextCommercialDocNumber(
        db,
        tenantId,
        input.docType,
        input.series
      );
    }),

  createDoc: protectedProcedure
    .input(commercialDocPayloadSchema)
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return createCommercialDoc(db, tenantId, input);
    }),

  updateDoc: protectedProcedure
    .input(
      commercialDocPayloadSchema.extend({
        id: z.number().int().positive(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      const { id, ...payload } = input;
      return updateCommercialDoc(db, tenantId, id, payload);
    }),

  updateDocStatus: protectedProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        status: z.enum(["draft", "sent", "converted", "cancelled", "expired"]),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return updateCommercialDocStatus(db, tenantId, input.id, input.status);
    }),

  deleteDoc: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return deleteCommercialDoc(db, tenantId, input.id);
    }),

  convertToInvoice: protectedProcedure
    .input(
      z.object({
        documentIds: z.array(z.number().int().positive()).min(1),
        series: z.string().max(20).optional(),
        issueDate: z.string().optional(),
        dueDays: z.number().int().min(0).max(365).optional(),
        markPaid: z.boolean().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return convertCommercialDocsToEmittedInvoice(db, tenantId, input);
    }),

  autoConvertPaidProformas: protectedProcedure.mutation(async ({ ctx }) => {
    const tenantId = tenantOf(ctx);
    await assertWriteAccess(ctx, tenantId);
    const db = await requireDb();
    return autoConvertPaidProformasFromBank(db, tenantId);
  }),

  stornoEmittedInvoice: protectedProcedure
    .input(
      z.object({
        emittedInvoiceId: z.number().int().positive(),
        series: z.string().max(20).optional(),
        issueDate: z.string().optional(),
        partialLines: z
          .array(
            z.object({
              lineId: z.number().int().positive(),
              quantityToStorno: z.number().positive(),
            })
          )
          .optional(),
        reason: z.string().max(500).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return createStornoEmittedInvoice(db, tenantId, input);
    }),

  listCashReceipts: protectedProcedure
    .input(
      z
        .object({
          month: z.string().optional(),
          currency: z.string().optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await requireDb();
      const all = await listTenantCashReceipts(db, tenantId);
      return all.filter((r) => {
        if (
          input?.currency &&
          input.currency !== "all" &&
          r.currency !== input.currency.toUpperCase()
        ) {
          return false;
        }
        if (
          input?.month &&
          input.month !== "all" &&
          /^\d{4}-\d{2}$/.test(input.month) &&
          !r.receiptDate.startsWith(input.month)
        ) {
          return false;
        }
        return true;
      });
    }),

  nextReceiptNumber: protectedProcedure
    .input(
      z
        .object({
          series: z.string().max(20).optional().default("CHIT"),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await requireDb();
      return getNextCashReceiptNumber(db, tenantId, input?.series || "CHIT");
    }),

  createCashReceipt: protectedProcedure
    .input(
      z.object({
        series: z.string().max(20).optional().default("CHIT"),
        number: z.string().max(100).optional(),
        emittedInvoiceId: z.number().int().positive().nullable().optional(),
        invoiceNumber: z.string().max(100).nullable().optional(),
        clientId: z.number().int().positive().nullable().optional(),
        clientName: z.string().min(1, "Numele clientului este obligatoriu").max(255),
        clientCUI: z.string().max(32).nullable().optional(),
        clientAddress: z.string().nullable().optional(),
        receiptDate: z.string().min(1, "Data chitanței este obligatorie"),
        amount: z.number().positive("Suma trebuie să fie pozitivă"),
        currency: z.string().max(10).optional().default("RON"),
        description: z.string().max(500).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return createCashReceiptWithRegisterEntry(db, tenantId, input);
    }),

  cancelCashReceipt: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return cancelCashReceiptWithRegisterRollback(db, tenantId, input.id);
    }),

  listCashRegister: protectedProcedure
    .input(
      z
        .object({
          month: z.string().optional(),
          currency: z.string().optional().default("RON"),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await requireDb();
      return getCashRegisterReport(db, tenantId, {
        month: input?.month,
        currency: input?.currency || "RON",
      });
    }),

  createCashRegisterEntry: protectedProcedure
    .input(
      z.object({
        entryDate: z.string().min(1, "Data operațiunii este obligatorie"),
        direction: z.enum(["in", "out"]).optional(),
        docType: z.enum([
          "chitanta",
          "bon_fiscal",
          "dispozitie_plata",
          "dispozitie_incasare",
          "depunere_banca",
          "ridicare_banca",
        ]),
        docNumber: z.string().min(1, "Numărul documentului este obligatoriu").max(100),
        partnerName: z.string().max(255).nullable().optional(),
        partnerCui: z.string().max(32).nullable().optional(),
        description: z.string().min(1, "Explicația este obligatorie").max(500),
        amount: z.number().positive("Suma trebuie să fie pozitivă"),
        currency: z.string().max(10).optional().default("RON"),
        emittedInvoiceId: z.number().int().positive().nullable().optional(),
        receivedInvoiceId: z.number().int().positive().nullable().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return createManualCashRegisterEntry(db, tenantId, input);
    }),

  deleteCashRegisterEntry: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return deleteManualCashRegisterEntry(db, tenantId, input.id);
    }),
});

function sanitizeHeaderFilename(raw: string): string {
  return String(raw || "Document")
    .replace(/["\r\n]/g, "_")
    .replace(/[^A-Za-z0-9._-]/g, "_");
}

async function resolveAuthorizedTenantForFile(
  req: Request,
  res: Response
): Promise<{ db: any; tenantId: number } | null> {
  const auth = (req as any).fileAuth as FileAuthInfo | undefined;
  if (!auth) {
    res.status(401).json({ error: "Neautentificat." });
    return null;
  }

  const db = await getDb();
  if (!db) {
    res.status(500).json({ error: "Baza de date indisponibilă." });
    return null;
  }

  const rawQueryTenant = req.query?.tenantId;
  const requestedTenantId =
    rawQueryTenant !== undefined
      ? parseInt(String(rawQueryTenant), 10)
      : auth.tenantId;
  const targetTenantId =
    Number.isFinite(requestedTenantId) && requestedTenantId > 0
      ? requestedTenantId
      : auth.tenantId;

  if (!targetTenantId || !(await canAccessTenantOwner(db, auth, targetTenantId))) {
    res.status(403).json({ error: "Acces interzis la firma solicitată." });
    return null;
  }

  await ensureCommercialDocsTables(db);
  return { db, tenantId: targetTenantId };
}

export function registerCommercialDocsPdfRoutes(app: Express): void {
  app.get(
    "/api/pdf/commercial-doc/:id",
    requireFileAuth,
    async (req: Request, res: Response) => {
      try {
        const docId = parseInt(String(req.params.id || ""), 10);
        if (!Number.isFinite(docId) || docId <= 0) {
          res.status(400).json({ error: "ID document invalid." });
          return;
        }

        const resolved = await resolveAuthorizedTenantForFile(req, res);
        if (!resolved) return;
        const { db, tenantId } = resolved;

        const docMeta = await getCommercialDocById(db, tenantId, docId);
        const pdfBuffer = await generateCommercialDocPdfBuffer(
          db,
          tenantId,
          docId
        );

        const isDownload =
          req.query.download === "1" || req.query.download === "true";
        const prefix = docMeta.docType === "aviz" ? "Aviz" : "Proforma";
        const filename = sanitizeHeaderFilename(
          `${prefix}_${docMeta.number}.pdf`
        );

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `${isDownload ? "attachment" : "inline"}; filename="${filename}"`
        );
        res.send(pdfBuffer);
      } catch (err: any) {
        const status = err?.code === "NOT_FOUND" ? 404 : 500;
        if (!res.headersSent) {
          res
            .status(status)
            .json({ error: err?.message || "Eroare la generarea PDF-ului." });
        }
      }
    }
  );

  app.get(
    "/api/pdf/chitanta/:id",
    requireFileAuth,
    async (req: Request, res: Response) => {
      try {
        const receiptId = parseInt(String(req.params.id || ""), 10);
        if (!Number.isFinite(receiptId) || receiptId <= 0) {
          res.status(400).json({ error: "ID chitanță invalid." });
          return;
        }

        const resolved = await resolveAuthorizedTenantForFile(req, res);
        if (!resolved) return;
        const { db, tenantId } = resolved;

        const checkRes = await db.execute(
          sql`SELECT number FROM cashReceipts WHERE tenantId = ${tenantId} AND id = ${receiptId} LIMIT 1`
        );
        const rows = Array.isArray(checkRes?.[0])
          ? checkRes[0]
          : Array.isArray(checkRes)
            ? checkRes
            : [];
        if (!rows[0]) {
          res.status(404).json({ error: "Chitanța nu a fost găsită." });
          return;
        }

        const includeInvoiceCopy =
          req.query.combined === "1" || req.query.combined === "true";
        const pdfBuffer = await generateCashReceiptPdfBuffer(
          db,
          tenantId,
          receiptId,
          { includeInvoiceCopy }
        );

        const isDownload =
          req.query.download === "1" || req.query.download === "true";
        const prefix = includeInvoiceCopy ? "Factura_Chitanta" : "Chitanta";
        const filename = sanitizeHeaderFilename(
          `${prefix}_${rows[0].number}.pdf`
        );

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `${isDownload ? "attachment" : "inline"}; filename="${filename}"`
        );
        res.send(pdfBuffer);
      } catch (err: any) {
        const status = err?.code === "NOT_FOUND" ? 404 : 500;
        if (!res.headersSent) {
          res
            .status(status)
            .json({ error: err?.message || "Eroare la generarea chitanței PDF." });
        }
      }
    }
  );

  app.get(
    "/api/pdf/registru-casa",
    requireFileAuth,
    async (req: Request, res: Response) => {
      try {
        const resolved = await resolveAuthorizedTenantForFile(req, res);
        if (!resolved) return;
        const { db, tenantId } = resolved;

        const rawMonth = String(req.query.month || "");
        const month = /^\d{4}-\d{2}$/.test(rawMonth)
          ? rawMonth
          : new Date().toISOString().slice(0, 7);
        const currency =
          String(req.query.currency || "RON")
            .trim()
            .toUpperCase() || "RON";

        const pdfBuffer = await generateCashRegisterPdfBuffer(
          db,
          tenantId,
          month,
          currency
        );

        const isDownload =
          req.query.download === "1" || req.query.download === "true";
        const filename = sanitizeHeaderFilename(
          `Registru_Casa_${month}_${currency}.pdf`
        );

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `${isDownload ? "attachment" : "inline"}; filename="${filename}"`
        );
        res.send(pdfBuffer);
      } catch (err: any) {
        if (!res.headersSent) {
          res.status(500).json({
            error: err?.message || "Eroare la generarea Registrului de Casă PDF.",
          });
        }
      }
    }
  );

  app.get(
    "/api/export/registru-casa.xlsx",
    requireFileAuth,
    async (req: Request, res: Response) => {
      try {
        const resolved = await resolveAuthorizedTenantForFile(req, res);
        if (!resolved) return;
        const { db, tenantId } = resolved;

        const rawMonth = String(req.query.month || "");
        const month = /^\d{4}-\d{2}$/.test(rawMonth)
          ? rawMonth
          : new Date().toISOString().slice(0, 7);
        const currency =
          String(req.query.currency || "RON")
            .trim()
            .toUpperCase() || "RON";

        const xlsxBuffer = await generateCashRegisterXlsxBuffer(
          db,
          tenantId,
          month,
          currency
        );

        const filename = sanitizeHeaderFilename(
          `Registru_Casa_${month}_${currency}.xlsx`
        );
        res.setHeader(
          "Content-Type",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        );
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${filename}"`
        );
        res.send(xlsxBuffer);
      } catch (err: any) {
        if (!res.headersSent) {
          res.status(500).json({
            error:
              err?.message || "Eroare la exportul Registrului de Casă în Excel.",
          });
        }
      }
    }
  );
}
