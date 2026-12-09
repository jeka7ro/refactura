import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import { protectedProcedure, router } from "./_core/trpc";
import { tenantOf } from "./tenant";
import { getDb, getUserRole } from "./db";
import { clients } from "../drizzle/schema";
import {
  ensureBillingAutomationTables,
  todayIsoBucharest,
  unwrapSqlRows,
} from "./billingAutomationService";
import {
  assertTariffClientBelongsToTenant,
  doesTariffMatchClient,
  ensureSubscriptionTariffsTables,
  formatTariffInvoiceDescription,
  getTariffByIdForTenant,
  listTenantSubscriptionTariffs,
  syncTariffsFromRealEmittedInvoices,
  unwrapSqlInsertId,
} from "./subscriptionTariffsService";

async function assertTariffsWriteAccess(ctx: any, tenantId: number) {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Neautentificat." });
  }
  if (ctx.user.role === "superadmin") return;
  const role = await getUserRole(ctx.user.id, tenantId);
  if (role === "viewer") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Contul cu rol de vizualizare (viewer) nu poate modifica tarifele de abonament.",
    });
  }
}

const tariffFrequencySchema = z
  .enum([
    "daily",
    "weekly",
    "biweekly",
    "monthly",
    "bimonthly",
    "quarterly",
    "semiannual",
    "yearly",
  ])
  .default("monthly");

const tariffInputSchema = z.object({
  clientId: z.number().nullable().optional(),
  clientName: z
    .string()
    .min(1, "Selectează sau introdu numele clientului.")
    .max(255),
  clientCUI: z.string().max(64).nullable().optional(),
  serviceName: z
    .string()
    .min(1, "Introdu denumirea serviciului / abonamentului.")
    .max(500),
  contractRef: z.string().max(255).nullable().optional(),
  quantity: z.number().positive("Cantitatea trebuie să fie mai mare ca 0."),
  unit: z.string().min(1).max(32).default("buc"),
  unitPrice: z.number().nonnegative("Prețul nu poate fi negativ."),
  tariffCurrency: z.enum(["EUR", "RON", "USD", "GBP"]).default("EUR"),
  billingCurrency: z.enum(["RON", "EUR", "USD", "GBP"]).default("RON"),
  vatRate: z.number().min(0).max(100).default(21),
  frequency: tariffFrequencySchema,
  billingDay: z.number().int().min(1).max(31).default(7),
  autoAppendPeriod: z.boolean().default(true),
  periodStyle: z
    .enum(["dash_period", "dash_abonament_period", "none"])
    .default("dash_period"),
  periodLanguage: z.enum(["ro", "en"]).default("ro"),
  isActive: z.boolean().default(true),
  notes: z.string().max(500).nullable().optional(),
});

export const subscriptionTariffsRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return [];
    const tenantId = tenantOf(ctx);
    const rows = await listTenantSubscriptionTariffs(db, tenantId);
    const today = todayIsoBucharest();
    return rows.map((r) => ({
      ...r,
      previewDescription: formatTariffInvoiceDescription(r, today),
    }));
  }),

  create: protectedProcedure
    .input(tariffInputSchema)
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertTariffsWriteAccess(ctx, tenantId);
      await ensureSubscriptionTariffsTables(db);
      await assertTariffClientBelongsToTenant(db, tenantId, input.clientId);

      const effectiveStyle = input.autoAppendPeriod
        ? input.periodStyle === "none"
          ? "dash_period"
          : input.periodStyle
        : "none";

      const res = await db.execute(sql`
        INSERT INTO clientSubscriptionTariffs (
          tenantId, clientId, clientName, clientCUI,
          serviceName, contractRef, quantity, unit,
          unitPrice, tariffCurrency, billingCurrency, vatRate,
          frequency, billingDay, autoAppendPeriod, periodStyle,
          periodLanguage, isActive, notes
        ) VALUES (
          ${tenantId},
          ${input.clientId ?? null},
          ${input.clientName.trim()},
          ${input.clientCUI?.trim() || null},
          ${input.serviceName.trim()},
          ${input.contractRef?.trim() || null},
          ${input.quantity.toFixed(2)},
          ${input.unit.trim() || "buc"},
          ${input.unitPrice.toFixed(4)},
          ${input.tariffCurrency},
          ${input.billingCurrency},
          ${input.vatRate.toFixed(2)},
          ${input.frequency},
          ${input.billingDay},
          ${input.autoAppendPeriod ? 1 : 0},
          ${effectiveStyle},
          ${input.periodLanguage},
          ${input.isActive ? 1 : 0},
          ${input.notes?.trim() || null}
        )
      `);

      return { id: unwrapSqlInsertId(res) };
    }),

  update: protectedProcedure
    .input(tariffInputSchema.extend({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertTariffsWriteAccess(ctx, tenantId);
      const existing = await getTariffByIdForTenant(db, tenantId, input.id);
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tariful de abonament nu a fost găsit.",
        });
      }
      await assertTariffClientBelongsToTenant(db, tenantId, input.clientId);

      const effectiveStyle = input.autoAppendPeriod
        ? input.periodStyle === "none"
          ? "dash_period"
          : input.periodStyle
        : "none";

      await db.execute(sql`
        UPDATE clientSubscriptionTariffs
        SET clientId = ${input.clientId ?? null},
            clientName = ${input.clientName.trim()},
            clientCUI = ${input.clientCUI?.trim() || null},
            serviceName = ${input.serviceName.trim()},
            contractRef = ${input.contractRef?.trim() || null},
            quantity = ${input.quantity.toFixed(2)},
            unit = ${input.unit.trim() || "buc"},
            unitPrice = ${input.unitPrice.toFixed(4)},
            tariffCurrency = ${input.tariffCurrency},
            billingCurrency = ${input.billingCurrency},
            vatRate = ${input.vatRate.toFixed(2)},
            frequency = ${input.frequency},
            billingDay = ${input.billingDay},
            autoAppendPeriod = ${input.autoAppendPeriod ? 1 : 0},
            periodStyle = ${effectiveStyle},
            periodLanguage = ${input.periodLanguage},
            isActive = ${input.isActive ? 1 : 0},
            notes = ${input.notes?.trim() || null}
        WHERE id = ${input.id} AND tenantId = ${tenantId}
      `);

      return { id: input.id };
    }),

  toggleActive: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertTariffsWriteAccess(ctx, tenantId);
      const existing = await getTariffByIdForTenant(db, tenantId, input.id);
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Tariful nu a fost găsit.",
        });
      }
      const nextActive = existing.isActive ? 0 : 1;
      await db.execute(sql`
        UPDATE clientSubscriptionTariffs
        SET isActive = ${nextActive}
        WHERE id = ${input.id} AND tenantId = ${tenantId}
      `);
      return { isActive: nextActive === 1 };
    }),

  delete: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertTariffsWriteAccess(ctx, tenantId);
      await ensureSubscriptionTariffsTables(db);
      await db.execute(sql`
        DELETE FROM clientSubscriptionTariffs
        WHERE id = ${input.id} AND tenantId = ${tenantId}
      `);
      return { deleted: true };
    }),

  syncFromInvoices: protectedProcedure.mutation(async ({ ctx }) => {
    const db = await getDb();
    if (!db) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Baza de date nu este disponibilă.",
      });
    }
    const tenantId = tenantOf(ctx);
    await assertTariffsWriteAccess(ctx, tenantId);
    return syncTariffsFromRealEmittedInvoices(db, tenantId, {
      onlyIfInitialNotSeeded: false,
    });
  }),

  syncClientToRecurringTemplate: protectedProcedure
    .input(
      z.object({
        clientId: z.number().nullable().optional(),
        clientCUI: z.string().nullable().optional(),
        clientName: z.string().min(1),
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
      await assertTariffsWriteAccess(ctx, tenantId);
      await ensureBillingAutomationTables(db);

      const allTariffs = await listTenantSubscriptionTariffs(db, tenantId);
      const clientTariffs = allTariffs.filter(
        (t) =>
          t.isActive &&
          doesTariffMatchClient(t, {
            clientId: input.clientId,
            clientCUI: input.clientCUI,
            clientName: input.clientName,
          })
      );

      if (clientTariffs.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Clientul nu are tarife active configurate.",
        });
      }

      const first = clientTariffs[0];
      let clientRecord: any = null;
      if (first.clientId) {
        const [found] = await db
          .select()
          .from(clients)
          .where(
            and(eq(clients.id, first.clientId), eq(clients.tenantId, tenantId))
          )
          .limit(1);
        clientRecord = found || null;
      }

      const today = todayIsoBucharest();
      const billingCurrency = first.billingCurrency || "RON";
      const lines = clientTariffs.map((t) => {
        const isForeign =
          t.tariffCurrency === "EUR" ||
          t.tariffCurrency === "USD" ||
          t.tariffCurrency === "GBP";
        return {
          tariffId: t.id,
          description: formatTariffInvoiceDescription(t, today),
          quantity: t.quantity,
          unit: t.unit,
          unitPrice: t.unitPrice,
          vatRate: t.vatRate,
          baseForeignCurrency:
            isForeign && billingCurrency === "RON" ? t.tariffCurrency : null,
          baseForeignPrice:
            isForeign && billingCurrency === "RON" ? t.unitPrice : null,
        };
      });

      const title =
        clientTariffs.length === 1
          ? first.serviceName
          : `Abonament ${first.clientName} (${clientTariffs.length} servicii)`;

      // Check if an active recurring template already exists for this client
      const existingTplRes = await db.execute(sql`
        SELECT *
        FROM recurringInvoiceTemplates
        WHERE tenantId = ${tenantId}
        ORDER BY id DESC
      `);
      const existingTpl = unwrapSqlRows<any>(existingTplRes).find((r) =>
        doesTariffMatchClient(
          {
            clientId: r.clientId ? Number(r.clientId) : null,
            clientCUI: r.clientCUI || null,
            clientName: r.clientName || "",
          },
          {
            clientId: first.clientId,
            clientCUI: first.clientCUI,
            clientName: first.clientName,
          }
        )
      );

      const linesJson = JSON.stringify(lines);
      if (existingTpl) {
        await db.execute(sql`
          UPDATE recurringInvoiceTemplates
          SET title = ${title},
              currency = ${billingCurrency},
              billInRonAtBnr = ${0},
              linesJson = ${linesJson},
              frequency = ${first.frequency},
              dayOfMonth = ${first.billingDay},
              isActive = 1
          WHERE id = ${Number(existingTpl.id)} AND tenantId = ${tenantId}
        `);
        return { templateId: Number(existingTpl.id), updated: true };
      }

      // Compute nextRunDate based on billingDay
      const [yrStr, moStr, dyStr] = today.split("-");
      let yr = parseInt(yrStr, 10);
      let mo = parseInt(moStr, 10);
      const curDay = parseInt(dyStr, 10);
      const targetDay = Math.min(28, Math.max(1, first.billingDay || 7));
      if (curDay > targetDay) {
        mo += 1;
        if (mo > 12) {
          mo = 1;
          yr += 1;
        }
      }
      const nextRunDate = `${yr}-${String(mo).padStart(2, "0")}-${String(targetDay).padStart(2, "0")}`;

      const insertRes = await db.execute(sql`
        INSERT INTO recurringInvoiceTemplates (
          tenantId, docKind, title, series,
          clientId, clientName, clientCUI, clientRegCom,
          clientAddress, clientCity, clientCountry, clientEmail,
          currency, billInRonAtBnr, linesJson,
          frequency, dayOfMonth, dueDays, nextRunDate,
          createAsDraft, autoSendEmail, isActive
        ) VALUES (
          ${tenantId},
          ${"invoice"},
          ${title},
          ${billingCurrency === "EUR" ? "INV" : "FACT"},
          ${first.clientId},
          ${clientRecord?.name || first.clientName},
          ${clientRecord?.cui || first.clientCUI || null},
          ${clientRecord?.regCom || null},
          ${clientRecord?.address || null},
          ${clientRecord?.city || null},
          ${clientRecord?.country || "RO"},
          ${clientRecord?.email || null},
          ${billingCurrency},
          ${0},
          ${linesJson},
          ${first.frequency},
          ${first.billingDay},
          ${15},
          ${nextRunDate},
          ${0},
          ${clientRecord?.email ? 1 : 0},
          ${1}
        )
      `);

      return { templateId: unwrapSqlInsertId(insertRes), updated: false };
    }),
});
