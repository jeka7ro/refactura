import express, { type Express, type Request, type Response } from "express";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { protectedProcedure, router } from "./_core/trpc";
import { tenantOf, parseSettingsJson } from "./tenant";
import { getDb, getUserRole } from "./db";
import {
  bankStatements,
  clients,
  emittedInvoices,
  invoiceArchive,
  tenants,
} from "../drizzle/schema";
import {
  addDaysIso,
  buildEpcQrPayload,
  createStripeCheckoutLinkForInvoice,
  deleteInvoicePayment,
  diffDaysIso,
  ensureBillingAutomationTables,
  executeRecurringTemplateNow,
  extractSupplierIbanFromUblXml,
  generateIso20022Pain001Xml,
  generatePaymentQrDataUrl,
  generateSupplierBatchCsv,
  getInvoicePaymentsForTarget,
  getOwnerOverdueAlertConfig,
  getTenantPaymentProgressMap,
  normalizeIban,
  normalizeIsoDate,
  normalizeOverdueDaysCsv,
  parseRecurringTemplateLines,
  recordPartialOrFullInvoicePayment,
  resolveTenantDefaultIban,
  scanTenantUnpaidOverdueAndUpcomingInvoices,
  sendManualPaymentReminder,
  sendOwnerOverdueDigestNow,
  syncTenantOverdueSmartAlerts,
  todayIsoBucharest,
  unwrapSqlInsertId,
  unwrapSqlRows,
  verifyStripeWebhookSignature,
} from "./billingAutomationService";

async function assertBillingWriteAccess(ctx: any, tenantId: number) {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Neautentificat." });
  }
  if (ctx.user.role === "superadmin") return;
  const memberRole = await getUserRole(ctx.user.id, tenantId);
  if (memberRole === "viewer") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Contul are rol doar de vizualizare (viewer) și nu poate efectua modificări financiare.",
    });
  }
}

function maskSecretKey(raw?: string | null): string {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (s.length <= 10) return "••••••••";
  return `${s.slice(0, 7)}••••••••${s.slice(-4)}`;
}

function resolveRequestOrigin(req: any, explicitOrigin?: string | null): string {
  if (
    explicitOrigin &&
    /^https?:\/\/[A-Za-z0-9._:-]+$/i.test(explicitOrigin.trim())
  ) {
    return explicitOrigin.trim().replace(/\/+$/, "");
  }
  const proto =
    String(req?.headers?.["x-forwarded-proto"] || "")
      .split(",")[0]
      .trim() || "https";
  const host =
    String(
      req?.headers?.["x-forwarded-host"] || req?.headers?.host || "facturaspv.ro"
    )
      .split(",")[0]
      .trim() || "facturaspv.ro";
  return `${proto}://${host}`;
}

function computeTemplateAmounts(lines: Array<{
  quantity: number;
  unitPrice: number;
  vatRate: number;
}>) {
  let subtotal = 0;
  let totalVAT = 0;
  for (const l of lines) {
    const net =
      Math.round((Number(l.quantity) || 0) * (Number(l.unitPrice) || 0) * 100) /
      100;
    const vat =
      Math.round(net * ((Number(l.vatRate ?? 21) || 0) / 100) * 100) / 100;
    subtotal = Math.round((subtotal + net) * 100) / 100;
    totalVAT = Math.round((totalVAT + vat) * 100) / 100;
  }
  return {
    subtotal,
    totalVAT,
    total: Math.round((subtotal + totalVAT) * 100) / 100,
  };
}

const recurringLineSchema = z.object({
  tariffId: z.number().int().positive().nullable().optional(),
  description: z.string().min(1, "Descrierea liniei este obligatorie."),
  quantity: z.number().positive(),
  unitPrice: z.number().nonnegative(),
  unit: z.string().default("buc"),
  vatRate: z.number().min(0).max(100).default(21),
  baseForeignCurrency: z.enum(["EUR", "USD", "GBP"]).nullable().optional(),
  baseForeignPrice: z.number().positive().nullable().optional(),
});

const recurringInputSchema = z.object({
  docKind: z.enum(["invoice", "proforma"]).default("invoice"),
  title: z.string().min(1, "Titlul abonamentului este obligatoriu.").max(200),
  series: z.string().min(1).max(20).default("FACT"),
  clientId: z.number().nullable().optional(),
  clientName: z.string().min(1, "Selectează sau introdu numele clientului.").max(255),
  clientCUI: z.string().max(32).nullable().optional(),
  clientRegCom: z.string().max(64).nullable().optional(),
  clientAddress: z.string().nullable().optional(),
  clientCity: z.string().max(100).nullable().optional(),
  clientCountry: z.string().max(10).default("RO"),
  clientEmail: z.string().max(320).nullable().optional(),
  currency: z.string().max(10).default("RON"),
  billInRonAtBnr: z.boolean().default(false),
  lines: z
    .array(recurringLineSchema)
    .min(1, "Adaugă cel puțin un produs sau serviciu."),
  frequency: z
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
    .default("monthly"),
  dayOfMonth: z.number().int().min(1).max(31).default(1),
  dueDays: z.number().int().min(0).max(365).default(15),
  nextRunDate: z.string().min(8),
  endDate: z.string().nullable().optional(),
  createAsDraft: z.boolean().default(false),
  autoSendEmail: z.boolean().default(false),
  isActive: z.boolean().default(true),
  notes: z.string().nullable().optional(),
});

function extractSupplierKey(cui?: string | null, name?: string | null): string {
  const cleanCui = String(cui || "")
    .trim()
    .toUpperCase()
    .replace(/^RO/i, "")
    .replace(/[^A-Z0-9]/g, "");
  if (cleanCui) return `CUI:${cleanCui}`;
  const cleanName = String(name || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  return cleanName ? `NAME:${cleanName}` : "";
}

export const billingAutomationRouter = router({
  // ─── 1. Facturi & Proforme Recurente ────────────────────────────────────────
  listRecurring: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return [];
    const tenantId = tenantOf(ctx);
    await ensureBillingAutomationTables(db);

    const res = await db.execute(sql`
      SELECT *
      FROM recurringInvoiceTemplates
      WHERE tenantId = ${tenantId}
      ORDER BY isActive DESC, nextRunDate ASC, id DESC
    `);

    return unwrapSqlRows<any>(res).map((row) => {
      const lines = parseRecurringTemplateLines(row.linesJson);
      const amounts = computeTemplateAmounts(lines);
      return {
        id: Number(row.id),
        tenantId: Number(row.tenantId),
        docKind: (row.docKind === "proforma" ? "proforma" : "invoice") as
          | "invoice"
          | "proforma",
        title: String(row.title || ""),
        series: String(row.series || "FACT"),
        clientId: row.clientId ? Number(row.clientId) : null,
        clientName: String(row.clientName || ""),
        clientCUI: row.clientCUI ? String(row.clientCUI) : null,
        clientRegCom: row.clientRegCom ? String(row.clientRegCom) : null,
        clientAddress: row.clientAddress ? String(row.clientAddress) : null,
        clientCity: row.clientCity ? String(row.clientCity) : null,
        clientCountry: String(row.clientCountry || "RO"),
        clientEmail: row.clientEmail ? String(row.clientEmail) : null,
        currency: String(row.currency || "RON").toUpperCase(),
        billInRonAtBnr: Number(row.billInRonAtBnr || 0) === 1,
        lines,
        subtotal: amounts.subtotal,
        totalVAT: amounts.totalVAT,
        total: amounts.total,
        frequency: String(row.frequency || "monthly") as
          | "daily"
          | "weekly"
          | "biweekly"
          | "monthly"
          | "bimonthly"
          | "quarterly"
          | "semiannual"
          | "yearly",
        dayOfMonth: Number(row.dayOfMonth ?? 1),
        dueDays: Number(row.dueDays ?? 15),
        nextRunDate: String(row.nextRunDate || ""),
        endDate: row.endDate ? String(row.endDate) : null,
        createAsDraft: Number(row.createAsDraft || 0) === 1,
        autoSendEmail: Number(row.autoSendEmail || 0) === 1,
        isActive: Number(row.isActive ?? 1) === 1,
        lastRunAt: row.lastRunAt || null,
        lastGeneratedId: row.lastGeneratedId ? Number(row.lastGeneratedId) : null,
        lastGeneratedNumber: row.lastGeneratedNumber
          ? String(row.lastGeneratedNumber)
          : null,
        runsCount: Number(row.runsCount || 0),
        notes: row.notes ? String(row.notes) : null,
      };
    });
  }),

  createRecurring: protectedProcedure
    .input(recurringInputSchema)
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertBillingWriteAccess(ctx, tenantId);
      await ensureBillingAutomationTables(db);

      if (input.clientId) {
        const [ownedClient] = await db
          .select({ id: clients.id })
          .from(clients)
          .where(
            and(eq(clients.id, input.clientId), eq(clients.tenantId, tenantId))
          )
          .limit(1);
        if (!ownedClient) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Clientul selectat nu aparține firmei curente.",
          });
        }
      }

      const nextRunDate = normalizeIsoDate(input.nextRunDate);
      const endDate =
        input.endDate && input.endDate.trim()
          ? normalizeIsoDate(input.endDate)
          : null;
      const linesJson = JSON.stringify(input.lines);

      const insertRes = await db.execute(sql`
        INSERT INTO recurringInvoiceTemplates (
          tenantId, docKind, title, series, clientId, clientName, clientCUI,
          clientRegCom, clientAddress, clientCity, clientCountry, clientEmail,
          currency, billInRonAtBnr, linesJson, frequency, dayOfMonth, dueDays,
          nextRunDate, endDate, createAsDraft, autoSendEmail, isActive, notes
        ) VALUES (
          ${tenantId},
          ${input.docKind},
          ${input.title.trim()},
          ${input.series.trim().toUpperCase()},
          ${input.clientId ?? null},
          ${input.clientName.trim()},
          ${input.clientCUI?.trim() || null},
          ${input.clientRegCom?.trim() || null},
          ${input.clientAddress?.trim() || null},
          ${input.clientCity?.trim() || null},
          ${(input.clientCountry || "RO").trim().toUpperCase()},
          ${input.clientEmail?.trim() || null},
          ${(input.currency || "RON").trim().toUpperCase()},
          ${input.billInRonAtBnr ? 1 : 0},
          ${linesJson},
          ${input.frequency},
          ${input.dayOfMonth},
          ${input.dueDays},
          ${nextRunDate},
          ${endDate},
          ${input.createAsDraft ? 1 : 0},
          ${input.autoSendEmail ? 1 : 0},
          ${input.isActive ? 1 : 0},
          ${input.notes?.trim() || null}
        )
      `);

      return { id: unwrapSqlInsertId(insertRes), success: true };
    }),

  updateRecurring: protectedProcedure
    .input(recurringInputSchema.extend({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertBillingWriteAccess(ctx, tenantId);
      await ensureBillingAutomationTables(db);

      const existingRes = await db.execute(sql`
        SELECT id FROM recurringInvoiceTemplates
        WHERE id = ${input.id} AND tenantId = ${tenantId}
        LIMIT 1
      `);
      if (unwrapSqlRows(existingRes).length === 0) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Abonamentul recurent nu a fost găsit.",
        });
      }

      if (input.clientId) {
        const [ownedClient] = await db
          .select({ id: clients.id })
          .from(clients)
          .where(
            and(eq(clients.id, input.clientId), eq(clients.tenantId, tenantId))
          )
          .limit(1);
        if (!ownedClient) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Clientul selectat nu aparține firmei curente.",
          });
        }
      }

      const nextRunDate = normalizeIsoDate(input.nextRunDate);
      const endDate =
        input.endDate && input.endDate.trim()
          ? normalizeIsoDate(input.endDate)
          : null;
      const linesJson = JSON.stringify(input.lines);

      await db.execute(sql`
        UPDATE recurringInvoiceTemplates
        SET docKind = ${input.docKind},
            title = ${input.title.trim()},
            series = ${input.series.trim().toUpperCase()},
            clientId = ${input.clientId ?? null},
            clientName = ${input.clientName.trim()},
            clientCUI = ${input.clientCUI?.trim() || null},
            clientRegCom = ${input.clientRegCom?.trim() || null},
            clientAddress = ${input.clientAddress?.trim() || null},
            clientCity = ${input.clientCity?.trim() || null},
            clientCountry = ${(input.clientCountry || "RO").trim().toUpperCase()},
            clientEmail = ${input.clientEmail?.trim() || null},
            currency = ${(input.currency || "RON").trim().toUpperCase()},
            billInRonAtBnr = ${input.billInRonAtBnr ? 1 : 0},
            linesJson = ${linesJson},
            frequency = ${input.frequency},
            dayOfMonth = ${input.dayOfMonth},
            dueDays = ${input.dueDays},
            nextRunDate = ${nextRunDate},
            endDate = ${endDate},
            createAsDraft = ${input.createAsDraft ? 1 : 0},
            autoSendEmail = ${input.autoSendEmail ? 1 : 0},
            isActive = ${input.isActive ? 1 : 0},
            notes = ${input.notes?.trim() || null}
        WHERE id = ${input.id} AND tenantId = ${tenantId}
      `);

      return { id: input.id, success: true };
    }),

  toggleRecurring: protectedProcedure
    .input(z.object({ id: z.number(), isActive: z.boolean().optional() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertBillingWriteAccess(ctx, tenantId);
      await ensureBillingAutomationTables(db);

      const res = await db.execute(sql`
        SELECT id, isActive FROM recurringInvoiceTemplates
        WHERE id = ${input.id} AND tenantId = ${tenantId}
        LIMIT 1
      `);
      const row = unwrapSqlRows<any>(res)[0];
      if (!row) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Abonamentul recurent nu a fost găsit.",
        });
      }

      const nextActive =
        typeof input.isActive === "boolean"
          ? input.isActive
            ? 1
            : 0
          : Number(row.isActive) === 1
            ? 0
            : 1;

      await db.execute(sql`
        UPDATE recurringInvoiceTemplates
        SET isActive = ${nextActive}
        WHERE id = ${input.id} AND tenantId = ${tenantId}
      `);

      return { id: input.id, isActive: nextActive === 1 };
    }),

  deleteRecurring: protectedProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertBillingWriteAccess(ctx, tenantId);
      await ensureBillingAutomationTables(db);

      await db.execute(sql`
        DELETE FROM recurringInvoiceTemplates
        WHERE id = ${input.id} AND tenantId = ${tenantId}
      `);

      return { deleted: true };
    }),

  runRecurringNow: protectedProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertBillingWriteAccess(ctx, tenantId);
      return executeRecurringTemplateNow(db, tenantId, input.id);
    }),

  // ─── 2. Încasări & Plăți Parțiale / QR / Stripe ─────────────────────────────
  getInvoicePayments: protectedProcedure
    .input(
      z.object({
        targetType: z.enum(["emitted", "received"]),
        targetId: z.number(),
      })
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
      return getInvoicePaymentsForTarget(
        db,
        tenantId,
        input.targetType,
        input.targetId
      );
    }),

  getPaymentProgressMap: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return {};
    const tenantId = tenantOf(ctx);
    return getTenantPaymentProgressMap(db, tenantId);
  }),

  addInvoicePayment: protectedProcedure
    .input(
      z.object({
        targetType: z.enum(["emitted", "received"]),
        targetId: z.number(),
        paymentDate: z.string(),
        amount: z.number().positive(),
        currency: z.string().optional(),
        method: z
          .enum(["bank", "cash", "card", "stripe", "compensare"])
          .default("bank"),
        reference: z.string().max(200).nullable().optional(),
        notes: z.string().max(400).nullable().optional(),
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
      await assertBillingWriteAccess(ctx, tenantId);
      return recordPartialOrFullInvoicePayment(db, tenantId, input);
    }),

  removeInvoicePayment: protectedProcedure
    .input(z.object({ paymentId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertBillingWriteAccess(ctx, tenantId);
      return deleteInvoicePayment(db, tenantId, input.paymentId);
    }),

  getPaymentQr: protectedProcedure
    .input(
      z.object({
        emittedInvoiceId: z.number().optional(),
        targetType: z.enum(["emitted", "received"]).default("emitted"),
        targetId: z.number().optional(),
        overrideIban: z.string().optional(),
      })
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
      await ensureBillingAutomationTables(db);

      const effectiveType =
        input.targetType === "received" && !input.emittedInvoiceId
          ? "received"
          : "emitted";
      const effectiveId = Number(input.emittedInvoiceId ?? input.targetId ?? 0);
      if (!effectiveId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "ID-ul facturii lipsește.",
        });
      }

      if (effectiveType === "received") {
        const [arch] = await db
          .select()
          .from(invoiceArchive)
          .where(
            and(
              eq(invoiceArchive.id, effectiveId),
              eq(invoiceArchive.tenantId, tenantId)
            )
          )
          .limit(1);

        if (!arch) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Factura de furnizor nu a fost găsită.",
          });
        }

        const payInfo = await getInvoicePaymentsForTarget(
          db,
          tenantId,
          "received",
          effectiveId
        );
        const xmlIban = extractSupplierIbanFromUblXml(arch.rawXml);
        const [tenantRow] = await db
          .select({ settings: tenants.settings })
          .from(tenants)
          .where(eq(tenants.id, tenantId))
          .limit(1);
        const settings = parseSettingsJson(tenantRow?.settings);
        const savedSupplierIbans =
          settings.supplierIbans && typeof settings.supplierIbans === "object"
            ? settings.supplierIbans
            : {};
        const sKey = extractSupplierKey(arch.supplierCUI, arch.supplierName);
        const resolvedIban = normalizeIban(
          input.overrideIban || xmlIban || savedSupplierIbans[sKey] || ""
        );

        if (!resolvedIban) {
          return {
            available: false,
            reason:
              "Completează IBAN-ul furnizorului pentru a genera codul QR de plată mobilă.",
            qrDataUrl: null,
            payload: null,
            iban: "",
            beneficiaryName: String(arch.supplierName || "Furnizor"),
            amount: payInfo.progress.remainingAmount || payInfo.invoiceTotal,
            currency: payInfo.currency,
            invoiceNumber: String(arch.invoiceNumber || `FURN-${arch.id}`),
          };
        }

        const amountToPay =
          payInfo.progress.remainingAmount > 0
            ? payInfo.progress.remainingAmount
            : payInfo.invoiceTotal;
        const qrParams = {
          beneficiaryName: String(arch.supplierName || "Furnizor"),
          iban: resolvedIban,
          amount: amountToPay,
          currency: payInfo.currency,
          invoiceNumber: String(arch.invoiceNumber || `FURN-${arch.id}`),
        };

        return {
          available: true,
          reason: null,
          qrDataUrl: await generatePaymentQrDataUrl(qrParams),
          payload: buildEpcQrPayload(qrParams),
          iban: resolvedIban,
          beneficiaryName: qrParams.beneficiaryName,
          amount: amountToPay,
          currency: qrParams.currency,
          invoiceNumber: qrParams.invoiceNumber,
        };
      }

      const [inv] = await db
        .select()
        .from(emittedInvoices)
        .where(
          and(
            eq(emittedInvoices.id, effectiveId),
            eq(emittedInvoices.tenantId, tenantId)
          )
        )
        .limit(1);

      if (!inv) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Factura emisă nu a fost găsită.",
        });
      }

      const payInfo = await getInvoicePaymentsForTarget(
        db,
        tenantId,
        "emitted",
        effectiveId
      );
      const { iban: defaultIban, tenantName } = await resolveTenantDefaultIban(
        db,
        tenantId,
        inv.currency || "RON"
      );
      const resolvedIban = normalizeIban(
        input.overrideIban || inv.companyIBAN || defaultIban
      );

      if (!resolvedIban) {
        return {
          available: false,
          reason:
            "Configurează IBAN-ul firmei în «Configurare QR & Stripe» sau în profilul firmei pentru a genera codul QR bancar.",
          qrDataUrl: null,
          payload: null,
          iban: "",
          beneficiaryName: tenantName,
          amount: payInfo.progress.remainingAmount || payInfo.invoiceTotal,
          currency: payInfo.currency,
          invoiceNumber: String(inv.number || `FACT-${inv.id}`),
        };
      }

      const amountToPay =
        payInfo.progress.remainingAmount > 0
          ? payInfo.progress.remainingAmount
          : payInfo.invoiceTotal;
      const qrParams = {
        beneficiaryName: tenantName,
        iban: resolvedIban,
        amount: amountToPay,
        currency: payInfo.currency,
        invoiceNumber: String(inv.number || `FACT-${inv.id}`),
      };

      return {
        available: true,
        reason: null,
        qrDataUrl: await generatePaymentQrDataUrl(qrParams),
        payload: buildEpcQrPayload(qrParams),
        iban: resolvedIban,
        beneficiaryName: tenantName,
        amount: amountToPay,
        currency: payInfo.currency,
        invoiceNumber: qrParams.invoiceNumber,
      };
    }),

  createStripeLink: protectedProcedure
    .input(
      z.object({
        emittedInvoiceId: z.number(),
        origin: z.string().optional(),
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
      await assertBillingWriteAccess(ctx, tenantId);
      const origin = resolveRequestOrigin(ctx.req, input.origin);
      return createStripeCheckoutLinkForInvoice(
        db,
        tenantId,
        input.emittedInvoiceId,
        origin
      );
    }),

  // ─── 3. Configurare QR & Stripe per Tenant ──────────────────────────────────
  getPaymentLinksConfig: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) {
      return {
        enableQrOnPdf: true,
        enableStripe: false,
        hasStripeSecretKey: false,
        stripeSecretKeyMasked: "",
        hasStripeWebhookSecret: false,
        stripeWebhookSecretMasked: "",
        defaultIbanRon: "",
        defaultIbanEur: "",
        webhookPath: "/api/webhooks/stripe/0",
        debtorAccounts: [] as Array<{
          iban: string;
          bankName: string;
          currency: string;
        }>,
      };
    }

    const tenantId = tenantOf(ctx);
    await ensureBillingAutomationTables(db);

    const [cfgRes, tenantRows, stmtAccounts] = await Promise.all([
      db.execute(sql`
        SELECT * FROM tenantPaymentLinksConfig
        WHERE tenantId = ${tenantId}
        LIMIT 1
      `),
      db
        .select({ name: tenants.name, settings: tenants.settings })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1),
      db
        .select({
          iban: bankStatements.iban,
          bankName: bankStatements.bankName,
          currency: bankStatements.currency,
        })
        .from(bankStatements)
        .where(eq(bankStatements.tenantId, tenantId))
        .orderBy(desc(bankStatements.id))
        .limit(50)
        .catch(() => []),
    ]);

    const cfg = unwrapSqlRows<any>(cfgRes)[0];
    const settings = parseSettingsJson(tenantRows[0]?.settings);

    const accountsMap = new Map<
      string,
      { iban: string; bankName: string; currency: string }
    >();
    const addAcc = (
      rawIban?: string | null,
      bankName?: string | null,
      currency?: string | null
    ) => {
      const clean = normalizeIban(rawIban);
      if (!clean || clean.length < 14) return;
      if (!accountsMap.has(clean)) {
        accountsMap.set(clean, {
          iban: clean,
          bankName: String(bankName || "Cont firmă").trim() || "Cont firmă",
          currency: String(currency || "RON").trim().toUpperCase(),
        });
      }
    };

    addAcc(cfg?.defaultIbanRon, settings.bank || "Cont RON", "RON");
    addAcc(cfg?.defaultIbanEur, settings.bankEur || "Cont EUR", "EUR");
    if (Array.isArray(settings.bankAccounts)) {
      for (const acc of settings.bankAccounts) {
        addAcc(acc?.iban, acc?.bank, acc?.currency);
      }
    }
    addAcc(settings.iban, settings.bank, "RON");
    addAcc(settings.ibanEur, settings.bankEur, "EUR");
    for (const st of stmtAccounts) {
      addAcc(st.iban, st.bankName, st.currency);
    }

    return {
      enableQrOnPdf: cfg ? Number(cfg.enableQrOnPdf) === 1 : true,
      enableStripe: cfg ? Number(cfg.enableStripe) === 1 : false,
      hasStripeSecretKey: Boolean(
        cfg?.stripeSecretKey && String(cfg.stripeSecretKey).trim()
      ),
      stripeSecretKeyMasked: maskSecretKey(cfg?.stripeSecretKey),
      hasStripeWebhookSecret: Boolean(
        cfg?.stripeWebhookSecret && String(cfg.stripeWebhookSecret).trim()
      ),
      stripeWebhookSecretMasked: maskSecretKey(cfg?.stripeWebhookSecret),
      defaultIbanRon: normalizeIban(cfg?.defaultIbanRon || settings.iban || ""),
      defaultIbanEur: normalizeIban(
        cfg?.defaultIbanEur || settings.ibanEur || ""
      ),
      webhookPath: `/api/webhooks/stripe/${tenantId}`,
      debtorAccounts: Array.from(accountsMap.values()),
    };
  }),

  savePaymentLinksConfig: protectedProcedure
    .input(
      z.object({
        enableQrOnPdf: z.boolean().default(true),
        enableStripe: z.boolean().default(false),
        stripeSecretKey: z.string().max(300).optional(),
        clearStripeSecretKey: z.boolean().optional(),
        stripeWebhookSecret: z.string().max(300).optional(),
        clearStripeWebhookSecret: z.boolean().optional(),
        defaultIbanRon: z.string().max(64).nullable().optional(),
        defaultIbanEur: z.string().max(64).nullable().optional(),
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
      await assertBillingWriteAccess(ctx, tenantId);
      await ensureBillingAutomationTables(db);

      const existingRes = await db.execute(sql`
        SELECT stripeSecretKey, stripeWebhookSecret
        FROM tenantPaymentLinksConfig
        WHERE tenantId = ${tenantId}
        LIMIT 1
      `);
      const existing = unwrapSqlRows<any>(existingRes)[0];

      let nextSecretKey: string | null = existing?.stripeSecretKey || null;
      if (input.clearStripeSecretKey) {
        nextSecretKey = null;
      } else if (
        input.stripeSecretKey !== undefined &&
        input.stripeSecretKey.trim() !== "" &&
        !input.stripeSecretKey.includes("••••")
      ) {
        nextSecretKey = input.stripeSecretKey.trim();
      }

      let nextWebhookSecret: string | null =
        existing?.stripeWebhookSecret || null;
      if (input.clearStripeWebhookSecret) {
        nextWebhookSecret = null;
      } else if (
        input.stripeWebhookSecret !== undefined &&
        input.stripeWebhookSecret.trim() !== "" &&
        !input.stripeWebhookSecret.includes("••••")
      ) {
        nextWebhookSecret = input.stripeWebhookSecret.trim();
      }

      const ibanRon = input.defaultIbanRon
        ? normalizeIban(input.defaultIbanRon)
        : null;
      const ibanEur = input.defaultIbanEur
        ? normalizeIban(input.defaultIbanEur)
        : null;

      await db.execute(sql`
        INSERT INTO tenantPaymentLinksConfig (
          tenantId, enableQrOnPdf, enableStripe, stripeSecretKey,
          stripeWebhookSecret, defaultIbanRon, defaultIbanEur
        ) VALUES (
          ${tenantId},
          ${input.enableQrOnPdf ? 1 : 0},
          ${input.enableStripe ? 1 : 0},
          ${nextSecretKey},
          ${nextWebhookSecret},
          ${ibanRon},
          ${ibanEur}
        )
        ON DUPLICATE KEY UPDATE
          enableQrOnPdf = VALUES(enableQrOnPdf),
          enableStripe = VALUES(enableStripe),
          stripeSecretKey = VALUES(stripeSecretKey),
          stripeWebhookSecret = VALUES(stripeWebhookSecret),
          defaultIbanRon = VALUES(defaultIbanRon),
          defaultIbanEur = VALUES(defaultIbanEur)
      `);

      return {
        success: true,
        hasStripeSecretKey: Boolean(nextSecretKey),
        hasStripeWebhookSecret: Boolean(nextWebhookSecret),
      };
    }),

  // ─── 4. Scadențar & Somații Automate ────────────────────────────────────────
  getReminderConfig: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) {
      return {
        enabled: false,
        remindBeforeDays: 2,
        overdueDaysCsv: "3,7,15",
        ccAccountant: false,
        customFooter: "",
        totalSentCount: 0,
      };
    }
    const tenantId = tenantOf(ctx);
    await ensureBillingAutomationTables(db);

    const [cfgRes, countRes] = await Promise.all([
      db.execute(sql`
        SELECT * FROM paymentReminderConfigs
        WHERE tenantId = ${tenantId}
        LIMIT 1
      `),
      db.execute(sql`
        SELECT COUNT(*) AS cnt
        FROM paymentReminderLogs
        WHERE tenantId = ${tenantId} AND status = 'sent'
      `),
    ]);

    const cfg = unwrapSqlRows<any>(cfgRes)[0];
    const cntRow = unwrapSqlRows<any>(countRes)[0];

    return {
      enabled: cfg ? Number(cfg.enabled) === 1 : false,
      remindBeforeDays: cfg ? Number(cfg.remindBeforeDays ?? 2) : 2,
      overdueDaysCsv: cfg ? String(cfg.overdueDaysCsv || "3,7,15") : "3,7,15",
      ccAccountant: cfg ? Number(cfg.ccAccountant) === 1 : false,
      customFooter: cfg?.customFooter ? String(cfg.customFooter) : "",
      totalSentCount: Number(cntRow?.cnt || 0),
    };
  }),

  saveReminderConfig: protectedProcedure
    .input(
      z.object({
        enabled: z.boolean(),
        remindBeforeDays: z.number().int().min(0).max(60).default(2),
        overdueDaysCsv: z.string().max(60).default("3,7,15"),
        ccAccountant: z.boolean().default(false),
        customFooter: z.string().max(500).nullable().optional(),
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
      await assertBillingWriteAccess(ctx, tenantId);
      await ensureBillingAutomationTables(db);

      const cleanCsv =
        input.overdueDaysCsv
          .split(",")
          .map((s) => parseInt(s.trim(), 10))
          .filter((n) => Number.isFinite(n) && n > 0 && n <= 365)
          .sort((a, b) => a - b)
          .join(",") || "3,7,15";

      await db.execute(sql`
        INSERT INTO paymentReminderConfigs (
          tenantId, enabled, remindBeforeDays, overdueDaysCsv, ccAccountant, customFooter
        ) VALUES (
          ${tenantId},
          ${input.enabled ? 1 : 0},
          ${input.remindBeforeDays},
          ${cleanCsv},
          ${input.ccAccountant ? 1 : 0},
          ${input.customFooter?.trim() || null}
        )
        ON DUPLICATE KEY UPDATE
          enabled = VALUES(enabled),
          remindBeforeDays = VALUES(remindBeforeDays),
          overdueDaysCsv = VALUES(overdueDaysCsv),
          ccAccountant = VALUES(ccAccountant),
          customFooter = VALUES(customFooter)
      `);

      return { success: true, overdueDaysCsv: cleanCsv };
    }),

  // ─── 4B. Notificări Email & Clopoțel către Proprietar (Setări → Notificări) ──
  getOwnerOverdueAlertConfig: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    const tenantId = tenantOf(ctx);
    const userEmail = ctx.user?.email || null;
    if (!db) {
      return {
        config: {
          configured: false,
          emailEnabled: false,
          bellEnabled: true,
          recipientEmail: userEmail || "",
          includeEmitted: true,
          includeReceivedSuppliers: true,
          remindBeforeDays: 2,
          overdueDaysCsv: "1,3,7,15,30",
          sendDailyDigestWhenOverdue: false,
          notifyOnNewSpvImport: true,
          notifyOnInvoicePaid: true,
          notifyOnSyncError: true,
          lastEmailSentAt: null,
          totalEmailsSentCount: 0,
        },
        stats: {
          overdueEmittedCount: 0,
          overdueSuppliersCount: 0,
          dueSoonCount: 0,
          sampleOverdue: [] as any[],
        },
      };
    }

    const config = await getOwnerOverdueAlertConfig(db, tenantId, userEmail);
    const scan = await scanTenantUnpaidOverdueAndUpcomingInvoices(
      db,
      tenantId,
      {
        includeEmitted: config.includeEmitted,
        includeReceivedSuppliers: config.includeReceivedSuppliers,
        remindBeforeDays: config.remindBeforeDays,
      }
    );

    if (config.configured) {
      await syncTenantOverdueSmartAlerts(db, tenantId, config, scan).catch(
        () => {}
      );
    }

    return {
      config,
      stats: {
        overdueEmittedCount: scan.overdueEmittedCount,
        overdueSuppliersCount: scan.overdueSuppliersCount,
        dueSoonCount: scan.dueSoonCount,
        sampleOverdue: [
          ...scan.overdueEmitted.slice(0, 4),
          ...scan.overdueSuppliers.slice(0, 3),
        ].slice(0, 5),
      },
    };
  }),

  saveOwnerOverdueAlertConfig: protectedProcedure
    .input(
      z.object({
        emailEnabled: z.boolean().optional(),
        bellEnabled: z.boolean().optional(),
        recipientEmail: z.string().trim().max(320).optional(),
        includeEmitted: z.boolean().optional(),
        includeReceivedSuppliers: z.boolean().optional(),
        remindBeforeDays: z.number().int().min(0).max(60).optional(),
        overdueDaysCsv: z.string().max(80).optional(),
        sendDailyDigestWhenOverdue: z.boolean().optional(),
        notifyOnNewSpvImport: z.boolean().optional(),
        notifyOnInvoicePaid: z.boolean().optional(),
        notifyOnSyncError: z.boolean().optional(),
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
      await assertBillingWriteAccess(ctx, tenantId);
      const current = await getOwnerOverdueAlertConfig(
        db,
        tenantId,
        ctx.user?.email || null
      );

      const nextRecipient =
        input.recipientEmail !== undefined
          ? input.recipientEmail.trim()
          : current.recipientEmail;
      const nextEmailEnabled =
        input.emailEnabled !== undefined
          ? input.emailEnabled
          : current.emailEnabled;

      if (nextEmailEnabled && (!nextRecipient || !nextRecipient.includes("@"))) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Introdu o adresă de email validă pentru a activa notificările pe email.",
        });
      }

      const nextBellEnabled =
        input.bellEnabled !== undefined
          ? input.bellEnabled
          : current.bellEnabled;
      const nextIncludeEmitted =
        input.includeEmitted !== undefined
          ? input.includeEmitted
          : current.includeEmitted;
      const nextIncludeSuppliers =
        input.includeReceivedSuppliers !== undefined
          ? input.includeReceivedSuppliers
          : current.includeReceivedSuppliers;
      const nextBeforeDays =
        input.remindBeforeDays !== undefined
          ? input.remindBeforeDays
          : current.remindBeforeDays;
      const nextOverdueCsv = normalizeOverdueDaysCsv(
        input.overdueDaysCsv !== undefined
          ? input.overdueDaysCsv
          : current.overdueDaysCsv
      );
      const nextDaily =
        input.sendDailyDigestWhenOverdue !== undefined
          ? input.sendDailyDigestWhenOverdue
          : current.sendDailyDigestWhenOverdue;
      const nextSpv =
        input.notifyOnNewSpvImport !== undefined
          ? input.notifyOnNewSpvImport
          : current.notifyOnNewSpvImport;
      const nextPaid =
        input.notifyOnInvoicePaid !== undefined
          ? input.notifyOnInvoicePaid
          : current.notifyOnInvoicePaid;
      const nextSyncErr =
        input.notifyOnSyncError !== undefined
          ? input.notifyOnSyncError
          : current.notifyOnSyncError;

      await db.execute(sql`
        INSERT INTO ownerOverdueAlertConfigs (
          tenantId, emailEnabled, bellEnabled, recipientEmail,
          includeEmitted, includeReceivedSuppliers, remindBeforeDays,
          overdueDaysCsv, sendDailyDigestWhenOverdue,
          notifyOnNewSpvImport, notifyOnInvoicePaid, notifyOnSyncError
        ) VALUES (
          ${tenantId},
          ${nextEmailEnabled ? 1 : 0},
          ${nextBellEnabled ? 1 : 0},
          ${nextRecipient || null},
          ${nextIncludeEmitted ? 1 : 0},
          ${nextIncludeSuppliers ? 1 : 0},
          ${nextBeforeDays},
          ${nextOverdueCsv},
          ${nextDaily ? 1 : 0},
          ${nextSpv ? 1 : 0},
          ${nextPaid ? 1 : 0},
          ${nextSyncErr ? 1 : 0}
        )
        ON DUPLICATE KEY UPDATE
          emailEnabled = VALUES(emailEnabled),
          bellEnabled = VALUES(bellEnabled),
          recipientEmail = VALUES(recipientEmail),
          includeEmitted = VALUES(includeEmitted),
          includeReceivedSuppliers = VALUES(includeReceivedSuppliers),
          remindBeforeDays = VALUES(remindBeforeDays),
          overdueDaysCsv = VALUES(overdueDaysCsv),
          sendDailyDigestWhenOverdue = VALUES(sendDailyDigestWhenOverdue),
          notifyOnNewSpvImport = VALUES(notifyOnNewSpvImport),
          notifyOnInvoicePaid = VALUES(notifyOnInvoicePaid),
          notifyOnSyncError = VALUES(notifyOnSyncError)
      `);

      const updated = await getOwnerOverdueAlertConfig(
        db,
        tenantId,
        ctx.user?.email || null
      );
      await syncTenantOverdueSmartAlerts(db, tenantId, updated);

      return {
        success: true,
        config: updated,
      };
    }),

  sendOwnerOverdueDigestNow: protectedProcedure
    .input(
      z
        .object({
          recipientEmail: z.string().trim().email().optional(),
          origin: z.string().trim().max(240).optional(),
        })
        .optional()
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
      await assertBillingWriteAccess(ctx, tenantId);
      return sendOwnerOverdueDigestNow(db, tenantId, {
        recipientEmailOverride: input?.recipientEmail || null,
        fallbackUserEmail: ctx.user?.email || null,
        appOrigin: input?.origin,
      });
    }),

  listOverdueAndUpcoming: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return [];
    const tenantId = tenantOf(ctx);
    await ensureBillingAutomationTables(db);

    const [invoices, progressMap, reminderLogsRes, tenantClients] =
      await Promise.all([
        db
          .select({
            id: emittedInvoices.id,
            number: emittedInvoices.number,
            series: emittedInvoices.series,
            clientId: emittedInvoices.clientId,
            clientName: emittedInvoices.clientName,
            clientCUI: emittedInvoices.clientCUI,
            clientEmail: emittedInvoices.clientEmail,
            issueDate: emittedInvoices.issueDate,
            dueDate: emittedInvoices.dueDate,
            total: emittedInvoices.total,
            currency: emittedInvoices.currency,
            status: emittedInvoices.status,
            spvIndex: emittedInvoices.spvIndex,
            spvStatus: emittedInvoices.spvStatus,
          })
          .from(emittedInvoices)
          .where(eq(emittedInvoices.tenantId, tenantId))
          .orderBy(desc(emittedInvoices.issueDate), desc(emittedInvoices.id)),
        getTenantPaymentProgressMap(db, tenantId),
        db.execute(sql`
          SELECT emittedInvoiceId, stageKey, recipientEmail, status, sentAt
          FROM paymentReminderLogs
          WHERE tenantId = ${tenantId}
          ORDER BY sentAt DESC, id DESC
        `),
        db
          .select({ id: clients.id, email: clients.email })
          .from(clients)
          .where(eq(clients.tenantId, tenantId)),
      ]);

    const clientEmailMap = new Map<number, string>();
    for (const c of tenantClients) {
      if (c.email) clientEmailMap.set(c.id, c.email);
    }

    const latestLogByInvoice = new Map<
      number,
      { lastReminderAt: any; lastReminderStage: string; count: number }
    >();
    for (const log of unwrapSqlRows<any>(reminderLogsRes)) {
      const invId = Number(log.emittedInvoiceId);
      const curr = latestLogByInvoice.get(invId);
      if (!curr) {
        latestLogByInvoice.set(invId, {
          lastReminderAt: log.sentAt,
          lastReminderStage: String(log.stageKey || ""),
          count: log.status === "sent" ? 1 : 0,
        });
      } else if (log.status === "sent") {
        curr.count += 1;
      }
    }

    const today = todayIsoBucharest();
    const openList = [];

    for (const inv of invoices) {
      const isPureDraft =
        inv.status === "draft" &&
        !inv.spvIndex &&
        inv.spvStatus !== "validat" &&
        inv.spvStatus !== "in_procesare";
      if (isPureDraft || inv.status === "cancelled") continue;

      const total = parseFloat(String(inv.total || "0")) || 0;
      if (total <= 0) continue;

      const prog = progressMap[`emitted:${inv.id}`] || {
        paidAmount: inv.status === "paid" ? total : 0,
        remainingAmount: inv.status === "paid" ? 0 : total,
        state: inv.status === "paid" ? "paid" : "unpaid",
        percent: inv.status === "paid" ? 100 : 0,
        count: 0,
      };

      if (prog.state === "paid" || prog.remainingAmount <= 0.05) continue;

      const effectiveDue = normalizeIsoDate(
        inv.dueDate || addDaysIso(inv.issueDate || today, 15),
        today
      );
      const daysOverdue = diffDaysIso(effectiveDue, today); // > 0 overdue, < 0 days remaining
      const remLog = latestLogByInvoice.get(inv.id);
      const clientEmail =
        inv.clientEmail ||
        (inv.clientId ? clientEmailMap.get(inv.clientId) || null : null);

      openList.push({
        id: inv.id,
        number: inv.number,
        series: inv.series || "FACT",
        clientId: inv.clientId || null,
        clientName: inv.clientName,
        clientCUI: inv.clientCUI || null,
        clientEmail,
        issueDate: inv.issueDate,
        dueDate: effectiveDue,
        total,
        currency: String(inv.currency || "RON").toUpperCase(),
        status: daysOverdue > 0 ? "overdue" : "sent",
        paidAmount: prog.paidAmount,
        remainingAmount: prog.remainingAmount,
        paymentState: prog.state,
        percent: prog.percent,
        paymentsCount: prog.count,
        daysOverdue,
        daysRemaining: daysOverdue < 0 ? Math.abs(daysOverdue) : 0,
        lastReminderAt: remLog?.lastReminderAt || null,
        lastReminderStage: remLog?.lastReminderStage || null,
        remindersCount: remLog?.count || 0,
      });
    }

    openList.sort((a, b) => b.daysOverdue - a.daysOverdue);
    return openList;
  }),

  sendReminderNow: protectedProcedure
    .input(z.object({ emittedInvoiceId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertBillingWriteAccess(ctx, tenantId);
      return sendManualPaymentReminder(db, tenantId, input.emittedInvoiceId);
    }),

  // ─── 5. Plăți Furnizori (Loturi pain.001 / CSV / QR Mobil) ──────────────────
  listPayableSupplierInvoices: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return [];
    const tenantId = tenantOf(ctx);
    await ensureBillingAutomationTables(db);

    const [rows, progressMap, tenantRows] = await Promise.all([
      db
        .select({
          id: invoiceArchive.id,
          invoiceNumber: invoiceArchive.invoiceNumber,
          supplierName: invoiceArchive.supplierName,
          supplierCUI: invoiceArchive.supplierCUI,
          issueDate: invoiceArchive.issueDate,
          dueDate: invoiceArchive.dueDate,
          total: invoiceArchive.total,
          currency: invoiceArchive.currency,
          source: invoiceArchive.source,
          status: invoiceArchive.status,
          notes: invoiceArchive.notes,
          rawXml: invoiceArchive.rawXml,
        })
        .from(invoiceArchive)
        .where(
          and(
            eq(invoiceArchive.tenantId, tenantId),
            eq(invoiceArchive.direction, "in")
          )
        )
        .orderBy(desc(invoiceArchive.issueDate), desc(invoiceArchive.id)),
      getTenantPaymentProgressMap(db, tenantId),
      db
        .select({ settings: tenants.settings })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1),
    ]);

    const settings = parseSettingsJson(tenantRows[0]?.settings);
    const savedSupplierIbans: Record<string, string> =
      settings.supplierIbans && typeof settings.supplierIbans === "object"
        ? settings.supplierIbans
        : {};

    // First pass: remember any XML IBAN per supplier so PDF-only invoices from the same supplier inherit it!
    const supplierXmlIbanMap = new Map<string, string>();
    for (const r of rows) {
      const xmlIban = extractSupplierIbanFromUblXml(r.rawXml);
      if (xmlIban) {
        const sKey = extractSupplierKey(r.supplierCUI, r.supplierName);
        if (sKey && !supplierXmlIbanMap.has(sKey)) {
          supplierXmlIbanMap.set(sKey, xmlIban);
        }
      }
    }

    const today = todayIsoBucharest();
    const payable = [];

    for (const r of rows) {
      if (r.status === "archived") continue;
      const rawTotal = parseFloat(String(r.total || "0")) || 0;
      const isCreditNote =
        rawTotal < 0 ||
        Boolean(
          r.rawXml &&
            (r.rawXml.includes("<CreditNote") ||
              r.rawXml.includes(":CreditNote") ||
              r.rawXml.includes("<cbc:InvoiceTypeCode>381</cbc:InvoiceTypeCode>"))
        );
      if (isCreditNote || rawTotal <= 0) continue;

      const prog = progressMap[`received:${r.id}`] || {
        paidAmount:
          r.status === "processed" || r.status === "refactured" ? rawTotal : 0,
        remainingAmount:
          r.status === "processed" || r.status === "refactured" ? 0 : rawTotal,
        state:
          r.status === "processed" || r.status === "refactured"
            ? "paid"
            : "unpaid",
        percent:
          r.status === "processed" || r.status === "refactured" ? 100 : 0,
        count: 0,
      };

      if (prog.state === "paid" || prog.remainingAmount <= 0.05) continue;

      const sKey = extractSupplierKey(r.supplierCUI, r.supplierName);
      const directXmlIban = extractSupplierIbanFromUblXml(r.rawXml);
      const savedIban = sKey ? normalizeIban(savedSupplierIbans[sKey]) : "";
      const inheritedXmlIban = sKey ? supplierXmlIbanMap.get(sKey) || "" : "";
      const notesIbanMatch = String(r.notes || "").match(
        /\bRO\d{2}\s*[A-Z]{4}(?:\s*[A-Z0-9]{4}){4}\b/i
      );
      const notesIban = notesIbanMatch ? normalizeIban(notesIbanMatch[0]) : "";

      const supplierIban =
        savedIban || directXmlIban || inheritedXmlIban || notesIban || "";
      const ibanSource = savedIban
        ? "manual"
        : directXmlIban
          ? "ubl_xml"
          : inheritedXmlIban
            ? "supplier_history"
            : notesIban
              ? "notes"
              : "missing";

      const effectiveDue = r.dueDate
        ? normalizeIsoDate(r.dueDate, today)
        : r.issueDate
          ? addDaysIso(normalizeIsoDate(r.issueDate, today), 15)
          : today;
      const daysOverdue = diffDaysIso(effectiveDue, today);

      payable.push({
        id: r.id,
        invoiceNumber: r.invoiceNumber || `FURN-${r.id}`,
        supplierName: r.supplierName || "Furnizor",
        supplierCUI: r.supplierCUI || null,
        supplierKey: sKey,
        supplierIban,
        ibanSource,
        issueDate: r.issueDate || today,
        dueDate: effectiveDue,
        daysOverdue,
        total: rawTotal,
        currency: String(r.currency || "RON").toUpperCase(),
        source: r.source || "spv_anaf",
        paidAmount: prog.paidAmount,
        remainingAmount: prog.remainingAmount,
        paymentState: prog.state,
        percent: prog.percent,
        paymentsCount: prog.count,
      });
    }

    payable.sort((a, b) => b.daysOverdue - a.daysOverdue);
    return payable;
  }),

  saveSupplierIban: protectedProcedure
    .input(
      z.object({
        supplierCUI: z.string().nullable().optional(),
        supplierName: z.string().nullable().optional(),
        iban: z.string().max(64),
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
      await assertBillingWriteAccess(ctx, tenantId);

      const sKey = extractSupplierKey(input.supplierCUI, input.supplierName);
      if (!sKey) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Furnizorul nu poate fi identificat fără CUI sau denumire.",
        });
      }

      const cleanIban = normalizeIban(input.iban);
      if (cleanIban && !/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(cleanIban)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Formatul IBAN-ului introdus este invalid.",
        });
      }

      const [tenantRow] = await db
        .select({ settings: tenants.settings })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);

      const settings = parseSettingsJson(tenantRow?.settings);
      const supplierIbans: Record<string, string> =
        settings.supplierIbans && typeof settings.supplierIbans === "object"
          ? { ...settings.supplierIbans }
          : {};

      if (cleanIban) {
        supplierIbans[sKey] = cleanIban;
      } else {
        delete supplierIbans[sKey];
      }

      await db
        .update(tenants)
        .set({
          settings: JSON.stringify({ ...settings, supplierIbans }),
        })
        .where(eq(tenants.id, tenantId));

      return { success: true, iban: cleanIban };
    }),

  exportSupplierPaymentBatch: protectedProcedure
    .input(
      z.object({
        invoiceIds: z.array(z.number()).min(1, "Selectează cel puțin o factură."),
        debtorIban: z.string().min(8, "Selectează sau introdu contul IBAN plătitor."),
        format: z.enum(["pain001", "csv"]),
        executionDate: z.string().optional(),
        ibanOverrides: z.record(z.string(), z.string()).optional(),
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
      await assertBillingWriteAccess(ctx, tenantId);
      await ensureBillingAutomationTables(db);

      const cleanDebtorIban = normalizeIban(input.debtorIban);
      if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(cleanDebtorIban)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "IBAN-ul contului plătitor (firma curentă) este invalid.",
        });
      }

      const [tenantRow] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);

      const settings = parseSettingsJson(tenantRow?.settings);
      const savedSupplierIbans: Record<string, string> =
        settings.supplierIbans && typeof settings.supplierIbans === "object"
          ? settings.supplierIbans
          : {};

      const selectedInvoices = await db
        .select()
        .from(invoiceArchive)
        .where(
          and(
            eq(invoiceArchive.tenantId, tenantId),
            eq(invoiceArchive.direction, "in"),
            inArray(invoiceArchive.id, input.invoiceIds)
          )
        );

      if (selectedInvoices.length === 0) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Facturile selectate nu au fost găsite pentru firma curentă.",
        });
      }

      const progressMap = await getTenantPaymentProgressMap(db, tenantId);
      const overrides = input.ibanOverrides || {};
      const missingIbans: string[] = [];

      const batchItems = selectedInvoices
        .map((inv) => {
          const total = Math.abs(parseFloat(String(inv.total || "0")) || 0);
          const prog = progressMap[`received:${inv.id}`];
          const remaining = prog ? prog.remainingAmount : total;
          const sKey = extractSupplierKey(inv.supplierCUI, inv.supplierName);
          const creditorIban = normalizeIban(
            overrides[String(inv.id)] ||
              savedSupplierIbans[sKey] ||
              extractSupplierIbanFromUblXml(inv.rawXml) ||
              ""
          );
          const invNum = String(inv.invoiceNumber || `FURN-${inv.id}`);

          if (
            remaining > 0.05 &&
            !/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(creditorIban)
          ) {
            missingIbans.push(`${inv.supplierName || "Furnizor"} (${invNum})`);
          }

          return {
            id: inv.id,
            invoiceNumber: invNum,
            creditorName: String(inv.supplierName || "Furnizor"),
            creditorCui: inv.supplierCUI ? String(inv.supplierCUI) : "",
            creditorIban,
            amount: remaining,
            currency: String(inv.currency || "RON").toUpperCase(),
          };
        })
        .filter((item) => item.amount > 0.05);

      if (batchItems.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Toate facturile selectate sunt deja achitate integral.",
        });
      }

      if (missingIbans.length > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Completează IBAN-ul furnizorului pentru: ${missingIbans.slice(0, 3).join(", ")}${missingIbans.length > 3 ? ` (+${missingIbans.length - 3})` : ""}.`,
        });
      }

      const execDate = normalizeIsoDate(
        input.executionDate || todayIsoBucharest()
      );
      const totalAmount =
        Math.round(
          batchItems.reduce((sum, item) => sum + item.amount, 0) * 100
        ) / 100;

      if (input.format === "csv") {
        const csvContent = generateSupplierBatchCsv(batchItems);
        return {
          format: "csv" as const,
          filename: `Plati_Furnizori_${execDate}.csv`,
          mimeType: "text/csv;charset=utf-8",
          content: csvContent,
          count: batchItems.length,
          totalAmount,
          currency: batchItems[0].currency,
        };
      }

      const msgId = `SPV-${tenantId}-${Date.now()}`;
      const xmlContent = generateIso20022Pain001Xml({
        messageId: msgId,
        executionDate: execDate,
        debtorName: String(tenantRow?.name || "Companie"),
        debtorIban: cleanDebtorIban,
        debtorCui: tenantRow?.cui || undefined,
        payments: batchItems.map((b) => ({
          endToEndId: `INV-${b.id}-${b.invoiceNumber}`.slice(0, 35),
          creditorName: b.creditorName,
          creditorIban: b.creditorIban,
          amount: b.amount,
          currency: b.currency,
          remittanceInfo: `Plata factura ${b.invoiceNumber}`,
        })),
      });

      return {
        format: "pain001" as const,
        filename: `Plati_pain001_${execDate}.xml`,
        mimeType: "application/xml;charset=utf-8",
        content: xmlContent,
        count: batchItems.length,
        totalAmount,
        currency: batchItems[0].currency,
      };
    }),
});

// ─── Stripe Multi-Tenant Webhook Route ────────────────────────────────────────

export function registerBillingWebhookRoutes(app: Express): void {
  app.post(
    "/api/webhooks/stripe/:tenantId",
    express.raw({ type: "application/json" }),
    async (req: Request, res: Response) => {
      try {
        const tenantId = parseInt(String(req.params.tenantId || ""), 10);
        if (!Number.isFinite(tenantId) || tenantId <= 0) {
          res.status(400).json({ error: "Tenant ID invalid." });
          return;
        }

        const signature = String(req.headers["stripe-signature"] || "").trim();
        if (!signature) {
          res.status(400).json({ error: "Lipsește antetul Stripe-Signature." });
          return;
        }

        const db = await getDb();
        if (!db) {
          res.status(503).json({ error: "Baza de date nu este disponibilă." });
          return;
        }

        await ensureBillingAutomationTables(db);
        const cfgRes = await db.execute(sql`
          SELECT stripeWebhookSecret
          FROM tenantPaymentLinksConfig
          WHERE tenantId = ${tenantId}
          LIMIT 1
        `);
        const cfg = unwrapSqlRows<any>(cfgRes)[0];
        const webhookSecret = String(cfg?.stripeWebhookSecret || "").trim();

        if (!webhookSecret) {
          res
            .status(400)
            .json({ error: "Webhook Secret neconfigurat pentru această firmă." });
          return;
        }

        const rawBody = Buffer.isBuffer(req.body)
          ? req.body.toString("utf8")
          : typeof (req as any).rawBody === "string"
            ? (req as any).rawBody
            : typeof req.body === "string"
              ? req.body
              : JSON.stringify(req.body || {});

        const isValid = verifyStripeWebhookSignature(
          rawBody,
          signature,
          webhookSecret
        );
        if (!isValid) {
          res.status(400).json({ error: "Semnătură Stripe invalidă." });
          return;
        }

        const event = JSON.parse(rawBody);
        if (event?.type === "checkout.session.completed") {
          const session = event.data?.object;
          const metaTenantId = parseInt(
            String(session?.metadata?.tenantId || ""),
            10
          );
          const emittedInvoiceId = parseInt(
            String(session?.metadata?.emittedInvoiceId || ""),
            10
          );

          if (metaTenantId !== tenantId || !emittedInvoiceId) {
            res
              .status(400)
              .json({ error: "Metadatele sesiunii nu corespund firmei." });
            return;
          }

          const amountPaid = Number(session?.amount_total || 0) / 100;
          const currency = String(session?.currency || "ron").toUpperCase();

          if (amountPaid > 0) {
            await recordPartialOrFullInvoicePayment(db, tenantId, {
              targetType: "emitted",
              targetId: emittedInvoiceId,
              paymentDate: todayIsoBucharest(),
              amount: amountPaid,
              currency,
              method: "stripe",
              reference: String(session?.payment_intent || session?.id || ""),
              stripeSessionId: String(session?.id || ""),
              notes: "Încasare online cu cardul prin Stripe Checkout",
            });
          }
        }

        res.json({ received: true });
      } catch (err: any) {
        console.error("[Stripe Webhook Error]", err?.message || err);
        res
          .status(500)
          .json({ error: "Eroare internă la procesarea webhook-ului." });
      }
    }
  );
}
