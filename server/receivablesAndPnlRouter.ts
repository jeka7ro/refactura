import type { Express, Request, Response } from "express";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure, router } from "./_core/trpc";
import { getDb, getUserRole } from "./db";
import {
  canAccessTenantOwner,
  requireFileAuth,
  resolveRequestTenant,
  type FileAuthInfo,
} from "./fileAuth";
import {
  ensureReceivablesAndPnlTables,
  generateClientReceivablePdfBuffer,
  getLiveManagerialPnl,
  listTenantReceivablesEscalation,
  recordReceivableCollectionAction,
  sendReceivableEmailNotice,
  syncSupplierPriceHikeSmartAlerts,
  type ReceivablePdfMode,
} from "./receivablesAndManagerialPnlService";
import { tenantOf } from "./tenant";
import { assertBankingAndPnlAccess } from "./webauthnPasskeysAndTeamService";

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

function sanitizeHeaderFilename(raw: string): string {
  return String(raw || "document.pdf").replace(/["\r\n]/g, "_");
}

export const receivablesAndPnlRouter = router({
  getPnlDashboard: protectedProcedure
    .input(
      z
        .object({
          year: z.number().int().min(2018).max(2100).optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      await assertBankingAndPnlAccess(ctx);
      const tenantId = tenantOf(ctx);
      const db = await requireDb();
      return getLiveManagerialPnl(db, tenantId, { year: input?.year });
    }),

  getReceivables: protectedProcedure.query(async ({ ctx }) => {
    const tenantId = tenantOf(ctx);
    const db = await requireDb();
    return listTenantReceivablesEscalation(db, tenantId);
  }),

  logCollectionAction: protectedProcedure
    .input(
      z.object({
        clientKey: z.string().min(1, "Cheia clientului este obligatorie").max(120),
        clientId: z.number().int().nullable().optional(),
        clientName: z.string().min(1).max(255),
        clientCui: z.string().max(32).nullable().optional(),
        stage: z
          .enum([
            "upcoming",
            "reminder",
            "balance_confirm",
            "late_notice",
            "summons",
          ])
          .or(z.string().min(1).max(32)),
        channel: z.enum(["email", "whatsapp", "pdf", "manual"]),
        docType: z
          .enum(["reminder", "balance_statement", "payment_summons"])
          .or(z.string().min(1).max(32)),
        invoiceCount: z.number().int().min(0).optional(),
        totalOpenRon: z.number().optional(),
        recipient: z.string().max(320).nullable().optional(),
        notes: z.string().max(2000).nullable().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return recordReceivableCollectionAction(db, tenantId, input);
    }),

  sendEmailNotice: protectedProcedure
    .input(
      z.object({
        clientKey: z.string().min(1, "Cheia clientului este obligatorie").max(120),
        toEmail: z
          .string()
          .trim()
          .email("Adresa de email este invalidă")
          .nullable()
          .optional(),
        docType: z
          .enum(["reminder", "balance_statement", "payment_summons"])
          .optional()
          .default("balance_statement"),
        customNotes: z.string().max(1500).nullable().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return sendReceivableEmailNotice(db, tenantId, input);
    }),

  syncHikeAlerts: protectedProcedure.mutation(async ({ ctx }) => {
    const tenantId = tenantOf(ctx);
    await assertWriteAccess(ctx, tenantId);
    const db = await requireDb();
    return syncSupplierPriceHikeSmartAlerts(db, tenantId);
  }),
});

async function handleReceivablePdfRequest(
  req: Request,
  res: Response,
  mode: ReceivablePdfMode
): Promise<void> {
  try {
    const auth = (req as any).fileAuth as FileAuthInfo | undefined;
    if (!auth) {
      res.status(401).json({ error: "Neautentificat." });
      return;
    }

    const db = await getDb();
    if (!db) {
      res.status(500).json({ error: "Baza de date nu este disponibilă." });
      return;
    }

    const tenantId = resolveRequestTenant(req);
    if (!tenantId || !(await canAccessTenantOwner(db, auth, tenantId))) {
      res.status(403).json({ error: "Acces interzis la firma solicitată." });
      return;
    }

    const clientKey = String(req.query.clientKey || "").trim();
    if (!clientKey) {
      res
        .status(400)
        .json({ error: "Parametrul clientKey este obligatoriu." });
      return;
    }

    await ensureReceivablesAndPnlTables(db);
    const { buffer, filename } = await generateClientReceivablePdfBuffer(
      db,
      tenantId,
      clientKey,
      mode
    );

    const isDownload =
      req.query.download === "1" || req.query.download === "true";
    const safeName = sanitizeHeaderFilename(filename);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `${isDownload ? "attachment" : "inline"}; filename="${safeName}"`
    );
    res.setHeader("Content-Length", buffer.length);
    res.send(buffer);
  } catch (err: any) {
    const status =
      err?.code === "NOT_FOUND"
        ? 404
        : err?.code === "BAD_REQUEST"
          ? 400
          : err?.code === "FORBIDDEN"
            ? 403
            : 500;
    if (!res.headersSent) {
      res.status(status).json({
        error:
          err?.message ||
          "Eroare la generarea documentului comercial PDF.",
      });
    }
  }
}

export function registerReceivablesPdfRoutes(app: Express): void {
  app.get(
    "/api/pdf/client-balance-statement",
    requireFileAuth,
    async (req: Request, res: Response) => {
      await handleReceivablePdfRequest(req, res, "balance_statement");
    }
  );

  app.get(
    "/api/pdf/client-payment-summons",
    requireFileAuth,
    async (req: Request, res: Response) => {
      await handleReceivablePdfRequest(req, res, "payment_summons");
    }
  );
}
