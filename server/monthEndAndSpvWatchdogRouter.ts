import type { Express, Request, Response } from "express";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure, router } from "./_core/trpc";
import { getDb, getUserRole } from "./db";
import { requireFileAuth, resolveRequestTenant } from "./fileAuth";
import {
  buildMonthEndAccountingZipBuffer,
  evaluateMonthEndClosing,
  listSpvFiveDayWatchdog,
  setAccountingMonthClosureStatus,
  syncTenantSpvDeadlineSmartAlerts,
} from "./monthEndClosingAndSpvWatchdogService";
import { tenantOf } from "./tenant";

async function assertTenantWriteAccess(
  ctx: { user?: { id: number; role?: string | null } | null },
  tenantId: number
): Promise<void> {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Neautentificat." });
  }
  if (ctx.user.role === "superadmin") return;
  const role = await getUserRole(ctx.user.id, tenantId);
  if (!role || role === "viewer") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Contul are rol doar de vizualizare (viewer) și nu poate efectua modificări.",
    });
  }
}

function safeAttachmentFilename(raw: string): string {
  return String(raw || "Dosar_Contabil.zip").replace(/["\r\n]/g, "_");
}

export const monthEndAndSpvWatchdogRouter = router({
  getMonthClosing: protectedProcedure
    .input(
      z
        .object({
          monthKey: z
            .string()
            .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
            .optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      return evaluateMonthEndClosing(db, tenantId, input?.monthKey);
    }),

  setMonthStatus: protectedProcedure
    .input(
      z.object({
        monthKey: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
        action: z.enum(["close", "reopen"]),
        notes: z.string().max(2000).nullable().optional(),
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
      await assertTenantWriteAccess(ctx, tenantId);

      return setAccountingMonthClosureStatus(db, tenantId, {
        monthKey: input.monthKey,
        action: input.action,
        notes: input.notes ?? null,
        userEmail: ctx.user?.email || ctx.user?.name || null,
      });
    }),

  getSpvWatchdog: protectedProcedure
    .input(
      z
        .object({
          syncAlerts: z.boolean().optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      if (input?.syncAlerts !== false) {
        await syncTenantSpvDeadlineSmartAlerts(db, tenantId).catch(() => {});
      }
      return listSpvFiveDayWatchdog(db, tenantId);
    }),
});

export function registerMonthEndZipRoutes(app: Express): void {
  app.get(
    "/api/accounting/month-dossier-zip/:monthKey",
    requireFileAuth,
    async (req: Request, res: Response) => {
      try {
        const rawMonthKey = String(req.params.monthKey || "").trim();
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(rawMonthKey)) {
          res.status(400).json({
            error: "Parametrul monthKey trebuie să fie în format YYYY-MM.",
          });
          return;
        }

        const db = await getDb();
        if (!db) {
          res.status(500).json({ error: "Baza de date nu este disponibilă." });
          return;
        }

        const tenantId = resolveRequestTenant(req);
        if (!Number.isFinite(tenantId) || tenantId <= 0) {
          res.status(403).json({ error: "Firmă activă invalidă." });
          return;
        }

        const { buffer, filename, stats } =
          await buildMonthEndAccountingZipBuffer(db, tenantId, rawMonthKey);

        res.setHeader("Content-Type", "application/zip");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${safeAttachmentFilename(filename)}"`
        );
        res.setHeader("Content-Length", String(buffer.length));
        res.setHeader("X-Dossier-Files-Count", String(stats.filesAdded));
        res.setHeader("Cache-Control", "no-store");
        res.status(200).send(buffer);
      } catch (err: any) {
        console.error(
          "[MonthEndZip] Failed to generate monthly dossier ZIP:",
          err?.message || err
        );
        res.status(500).json({
          error:
            err?.message ||
            "Eroare la generarea dosarului contabil lunar (.zip).",
        });
      }
    }
  );
}
