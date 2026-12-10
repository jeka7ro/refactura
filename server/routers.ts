import { TRPCError } from "@trpc/server";
import { COOKIE_NAME } from "@shared/const";
import { tenantOf, isValidBidirectionalPair, assertSafeWebhookUrl } from "./tenant";
import { createSpvOAuthState } from "./spvAuth";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, protectedProcedure, router } from "./_core/trpc";
import { horecaRouter } from "../modules/horeca";
import { sagaRouter } from "../modules/saga";
import { contractsRouter } from "./contractsRouter";
import { accountantPortalRouter } from "./accountantPortalRouter";
import { bankStatementsRouter } from "./bankStatementsRouter";
import { openBankingRouter } from "./openBankingRouter";
import { commercialDocsRouter } from "./commercialDocsRouter";
import { billingAutomationRouter } from "./billingAutomationRouter";
import { fiscalAndTransportRouter } from "./fiscalReceiptsAndETransportRouter";
import { subscriptionTariffsRouter } from "./subscriptionTariffsRouter";
import {
  missingBankDocsRouter,
  vatCashFlowRadarRouter,
} from "./smartFinanceRadarRouter";
import {
  clientPortalRouter,
  whatsappBillingRouter,
} from "./clientPortalAndWhatsappRouter";
import {
  partnerRiskRouter,
  smartAlertsRouter,
  tariffAddendumsRouter,
} from "./partnerRiskAndAddendumRouter";
import { monthEndAndSpvWatchdogRouter } from "./monthEndAndSpvWatchdogRouter";
import { receivablesAndPnlRouter } from "./receivablesAndPnlRouter";
import { imapAndBatchPayRouter } from "./imapAndBatchPayRouter";
import { passkeysAndTeamRouter } from "./webauthnAndTeamRouter";
import { z } from "zod";
import { generateReInvoicePDF } from "./pdf";
import {
  getDb,
  getTenantsByUser,
  getUserRole,
  createTenant,
  createCostCenter,
  getCostCentersByTenant,
  updateCostCenter,
  deleteCostCenter,
  getCostCenterById,
  getClientsByTenant,
  createClient,
  updateClient,
  deleteClient,
  getClientById,
  createLead,
  getAllLeads,
  updateLeadStatus,
  deleteLead,
  getAllSubscriptionPlans,
  createSubscriptionPlan,
  updateSubscriptionPlan,
  deleteSubscriptionPlan,
  getCmsSettings,
  upsertCmsSetting,
  getAdminStats,
  getAllAccounts,
  getAllTenants,
  getAdminUserActivity,
  recordPageVisit,
  getPageVisitStats,
  getAllModules,
  getActiveModulesWithPricing,
  upsertModule,
  deleteModule,
  upsertModulePricing,
  deleteModulePricing,
  createReInvoice,
  getReInvoicesByTenant,
  getReInvoiceById,
  updateReInvoiceStatus,
  deleteReInvoice,
  getNextReInvoiceNumber,
  getInvoiceArchiveList,
  createInvoiceArchiveEntry,
  getInvoiceArchiveById,
  getInvoiceArchiveByIds,
  updateInvoiceArchiveEntry,
  deleteInvoiceArchiveEntry,
  getInvoiceArchiveStats,
  getIntegrations,
  upsertIntegration,
} from "./db";
import { authenticateAccount, createAccount, getAccountByEmail } from "./auth";
import { authRouter } from "./auth-routers";
import { createSessionToken } from "./session";
import { eq, desc, and, or, like, notLike, inArray, getTableColumns } from "drizzle-orm";
import {
  invoiceArchive,
  invoiceArchiveLines,
  products,
  integrations,
  emittedInvoices,
  emittedInvoiceLines,
  reInvoices,
  emailLogs,
} from "../drizzle/schema";
import { sql } from "drizzle-orm";

const { rawXml: _omitRouterArchiveXml, ...archiveListCols } =
  getTableColumns(invoiceArchive);
const { rawXml: _omitRouterEmittedXml, ...emittedListCols } =
  getTableColumns(emittedInvoices);
const { rawXml: _omitRouterReInvoiceXml, ...reInvoiceListCols } =
  getTableColumns(reInvoices);
const { htmlContent: _omitRouterEmailHtml, ...emailLogsListCols } =
  getTableColumns(emailLogs);
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

// Pre-parsare catalog eDevize la pornirea serverului
const _edevizeDir = path.dirname(fileURLToPath(import.meta.url));
const _edevizeCsvPath = path.resolve(_edevizeDir, "..", "coduri_edevize.csv");
let _edevizeCache: { cod: string; denumire: string; tip: string }[] = [];
try {
  const _csvContent = fs.readFileSync(_edevizeCsvPath, "utf8");
  const _csvLines = _csvContent.split("\n").filter(l => l.trim() !== "");
  for (let i = 1; i < _csvLines.length; i++) {
    const line = _csvLines[i];
    const firstComma = line.indexOf(",");
    const lastComma = line.lastIndexOf(",");
    if (firstComma > 0 && lastComma > firstComma) {
      const cod = line.substring(0, firstComma).trim();
      const tip = line.substring(lastComma + 1).trim();
      let denumire = line.substring(firstComma + 1, lastComma).trim();
      if (denumire.startsWith('"') && denumire.endsWith('"')) {
        denumire = denumire.substring(1, denumire.length - 1);
      }
      _edevizeCache.push({ cod, denumire, tip });
    }
  }
  console.log(
    `[edevize] Catalog încărcat: ${_edevizeCache.length} articole din ${_edevizeCsvPath}`
  );
} catch (err) {
  console.error("[edevize] Nu s-a putut încărca catalogul CSV:", err);
}

import { convertXmlToPdf } from "./anafPdf";
import { generateApiKey } from "./publicApi";
import { apiKeys } from "../drizzle/schema";

async function assertTenantWriteAccess(
  ctx: { user?: { id: number; role?: string | null } | null },
  tenantId: number
): Promise<void> {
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

const apiKeysRouter = router({
  list: protectedProcedure.query(async ({ ctx }) => {
    if (!ctx.user?.tenantId) return [];
    const db = await getDb();
    if (!db) return [];
    const { eq } = await import("drizzle-orm");
    return db
      .select({
        id: apiKeys.id,
        name: apiKeys.name,
        keyPrefix: apiKeys.keyPrefix,
        isActive: apiKeys.isActive,
        lastUsedAt: apiKeys.lastUsedAt,
        expiresAt: apiKeys.expiresAt,
        createdAt: apiKeys.createdAt,
      })
      .from(apiKeys)
      .where(eq(apiKeys.tenantId, (tenantOf(ctx))));
  }),

  create: protectedProcedure
    .input(z.object({ name: z.string().min(1).max(100) }))
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
      const { raw, prefix, hash } = generateApiKey();
      await db.insert(apiKeys).values({
        tenantId,
        name: input.name,
        keyHash: hash,
        keyPrefix: prefix,
        isActive: 1,
      });
      return { rawKey: raw, prefix };
    }),

  revoke: protectedProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
      const { eq, and } = await import("drizzle-orm");
      await db.update(apiKeys)
        .set({ isActive: 0 })
        .where(and(eq(apiKeys.id, input.id), eq(apiKeys.tenantId, tenantId)));
      return { success: true };
    }),

  delete: protectedProcedure
    .input(z.object({ id: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
      const { eq, and } = await import("drizzle-orm");
      await db.delete(apiKeys)
        .where(and(eq(apiKeys.id, input.id), eq(apiKeys.tenantId, tenantId)));
      return { success: true };
    }),
});


// QR Pontaj este un serviciu separat (altă bază de date, alte ID-uri de firmă) care nu are
// legătură cu firmele din Smart Invoice. Accesul e permis doar firmelor autorizate explicit
// (QR_PONTAJ_TENANT_IDS, implicit 1 și 9) sau superadmin, ca să nu poată fi văzute datele altora.
const qrPontajProcedure = protectedProcedure.use(({ ctx, next }) => {
  const tid = tenantOf(ctx);
  if (tid !== 1) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Această firmă nu are acces la integrarea QR Pontaj.",
    });
  }
  return next({ ctx });
});

function parseTenantSettingsSafe(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === "object") return { ...(raw as Record<string, any>) };
  try {
    return JSON.parse(String(raw));
  } catch {
    return {};
  }
}

function stripPinFromTenant<T extends { settings?: string | null }>(t: T): T {
  if (!t?.settings) return t;
  const parsed = parseTenantSettingsSafe(t.settings);
  delete parsed.accessPinHash;
  delete parsed.pinHash;
  if (parsed.brevoApiKey && String(parsed.brevoApiKey).trim()) {
    parsed.brevoApiKey = "••••••••";
  } else {
    delete parsed.brevoApiKey;
  }
  if (parsed.sagaWebToken && String(parsed.sagaWebToken).trim()) {
    parsed.sagaWebToken = "••••••••";
  } else {
    delete parsed.sagaWebToken;
  }
  if (parsed.accountantPortal && typeof parsed.accountantPortal === "object") {
    parsed.accountantPortal = { ...parsed.accountantPortal };
    delete parsed.accountantPortal.pinHash;
    delete parsed.accountantPortal.token;
  }
  return { ...t, settings: JSON.stringify(parsed) };
}

const _tenantPinAttempts = new Map<string, { count: number; resetAt: number }>();
const TENANT_PIN_WINDOW_MS = 60_000;
const TENANT_PIN_MAX_FAILS = 5;

function getClientIp(req: any): string {
  const xff = req?.headers?.["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) return xff.split(",")[0].trim();
  return req?.socket?.remoteAddress || "unknown";
}

function checkTenantPinRateLimit(tenantId: number, ip: string): void {
  const key = `${tenantId}:${ip}`;
  const entry = _tenantPinAttempts.get(key);
  if (!entry) return;
  if (Date.now() > entry.resetAt) {
    _tenantPinAttempts.delete(key);
    return;
  }
  if (entry.count >= TENANT_PIN_MAX_FAILS) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Prea multe încercări PIN eșuate. Încearcă din nou peste un minut.",
    });
  }
}

function recordTenantPinFailure(tenantId: number, ip: string): void {
  const key = `${tenantId}:${ip}`;
  const now = Date.now();
  const entry = _tenantPinAttempts.get(key);
  if (!entry || now > entry.resetAt) {
    _tenantPinAttempts.set(key, { count: 1, resetAt: now + TENANT_PIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearTenantPinFailures(tenantId: number, ip: string): void {
  _tenantPinAttempts.delete(`${tenantId}:${ip}`);
}

function requireSuperadmin(ctx: { user?: { role?: string | null } | null }): void {
  if (ctx.user?.role !== "superadmin") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Acces permis exclusiv administratorului platformei (superadmin).",
    });
  }
}

function maskIntegrationRow<T extends { apiKey?: string | null; apiSecret?: string | null }>(row: T) {
  const hasToken = Boolean(row.apiKey);
  const hasSecret = Boolean(row.apiSecret);
  let maskedSecret: string | null = null;
  if (row.apiSecret) {
    try {
      const parsed = JSON.parse(row.apiSecret);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const clone: Record<string, any> = { ...parsed };
        for (const k of ["secret", "apiSecret", "token", "accessToken", "refreshToken", "password", "apiKey"]) {
          if (clone[k]) clone[k] = "••••••••";
        }
        maskedSecret = JSON.stringify(clone);
      } else {
        maskedSecret = "••••••••";
      }
    } catch {
      maskedSecret = "••••••••";
    }
  }
  return {
    ...row,
    apiKey: row.apiKey ? "••••••••" : null,
    apiSecret: maskedSecret,
    hasToken,
    hasSecret,
  };
}

async function assertSafeInvoiceFileUrl(
  db: any,
  rawUrl: string | undefined | null,
  tenantId: number
): Promise<string> {
  const clean = String(rawUrl || "").trim();
  if (!clean || clean === "spv_import") return clean || "spv_import";
  if (
    clean.includes("..") ||
    clean.includes("\0") ||
    clean.includes("\\") ||
    !/^\/uploads\/invoices\/[A-Za-z0-9._\- ()]+$/.test(clean)
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Calea fișierului facturii este invalidă.",
    });
  }
  const [otherOwner] = await db
    .select({ id: invoiceArchive.id })
    .from(invoiceArchive)
    .where(and(eq(invoiceArchive.fileUrl, clean), sql`${invoiceArchive.tenantId} != ${tenantId}`))
    .limit(1);
  if (otherOwner) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Fișierul aparține unei alte firme.",
    });
  }
  return clean;
}

function isTenantPfRow(t: { cui?: string | null; settings?: string | null }): boolean {
  const s = parseTenantSettingsSafe(t.settings);
  const cleanCode = String(t.cui || "").replace(/^RO/i, "").trim();
  return s.entityType === "pf" || /^\d{13}$/.test(cleanCode);
}

async function resolveEntityPair(
  db: NonNullable<Awaited<ReturnType<typeof getDb>>>,
  _userId: number,
  activeTenantId: number,
  _userRole?: string
) {
  const { tenants } = await import("../drizzle/schema");
  const { eq } = await import("drizzle-orm");

  const [activeT] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, activeTenantId))
    .limit(1);
  if (!activeT) return null;

  const parsed = parseTenantSettingsSafe(activeT.settings);
  const isPf = isTenantPfRow(activeT);

  let pjRow: typeof activeT | null = null;
  let pfRow: typeof activeT | null = null;

  if (isPf) {
    pfRow = activeT;
    const candidatePjId = Number(parsed.pairedPjTenantId || 0);
    if (
      candidatePjId > 0 &&
      candidatePjId !== activeT.id &&
      (await isValidBidirectionalPair(db, activeT.id, candidatePjId))
    ) {
      const [foundPj] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, candidatePjId))
        .limit(1);
      if (foundPj) {
        pjRow = foundPj;
      }
    }
  } else {
    pjRow = activeT;
    const candidatePfId = Number(parsed.pairedPfTenantId || 0);
    if (
      candidatePfId > 0 &&
      candidatePfId !== activeT.id &&
      (await isValidBidirectionalPair(db, activeT.id, candidatePfId))
    ) {
      const [foundPf] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, candidatePfId))
        .limit(1);
      if (foundPf) {
        pfRow = foundPf;
      }
    }
  }

  return { isPf, activeT, pjRow, pfRow };
}

export const appRouter = router({
  system: systemRouter,
  horeca: horecaRouter,
  saga: sagaRouter,
  auth: authRouter,
  apiKeys: apiKeysRouter,
  contracts: contractsRouter,

  tenants: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      if (!ctx.user) return [];
      const db = await getDb();
      if (!db) return [];
      const { tenants } = await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");
      if (ctx.user.tenantId) {
        const [activeT] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, ctx.user.tenantId))
          .limit(1);
        if (activeT) {
          return [
            {
              ...stripPinFromTenant(activeT),
              role: ctx.user.role === "superadmin" ? "superadmin" : "admin",
            },
          ];
        }
      }
      const fallback = await getTenantsByUser(ctx.user.id);
      return fallback.slice(0, 1).map((t) => stripPinFromTenant(t));
    }),
    create: protectedProcedure
      .input(
        z.object({
          name: z.string().min(1, "Numele este obligatoriu"),
          email: z.string().optional(),
          phone: z.string().optional(),
          address: z.string().optional(),
          cui: z.string().optional(),
          entityType: z.enum(["pj", "pf"]).optional().default("pj"),
          city: z.string().optional(),
          regCom: z.string().optional(),
          switchImmediately: z.boolean().optional().default(true),
        })
      )
      .mutation(async ({ input, ctx }) => {
        if (!ctx.user) throw new Error("Neautentificat");
        const db = await getDb();
        if (!db) throw new Error("Baza de date indisponibilă");
        const { tenants, userTenants, accounts } = await import("../drizzle/schema");
        const { eq, or } = await import("drizzle-orm");

        const rawCui = (input.cui || "").trim();
        let normalizedCui: string | null = null;
        if (input.entityType === "pf") {
          const cleanedCnp = rawCui.replace(/\s+/g, "");
          if (cleanedCnp && !/^\d{13}$/.test(cleanedCnp)) {
            throw new Error("CNP-ul trebuie să conțină exact 13 cifre.");
          }
          normalizedCui = cleanedCnp === "" ? null : cleanedCnp;
        } else {
          const cleanedPj = rawCui.replace(/\s+/g, "");
          normalizedCui = cleanedPj === "" ? null : cleanedPj;
        }

        if (normalizedCui) {
          const bareCode = normalizedCui.replace(/^RO/i, "");
          const [existing] = await db
            .select({ id: tenants.id })
            .from(tenants)
            .where(
              or(
                eq(tenants.cui, normalizedCui),
                eq(tenants.cui, bareCode),
                eq(tenants.cui, `RO${bareCode}`)
              )
            )
            .limit(1);
          if (existing) {
            throw new Error("Există deja un profil înregistrat cu acest CUI / CNP.");
          }
        }

        const initialSettings =
          input.entityType === "pf"
            ? {
                entityType: "pf",
                city: input.city?.trim() || "",
                country: "RO",
                defaultCurrency: "RON",
                defaultLanguage: "ro",
                defaultVatRate: 0,
                invoicePrefix: "PF",
                invoiceStartNumber: 1,
                defaultDueDays: 15,
                invoiceTemplate: "classic",
                modules: {
                  saga: false,
                  production: false,
                  costCenters: false,
                  integrations: true,
                },
              }
            : {
                entityType: "pj",
                regCom: input.regCom?.trim() || "",
                city: input.city?.trim() || "",
                country: "RO",
                defaultCurrency: "RON",
                defaultLanguage: "ro",
                defaultVatRate: 19,
                invoicePrefix: "FACT",
                invoiceStartNumber: 1,
                defaultDueDays: 15,
                invoiceTemplate: "classic",
                modules: {
                  saga: true,
                  production: false,
                  costCenters: true,
                  integrations: true,
                },
              };

        const insertRes: any = await db.insert(tenants).values({
          name: input.name.trim(),
          email:
            (input.email && input.email.trim()) ||
            ctx.user.email ||
            "contact@smartinvoice.local",
          phone: input.phone?.trim() || null,
          address: input.address?.trim() || null,
          cui: normalizedCui,
          settings: JSON.stringify(initialSettings),
        });
        const newTenantId = Number(insertRes[0]?.insertId || insertRes?.insertId);
        if (!newTenantId) {
          throw new Error("Nu s-a putut crea profilul.");
        }

        await db.insert(userTenants).values({
          userId: ctx.user.id,
          tenantId: newTenantId,
          role: ctx.user.role === "superadmin" ? "superadmin" : "admin",
          isActive: 1,
        });

        let token: string | undefined;
        if (input.switchImmediately !== false) {
          await db
            .update(accounts)
            .set({ tenantId: newTenantId })
            .where(eq(accounts.id, ctx.user.id));

          token = await createSessionToken({
            accountId: ctx.user.id,
            email: ctx.user.email || "",
            role: ctx.user.role,
            tenantId: newTenantId,
          });
        }

        return { success: true, tenantId: newTenantId, token };
      }),
    current: protectedProcedure.query(async ({ ctx }) => {
      const tenantId = ctx.user?.tenantId;
      if (!tenantId) return null;
      const db = await getDb();
      if (!db) return null;
      const { tenants } = await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");
      const [t] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      if (!t) return null;
      return stripPinFromTenant(t);
    }),
    getEntityPair: protectedProcedure.query(async ({ ctx }) => {
      const tenantId = ctx.user?.tenantId;
      if (!tenantId) return null;
      const db = await getDb();
      if (!db) return null;

      const resolved = await resolveEntityPair(
        db,
        ctx.user.id,
        tenantId,
        ctx.user.role
      );
      if (!resolved) return null;

      return {
        activeType: resolved.isPf ? ("pf" as const) : ("pj" as const),
        activeTenantId: resolved.activeT.id,
        pj: resolved.pjRow ? stripPinFromTenant(resolved.pjRow) : null,
        pf: resolved.pfRow ? stripPinFromTenant(resolved.pfRow) : null,
      };
    }),
    upsertPersonalProfile: protectedProcedure
      .input(
        z.object({
          lastName: z.string().trim().min(1, "Numele de familie este obligatoriu"),
          firstName: z.string().trim().min(1, "Prenumele este obligatoriu"),
          cnp: z
            .string()
            .trim()
            .regex(/^\d{13}$/, "CNP-ul trebuie să conțină exact 13 cifre"),
          email: z.string().optional(),
          phone: z.string().optional(),
          address: z.string().optional(),
          city: z.string().optional(),
          country: z.string().optional(),
          bankAccounts: z.array(z.any()).optional(),
          switchToPf: z.boolean().optional().default(false),
        })
      )
      .mutation(async ({ input, ctx }) => {
        if (!ctx.user) throw new Error("Neautentificat");
        const activeTenantId = ctx.user.tenantId;
        if (!activeTenantId) throw new Error("Nu există profil activ");
        await assertTenantWriteAccess(ctx, activeTenantId);
        const db = await getDb();
        if (!db) throw new Error("Baza de date indisponibilă");
        const { tenants, userTenants, accounts } = await import("../drizzle/schema");
        const { and, eq } = await import("drizzle-orm");

        const resolved = await resolveEntityPair(
          db,
          ctx.user.id,
          activeTenantId,
          ctx.user.role
        );
        if (!resolved) throw new Error("Profilul activ nu a fost găsit");

        const fullName = `${input.lastName} ${input.firstName}`.replace(/\s+/g, " ").trim();

        let pj = resolved.pjRow || undefined;
        let existingPf = resolved.pfRow || undefined;

        if (pj) {
          if (ctx.user.role === "superadmin" && pj.id !== 1) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Profilul personal nu poate fi asociat unei alte companii din modul superadmin.",
            });
          }
          if (ctx.user.role !== "superadmin") {
            const pjMemberRole = await getUserRole(ctx.user.id, pj.id);
            const isVerifiedAdmin =
              pjMemberRole === "admin" ||
              pjMemberRole === "superadmin" ||
              (pjMemberRole === null && ctx.user.role === "admin" && ctx.user.tenantId === pj.id);
            if (!isVerifiedAdmin) {
              throw new TRPCError({
                code: "FORBIDDEN",
                message: "Doar administratorul companiei poate asocia un profil personal.",
              });
            }
          }
        }

        const [duplicate] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.cui, input.cnp))
          .limit(1);
        if (duplicate && duplicate.id !== existingPf?.id) {
          const [ownedByUser] = await db
            .select({ id: userTenants.id, role: userTenants.role })
            .from(userTenants)
            .where(
              and(
                eq(userTenants.userId, ctx.user.id),
                eq(userTenants.tenantId, duplicate.id),
                eq(userTenants.isActive, 1)
              )
            )
            .limit(1);
          if (ownedByUser && ownedByUser.role !== "viewer" && !existingPf) {
            existingPf = duplicate;
          } else {
            throw new Error("Există deja un profil înregistrat cu acest CNP.");
          }
        }

        const bankList = Array.isArray(input.bankAccounts) ? input.bankAccounts : [];
        const primaryRon =
          bankList.find((a: any) => a?.currency === "RON") || bankList[0];
        const primaryEur = bankList.find((a: any) => a?.currency === "EUR");

        let pfId: number;
        if (!existingPf) {
          if (!pj) {
            throw new Error("Profilul de persoană juridică nu a fost găsit.");
          }
          const initialPfSettings = {
            entityType: "pf",
            pairedPjTenantId: pj.id,
            lastName: input.lastName,
            firstName: input.firstName,
            city: input.city?.trim() || "",
            country: input.country || "RO",
            iban: primaryRon?.iban || "",
            bank: primaryRon?.bank || "",
            ibanEur: primaryEur?.iban || "",
            bankEur: primaryEur?.bank || "",
            bankAccounts: bankList,
            defaultCurrency: "RON",
            defaultLanguage: "ro",
            defaultVatRate: 0,
            invoicePrefix: "PF",
            invoiceStartNumber: 1,
            defaultDueDays: 15,
            invoiceTemplate: "classic",
            modules: {
              saga: false,
              production: false,
              costCenters: false,
              integrations: true,
            },
          };

          const insertRes: any = await db.insert(tenants).values({
            name: fullName,
            cui: input.cnp,
            email:
              (input.email && input.email.trim()) ||
              ctx.user.email ||
              pj.email ||
              "contact@smartinvoice.local",
            phone: input.phone?.trim() || null,
            address: input.address?.trim() || null,
            settings: JSON.stringify(initialPfSettings),
          });
          pfId = Number(insertRes[0]?.insertId || insertRes?.insertId);
          if (!pfId) {
            throw new Error("Nu s-a putut crea profilul de persoană fizică.");
          }

          await db.insert(userTenants).values({
            userId: ctx.user.id,
            tenantId: pfId,
            role: ctx.user.role === "superadmin" ? "superadmin" : "admin",
            isActive: 1,
          });

          const pjSettings = parseTenantSettingsSafe(pj.settings);
          pjSettings.pairedPfTenantId = pfId;
          await db
            .update(tenants)
            .set({ settings: JSON.stringify(pjSettings) })
            .where(eq(tenants.id, pj.id));
        } else {
          pfId = existingPf.id;
          const prevPfSettings = parseTenantSettingsSafe(existingPf.settings);
          const mergedPfSettings: Record<string, any> = {
            ...prevPfSettings,
            entityType: "pf",
            lastName: input.lastName,
            firstName: input.firstName,
            city: input.city?.trim() || "",
            country: input.country || "RO",
            iban: primaryRon?.iban || "",
            bank: primaryRon?.bank || "",
            ibanEur: primaryEur?.iban || "",
            bankEur: primaryEur?.bank || "",
            bankAccounts: bankList,
          };
          if (pj?.id) {
            mergedPfSettings.pairedPjTenantId = pj.id;
          } else if (prevPfSettings.pairedPjTenantId) {
            mergedPfSettings.pairedPjTenantId = prevPfSettings.pairedPjTenantId;
          }
          if (prevPfSettings.accessPinHash) {
            mergedPfSettings.accessPinHash = prevPfSettings.accessPinHash;
          }
          if (prevPfSettings.accessPinEnabled !== undefined) {
            mergedPfSettings.accessPinEnabled = prevPfSettings.accessPinEnabled;
          }

          const updatePayload: Record<string, any> = {
            name: fullName,
            cui: input.cnp,
            phone: input.phone?.trim() || null,
            address: input.address?.trim() || null,
            settings: JSON.stringify(mergedPfSettings),
          };
          if (input.email && input.email.trim()) {
            updatePayload.email = input.email.trim();
          }

          await db
            .update(tenants)
            .set(updatePayload)
            .where(eq(tenants.id, existingPf.id));

          if (pj && !(ctx.user.role === "superadmin" && pj.id !== 1)) {
            const pjSettings = parseTenantSettingsSafe(pj.settings);
            if (!pjSettings.pairedPfTenantId || Number(pjSettings.pairedPfTenantId) === existingPf.id) {
              pjSettings.pairedPfTenantId = existingPf.id;
              await db
                .update(tenants)
                .set({ settings: JSON.stringify(pjSettings) })
                .where(eq(tenants.id, pj.id));
            }
          }
        }

        let token: string | undefined;
        if (input.switchToPf) {
          await db
            .update(accounts)
            .set({ tenantId: pfId })
            .where(eq(accounts.id, ctx.user.id));

          token = await createSessionToken({
            accountId: ctx.user.id,
            email: ctx.user.email || "",
            role: ctx.user.role,
            tenantId: pfId,
          });
        }

        return { success: true, pfTenantId: pfId, token };
      }),
    getModules: protectedProcedure.query(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await getDb();
      if (!db)
        return {
          saga: false,
          production: false,
          costCenters: true,
          integrations: true,
        };
      const { tenants } = await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");
      const [t] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      if (!t)
        return {
          saga: false,
          production: false,
          costCenters: true,
          integrations: true,
        };
      let s: any = {};
      try {
        s = JSON.parse(t.settings || "{}");
      } catch {}
      const m = s.modules || {};
      return {
        saga: Boolean(m.saga),
        production: Boolean(m.production),
        costCenters: m.costCenters !== undefined ? Boolean(m.costCenters) : true,
        integrations: m.integrations !== undefined ? Boolean(m.integrations) : true,
      };
    }),
    getPinStatus: protectedProcedure.query(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await getDb();
      if (!db)
        return {
          tenantId,
          pinEnabled: false,
          companyName: "",
          logoUrl: "",
          logoBgColor: "",
          logoHasBackground: false,
        };
      const { tenants } = await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");
      const [t] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);
      if (!t)
        return {
          tenantId,
          pinEnabled: false,
          companyName: "",
          logoUrl: "",
          logoBgColor: "",
          logoHasBackground: false,
        };
      let s: any = {};
      try {
        s = JSON.parse(t.settings || "{}");
      } catch {}
      const isSuperadmin = ctx.user?.role === "superadmin";
      const pinEnabled = isSuperadmin && t.id !== 1 ? false : Boolean(s.accessPinEnabled && s.accessPinHash);

      return {
        tenantId: t.id,
        pinEnabled,
        isSuperadmin,
        isOwnTenant: t.id === 1,
        companyName: t.name || "",
        logoUrl: s.logoBase64 || "",
        logoBgColor: s.logoBgColor || (s.logoHasBackground ? "#0f172a" : ""),
        logoHasBackground: Boolean(s.logoHasBackground),
        themeColor: s.themeColor || "#16a34a",
        userFullName: ctx.user?.name || s.representativeName || "",
        userPhone: ctx.user?.phone || s.phone || s.representativePhone || t.phone || "",
        userRole:
          ctx.user?.role === "admin" || ctx.user?.role === "superadmin"
            ? "Administrator"
            : s.representativeRole || "Manager / Utilizator",
        defaultExplanation: "Solicit resetarea codului PIN de acces pentru firma " + (t.name || ""),
      };
    }),
    requestPinReset: protectedProcedure
      .input(
        z.object({
          fullName: z.string().trim().min(1, "Numele și prenumele sunt obligatorii"),
          phone: z.string().trim().min(1, "Numărul de telefon este obligatoriu"),
          role: z.string().trim().min(1, "Funcția este obligatorie"),
          explanation: z.string().trim().min(1, "Explicația este obligatorie"),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = ctx.user?.tenantId;
        const db = await getDb();
        let companyName = "Companie";
        if (db && tenantId) {
          const { tenants } = await import("../drizzle/schema");
          const { eq } = await import("drizzle-orm");
          const [t] = await db
            .select()
            .from(tenants)
            .where(eq(tenants.id, tenantId))
            .limit(1);
          if (t?.name) companyName = t.name;
        }

        const { sendPinResetRequestEmail } = await import("./emailService");
        const res = await sendPinResetRequestEmail({
          fullName: input.fullName.trim(),
          phone: input.phone.trim(),
          role: input.role.trim(),
          explanation: input.explanation.trim(),
          companyName,
          userEmail: ctx.user?.email || undefined,
        });

        if (!res.success) {
          throw new Error(res.error || "Eroare la trimiterea solicitării.");
        }

        return { success: true };
      }),
    verifyPin: protectedProcedure
      .input(z.object({ pin: z.string().min(1) }))
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        const ip = getClientIp(ctx.req);
        checkTenantPinRateLimit(tenantId, ip);

        const db = await getDb();
        if (!db) throw new Error("Baza de date indisponibilă");
        const { tenants } = await import("../drizzle/schema");
        const { eq } = await import("drizzle-orm");
        const [t] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, tenantId))
          .limit(1);
        if (!t) throw new Error("Compania nu a fost găsită");

        // Superadminul poate debloca oricând orice firmă
        if (ctx.user?.role === "superadmin") {
          clearTenantPinFailures(tenantId, ip);
          return { success: true, tenantId };
        }

        let s: any = {};
        try {
          s = JSON.parse(t.settings || "{}");
        } catch {}
        if (!s.accessPinEnabled || !s.accessPinHash) {
          return { success: true, tenantId };
        }
        const crypto = await import("crypto");
        const computedHash = crypto
          .createHash("sha256")
          .update(input.pin.trim() + "_pin_salt_smart_invoice")
          .digest("hex");
        if (computedHash !== s.accessPinHash) {
          recordTenantPinFailure(tenantId, ip);
          throw new Error("Cod PIN incorect.");
        }
        clearTenantPinFailures(tenantId, ip);
        return { success: true, tenantId };
      }),
    setPin: protectedProcedure
      .input(
        z.object({
          pin: z.string().regex(/^\d{4}$/, "Codul PIN trebuie să conțină exact 4 cifre"),
          currentPin: z.string().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const ip = getClientIp(ctx.req);
        checkTenantPinRateLimit(tenantId, ip);
        const db = await getDb();
        if (!db) throw new Error("Baza de date indisponibilă");
        const { tenants } = await import("../drizzle/schema");
        const { eq } = await import("drizzle-orm");
        const [t] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, tenantId))
          .limit(1);
        if (!t) throw new Error("Compania nu a fost găsită");
        let s: any = {};
        try {
          s = JSON.parse(t.settings || "{}");
        } catch {}

        const crypto = await import("crypto");
        if (s.accessPinEnabled && s.accessPinHash) {
          if (!input.currentPin) {
            throw new Error("Introduceți codul PIN actual pentru a-l putea modifica.");
          }
          const currentComputed = crypto
            .createHash("sha256")
            .update(input.currentPin.trim() + "_pin_salt_smart_invoice")
            .digest("hex");
          if (currentComputed !== s.accessPinHash) {
            recordTenantPinFailure(tenantId, ip);
            throw new Error("Codul PIN actual este incorect.");
          }
        }
        clearTenantPinFailures(tenantId, ip);

        const newHash = crypto
          .createHash("sha256")
          .update(input.pin.trim() + "_pin_salt_smart_invoice")
          .digest("hex");
        s.accessPinEnabled = true;
        s.accessPinHash = newHash;

        await db
          .update(tenants)
          .set({ settings: JSON.stringify(s) })
          .where(eq(tenants.id, tenantId));

        return { success: true, tenantId };
      }),
    disablePin: protectedProcedure
      .input(z.object({ pin: z.string().min(1) }))
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const ip = getClientIp(ctx.req);
        checkTenantPinRateLimit(tenantId, ip);
        const db = await getDb();
        if (!db) throw new Error("Baza de date indisponibilă");
        const { tenants } = await import("../drizzle/schema");
        const { eq } = await import("drizzle-orm");
        const [t] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, tenantId))
          .limit(1);
        if (!t) throw new Error("Compania nu a fost găsită");
        let s: any = {};
        try {
          s = JSON.parse(t.settings || "{}");
        } catch {}

        const crypto = await import("crypto");
        if (s.accessPinEnabled && s.accessPinHash) {
          const currentComputed = crypto
            .createHash("sha256")
            .update(input.pin.trim() + "_pin_salt_smart_invoice")
            .digest("hex");
          if (currentComputed !== s.accessPinHash) {
            recordTenantPinFailure(tenantId, ip);
            throw new Error("Codul PIN actual este incorect.");
          }
        }
        clearTenantPinFailures(tenantId, ip);

        s.accessPinEnabled = false;
        delete s.accessPinHash;

        await db
          .update(tenants)
          .set({ settings: JSON.stringify(s) })
          .where(eq(tenants.id, tenantId));

        return { success: true };
      }),
    updateSettings: protectedProcedure
      .input(
        z.object({
          name: z.string().optional(),
          email: z.string().optional(),
          phone: z.string().optional(),
          address: z.string().optional(),
          cui: z.string().optional(),
          settings: z.string().optional(),
          targetTenantId: z.number().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { tenants, userTenants } = await import("../drizzle/schema");
        const { eq, and } = await import("drizzle-orm");

        let effectiveTargetId = tenantId;
        if (input.targetTenantId && input.targetTenantId !== tenantId) {
          let allowedTarget = ctx.user?.role === "superadmin";
          if (!allowedTarget && ctx.user?.id) {
            const [member] = await db
              .select({ id: userTenants.id })
              .from(userTenants)
              .where(
                and(
                  eq(userTenants.userId, ctx.user.id),
                  eq(userTenants.tenantId, input.targetTenantId),
                  eq(userTenants.isActive, 1)
                )
              )
              .limit(1);
            if (member) allowedTarget = true;
          }
          if (!allowedTarget) {
            allowedTarget = await isValidBidirectionalPair(db, tenantId, input.targetTenantId);
          }
          if (!allowedTarget) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Acces interzis la setările acestui profil.",
            });
          }
          effectiveTargetId = input.targetTenantId;
        }

        await assertTenantWriteAccess(ctx, effectiveTargetId);

        const updateData: any = { ...input };
        delete updateData.targetTenantId;
        if (input.email !== undefined) {
          const trimmedEmail = input.email.trim();
          if (trimmedEmail === "") {
            delete updateData.email;
          } else {
            updateData.email = trimmedEmail;
          }
        }
        if (input.cui !== undefined) {
          const trimmedCui = input.cui.trim();
          updateData.cui = trimmedCui === "" ? null : trimmedCui;
          if (updateData.cui) {
            const cleanCuiNorm = String(updateData.cui).toUpperCase().replace(/\s+/g, "");
            const bareCuiNorm = cleanCuiNorm.replace(/^RO/i, "");
            if (bareCuiNorm) {
              const [dupTenant] = await db
                .select({ id: tenants.id })
                .from(tenants)
                .where(
                  and(
                    sql`${tenants.id} != ${effectiveTargetId}`,
                    sql`REPLACE(UPPER(TRIM(COALESCE(${tenants.cui}, ''))), ' ', '') IN (${cleanCuiNorm}, ${bareCuiNorm}, ${`RO${bareCuiNorm}`})`
                  )
                )
                .limit(1);
              if (dupTenant) {
                throw new TRPCError({
                  code: "CONFLICT",
                  message: "Există deja o altă companie înregistrată cu acest CUI / CNP.",
                });
              }
            }
          }
        }
        if (input.settings) {
          const [currentT] = await db
            .select()
            .from(tenants)
            .where(eq(tenants.id, effectiveTargetId))
            .limit(1);
          const existingSettings = parseTenantSettingsSafe(currentT?.settings);
          const newSettings = parseTenantSettingsSafe(input.settings);
          // Prevent users from forging PF/PJ tenant pairings or overwriting PIN hashes / companyCui via updateSettings
          delete newSettings.pairedPfTenantId;
          delete newSettings.pairedPjTenantId;
          delete newSettings.accessPinHash;
          delete newSettings.accessPinEnabled;
          delete newSettings.pinHash;
          delete newSettings.companyCui;

          const mergedSettings: any = { ...existingSettings, ...newSettings };
          delete mergedSettings.companyCui;
          if (existingSettings.accessPinHash) {
            mergedSettings.accessPinHash = existingSettings.accessPinHash;
          }
          if (existingSettings.accessPinEnabled !== undefined) {
            mergedSettings.accessPinEnabled = existingSettings.accessPinEnabled;
          }
          if (existingSettings.pairedPfTenantId !== undefined) {
            mergedSettings.pairedPfTenantId = existingSettings.pairedPfTenantId;
          }
          if (existingSettings.pairedPjTenantId !== undefined) {
            mergedSettings.pairedPjTenantId = existingSettings.pairedPjTenantId;
          }
          if (
            newSettings.brevoApiKey === undefined ||
            newSettings.brevoApiKey === "••••••••"
          ) {
            if (existingSettings.brevoApiKey) {
              mergedSettings.brevoApiKey = existingSettings.brevoApiKey;
            } else {
              delete mergedSettings.brevoApiKey;
            }
          }
          if (
            newSettings.sagaWebToken === undefined ||
            newSettings.sagaWebToken === "••••••••"
          ) {
            if (existingSettings.sagaWebToken) {
              mergedSettings.sagaWebToken = existingSettings.sagaWebToken;
            } else {
              delete mergedSettings.sagaWebToken;
            }
          }
          if (
            existingSettings.accountantPortal &&
            typeof existingSettings.accountantPortal === "object"
          ) {
            const nextPortal =
              newSettings.accountantPortal &&
              typeof newSettings.accountantPortal === "object"
                ? { ...existingSettings.accountantPortal, ...newSettings.accountantPortal }
                : { ...existingSettings.accountantPortal };
            if (
              !newSettings.accountantPortal?.token ||
              newSettings.accountantPortal.token === "••••••••"
            ) {
              if (existingSettings.accountantPortal.token) {
                nextPortal.token = existingSettings.accountantPortal.token;
              }
            }
            if (
              !newSettings.accountantPortal?.pinHash ||
              newSettings.accountantPortal.pinHash === "••••••••"
            ) {
              if (existingSettings.accountantPortal.pinHash) {
                nextPortal.pinHash = existingSettings.accountantPortal.pinHash;
              }
            }
            mergedSettings.accountantPortal = nextPortal;
          }
          updateData.settings = JSON.stringify(mergedSettings);
        }
        await db
          .update(tenants)
          .set(updateData)
          .where(eq(tenants.id, effectiveTargetId));
        return { success: true };
      }),
    switchTenant: protectedProcedure
      .input(z.object({ tenantId: z.number() }))
      .mutation(async ({ input, ctx }) => {
        if (!ctx.user) throw new Error("Neautentificat");
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { accounts, userTenants } = await import("../drizzle/schema");
        const { eq, and } = await import("drizzle-orm");

        let isPairedProfile = false;
        if (ctx.user.tenantId && ctx.user.tenantId !== input.tenantId) {
          isPairedProfile = await isValidBidirectionalPair(db, ctx.user.tenantId, input.tenantId);
        }

        // Verificare strictă de securitate: tenant-ul trebuie să fie explicit asignat utilizatorului în userTenants, să fie profilul pereche bidirecțional PF/PJ sau utilizatorul e superadmin
        const [hasAccess] = await db
          .select()
          .from(userTenants)
          .where(
            and(
              eq(userTenants.userId, ctx.user.id),
              eq(userTenants.tenantId, input.tenantId),
              eq(userTenants.isActive, 1)
            )
          );

        if (!hasAccess && !isPairedProfile && ctx.user.role !== "superadmin") {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Acces interzis: datele fiecărui tenant sunt strict confidențiale.",
          });
        }

        await db
          .update(accounts)
          .set({ tenantId: input.tenantId })
          .where(eq(accounts.id, ctx.user.id));

        const newToken = await createSessionToken({
          accountId: ctx.user.id,
          email: ctx.user.email || "",
          role: ctx.user.role,
          tenantId: input.tenantId,
        });

        return { success: true, tenantId: input.tenantId, token: newToken };
      }),
    getAccountantPortalConfig: protectedProcedure.query(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      const memberRole = ctx.user?.role === "superadmin" ? "superadmin" : await getUserRole(ctx.user.id, tenantId);
      const isViewer = memberRole === "viewer";
      const db = await getDb();
      if (!db) throw new Error("DB indisponibil");
      const { tenants } = await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");
      const [t] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
      if (!t) throw new Error("Firma nu a fost găsită");

      let s: any = {};
      try {
        s = JSON.parse(t.settings || "{}");
      } catch {}

      let portal = s.accountantPortal || {};
      if (!portal.token && !isViewer) {
        const crypto = await import("crypto");
        portal.token = crypto.randomBytes(16).toString("hex");
        portal.enabled = portal.enabled ?? false;
        s.accountantPortal = portal;
        await db.update(tenants).set({ settings: JSON.stringify(s) }).where(eq(tenants.id, tenantId));
      }

      return {
        enabled: Boolean(portal.enabled),
        token: isViewer ? "" : (portal.token || ""),
        hasPin: Boolean(portal.pinHash),
        customSlug: portal.customSlug || "",
        defaultViewMode: (portal.defaultViewMode === "modern" ? "modern" : "saga") as "modern" | "saga",
      };
    }),
    updateAccountantPortalConfig: protectedProcedure
      .input(
        z.object({
          enabled: z.boolean(),
          pin: z.string().optional(),
          clearPin: z.boolean().optional(),
          customSlug: z.string().optional(),
          regenerateToken: z.boolean().optional(),
          defaultViewMode: z.enum(["modern", "saga"]).optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const db = await getDb();
        if (!db) throw new Error("DB indisponibil");
        const { tenants } = await import("../drizzle/schema");
        const { eq } = await import("drizzle-orm");
        const [t] = await db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
        if (!t) throw new Error("Firma nu a fost găsită");

        let s: any = {};
        try {
          s = JSON.parse(t.settings || "{}");
        } catch {}

        const crypto = await import("crypto");
        let portal = s.accountantPortal || {};

        portal.enabled = input.enabled;

        if (input.defaultViewMode) {
          portal.defaultViewMode = input.defaultViewMode;
        }

        if (input.regenerateToken || !portal.token) {
          portal.token = crypto.randomBytes(16).toString("hex");
        }

        if (input.customSlug !== undefined) {
          portal.customSlug = input.customSlug.trim().toLowerCase().replace(/[^a-z0-9-_]/g, "");
        }

        if (input.clearPin) {
          delete portal.pinHash;
        } else if (input.pin && input.pin.trim().length >= 4) {
          portal.pinHash = crypto
            .createHash("sha256")
            .update(input.pin.trim() + "_accountant_portal_salt_smart_invoice")
            .digest("hex");
        }

        s.accountantPortal = portal;
        await db.update(tenants).set({ settings: JSON.stringify(s) }).where(eq(tenants.id, tenantId));

        return {
          success: true,
          enabled: Boolean(portal.enabled),
          token: portal.token,
          hasPin: Boolean(portal.pinHash),
          customSlug: portal.customSlug || "",
          defaultViewMode: (portal.defaultViewMode === "modern" ? "modern" : "saga") as "modern" | "saga",
        };
      }),
  }),

  invoices: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      
      const db = await getDb();
      if (!db) return [];
      const tenantId = tenantOf(ctx);
      const { getTenantBankReconciliationMaps } = await import("./bankInvoiceReconciliation");
      const { byInvoiceKey } = await getTenantBankReconciliationMaps(db, tenantId);
      const res = await db
        .select(archiveListCols)
        .from(invoiceArchive)
        .where(
          and(
            eq(invoiceArchive.tenantId, tenantId),
            eq(invoiceArchive.direction, "in")
          )
        )
        .orderBy(desc(invoiceArchive.createdAt));

      if (res.length === 0) return [];
      const itemIds = res.map(r => r.id);
      const lines = await db
        .select()
        .from(invoiceArchiveLines)
        .where(inArray(invoiceArchiveLines.invoiceArchiveId, itemIds));

      const linesMap = new Map<number, string[]>();
      for (const l of lines) {
        if (!linesMap.has(l.invoiceArchiveId))
          linesMap.set(l.invoiceArchiveId, []);
        linesMap.get(l.invoiceArchiveId)!.push(l.description);
      }

      return res.map(row => ({
        ...row,
        itemsText: (linesMap.get(row.id) || []).join(" "),
        bankPayment:
          row.status === "processed" || row.status === "refactured"
            ? byInvoiceKey.get(`archive:${row.id}`) || null
            : null,
      }));
    }),
    listEmise: protectedProcedure.query(async ({ ctx }) => {
      
      const db = await getDb();
      if (!db) return [];
      const tenantId = tenantOf(ctx);
      const { getTenantBankReconciliationMaps } = await import("./bankInvoiceReconciliation");
      const { byInvoiceKey } = await getTenantBankReconciliationMaps(db, tenantId);
      const res = await db
        .select(archiveListCols)
        .from(invoiceArchive)
        .where(
          and(
            eq(invoiceArchive.tenantId, tenantId),
            eq(invoiceArchive.direction, "out")
          )
        )
        .orderBy(desc(invoiceArchive.createdAt));

      if (res.length === 0) return [];
      const itemIds = res.map(r => r.id);
      const lines = await db
        .select()
        .from(invoiceArchiveLines)
        .where(inArray(invoiceArchiveLines.invoiceArchiveId, itemIds));

      const linesMap = new Map<number, string[]>();
      for (const l of lines) {
        if (!linesMap.has(l.invoiceArchiveId))
          linesMap.set(l.invoiceArchiveId, []);
        linesMap.get(l.invoiceArchiveId)!.push(l.description);
      }

      return res.map(row => ({
        ...row,
        itemsText: (linesMap.get(row.id) || []).join(" "),
        bankPayment:
          row.status === "processed" || row.status === "refactured"
            ? byInvoiceKey.get(`archive:${row.id}`) || null
            : null,
      }));
    }),
    importSpv: protectedProcedure
      .input(
        z.array(
          z.object({
            invoiceNumber: z.string(),
            supplierName: z.string(),
            supplierCUI: z.string(),
            issueDate: z.string(),
            dueDate: z.string().optional(),
            total: z.number(),
            totalVAT: z.number(),
            currency: z.string().default("RON"),
            xmlContent: z.string().optional(),
            lines: z.array(
              z.object({
                description: z.string(),
                quantity: z.number(),
                unitPrice: z.number(),
                unit: z.string().default("buc"),
                vatRate: z.number().optional(),
              })
            ),
          })
        )
      )
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new Error("DB not connected");

        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const { tenants } = await import("../drizzle/schema");
        const [tenantRow] = await db
          .select({ cui: tenants.cui })
          .from(tenants)
          .where(eq(tenants.id, tenantId))
          .limit(1);
        const cleanTenantCif = String(tenantRow?.cui || "")
          .trim()
          .toUpperCase()
          .replace(/^RO/i, "")
          .replace(/[^A-Z0-9]/g, "");

        const extractPartyCifsLocal = (partyWrapper: any): string[] => {
          const party = partyWrapper?.["Party"] ?? partyWrapper?.["cac:Party"] ?? partyWrapper;
          if (!party || typeof party !== "object") return [];
          const cifs = new Set<string>();
          const nodeTxt = (v: any) =>
            v && typeof v === "object" ? String(v["#text"] ?? v["_text"] ?? "").trim() : String(v ?? "").trim();
          const norm = (raw: any) =>
            String(raw || "").trim().toUpperCase().replace(/^RO/i, "").replace(/[^A-Z0-9]/g, "");
          const taxSchemes = party["PartyTaxScheme"] ?? party["cac:PartyTaxScheme"];
          const taxArr = Array.isArray(taxSchemes) ? taxSchemes : taxSchemes ? [taxSchemes] : [];
          for (const ts of taxArr) {
            const c = norm(nodeTxt(ts?.["CompanyID"] ?? ts?.["cbc:CompanyID"]));
            if (c) cifs.add(c);
          }
          const legals = party["PartyLegalEntity"] ?? party["cac:PartyLegalEntity"];
          const legArr = Array.isArray(legals) ? legals : legals ? [legals] : [];
          for (const le of legArr) {
            const c = norm(nodeTxt(le?.["CompanyID"] ?? le?.["cbc:CompanyID"]));
            if (c) cifs.add(c);
          }
          return Array.from(cifs);
        };

        const insertedIds: number[] = [];

        for (const inv of input) {
          let finalFileUrl = await assertSafeInvoiceFileUrl(
            db,
            (inv as any).pdfUrl || "spv_import",
            tenantId
          );

          let direction: "in" | "out" = "in";
          if (inv.xmlContent) {
            if (!cleanTenantCif) {
              throw new TRPCError({
                code: "PRECONDITION_FAILED",
                message: "CUI-ul firmei nu este configurat în profilul companiei.",
              });
            }
            const { XMLParser } = await import("fast-xml-parser");
            const xmlParser = new XMLParser({
              numberParseOptions: { leadingZeros: false, hex: false, eNotation: false },
              ignoreAttributes: false,
              attributeNamePrefix: "@_",
              removeNSPrefix: true,
            });
            const parsedXml = xmlParser.parse(inv.xmlContent);
            const rootKey = Object.keys(parsedXml).find(
              k => k.includes("Invoice") || k.includes("CreditNote")
            );
            const invObj = rootKey ? parsedXml[rootKey] : null;
            if (!invObj) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Fișierul XML e-Factura nu este valid.",
              });
            }
            const supCifs = extractPartyCifsLocal(invObj["AccountingSupplierParty"]);
            const cusCifs = extractPartyCifsLocal(invObj["AccountingCustomerParty"]);
            if (!supCifs.includes(cleanTenantCif) && !cusCifs.includes(cleanTenantCif)) {
              throw new TRPCError({
                code: "FORBIDDEN",
                message: "Factura XML nu aparține CUI-ului firmei curente.",
              });
            }
            if (supCifs.includes(cleanTenantCif) && !cusCifs.includes(cleanTenantCif)) {
              direction = "out";
            }

            const pdfRes = await convertXmlToPdf(
              inv.xmlContent,
              `Factura_${inv.invoiceNumber}_${Date.now()}`,
              tenantId
            );
            if (pdfRes) {
              finalFileUrl = pdfRes.url;
            }
          }

          const [result] = await db.insert(invoiceArchive).values({
            tenantId,
            fileKey: "spv_import",
            fileUrl: finalFileUrl,
            fileName: `Factura_${inv.invoiceNumber}.xml`,
            fileType: "xml",
            invoiceNumber: inv.invoiceNumber,
            supplierName: inv.supplierName,
            supplierCUI: inv.supplierCUI,
            issueDate: inv.issueDate,
            dueDate: inv.dueDate,
            total: inv.total.toString() as any,
            totalVAT: inv.totalVAT.toString() as any,
            currency: inv.currency,
            source: "spv_anaf",
            direction,
            status: "pending",
            rawXml: inv.xmlContent || null,
          });

          if (inv.lines.length > 0) {
            await db.insert(invoiceArchiveLines).values(
              inv.lines.map(l => ({
                invoiceArchiveId: result.insertId,
                description: l.description,
                quantity: l.quantity.toString() as any,
                unitPrice: l.unitPrice.toString() as any,
                unit: l.unit,
                vatRate: (l.vatRate !== undefined && l.vatRate !== null ? l.vatRate : (inv.totalVAT === 0 ? 0 : 21)).toString() as any,
                total: (l.quantity * l.unitPrice).toString() as any,
                currency: inv.currency,
              }))
            );
          }
          insertedIds.push(result.insertId);
        }
        return insertedIds;
      }),
  }),

  reinvoice: router({
    // List all re-invoices for the current tenant
    list: protectedProcedure.query(async ({ ctx }) => {
      
      return getReInvoicesByTenant((tenantOf(ctx)));
    }),
    // Get next available re-invoice number
    nextNumber: protectedProcedure.query(async ({ ctx }) => {
      
      return getNextReInvoiceNumber((tenantOf(ctx)));
    }),
    // Get a single re-invoice with its lines
    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        
        return getReInvoiceById(input.id, (tenantOf(ctx)));
      }),
    // Create (generate) a new re-invoice and save to DB
    create: protectedProcedure
      .input(
        z.object({
          sourceInvoiceId: z.string().optional(),
          sourceInvoiceIds: z.array(z.number()).optional(),
          sourceInvoiceNumber: z.string().optional(),
          sourceSupplierName: z.string().optional(),
          clientId: z.number().optional(),
          clientName: z.string(),
          clientCUI: z.string().optional(),
          clientAddress: z.string().optional(),
          clientCity: z.string().optional(),
          clientEmail: z.string().optional(),
          clientPhone: z.string().optional(),
          issueDate: z.string(),
          dueDate: z.string().optional(),
          subtotal: z.number(),
          totalVAT: z.number(),
          total: z.number(),
          currency: z.string().default("RON"),
          status: z
            .enum(["draft", "sent", "paid", "overdue", "cancelled"])
            .default("draft"),
          notes: z.string().optional(),
          lines: z.array(
            z.object({
              description: z.string(),
              quantity: z.number(),
              originalUnitPrice: z.number().optional(),
              unitPrice: z.number(),
              unit: z.string().optional(),
              vatRate: z.number().optional(),
              vatPercent: z.number().optional(),
              markupPercent: z.number().optional(),
              total: z.number(),
              lineOrder: z.number(),
              devizType: z.string().nullable().optional(),
              devizCode: z.string().nullable().optional(),
            })
          ),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        if (input.clientId) {
          const ownClient = await getClientById(input.clientId, tenantId);
          if (!ownClient) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Clientul selectat nu aparține firmei curente.",
            });
          }
        }
        const number = await getNextReInvoiceNumber(tenantId);

        const res = await createReInvoice({
          tenantId,
          number,
          ...input,
        });

        // Update archive status to refactured
        const db = await getDb();
        if (db) {
          const { invoiceArchive } = await import("../drizzle/schema");
          const { eq, inArray, and } = await import("drizzle-orm");
          if (input.sourceInvoiceId && input.sourceInvoiceId !== "multiplu") {
            const parsedSourceId = parseInt(input.sourceInvoiceId, 10);
            if (Number.isFinite(parsedSourceId) && parsedSourceId > 0) {
              await db
                .update(invoiceArchive)
                .set({ status: "refactured" })
                .where(and(eq(invoiceArchive.id, parsedSourceId), eq(invoiceArchive.tenantId, tenantOf(ctx))));
            }
          } else if (
            input.sourceInvoiceIds &&
            input.sourceInvoiceIds.length > 0
          ) {
            await db
              .update(invoiceArchive)
              .set({ status: "refactured" })
              .where(and(inArray(invoiceArchive.id, input.sourceInvoiceIds), eq(invoiceArchive.tenantId, tenantOf(ctx))));
          }
        }

        return res;
      }),

    sendToSpv: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        
        const db = await getDb();
        if (!db) throw new Error("No DB");

        // 1. Get invoice and lines
        const invoiceData = await getReInvoiceById(input.id, (tenantOf(ctx)));
        if (!invoiceData) throw new Error("Invoice not found");

        if (
          (invoiceData as any).spvStatus === "validat" ||
          ((invoiceData as any).spvStatus === "in_procesare" && (invoiceData as any).spvIndex)
        ) {
          return {
            success: false,
            error: `Factura este deja transmisă în SPV ANAF (Index încărcare: ${(invoiceData as any).spvIndex || "activ"}). Re-transmiterea este blocată pentru a nu dubla factura la client.`,
          };
        }

        // 2. Get tenant
        const { tenants } = await import("../drizzle/schema");
        const { eq } = await import("drizzle-orm");
        const tenantData = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, (tenantOf(ctx))))
          .limit(1);
        if (tenantData.length === 0) throw new Error("Tenant not found");

        // 3. Generate XML
        const { generateUblXml, normalizeUblDate } = await import("./anafXmlGenerator");
        let ublRate: number | undefined = undefined;
        const invCur = String((invoiceData as any).currency || "RON").toUpperCase();
        if (invCur !== "RON") {
          const { getBnrRateForDate } = await import("./bnrService");
          const r = await getBnrRateForDate(
            normalizeUblDate((invoiceData as any).issueDate),
            invCur
          );
          ublRate = r?.rate;
        }
        const xmlContent = generateUblXml(
          invoiceData as any,
          invoiceData.lines as any,
          tenantData[0],
          ublRate
        );

        // 4. Upload to ANAF
        const { uploadInvoiceToSPV } = await import("./anafApi");
        const result = await uploadInvoiceToSPV(
          (tenantOf(ctx)),
          input.id,
          xmlContent,
          tenantData[0].cui || ""
        );

        return result;
      }),

    checkSpvStatus: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { reInvoices } = await import("../drizzle/schema");
        const { eq, and } = await import("drizzle-orm");
        const [inv] = await db
          .select()
          .from(reInvoices)
          .where(
            and(
              eq(reInvoices.id, input.id),
              eq(reInvoices.tenantId, tenantId)
            )
          );
        if (!inv) throw new Error("Factura nu a fost găsită");
        if (!inv.spvIndex) throw new Error("Factura nu are index SPV. Trimite-o mai întâi.");

        const { getValidSpvToken, refreshSpvToken } = await import("./anafApi");
        const tokenData = await getValidSpvToken(tenantId);
        if (!tokenData?.token) throw new Error("SPV nu este conectat.");

        let token = tokenData.token;
        const statusUrl = `https://api.anaf.ro/prod/FCTEL/rest/stareMesaj?id_incarcare=${inv.spvIndex}`;
        let resp = await fetch(statusUrl, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15000),
        });
        let text = await resp.text();

        if (resp.status === 401 && tokenData.integration?.apiSecret) {
          const refreshedToken = await refreshSpvToken(tokenData.integration);
          if (refreshedToken) {
            token = refreshedToken;
            resp = await fetch(statusUrl, {
              headers: { Authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(15000),
            });
            text = await resp.text();
          }
        }

        let stare = "";
        let errors: string[] = [];
        let idDescarcare = "";

        try {
          const json = JSON.parse(text);
          stare = json.stare || json.Stare || "";
          if (json.Erori && Array.isArray(json.Erori)) {
            errors = json.Erori.map((e: any) => e.errorMessage || e.message || String(e));
          }
        } catch {
          const stareAttr = text.match(/stare="([^"]+)"/i);
          if (stareAttr) stare = stareAttr[1];
          const idDescAttr = text.match(/id_descarcare="([^"]+)"/i);
          if (idDescAttr && idDescAttr[1]) idDescarcare = idDescAttr[1];
        }

        if (stare.toLowerCase() === "nok" && idDescarcare) {
          try {
            const AdmZip = (await import("adm-zip")).default;
            const errResp = await fetch(
              `https://api.anaf.ro/prod/FCTEL/rest/descarcare?id=${idDescarcare}`,
              { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) }
            );
            const buf = Buffer.from(await errResp.arrayBuffer());
            let errXml = "";
            if (buf.slice(0, 4).toString("hex") === "504b0304") {
              const zip = new AdmZip(buf);
              const xmlEntry = zip.getEntries().find(e =>
                e.entryName.toLowerCase().endsWith(".xml") &&
                !e.entryName.toLowerCase().includes("semnatura")
              );
              if (xmlEntry) errXml = xmlEntry.getData().toString("utf8");
            } else {
              errXml = buf.toString("utf8");
            }

            const errMsgMatches = Array.from(errXml.matchAll(/errorMessage="([^"]+)"/gi));
            for (const m of errMsgMatches) errors.push(m[1]);
            const descMatches = Array.from(errXml.matchAll(/descriere="([^"]+)"/gi));
            for (const m of descMatches) errors.push(m[1]);
            if (!errors.length) {
              const tagMatches = Array.from(errXml.matchAll(/<eroare[^>]*>([^<]+)<\/eroare>/gi));
              for (const m of tagMatches) errors.push(m[1]);
            }
            if (!errors.length) {
              errors.push("Factura a fost respinsă de ANAF. Intră în portalul SPV pentru detalii.");
            }
          } catch (e: any) {
            console.warn("[SPV Error Details ReInvoice] Failed:", e.message);
            errors.push("Factura a fost respinsă de ANAF. Intră în portalul SPV pentru detalii.");
          }
        }

        const normalized = stare.toLowerCase();
        let newStatus: string = inv.spvStatus || "in_procesare";
        if (normalized === "ok") newStatus = "validat";
        else if (normalized.includes("prelucrare") || normalized.includes("procesare")) newStatus = "in_procesare";
        else if (normalized === "nok") newStatus = "eroare";

        await db
          .update(reInvoices)
          .set({
            spvStatus: newStatus as any,
            spvError: errors.length > 0 ? errors.join("; ") : (newStatus === "eroare" ? stare : null),
          })
          .where(and(eq(reInvoices.id, input.id), eq(reInvoices.tenantId, tenantId)));

        return {
          status: newStatus,
          stare,
          errors,
          raw: text.slice(0, 500),
        };
      }),

    // Update status
    updateStatus: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          status: z.enum(["draft", "sent", "paid", "overdue", "cancelled"]),
        })
      )
      .mutation(async ({ input, ctx }) => {
        
        return updateReInvoiceStatus(input.id, (tenantOf(ctx)), input.status);
      }),
    // Delete
    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        return deleteReInvoice(input.id, tenantId);
      }),
    // Download PDF (unchanged)
    downloadPDF: protectedProcedure
      .input(
        z.object({
          number: z.string(),
          date: z.string(),
          dueDate: z.string(),
          clientName: z.string(),
          clientCUI: z.string(),
          clientAddress: z.string(),
          clientCity: z.string(),
          clientCounty: z.string(),
          clientEmail: z.string(),
          clientPhone: z.string(),
          companyName: z.string(),
          companyCUI: z.string(),
          companyAddress: z.string(),
          companyCity: z.string(),
          companyCounty: z.string(),
          companyEmail: z.string(),
          companyPhone: z.string(),
          companyIBAN: z.string(),
          companyBank: z.string(),
          lines: z.array(
            z.object({
              description: z.string(),
              quantity: z.number(),
              unitPrice: z.number(),
              unit: z.string(),
              vatRate: z.number(),
              total: z.number(),
            })
          ),
          subtotal: z.number(),
          totalVAT: z.number(),
          total: z.number(),
          currency: z.string(),
          notes: z.string().optional(),
          logoBase64: z.string().optional(),
          logoHasBackground: z.boolean().optional(),
          logoBgColor: z.string().optional(),
          themeColor: z.string().optional(),
          template: z.enum(["classic", "modern", "minimal"]).optional(),
        })
      )
      .mutation(async ({ input }) => {
        const pdfStream = generateReInvoicePDF(input);
        const buffer = await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          pdfStream.on("data", (chunk: any) =>
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
          );
          pdfStream.on("end", () => resolve(Buffer.concat(chunks)));
          pdfStream.on("error", reject);
        });
        return {
          success: true,
          pdfBase64: buffer.toString("base64"),
          filename: `${input.number}.pdf`,
        };
      }),
  }),
  costCenters: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      
      return getCostCentersByTenant((tenantOf(ctx)));
    }),
    create: protectedProcedure
      .input(
        z.object({
          name: z.string().min(1),
          address: z.string().optional(),
          cui: z.string().optional(),
          email: z.string().email().optional().or(z.literal("")),
          phone: z.string().optional(),
          city: z.string().optional(),
          country: z.string().optional(),
          categoryId: z.number().nullable().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        if (input.categoryId !== undefined && input.categoryId !== null) {
          const db = await getDb();
          if (!db) throw new Error("No DB");
          const { costCenterCategories } = await import("../drizzle/schema");
          const [ownCat] = await db
            .select({ id: costCenterCategories.id })
            .from(costCenterCategories)
            .where(
              and(
                eq(costCenterCategories.id, input.categoryId),
                eq(costCenterCategories.tenantId, tenantId)
              )
            )
            .limit(1);
          if (!ownCat) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Categoria selectată nu aparține firmei curente.",
            });
          }
        }
        return createCostCenter({
          tenantId,
          ...input,
        });
      }),
    update: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          name: z.string().min(1).optional(),
          address: z.string().optional(),
          cui: z.string().optional(),
          email: z.string().email().optional().or(z.literal("")),
          phone: z.string().optional(),
          city: z.string().optional(),
          country: z.string().optional(),
          categoryId: z.number().nullable().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        if (input.categoryId !== undefined && input.categoryId !== null) {
          const db = await getDb();
          if (!db) throw new Error("No DB");
          const { costCenterCategories } = await import("../drizzle/schema");
          const [ownCat] = await db
            .select({ id: costCenterCategories.id })
            .from(costCenterCategories)
            .where(
              and(
                eq(costCenterCategories.id, input.categoryId),
                eq(costCenterCategories.tenantId, tenantId)
              )
            )
            .limit(1);
          if (!ownCat) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Categoria selectată nu aparține firmei curente.",
            });
          }
        }
        const { id, ...data } = input;
        return updateCostCenter(id, tenantId, data);
      }),
    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        
        return deleteCostCenter(input.id, (tenantOf(ctx)));
      }),
    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        
        return getCostCenterById(input.id, (tenantOf(ctx)));
      }),

    // ─── Categories Nomenclator ───────────────────────────────
    listCategories: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
      const { costCenterCategories } = await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");
      return db.select().from(costCenterCategories)
        .where(eq(costCenterCategories.tenantId, (tenantOf(ctx))))
        .orderBy(costCenterCategories.name);
    }),
    createCategory: protectedProcedure
      .input(z.object({ name: z.string().min(1).max(100), color: z.string().length(7).optional() }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
        const { costCenterCategories } = await import("../drizzle/schema");
        await db.insert(costCenterCategories).values({
          tenantId: (tenantOf(ctx)),
          name: input.name.trim(),
          color: input.color || "#6366f1",
        });
        return { success: true };
      }),
    updateCategory: protectedProcedure
      .input(z.object({ id: z.number(), name: z.string().min(1).max(100).optional(), color: z.string().length(7).optional() }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
        const { costCenterCategories } = await import("../drizzle/schema");
        const { eq, and } = await import("drizzle-orm");
        const { id, ...data } = input;
        await db.update(costCenterCategories).set(data)
          .where(and(eq(costCenterCategories.id, id), eq(costCenterCategories.tenantId, (tenantOf(ctx)))));
        return { success: true };
      }),
    deleteCategory: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
        const { costCenterCategories } = await import("../drizzle/schema");
        const { eq, and } = await import("drizzle-orm");
        await db.delete(costCenterCategories)
          .where(and(eq(costCenterCategories.id, input.id), eq(costCenterCategories.tenantId, (tenantOf(ctx)))));
        return { success: true };
      }),
    listRules: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
      const { costCenterRules } = await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");
      return db.select().from(costCenterRules).where(eq(costCenterRules.tenantId, (tenantOf(ctx))));
    }),
    createRule: protectedProcedure
      .input(
        z.object({
          costCenterId: z.number(),
          conditionValue: z.string().optional(), // CUI filter
          matchName: z.string().optional(),      // Name filter
          addressKeyword: z.string().optional(), // Location filter
          lineKeyword: z.string().optional(),    // Keyword in invoice lines
        })
      )
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
        const tenantId = tenantOf(ctx);
        const ownCc = await getCostCenterById(input.costCenterId, tenantId);
        if (!ownCc) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Centrul de cost nu aparține firmei curente." });
        }
        const { costCenterRules } = await import("../drizzle/schema");
        return db.insert(costCenterRules).values({
          tenantId,
          conditionType: "MULTI",
          conditionValue: input.conditionValue || "",
          matchName: input.matchName || null,
          addressKeyword: input.addressKeyword || null,
          lineKeyword: input.lineKeyword || null,
          costCenterId: input.costCenterId,
        });
      }),
    deleteRule: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
        const { costCenterRules } = await import("../drizzle/schema");
        const { eq, and } = await import("drizzle-orm");
        return db
          .delete(costCenterRules)
          .where(and(eq(costCenterRules.id, input.id), eq(costCenterRules.tenantId, (tenantOf(ctx)))));
      }),
    updateRule: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          costCenterId: z.number(),
          conditionValue: z.string().optional(), // CUI filter
          matchName: z.string().optional(),      // Name filter
          addressKeyword: z.string().optional(), // Location filter
          lineKeyword: z.string().optional(),    // Keyword in invoice lines
        })
      )
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
        const tenantId = tenantOf(ctx);
        const ownCc = await getCostCenterById(input.costCenterId, tenantId);
        if (!ownCc) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Centrul de cost nu aparține firmei curente." });
        }
        const { costCenterRules } = await import("../drizzle/schema");
        const { eq, and } = await import("drizzle-orm");
        const { id, ...data } = input;
        return db
          .update(costCenterRules)
          .set({
            conditionType: "MULTI",
            conditionValue: data.conditionValue || "",
            matchName: data.matchName || null,
            addressKeyword: data.addressKeyword || null,
            lineKeyword: data.lineKeyword || null,
            costCenterId: data.costCenterId,
          })
          .where(and(eq(costCenterRules.id, id), eq(costCenterRules.tenantId, tenantId)));
      }),
    getInvoicesByCostCenter: protectedProcedure
      .input(z.object({
        costCenterId: z.number(),
        supplierSearch: z.string().optional(),
        dateFrom: z.string().optional(),
        dateTo: z.string().optional(),
      }))
      .query(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
        const { invoiceArchive } = await import("../drizzle/schema");
        const { eq, and, like, gte, lte, or } = await import("drizzle-orm");

        const conditions: any[] = [
          eq(invoiceArchive.tenantId, (tenantOf(ctx))),
          eq(invoiceArchive.costCenterId, input.costCenterId),
        ];

        if (input.supplierSearch && input.supplierSearch.trim()) {
          const term = `%${input.supplierSearch.trim()}%`;
          conditions.push(or(
            like(invoiceArchive.supplierName, term),
            like(invoiceArchive.supplierCUI, term)
          ));
        }
        if (input.dateFrom) conditions.push(gte(invoiceArchive.issueDate, input.dateFrom));
        if (input.dateTo) conditions.push(lte(invoiceArchive.issueDate, input.dateTo));

        return db
          .select({
            id: invoiceArchive.id,
            invoiceNumber: invoiceArchive.invoiceNumber,
            supplierName: invoiceArchive.supplierName,
            supplierCUI: invoiceArchive.supplierCUI,
            total: invoiceArchive.total,
            totalVAT: invoiceArchive.totalVAT,
            currency: invoiceArchive.currency,
            issueDate: invoiceArchive.issueDate,
            dueDate: invoiceArchive.dueDate,
            status: invoiceArchive.status,
            direction: invoiceArchive.direction,
          })
          .from(invoiceArchive)
          .where(and(...conditions))
          .orderBy(invoiceArchive.issueDate)
          .limit(1000);
      }),
    getUniqueSuppliers: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
      const { invoiceArchive } = await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");
      
      // Fetch ALL suppliers from ALL invoices (no direction filter)
      const distinctSuppliers = await db
        .select({
          supplierCUI: invoiceArchive.supplierCUI,
          supplierName: invoiceArchive.supplierName,
        })
        .from(invoiceArchive)
        .where(eq(invoiceArchive.tenantId, (tenantOf(ctx))))
        .groupBy(invoiceArchive.supplierCUI, invoiceArchive.supplierName)
        .limit(500);

      return distinctSuppliers.filter(s => s.supplierCUI || s.supplierName);
    }),
    recalculateRules: protectedProcedure.mutation(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
      const tenantId = tenantOf(ctx);
      const { invoiceArchive, costCenterRules, invoiceArchiveLines } = await import("../drizzle/schema");
      const { eq, and, inArray } = await import("drizzle-orm");
      
      const rules = await db
        .select()
        .from(costCenterRules)
        .where(and(eq(costCenterRules.tenantId, tenantId), eq(costCenterRules.isActive, 1)));
        
      if (rules.length === 0) return { updated: 0 };
      
      const invoices = await db
        .select()
        .from(invoiceArchive)
        .where(eq(invoiceArchive.tenantId, tenantId));

      // Pre-load all lines for this tenant's invoices (batch, not per invoice)
      const invoiceIds = invoices.map(i => i.id);
      let linesMap = new Map<number, string[]>(); // invoiceId -> [descriptions]
      if (invoiceIds.length > 0) {
        const allLines = await db
          .select({ invoiceArchiveId: invoiceArchiveLines.invoiceArchiveId, description: invoiceArchiveLines.description })
          .from(invoiceArchiveLines)
          .where(inArray(invoiceArchiveLines.invoiceArchiveId, invoiceIds));
        for (const l of allLines) {
          if (!linesMap.has(l.invoiceArchiveId)) linesMap.set(l.invoiceArchiveId, []);
          linesMap.get(l.invoiceArchiveId)!.push((l.description || "").toLowerCase());
        }
      }

      const extractXmlAddressText = (rawXml?: string | null, notes?: string | null): string => {
        const parts: string[] = [];
        if (notes) parts.push(notes);
        if (rawXml) {
          const tagMatches = rawXml.matchAll(
            /<(?:cbc:)?(?:StreetName|AdditionalStreetName|CityName|CountrySubentity|Line|PostalZone)[^>]*>([\s\S]*?)<\/(?:cbc:)?(?:StreetName|AdditionalStreetName|CityName|CountrySubentity|Line|PostalZone)>/gi
          );
          for (const m of tagMatches) {
            if (m[1]) parts.push(m[1].trim());
          }
        }
        return parts.join(" ").toLowerCase();
      };
        
      let updatedCount = 0;
      for (const invoice of invoices) {
        let assignedCostCenterId = null;
        const invoiceLines = linesMap.get(invoice.id) || [];
        const addrText = extractXmlAddressText(invoice.rawXml, invoice.notes);

        for (const rule of rules) {
          const hasCUI  = rule.conditionValue && rule.conditionValue.trim() !== "";
          const hasName = rule.matchName && rule.matchName.trim() !== "";
          const hasAddr = rule.addressKeyword && rule.addressKeyword.trim() !== "";
          const hasLine = rule.lineKeyword && rule.lineKeyword.trim() !== "";

          if (!hasCUI && !hasName && !hasAddr && !hasLine) continue; // empty rule

          const cuiOk  = !hasCUI  || (invoice.supplierCUI  && invoice.supplierCUI.toLowerCase().includes(rule.conditionValue!.toLowerCase()));
          const nameOk = !hasName || (invoice.supplierName && invoice.supplierName.toLowerCase().includes(rule.matchName!.toLowerCase()));
          const addrOk = !hasAddr || (addrText.length > 0 && addrText.includes(rule.addressKeyword!.toLowerCase()));
          // lineKeyword: at least one line description must contain the keyword
          const lineOk = !hasLine || invoiceLines.some(desc => desc.includes(rule.lineKeyword!.toLowerCase()));

          if (cuiOk && nameOk && addrOk && lineOk) {
            assignedCostCenterId = rule.costCenterId;
            break;
          }
        }
        
        if (assignedCostCenterId && assignedCostCenterId !== invoice.costCenterId) {
          await db
            .update(invoiceArchive)
            .set({ costCenterId: assignedCostCenterId })
            .where(and(eq(invoiceArchive.id, invoice.id), eq(invoiceArchive.tenantId, tenantId)));
          updatedCount++;
        }
      }
      return { updated: updatedCount };
    }),
  }),

  clients: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      
      return getClientsByTenant((tenantOf(ctx)));
    }),
    searchPartners: protectedProcedure
      .input(
        z
          .object({
            query: z.string().optional(),
            limit: z.number().optional(),
            onlyClients: z.boolean().optional(),
          })
          .optional()
      )
      .query(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        const q = (input?.query || "").trim().toLowerCase();
        const limit = input?.limit || 50;
        const onlyClients = Boolean(input?.onlyClients);

        const db = await import("./db").then(m => m.getDb());
        if (!db) return [];

        const { clients } = await import("../drizzle/schema");
        const { sagaFurnizori } = await import("../modules/saga/schema");

        const clientList = await db
          .select()
          .from(clients)
          .where(eq(clients.tenantId, tenantId));

        const furnizoriList = onlyClients
          ? []
          : await db
              .select()
              .from(sagaFurnizori)
              .where(eq(sagaFurnizori.tenantId, tenantId));

        const partners: Array<{
          id: number | string;
          clientId?: number;
          name: string;
          cui?: string | null;
          regCom?: string | null;
          address?: string | null;
          city?: string | null;
          country?: string | null;
          email?: string | null;
          phone?: string | null;
          sagaCode?: string | null;
          isSupplier: boolean;
          source: "client" | "saga_furnizor";
        }> = [];

        const seenCui = new Set<string>();

        for (const c of clientList) {
          if (onlyClients && c.isSupplier === 1) continue;
          const cleanCui = (c.cui || "").replace(/^RO/i, "").trim().toLowerCase();
          if (cleanCui) seenCui.add(cleanCui);
          partners.push({
            id: c.id,
            clientId: c.id,
            name: c.name,
            cui: c.cui,
            regCom: c.regCom,
            address: c.address,
            city: c.city,
            country: c.country,
            email: c.email,
            phone: c.phone,
            sagaCode: c.sagaCode,
            isSupplier: c.isSupplier === 1,
            source: "client",
          });
        }

        for (const f of furnizoriList) {
          const cleanCui = (f.cui || "").replace(/^RO/i, "").trim().toLowerCase();
          if (cleanCui && seenCui.has(cleanCui)) continue;
          partners.push({
            id: `sf-${f.id}`,
            name: f.denumire,
            cui: f.cui,
            regCom: f.regCom,
            address: f.adresa,
            city: f.localitate,
            country: "RO",
            email: f.email,
            phone: f.telefon,
            sagaCode: f.cod,
            isSupplier: true,
            source: "saga_furnizor",
          });
        }

        if (!q) return partners.slice(0, limit);

        return partners
          .filter(p =>
            p.name.toLowerCase().includes(q) ||
            (p.cui || "").toLowerCase().includes(q) ||
            (p.sagaCode || "").toLowerCase().includes(q)
          )
          .slice(0, limit);
      }),
    create: protectedProcedure
      .input(
        z.object({
          name: z.string().min(1),
          cui: z.string().optional(),
          sagaCode: z.string().optional(),
          address: z.string().optional(),
          city: z.string().optional(),
          country: z.string().optional(),
          email: z.string().email().optional().or(z.literal("")),
          phone: z.string().optional(),
          currency: z.string().optional(),
          regCom: z.string().optional(),
          tva: z.boolean().optional(),
          isSupplier: z.coerce.number().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        
        return createClient({
          tenantId: (tenantOf(ctx)),
          ...input,
        });
      }),
    update: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          name: z.string().min(1).optional(),
          cui: z.string().optional(),
          sagaCode: z.string().optional(),
          address: z.string().optional(),
          city: z.string().optional(),
          country: z.string().optional(),
          email: z.string().email().optional().or(z.literal("")),
          phone: z.string().optional(),
          currency: z.string().optional(),
          regCom: z.string().optional(),
          tva: z.coerce.boolean().optional(),
          isSupplier: z.coerce.number().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        
        const { id, ...data } = input;
        return updateClient(id, (tenantOf(ctx)), data);
      }),
    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        
        return deleteClient(input.id, (tenantOf(ctx)));
      }),
    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        
        return getClientById(input.id, (tenantOf(ctx)));
      }),
    getDetails: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        
        const client = await getClientById(input.id, (tenantOf(ctx)));
        if (!client) throw new Error("Client not found");

        const db = await import("./db").then(m => m.getDb());
        if (!db) throw new Error("DB not available");

        const { eq, or, and, sql, desc } = await import("drizzle-orm");
        const { emittedInvoices, reInvoices, invoiceArchive } =
          await import("../drizzle/schema");

        const rawCui = (client.cui || "").trim();
        const cleanCui = rawCui.replace(/^[A-Z]{2}/i, "").trim();

        // Facturi emise către client (atât din modulul nou de Facturi Emise cât și din Re-Facturi)
        const emitted = await db
          .select(emittedListCols)
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.tenantId, (tenantOf(ctx))),
              or(
                eq(emittedInvoices.clientId, client.id),
                rawCui ? eq(emittedInvoices.clientCUI, rawCui) : sql`1=0`,
                cleanCui
                  ? sql`REPLACE(REPLACE(REPLACE(UPPER(${emittedInvoices.clientCUI}), 'RO', ''), 'BE', ''), ' ', '') = ${cleanCui.toUpperCase()}`
                  : sql`1=0`,
                sql`LOWER(TRIM(${emittedInvoices.clientName})) = LOWER(TRIM(${client.name}))`
              )
            )
          )
          .orderBy(desc(emittedInvoices.issueDate), desc(emittedInvoices.id));

        const reinv = await db
          .select(reInvoiceListCols)
          .from(reInvoices)
          .where(
            and(
              eq(reInvoices.tenantId, (tenantOf(ctx))),
              or(
                eq(reInvoices.clientId, client.id),
                rawCui ? eq(reInvoices.clientCUI, rawCui) : sql`1=0`,
                cleanCui
                  ? sql`REPLACE(REPLACE(REPLACE(UPPER(${reInvoices.clientCUI}), 'RO', ''), 'BE', ''), ' ', '') = ${cleanCui.toUpperCase()}`
                  : sql`1=0`,
                sql`LOWER(TRIM(${reInvoices.clientName})) = LOWER(TRIM(${client.name}))`
              )
            )
          )
          .orderBy(desc(reInvoices.issueDate), desc(reInvoices.id));

        // Also fetch from invoiceArchive where direction = 'out' (e.g. WOODR invoices emitted via SPV)
        const archiveOut = await db
          .select(archiveListCols)
          .from(invoiceArchive)
          .where(
            and(
              eq(invoiceArchive.tenantId, (tenantOf(ctx))),
              eq(invoiceArchive.direction, "out"),
              or(
                rawCui ? eq(invoiceArchive.supplierCUI, rawCui) : sql`1=0`,
                cleanCui
                  ? sql`REPLACE(REPLACE(REPLACE(UPPER(${invoiceArchive.supplierCUI}), 'RO', ''), 'BE', ''), ' ', '') = ${cleanCui.toUpperCase()}`
                  : sql`1=0`,
                sql`LOWER(TRIM(${invoiceArchive.supplierName})) = LOWER(TRIM(${client.name}))`
              )
            )
          )
          .orderBy(desc(invoiceArchive.issueDate), desc(invoiceArchive.id));

        const tenantId = tenantOf(ctx);
        const { getTenantBankReconciliationMaps } = await import(
          "./bankInvoiceReconciliation"
        );
        const bankMaps = await getTenantBankReconciliationMaps(db, tenantId);

        const sentInvoices = [
          ...emitted.map(e => {
            const rawNum = (e.number || `FACT-${e.id}`).trim();
            const rawSer = (e.series || "").trim();
            const fullNum = rawNum.toUpperCase().startsWith(rawSer.toUpperCase())
              ? rawNum
              : `${rawSer} ${rawNum}`.trim();
            return {
              id: e.id,
              number: fullNum,
              issueDate: e.issueDate,
              dueDate: e.dueDate,
              total: e.total,
              currency: e.currency || "RON",
              status: e.status || "draft",
              type: "emitted",
              bankPayment: bankMaps.byInvoiceKey.get(`emitted:${e.id}`) || null,
            };
          }),
          ...archiveOut.map(a => ({
            id: a.id,
            number: a.invoiceNumber || `FACT-${a.id}`,
            issueDate: a.issueDate,
            dueDate: a.dueDate,
            total: a.total,
            currency: a.currency || "RON",
            status: a.status || "sent",
            type: "archive",
            bankPayment: bankMaps.byInvoiceKey.get(`archive:${a.id}`) || null,
          }),
          ),
          ...reinv.map(r => ({
            id: r.id,
            number: r.number || `RF-${r.id}`,
            issueDate: r.issueDate,
            dueDate: r.dueDate,
            total: r.total,
            currency: r.currency || "RON",
            status: r.status || "draft",
            type: "reinvoice",
            bankPayment: bankMaps.byInvoiceKey.get(`reinvoice:${r.id}`) || null,
          })),
        ];

        // Facturi primite de la client (în cazul în care este și furnizor)
        let receivedInvoices: any[] = [];
        if (client.cui || client.name) {
          const rawReceived = await db
            .select(archiveListCols)
            .from(invoiceArchive)
            .where(
              and(
                eq(invoiceArchive.tenantId, tenantId),
                eq(invoiceArchive.direction, "in"),
                or(
                  rawCui ? eq(invoiceArchive.supplierCUI, rawCui) : sql`1=0`,
                  cleanCui
                    ? sql`REPLACE(REPLACE(REPLACE(UPPER(${invoiceArchive.supplierCUI}), 'RO', ''), 'BE', ''), ' ', '') = ${cleanCui.toUpperCase()}`
                    : sql`1=0`,
                  sql`LOWER(TRIM(${invoiceArchive.supplierName})) = LOWER(TRIM(${client.name}))`
                )
              )
            )
            .orderBy(desc(invoiceArchive.issueDate), desc(invoiceArchive.id));
          receivedInvoices = rawReceived.map((r: any) => ({
            ...r,
            bankPayment: bankMaps.byInvoiceKey.get(`archive:${r.id}`) || null,
          }));
        }

        // Top product lines for this client
        let topLines: any[] = [];
        const emittedIds = emitted.map(e => e.id);
        if (emittedIds.length > 0) {
          const { emittedInvoiceLines } = await import("../drizzle/schema");
          const { inArray } = await import("drizzle-orm");
          topLines = await db
            .select({
              description: emittedInvoiceLines.description,
              quantity: emittedInvoiceLines.quantity,
              total: emittedInvoiceLines.total,
            })
            .from(emittedInvoiceLines)
            .where(inArray(emittedInvoiceLines.emittedInvoiceId, emittedIds))
            .limit(100);
        }

        return { client, sentInvoices, receivedInvoices, topLines };
      }),
    getFirmeApiData: protectedProcedure
      .input(
        z.object({
          cui: z.string(),
          forceRefresh: z.boolean().optional(),
        })
      )
      .query(async ({ input }) => {
        const { getCompanyFullDossier } = await import("./firmeApiService");
        const dossier = await getCompanyFullDossier(input.cui, input.forceRefresh);
        return dossier;
      }),
    syncFromFirmeApi: protectedProcedure
      .input(
        z.object({
          clientId: z.number(),
          cui: z.string().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        const client = await getClientById(input.clientId, tenantId);
        if (!client) throw new Error("Clientul nu a fost găsit");

        const targetCui = input.cui || client.cui;
        if (!targetCui) throw new Error("Clientul nu are CUI completat");

        const { getCompanyFullDossier } = await import("./firmeApiService");
        const dossier = await getCompanyFullDossier(targetCui, true);
        if (!dossier || !dossier.general) {
          throw new Error("Nu s-au putut prelua datele din FirmeAPI pentru acest CUI");
        }

        const g = dossier.general;
        const updatedFields: string[] = [];
        const patch: any = {};

        if (g.denumire && g.denumire !== client.name) {
          patch.name = g.denumire;
          updatedFields.push("Denumire");
        }
        if (g.nr_reg_com && g.nr_reg_com !== client.regCom) {
          patch.regCom = g.nr_reg_com;
          updatedFields.push("Nr. Reg. Com.");
        }
        if (g.adresa && (!client.address || client.address.length < 5)) {
          patch.address = g.adresa;
          updatedFields.push("Adresă");
        } else if (g.adresa_sediu_social?.strada && (!client.address || client.address.length < 5)) {
          const streetPart = `${g.adresa_sediu_social.strada} ${g.adresa_sediu_social.numar || ""}`.trim();
          patch.address = streetPart;
          updatedFields.push("Adresă");
        }
        if (g.adresa_sediu_social?.localitate && !client.city) {
          patch.city = g.adresa_sediu_social.localitate;
          updatedFields.push("Localitate");
        }
        if (g.tva !== undefined && g.tva.platitor !== undefined) {
          patch.tva = g.tva.platitor;
          updatedFields.push("Plătitor TVA");
        }
        if (g.telefon && !client.phone) {
          patch.phone = g.telefon;
          updatedFields.push("Telefon");
        }

        if (Object.keys(patch).length > 0) {
          await updateClient(input.clientId, tenantId, patch);
        }

        return {
          success: true,
          updatedFields,
          patch,
        };
      }),
  }),

  // ─── Public endpoints (no auth needed) ─────────────────────────────────────
  public: router({
    // Get active subscription plans for landing page
    plans: publicProcedure.query(async () => {
      const plans = await getAllSubscriptionPlans();
      return plans.filter((p: any) => p.isActive);
    }),
    // Get active modules with pricing for landing page
    modulesWithPricing: publicProcedure.query(async () => {
      return getActiveModulesWithPricing();
    }),
    // Submit trial/lead registration
    submitLead: publicProcedure
      .input(
        z.object({
          name: z.string().min(1),
          email: z.string().email(),
          phone: z.string().optional(),
          company: z.string().optional(),
          message: z.string().optional(),
          planId: z.number().optional(),
          source: z.string().optional(),
        })
      )
      .mutation(async ({ input }) => {
        await createLead(input);
        return { success: true };
      }),
    // Track page visit
    trackVisit: publicProcedure
      .input(
        z.object({
          path: z.string(),
          referrer: z.string().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const ip =
          (ctx.req.headers["x-forwarded-for"] as string) ||
          ctx.req.socket.remoteAddress ||
          "";
        const userAgent = ctx.req.headers["user-agent"] || "";
        await recordPageVisit({
          path: input.path,
          referrer: input.referrer,
          userAgent,
          ip,
        });
        return { success: true };
      }),
    // Get CMS settings (public, for landing page)
    cmsSettings: publicProcedure
      .input(z.object({ group: z.string().optional() }))
      .query(async ({ input }) => {
        return getCmsSettings(input.group);
      }),
  }),

  // ─── Admin-only endpoints (STRICTLY superadmin) ─────────────────────────────
  admin: router({
    // Stats overview
    stats: protectedProcedure.query(async ({ ctx }) => {
      requireSuperadmin(ctx);
      return getAdminStats();
    }),
    // All leads/registrations
    leads: protectedProcedure.query(async ({ ctx }) => {
      requireSuperadmin(ctx);
      return getAllLeads();
    }),
    updateLeadStatus: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          status: z.enum(["new", "contacted", "converted", "lost"]),
        })
      )
      .mutation(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        return updateLeadStatus(input.id, input.status);
      }),
    deleteLead: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        return deleteLead(input.id);
      }),
    // Accounts list
    accounts: protectedProcedure.query(async ({ ctx }) => {
      requireSuperadmin(ctx);
      return getAllAccounts();
    }),
    // Tenants list
    tenants: protectedProcedure.query(async ({ ctx }) => {
      requireSuperadmin(ctx);
      return getAllTenants();
    }),
    updateTenantModules: protectedProcedure
      .input(
        z.object({
          tenantId: z.number(),
          modules: z.object({
            saga: z.boolean().optional(),
            production: z.boolean().optional(),
            costCenters: z.boolean().optional(),
            integrations: z.boolean().optional(),
          }),
        })
      )
      .mutation(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { tenants } = await import("../drizzle/schema");
        const { eq } = await import("drizzle-orm");
        const [t] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, input.tenantId))
          .limit(1);
        if (!t) throw new Error("Compania nu a fost gasita");
        let s: any = {};
        try {
          s = JSON.parse(t.settings || "{}");
        } catch {}
        s.modules = {
          ...(s.modules || {}),
          ...input.modules,
        };
        await db
          .update(tenants)
          .set({ settings: JSON.stringify(s) })
          .where(eq(tenants.id, input.tenantId));
        return { success: true, modules: s.modules };
      }),
    // User Activity & Logins list
    userActivity: protectedProcedure.query(async ({ ctx }) => {
      requireSuperadmin(ctx);
      return getAdminUserActivity();
    }),
    // Subscription plans CRUD
    plans: protectedProcedure.query(async ({ ctx }) => {
      requireSuperadmin(ctx);
      return getAllSubscriptionPlans();
    }),
    createPlan: protectedProcedure
      .input(
        z.object({
          name: z.string().min(1),
          description: z.string().optional(),
          monthlyPrice: z.number().min(0),
          maxCostCenters: z.number().min(1),
          maxUsers: z.number().min(1),
          features: z.string().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        return createSubscriptionPlan(input);
      }),
    updatePlan: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          name: z.string().optional(),
          description: z.string().optional(),
          monthlyPrice: z.number().optional(),
          maxCostCenters: z.number().optional(),
          maxUsers: z.number().optional(),
          features: z.string().optional(),
          isActive: z.number().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        const { id, ...data } = input;
        return updateSubscriptionPlan(id, data);
      }),
    deletePlan: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        return deleteSubscriptionPlan(input.id);
      }),
    // CMS settings
    getCmsSettings: protectedProcedure
      .input(z.object({ group: z.string().optional() }))
      .query(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        return getCmsSettings(input.group);
      }),
    upsertCmsSetting: protectedProcedure
      .input(
        z.object({
          key: z.string(),
          value: z.string(),
          label: z.string().optional(),
          group: z.string().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        if (
          /webhook/i.test(input.key) ||
          (/^https?:\/\//i.test(input.value.trim()) && /url|webhook|endpoint/i.test(input.key))
        ) {
          assertSafeWebhookUrl(input.value);
        }
        return upsertCmsSetting(
          input.key,
          input.value,
          input.label,
          input.group
        );
      }),
    // Traffic stats
    trafficStats: protectedProcedure.query(async ({ ctx }) => {
      requireSuperadmin(ctx);
      return getPageVisitStats();
    }),
    // Modules CRUD
    modules: protectedProcedure.query(async ({ ctx }) => {
      requireSuperadmin(ctx);
      return getAllModules();
    }),
    modulesWithPricing: protectedProcedure.query(async ({ ctx }) => {
      requireSuperadmin(ctx);
      return getActiveModulesWithPricing();
    }),
    upsertModule: protectedProcedure
      .input(
        z.object({
          id: z.number().optional(),
          slug: z.string(),
          name: z.string(),
          description: z.string().optional(),
          icon: z.string().optional(),
          color: z.string().optional(),
          isCombo: z.number().optional(),
          comboModules: z.string().optional(),
          sortOrder: z.number().optional(),
          isActive: z.number().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        return upsertModule(input);
      }),
    deleteModule: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        return deleteModule(input.id);
      }),
    upsertModulePricing: protectedProcedure
      .input(
        z.object({
          id: z.number().optional(),
          moduleId: z.number(),
          currency: z.string(),
          monthlyPrice: z.string(),
          yearlyPrice: z.string().optional(),
          trialDays: z.number().optional(),
          isActive: z.number().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        return upsertModulePricing(input);
      }),
    deleteModulePricing: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        requireSuperadmin(ctx);
        return deleteModulePricing(input.id);
      }),
  }),

  // ─── Invoice Archive ────────────────────────────────────────────────────────
  invoiceArchive: router({
    list: protectedProcedure
      .input(
        z
          .object({
            source: z.string().optional(),
            status: z.string().optional(),
            search: z.string().optional(),
            limit: z.number().optional(),
            offset: z.number().optional(),
          })
          .optional()
      )
      .query(async ({ input, ctx }) => {
        
        return getInvoiceArchiveList((tenantOf(ctx)), input ?? {});
      }),

    stats: protectedProcedure.query(async ({ ctx }) => {
      
      return getInvoiceArchiveStats((tenantOf(ctx)));
    }),

    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        const inv = await getInvoiceArchiveById(input.id, tenantId);
        if (inv && inv.direction !== "out" && !inv.isRead) {
          const db = await getDb();
          if (db) {
            await db
              .update(invoiceArchive)
              .set({ isRead: true, viewedAt: new Date() })
              .where(
                and(
                  eq(invoiceArchive.id, input.id),
                  eq(invoiceArchive.tenantId, tenantId)
                )
              );
          }
          return { ...inv, isRead: true };
        }
        return inv;
      }),

    getByIds: protectedProcedure
      .input(z.object({ ids: z.array(z.number()) }))
      .query(async ({ input, ctx }) => {
        
        return getInvoiceArchiveByIds(input.ids, (tenantOf(ctx)));
      }),

    getLines: protectedProcedure
      .input(z.object({ id: z.number(), excludeNirId: z.number().optional() }))
      .query(async ({ input, ctx }) => {
        
        const db = await getDb();
        if (!db) return [];
        const { nir, nirLines } = await import("../drizzle/schema");
        // Doar facturi ale firmei curente
        const [ownInv] = await db
          .select({ id: invoiceArchive.id })
          .from(invoiceArchive)
          .where(and(eq(invoiceArchive.id, input.id), eq(invoiceArchive.tenantId, tenantOf(ctx))));
        if (!ownInv) return [];
        const lines = await db
          .select()
          .from(invoiceArchiveLines)
          .where(eq(invoiceArchiveLines.invoiceArchiveId, input.id));

        // Find all NIRs linked to this invoice
        const existingNirs = await db
          .select({ id: nir.id })
          .from(nir)
          .where(
            and(
              eq(nir.invoiceArchiveId, input.id),
              eq(nir.tenantId, (tenantOf(ctx)))
            )
          );

        // Optionally exclude the current NIR being edited
        const nirIds = existingNirs
          .map(n => n.id)
          .filter(id => id !== input.excludeNirId);

        let allNirLines: any[] = [];
        if (nirIds.length > 0) {
          allNirLines = await db
            .select()
            .from(nirLines)
            .where(inArray(nirLines.nirId, nirIds));
        }

        const receivedMap = new Map<string, number>();
        for (const nl of allNirLines) {
          const qty = parseFloat(String(nl.cantitateReceptionata || "0"));
          const desc = nl.description || "";
          receivedMap.set(desc, (receivedMap.get(desc) || 0) + qty);
        }

        const [inv] = await db
          .select({ rawXml: invoiceArchive.rawXml, notes: invoiceArchive.notes, total: invoiceArchive.total })
          .from(invoiceArchive)
          .where(eq(invoiceArchive.id, input.id));

        const isCreditNote = !!(
          (inv?.rawXml && (
            inv.rawXml.includes("<CreditNote") ||
            inv.rawXml.includes(":CreditNote") ||
            inv.rawXml.includes("CreditNoteLine") ||
            inv.rawXml.includes("<cbc:InvoiceTypeCode>381</cbc:InvoiceTypeCode>") ||
            inv.rawXml.includes("<InvoiceTypeCode>381</InvoiceTypeCode>")
          )) ||
          (inv?.notes && /storno|credit\s*note/i.test(inv.notes)) ||
          (inv?.total && parseFloat(inv.total) < 0)
        );

        return lines.map(l => {
          let q = parseFloat(String(l.quantity || "1"));
          let tot = parseFloat(String(l.total || "0"));
          if (isCreditNote) {
            if (q > 0) q = -q;
            if (tot > 0) tot = -tot;
          }
          return {
            ...l,
            quantity: String(q),
            total: String(tot),
            receivedQuantity: receivedMap.get(l.description || "") || 0,
          };
        });
      }),

    create: protectedProcedure
      .input(
        z.object({
          fileKey: z.string(),
          fileUrl: z.string(),
          fileName: z.string(),
          fileType: z.enum(["pdf", "xml", "efactura", "other"]).optional(),
          fileSize: z.number().optional(),
          invoiceNumber: z.string().optional(),
          supplierName: z.string().optional(),
          supplierCUI: z.string().optional(),
          issueDate: z.string().optional(),
          dueDate: z.string().optional(),
          total: z.string().optional(),
          totalVAT: z.string().optional(),
          currency: z.string().optional(),
          direction: z.enum(["in", "out"]).optional(),
          rawXml: z.string().optional(),
          source: z
            .enum([
              "smartbill",
              "oblio",
              "fgo",
              "spv_anaf",
              "efactura",
              "pdf_manual",
              "xml_manual",
              "other",
            ])
            .optional(),
          status: z.enum(["pending", "processed", "refactured", "archived"]).optional(),
          notes: z.string().optional(),
          tags: z.string().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const safeFileUrl = await assertSafeInvoiceFileUrl(db, input.fileUrl, tenantId);
        return createInvoiceArchiveEntry({
          ...input,
          currency: input.currency ? input.currency.trim().toUpperCase().slice(0, 3) : "RON",
          direction: input.direction || "in",
          fileUrl: safeFileUrl,
          tenantId,
        });
      }),

    update: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          invoiceNumber: z.string().optional(),
          supplierName: z.string().optional(),
          supplierCUI: z.string().optional(),
          issueDate: z.string().optional(),
          dueDate: z.string().optional(),
          total: z.string().optional(),
          totalVAT: z.string().optional(),
          currency: z.string().optional(),
          direction: z.enum(["in", "out"]).optional(),
          status: z
            .enum(["pending", "processed", "refactured", "archived"])
            .optional(),
          notes: z.string().optional(),
          tags: z.string().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const { id, ...data } = input;
        return updateInvoiceArchiveEntry(id, tenantId, data);
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        await deleteInvoiceArchiveEntry(input.id, tenantId);
        return { success: true };
      }),

    updateStatus: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          status: z.enum(["pending", "processed", "archived", "refactured"]),
        })
      )
      .mutation(async ({ input, ctx }) => {
        
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const tenantId = tenantOf(ctx);
        const { invoiceArchive } = await import("../drizzle/schema");
        const { handleManualInvoiceStatusOverride } = await import("./bankInvoiceReconciliation");
        await handleManualInvoiceStatusOverride(db, tenantId, "archive", input.id, input.status);
        await db
          .update(invoiceArchive)
          .set({ status: input.status })
          .where(
            and(
              eq(invoiceArchive.id, input.id),
              eq(invoiceArchive.tenantId, tenantId)
            )
          );
        return { success: true };
      }),

    markAsRead: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { invoiceArchive } = await import("../drizzle/schema");
        await db
          .update(invoiceArchive)
          .set({ isRead: true, viewedAt: new Date() })
          .where(
            and(
              eq(invoiceArchive.id, input.id),
              eq(invoiceArchive.tenantId, (tenantOf(ctx)))
            )
          );
        return { success: true };
      }),

    markAsUnread: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { invoiceArchive } = await import("../drizzle/schema");
        await db
          .update(invoiceArchive)
          .set({ isRead: false, viewedAt: null })
          .where(
            and(
              eq(invoiceArchive.id, input.id),
              eq(invoiceArchive.tenantId, (tenantOf(ctx)))
            )
          );
        return { success: true };
      }),
  }),

  // ─── Integrations Router ─────────────────────────────────────────────────────
  integrations: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      const list = await getIntegrations(tenantId);
      if (!list.some((i) => i.provider === "spv")) {
        const db = await getDb();
        if (db) {
          const { tenants } = await import("../drizzle/schema");
          const { eq } = await import("drizzle-orm");
          const [t] = await db
            .select({ settings: tenants.settings })
            .from(tenants)
            .where(eq(tenants.id, tenantId))
            .limit(1);
          const s = parseTenantSettingsSafe(t?.settings);
          const pairedPjId = Number(s.pairedPjTenantId);
          if (
            s.entityType === "pf" &&
            pairedPjId > 0 &&
            (await isValidBidirectionalPair(db, tenantId, pairedPjId))
          ) {
            const pairedList = await getIntegrations(pairedPjId);
            const pairedSpv = pairedList.find(
              (i) => i.provider === "spv" && i.status === "active" && i.apiKey
            );
            if (pairedSpv) {
              return [...list, { ...pairedSpv, tenantId }].map(maskIntegrationRow);
            }
          }
        }
      }
      return list.map(maskIntegrationRow);
    }),
    exportSaga: protectedProcedure
      .input(
        z.object({
          month: z.number(),
          year: z.number(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const { generateSagaExportXML, getTenantCompanyProfile, toSagaXmlBuffer } = await import("./sagaXmlGenerator");
        const xml = await generateSagaExportXML(
          tenantId,
          input.month,
          input.year
        );
        const company = await getTenantCompanyProfile(tenantId);
        const safeCui = company.cui.replace(/^RO/i, "").trim() || "EXPORT";
        const filename = `F_${safeCui}_${input.month}_${input.year}.xml`;
        const buffer = toSagaXmlBuffer(xml);
        return { xml, filename, base64: buffer.toString("base64") };
      }),
    upsert: protectedProcedure
      .input(
        z.object({
          provider: z.enum(["smartbill", "spv", "oblio"]),
          apiKey: z.string().optional(),
          apiSecret: z.string().optional(),
          status: z.enum(["active", "inactive", "error"]).optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const existingList = await getIntegrations(tenantId);
        const existingIntg = existingList.find((i) => i.provider === input.provider);

        if (input.provider === "spv") {
          if (
            (input.apiKey !== undefined && input.apiKey !== "" && input.apiKey !== "••••••••") ||
            (input.apiSecret !== undefined && input.apiSecret !== "" && input.apiSecret !== "••••••••")
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Token-urile OAuth SPV pot fi obținute exclusiv prin autentificarea oficială ANAF (/api/spv/callback).",
            });
          }
          await upsertIntegration(tenantId, "spv", {
            apiKey: existingIntg?.apiKey ?? undefined,
            apiSecret: existingIntg?.apiSecret ?? undefined,
            status: input.status,
          });
          return { success: true };
        }

        let nextApiKey = input.apiKey;
        if (nextApiKey === "••••••••") {
          nextApiKey = existingIntg?.apiKey ?? undefined;
        }

        let nextApiSecret = input.apiSecret;
        if (nextApiSecret === "••••••••") {
          nextApiSecret = existingIntg?.apiSecret ?? undefined;
        } else if (nextApiSecret && existingIntg?.apiSecret) {
          try {
            const parsedNew = JSON.parse(nextApiSecret);
            const parsedOld = JSON.parse(existingIntg.apiSecret);
            if (
              parsedNew &&
              typeof parsedNew === "object" &&
              parsedOld &&
              typeof parsedOld === "object"
            ) {
              for (const k of ["secret", "apiSecret", "token", "accessToken", "refreshToken", "password", "apiKey"]) {
                if (parsedNew[k] === "••••••••" && parsedOld[k]) {
                  parsedNew[k] = parsedOld[k];
                }
              }
              nextApiSecret = JSON.stringify(parsedNew);
            }
          } catch {}
        }

        await upsertIntegration(tenantId, input.provider, {
          apiKey: nextApiKey,
          apiSecret: nextApiSecret,
          status: input.status,
        });
        return { success: true };
      }),
    syncOblio: protectedProcedure.mutation(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const { syncOblioInvoices } = await import("./oblioSync");
      return syncOblioInvoices(tenantId);
    }),
    disconnectOblio: protectedProcedure.mutation(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const { integrations } = await import("../drizzle/schema");
      const { and, eq } = await import("drizzle-orm");
      await db
        .delete(integrations)
        .where(
          and(
            eq(integrations.tenantId, tenantId),
            eq(integrations.provider, "oblio")
          )
        );
      return { success: true };
    }),
    disconnectSpv: protectedProcedure.mutation(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const { integrations } = await import("../drizzle/schema");
      const { and, eq } = await import("drizzle-orm");
      await db
        .delete(integrations)
        .where(
          and(
            eq(integrations.tenantId, tenantId),
            eq(integrations.provider, "spv")
          )
        );
      return { success: true };
    }),
    syncSpvManual: protectedProcedure.mutation(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");
      const { integrations } = await import("../drizzle/schema");
      const { and, eq } = await import("drizzle-orm");
      const [spvIntg] = await db
        .select()
        .from(integrations)
        .where(
          and(
            eq(integrations.tenantId, tenantId),
            eq(integrations.provider, "spv")
          )
        );

      if (!spvIntg || !spvIntg.apiKey) {
        throw new Error(
          "SPV nu este configurat sau lipsește token-ul de acces."
        );
      }
      const { syncAllSpv } = await import("./spvCron");
      const result = await syncAllSpv(60, tenantId);
      return {
        success: true,
        imported: result?.imported || 0,
        limitHit: result?.limitHit || 0,
      };
    }),
    testSpvConnection: protectedProcedure.mutation(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const { testSpvConnection } = await import("./spvDiagnostic");
      return await testSpvConnection(tenantId);
    }),
    getSpvOAuthUrl: protectedProcedure.query(async ({ ctx }) => {
      const clientId = process.env.SPV_CLIENT_ID;
      const clientSecret = process.env.SPV_CLIENT_SECRET;
      const redirectUri =
        process.env.SPV_CALLBACK_URL ||
        "https://refactura.up.railway.app/api/spv/callback";
      const authUrl = new URL(
        "https://logincert.anaf.ro/anaf-oauth2/v1/authorize"
      );
      authUrl.searchParams.append("response_type", "code");
      authUrl.searchParams.append("client_id", clientId || "");
      authUrl.searchParams.append("redirect_uri", redirectUri);
      authUrl.searchParams.append("token_content_type", "jwt");
      const tenantId = tenantOf(ctx);
      authUrl.searchParams.append("state", createSpvOAuthState(tenantId));
      // Fetch tenant CUI strictly from tenants.cui
      const { tenants } = await import("../drizzle/schema");
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });
      const [tenant] = await db
        .select({ cui: tenants.cui, settings: tenants.settings })
        .from(tenants)
        .where(eq(tenants.id, tenantId));
      const parsedSettings = parseTenantSettingsSafe(tenant?.settings);
      const cleanCui = String(tenant?.cui || "")
        .replace(/^RO/i, "")
        .trim();
      const entityType: "pj" | "pf" =
        parsedSettings?.entityType === "pf" || /^\d{13}$/.test(cleanCui)
          ? "pf"
          : "pj";
      return {
        url: authUrl.toString(),
        serverConfigured: !!(clientId && clientSecret),
        tenantCui: cleanCui,
        entityType,
      };
    }),
    syncSpv: protectedProcedure
      .input(
        z.object({ zile: z.number().min(1).max(365).optional() }).optional()
      )
      .mutation(async ({ ctx, input }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const { syncAllSpv } = await import("./spvCron");
        const result = await syncAllSpv(input?.zile || 60, tenantId);
        return {
          success: true,
          imported: result?.imported || 0,
          limitHit: result?.limitHit || 0,
        };
      }),
    syncSmartBill: protectedProcedure.mutation(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const { syncSmartBillInvoices } = await import("./smartbillSync");
      return syncSmartBillInvoices(tenantId);
    }),
    // Backfill rawXml for existing SPV invoices
    repopulateXml: protectedProcedure.mutation(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");

      // Find all SPV invoices without rawXml
      const missing = await db
        .select({
          id: invoiceArchive.id,
          fileName: invoiceArchive.fileName,
          tenantId: invoiceArchive.tenantId,
        })
        .from(invoiceArchive)
        .where(
          and(
            eq(invoiceArchive.tenantId, tenantId),
            eq(invoiceArchive.source, "spv_anaf"),
            sql`rawXml IS NULL`
          )
        );

      if (!missing.length) return { updated: 0 };

      // Get SPV token
      const [spvIntg] = await db
        .select()
        .from(integrations)
        .where(
          and(
            eq(integrations.tenantId, (tenantOf(ctx))),
            eq(integrations.provider, "spv"),
            eq(integrations.status, "active")
          )
        );

      if (!spvIntg?.apiKey) throw new Error("SPV nu este conectat");

      const AdmZip = (await import("adm-zip")).default;
      let updated = 0;

      for (const inv of missing) {
        // Try to extract download ID from fileName
        const match = inv.fileName?.match(/SPV_(\d+)/);
        if (!match) continue;

        try {
          const zipRes = await fetch(
            `https://api.anaf.ro/prod/FCTEL/rest/descarcare?id=${match[1]}`,
            {
              headers: { Authorization: `Bearer ${spvIntg.apiKey}` },
              signal: AbortSignal.timeout(30000),
            }
          );
          if (!zipRes.ok) continue;

          const buffer = await zipRes.arrayBuffer();
          const zip = new AdmZip(Buffer.from(buffer));
          const xmlEntry = zip
            .getEntries()
            .find(
              e =>
                e.entryName.toLowerCase().endsWith(".xml") &&
                !e.entryName.toLowerCase().includes("semnatura")
            );
          if (xmlEntry) {
            const xmlContent = xmlEntry.getData().toString("utf8");
            await db
              .update(invoiceArchive)
              .set({ rawXml: xmlContent })
              .where(eq(invoiceArchive.id, inv.id));
            updated++;
          }
        } catch {}
      }
      return { updated, total: missing.length };
    }),
  }),

  products: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      if (!ctx.user?.tenantId) throw new Error("No tenant");
      const db = await getDb();
      if (!db) return [];
      const tenantId = tenantOf(ctx);
      const rawProducts = await db
        .select()
        .from(products)
        .where(eq(products.tenantId, tenantId))
        .orderBy(desc(products.id));

      if (rawProducts.length === 0) return rawProducts;

      // Enrich catalog products with contractual EUR/USD/GBP base prices inferred from tenant's emitted invoices
      try {
        const { emittedInvoices, emittedInvoiceLines } = await import("../drizzle/schema");
        const {
          canonicalizeRecurringProductKey,
          extractHistoricalBnrRateFromNotes,
          inferCleanForeignBasePrice,
        } = await import("../shared/clientRecurringProducts");
        const { inArray } = await import("drizzle-orm");

        const recentInvs = await db
          .select({
            id: emittedInvoices.id,
            number: emittedInvoices.number,
            currency: emittedInvoices.currency,
            notes: emittedInvoices.notes,
            status: emittedInvoices.status,
            total: emittedInvoices.total,
          })
          .from(emittedInvoices)
          .where(eq(emittedInvoices.tenantId, tenantId))
          .orderBy(desc(emittedInvoices.issueDate), desc(emittedInvoices.id))
          .limit(200);

        const validInvs = recentInvs.filter(
          (inv: any) =>
            inv.status !== "cancelled" &&
            parseFloat(String(inv.total || "0")) >= 0
        );

        if (validInvs.length === 0) return rawProducts;

        const invLines = await db
          .select({
            emittedInvoiceId: emittedInvoiceLines.emittedInvoiceId,
            description: emittedInvoiceLines.description,
            unitPrice: emittedInvoiceLines.unitPrice,
          })
          .from(emittedInvoiceLines)
          .where(
            inArray(
              emittedInvoiceLines.emittedInvoiceId,
              validInvs.map((i: any) => i.id)
            )
          );

        const linesByInv = new Map<number, any[]>();
        for (const l of invLines) {
          const arr = linesByInv.get(l.emittedInvoiceId) || [];
          arr.push(l);
          linesByInv.set(l.emittedInvoiceId, arr);
        }

        const foreignByKey = new Map<
          string,
          {
            baseForeignCurrency: "EUR" | "USD" | "GBP";
            baseForeignPrice: number;
            historicalRate: number | null;
            lastInvoiceNumber: string;
          }
        >();

        // Authoritative source 1: Tarife Abonamente (clientSubscriptionTariffs)
        try {
          const { listTenantSubscriptionTariffs, formatTariffInvoiceDescription } =
            await import("./subscriptionTariffsService");
          const activeTariffs = await listTenantSubscriptionTariffs(db, tenantId);
          for (const t of activeTariffs) {
            if (!t.isActive) continue;
            if (
              t.tariffCurrency === "EUR" ||
              t.tariffCurrency === "USD" ||
              t.tariffCurrency === "GBP"
            ) {
              const tKey = canonicalizeRecurringProductKey(
                formatTariffInvoiceDescription(t)
              );
              const sKey = canonicalizeRecurringProductKey(t.serviceName);
              const entry = {
                baseForeignCurrency: t.tariffCurrency,
                baseForeignPrice: t.unitPrice,
                historicalRate: null,
                lastInvoiceNumber: "Tarif abonament",
              };
              if (tKey && !foreignByKey.has(tKey)) foreignByKey.set(tKey, entry);
              if (sKey && !foreignByKey.has(sKey)) foreignByKey.set(sKey, entry);
            }
          }
        } catch {
          // non-blocking fallback to historical invoices
        }

        for (const inv of validInvs) {
          const bnrInfo = extractHistoricalBnrRateFromNotes(inv.notes);
          const invCur = String(inv.currency || "RON").toUpperCase();
          for (const l of linesByInv.get(inv.id) || []) {
            const key = canonicalizeRecurringProductKey(
              String(l.description || "")
            );
            if (!key || foreignByKey.has(key)) continue;
            const up = parseFloat(String(l.unitPrice || "0")) || 0;
            if (up <= 0) continue;
            if (invCur === "RON" && bnrInfo) {
              const inferred = inferCleanForeignBasePrice(up, bnrInfo.rate);
              if (inferred && inferred > 0) {
                foreignByKey.set(key, {
                  baseForeignCurrency: bnrInfo.foreignCurrency,
                  baseForeignPrice: inferred,
                  historicalRate: bnrInfo.rate,
                  lastInvoiceNumber: inv.number || "",
                });
              }
            } else if (
              invCur === "EUR" ||
              invCur === "USD" ||
              invCur === "GBP"
            ) {
              foreignByKey.set(key, {
                baseForeignCurrency: invCur,
                baseForeignPrice: up,
                historicalRate: bnrInfo?.rate ?? null,
                lastInvoiceNumber: inv.number || "",
              });
            }
          }
        }

        return rawProducts.map((p: any) => {
          const key = canonicalizeRecurringProductKey(String(p.name || ""));
          const fInfo = key ? foreignByKey.get(key) : undefined;
          return {
            ...p,
            baseForeignCurrency: fInfo?.baseForeignCurrency ?? null,
            baseForeignPrice: fInfo?.baseForeignPrice ?? null,
            historicalRate: fInfo?.historicalRate ?? null,
            lastInvoiceNumber: fInfo?.lastInvoiceNumber ?? null,
          };
        });
      } catch {
        return rawProducts;
      }
    }),
    create: protectedProcedure
      .input(
        z.object({
          name: z.string(),
          unit: z.string().optional(),
          defaultPrice: z.number().optional(),
          defaultVatRate: z.number().optional(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        if (!ctx.user?.tenantId) throw new Error("No tenant");
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const result = await db.insert(products).values({
          tenantId: (tenantOf(ctx)),
          name: input.name,
          unit: input.unit || "buc",
          defaultPrice: String(input.defaultPrice || 0),
          defaultVatRate:
            input.defaultVatRate !== undefined ? input.defaultVatRate : 21,
        });
        return { id: result[0].insertId };
      }),
    upsert: protectedProcedure
      .input(
        z.object({
          name: z.string(),
          unit: z.string().optional(),
          defaultPrice: z.number().optional(),
          defaultVatRate: z.number().optional(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        if (!ctx.user?.tenantId) throw new Error("No tenant");
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const trimmedName = input.name.trim();
        if (!trimmedName) return { id: 0 };

        const [existing] = await db
          .select()
          .from(products)
          .where(
            and(
              eq(products.tenantId, (tenantOf(ctx))),
              eq(products.name, trimmedName)
            )
          )
          .limit(1);

        if (existing) {
          await db
            .update(products)
            .set({
              unit: input.unit || existing.unit || "buc",
              defaultPrice: String(input.defaultPrice ?? existing.defaultPrice ?? 0),
              defaultVatRate: input.defaultVatRate ?? existing.defaultVatRate ?? 21,
            })
            .where(eq(products.id, existing.id));
          return { id: existing.id };
        } else {
          const result = await db.insert(products).values({
            tenantId: (tenantOf(ctx)),
            name: trimmedName,
            unit: input.unit || "buc",
            defaultPrice: String(input.defaultPrice || 0),
            defaultVatRate: input.defaultVatRate ?? 21,
          });
          return { id: result[0].insertId };
        }
      }),
  }),

  emittedInvoice: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      if (!ctx.user?.tenantId) throw new Error("No tenant");
      const db = await getDb();
      if (!db) throw new Error("No DB");
      const tenantId = tenantOf(ctx);
      const { getTenantBankReconciliationMaps } = await import("./bankInvoiceReconciliation");
      const { byInvoiceKey } = await getTenantBankReconciliationMaps(db, tenantId);
      const rows = await db
        .select(emittedListCols)
        .from(emittedInvoices)
        .where(eq(emittedInvoices.tenantId, tenantId))
        .orderBy(desc(emittedInvoices.createdAt));

      if (rows.length === 0) return [];

      const rowIds = rows.map(r => r.id);
      const lines = await db
        .select()
        .from(emittedInvoiceLines)
        .where(inArray(emittedInvoiceLines.emittedInvoiceId, rowIds));

      const linesMap = new Map<number, string[]>();
      for (const l of lines) {
        if (!linesMap.has(l.emittedInvoiceId))
          linesMap.set(l.emittedInvoiceId, []);
        linesMap.get(l.emittedInvoiceId)!.push(l.description);
      }

      const { getBnrRateForDate } = await import("./bnrService");

      const enrichedRows = await Promise.all(
        rows.map(async row => {
          const isActuallySent =
            row.status === "draft" &&
            (Boolean(row.spvIndex) ||
              row.spvStatus === "validat" ||
              row.spvStatus === "in_procesare");

          const totalNum = parseFloat(String(row.total || 0));
          const curr = (row.currency || "RON").toUpperCase();
          let exchangeRate = 1;
          let rateDate = row.issueDate || "";

          if (curr !== "RON") {
            // Check if explicit rate in notes (e.g. SAGA notes: "EUR la curs 5.2429")
            const notesMatch = row.notes?.match(/curs\s+([0-9]+[.,][0-9]+)/i);
            if (notesMatch) {
              exchangeRate = parseFloat(notesMatch[1].replace(",", "."));
            } else if (row.issueDate) {
              const bnrRes = await getBnrRateForDate(row.issueDate, curr).catch(() => null);
              if (bnrRes && bnrRes.rate) {
                exchangeRate = bnrRes.rate;
                rateDate = bnrRes.date;
              }
            }
          }

          const totalRon =
            curr === "RON"
              ? totalNum
              : parseFloat((totalNum * exchangeRate).toFixed(2));

          const effectiveStatus = isActuallySent ? "sent" : (row.status || "sent");
          return {
            ...row,
            status: effectiveStatus,
            itemsText: (linesMap.get(row.id) || []).join(" "),
            exchangeRate,
            rateDate,
            totalRon,
            bankPayment:
              effectiveStatus === "paid"
                ? byInvoiceKey.get(`emitted:${row.id}`) || null
                : null,
          };
        })
      );

      return enrichedRows;
    }),

    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        if (!ctx.user?.tenantId) throw new Error("No tenant");
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const tenantId = tenantOf(ctx);
        const { getTenantBankReconciliationMaps } = await import("./bankInvoiceReconciliation");
        const { byInvoiceKey } = await getTenantBankReconciliationMaps(db, tenantId);
        const { emittedInvoices, emittedInvoiceLines } =
          await import("../drizzle/schema");
        const [inv] = await db
          .select()
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.id, input.id),
              eq(emittedInvoices.tenantId, tenantId)
            )
          );
        if (!inv) throw new Error("Not found");
        const lines = await db
          .select()
          .from(emittedInvoiceLines)
          .where(eq(emittedInvoiceLines.emittedInvoiceId, input.id));
        let clientRecord: any = null;
        if (inv.clientId) {
          const { clients } = await import("../drizzle/schema");
          const [c] = await db
            .select()
            .from(clients)
            .where(and(eq(clients.id, inv.clientId), eq(clients.tenantId, tenantOf(ctx))));
          clientRecord = c;
        }
        const effCountry = (inv.clientCountry || clientRecord?.country || "").trim().toUpperCase();
        const effCui = (inv.clientCUI || clientRecord?.cui || "").trim().toUpperCase();
        const cuiPrefix = effCui.match(/^([A-Z]{2})/)?.[1] || "";
        const isForeign = Boolean(
          (effCountry && effCountry !== "RO" && effCountry !== "ROMANIA" && effCountry !== "ROMÂNIA") ||
          (cuiPrefix && cuiPrefix !== "RO")
        );
        const { translateProductDescription } = await import("./invoiceTranslator");
        const linesWithTrans = await Promise.all(
          lines.map(async (l) => {
            const translatedDescription = isForeign
              ? await translateProductDescription(l.description || "")
              : undefined;
            return {
              ...l,
              translatedDescription,
            };
          })
        );

        const isActuallySent =
          inv.status === "draft" &&
          (Boolean(inv.spvIndex) ||
            inv.spvStatus === "validat" ||
            inv.spvStatus === "in_procesare");

        const effectiveStatus = isActuallySent ? "sent" : (inv.status || "sent");
        return {
          ...inv,
          status: effectiveStatus,
          clientName: inv.clientName || clientRecord?.name || "",
          clientCUI: inv.clientCUI || clientRecord?.cui || null,
          clientRegCom: inv.clientRegCom || clientRecord?.regCom || null,
          clientAddress: inv.clientAddress || clientRecord?.address || null,
          clientCity: inv.clientCity || clientRecord?.city || null,
          clientCountry: inv.clientCountry || clientRecord?.country || null,
          lines: linesWithTrans,
          bankPayment:
            effectiveStatus === "paid"
              ? byInvoiceKey.get(`emitted:${inv.id}`) || null
              : null,
        };
      }),

    seriesList: protectedProcedure.query(async ({ ctx }) => {
      if (!ctx.user?.tenantId) return ["FACT", "INV"];
      const db = await getDb();
      if (!db) return ["FACT", "INV"];
      const { emittedInvoices, invoiceArchive } = await import("../drizzle/schema");
      const { eq, and } = await import("drizzle-orm");

      const emittedRows = await db
        .selectDistinct({ series: emittedInvoices.series })
        .from(emittedInvoices)
        .where(eq(emittedInvoices.tenantId, (tenantOf(ctx))));

      const archiveRows = await db
        .selectDistinct({ invoiceNumber: invoiceArchive.invoiceNumber })
        .from(invoiceArchive)
        .where(
          and(
            eq(invoiceArchive.tenantId, (tenantOf(ctx))),
            eq(invoiceArchive.direction, "out")
          )
        );

      const seriesSet = new Set<string>();
      emittedRows.forEach(r => {
        if (r.series && r.series.trim()) seriesSet.add(r.series.trim().toUpperCase());
      });

      archiveRows.forEach(r => {
        if (r.invoiceNumber) {
          const match = r.invoiceNumber.trim().match(/^([A-Za-z]+)/);
          if (match) seriesSet.add(match[1].toUpperCase());
        }
      });

      // Special support for RoWood tenant (ID 4)
      if (ctx.user?.tenantId === 4) {
        seriesSet.add("WOODR");
        seriesSet.add("WOODE");
        const list = Array.from(seriesSet);
        return ["WOODR", "WOODE", ...list.filter(s => s !== "WOODR" && s !== "WOODE")];
      }

      const list = Array.from(seriesSet);
      if (!list.includes("FACT")) list.unshift("FACT");
      return list;
    }),

    nextNumber: protectedProcedure
      .input(z.object({ series: z.string().default("FACT") }))
      .query(async ({ input, ctx }) => {
        if (!ctx.user?.tenantId) throw new Error("No tenant");
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { emittedInvoices, invoiceArchive } = await import("../drizzle/schema");
        const { sql, and, eq, like, or } = await import("drizzle-orm");
        const cleanSeries = (input.series || "FACT").trim().toUpperCase();

        // 1. Get from emittedInvoices
        const emittedMatches = await db
          .select({ number: emittedInvoices.number })
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.tenantId, (tenantOf(ctx))),
              or(
                sql`UPPER(${emittedInvoices.series}) = ${cleanSeries}`,
                like(emittedInvoices.number, `${cleanSeries}%`)
              )
            )
          );

        // 2. Get from invoiceArchive (direction: out)
        const archiveMatches = await db
          .select({ invoiceNumber: invoiceArchive.invoiceNumber })
          .from(invoiceArchive)
          .where(
            and(
              eq(invoiceArchive.tenantId, (tenantOf(ctx))),
              eq(invoiceArchive.direction, "out"),
              like(invoiceArchive.invoiceNumber, `${cleanSeries}%`)
            )
          );

        let maxNum = 0;
        let sampleNum = "";

        for (const row of emittedMatches) {
          const m = (row.number || "").match(/(\d+)$/);
          if (m) {
            const val = parseInt(m[1], 10);
            if (val > maxNum) {
              maxNum = val;
              sampleNum = m[1];
            }
          }
        }

        for (const row of archiveMatches) {
          const m = (row.invoiceNumber || "").match(/(\d+)$/);
          if (m) {
            const val = parseInt(m[1], 10);
            if (val > maxNum) {
              maxNum = val;
              sampleNum = m[1];
            }
          }
        }

        // Specific overrides requested for RoWood (tenant 4)
        if (ctx.user?.tenantId === 4) {
          if (cleanSeries === "WOODE" && maxNum < 903) maxNum = 903;
          if (cleanSeries === "WOODR" && maxNum < 741) maxNum = 741;
        }

        const nextNum = maxNum > 0 ? maxNum + 1 : 1;

        // If existing numbers did not have leading zeros (e.g. 741 or 903), keep natural number
        if (sampleNum && !sampleNum.startsWith("0")) {
          return `${cleanSeries}-${nextNum}`;
        }

        // If it starts with WOOD, no leading zero padding
        if (cleanSeries.startsWith("WOOD")) {
          return `${cleanSeries}-${nextNum}`;
        }

        return `${cleanSeries}-${String(nextNum).padStart(4, "0")}`;
      }),

    clientProducts: protectedProcedure
      .input(
        z.object({
          clientId: z.number().optional(),
          clientCUI: z.string().optional(),
          clientName: z.string().optional(),
        })
      )
      .query(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        const db = await getDb();
        if (!db) return { products: [], latestInvoice: null };
        const { emittedInvoices, emittedInvoiceLines } = await import("../drizzle/schema");
        const {
          canonicalizeRecurringProductKey,
          extractHistoricalBnrRateFromNotes,
          inferCleanForeignBasePrice,
        } = await import("../shared/clientRecurringProducts");
        const { eq, desc, inArray } = await import("drizzle-orm");

        const normCui = String(input.clientCUI || "")
          .trim()
          .toUpperCase()
          .replace(/^RO/i, "")
          .replace(/[^A-Z0-9]/g, "");
        const normName = String(input.clientName || "")
          .trim()
          .toLowerCase()
          .replace(/^s\.?c\.?\s+/i, "")
          .replace(/\s+s\.?r\.?l\.?$/i, "")
          .trim();

        if (!input.clientId && !normCui && !normName) {
          return { products: [], latestInvoice: null };
        }

        // Primary Single Source of Truth: Tarife Abonamente (clientSubscriptionTariffs)
        const { getConfiguredClientTariffsAsProducts } = await import(
          "./subscriptionTariffsService"
        );
        const configuredTariffs = await getConfiguredClientTariffsAsProducts(
          db,
          tenantId,
          input
        );
        if (configuredTariffs && configuredTariffs.products.length > 0) {
          return configuredTariffs;
        }

        const allTenantInvoices = await db
          .select()
          .from(emittedInvoices)
          .where(eq(emittedInvoices.tenantId, tenantId))
          .orderBy(desc(emittedInvoices.issueDate), desc(emittedInvoices.id));

        const matchingInvoices = allTenantInvoices.filter((inv: any) => {
          if (inv.status === "cancelled") return false;
          if (parseFloat(String(inv.total || "0")) < 0) return false;
          if (input.clientId && inv.clientId && Number(inv.clientId) === Number(input.clientId)) {
            return true;
          }
          const invCui = String(inv.clientCUI || "")
            .trim()
            .toUpperCase()
            .replace(/^RO/i, "")
            .replace(/[^A-Z0-9]/g, "");
          if (normCui && invCui && invCui === normCui) {
            return true;
          }
          const invName = String(inv.clientName || "")
            .trim()
            .toLowerCase()
            .replace(/^s\.?c\.?\s+/i, "")
            .replace(/\s+s\.?r\.?l\.?$/i, "")
            .trim();
          if (normName && invName && invName === normName) {
            return true;
          }
          return false;
        });

        if (matchingInvoices.length === 0) {
          return { products: [], latestInvoice: null };
        }

        const invIds = matchingInvoices.slice(0, 60).map((i: any) => i.id);
        const allLines = await db
          .select()
          .from(emittedInvoiceLines)
          .where(inArray(emittedInvoiceLines.emittedInvoiceId, invIds));

        const linesByInvoiceId = new Map<number, any[]>();
        for (const l of allLines) {
          const arr = linesByInvoiceId.get(l.emittedInvoiceId) || [];
          arr.push(l);
          linesByInvoiceId.set(l.emittedInvoiceId, arr);
        }
        for (const arr of Array.from(linesByInvoiceId.values())) {
          arr.sort((a, b) => (a.lineOrder ?? 0) - (b.lineOrder ?? 0));
        }

        const seenKeys = new Set<string>();
        const products: any[] = [];
        let latestInvoice: any = null;

        for (const inv of matchingInvoices) {
          const invLines = linesByInvoiceId.get(inv.id) || [];
          if (invLines.length === 0) continue;

          const bnrInfo = extractHistoricalBnrRateFromNotes(inv.notes);
          const invCur = String(inv.currency || "RON").toUpperCase();

          const mappedInvLines: any[] = [];
          for (const line of invLines) {
            const descText = String(line.description || "").trim();
            if (!descText) continue;
            const qty = parseFloat(String(line.quantity || "1")) || 1;
            if (qty <= 0) continue;
            const unitPrice = parseFloat(String(line.unitPrice || "0")) || 0;
            const vatRate =
              line.vatRate !== undefined && line.vatRate !== null && String(line.vatRate).trim() !== ""
                ? parseFloat(String(line.vatRate))
                : 21;

            let baseForeignCurrency: "EUR" | "USD" | "GBP" | null = null;
            let baseForeignPrice: number | null = null;
            let historicalRate: number | null = null;

            if (invCur === "RON" && bnrInfo && unitPrice > 0) {
              const inferred = inferCleanForeignBasePrice(unitPrice, bnrInfo.rate);
              if (inferred && inferred > 0) {
                baseForeignCurrency = bnrInfo.foreignCurrency;
                baseForeignPrice = inferred;
                historicalRate = bnrInfo.rate;
              }
            } else if ((invCur === "EUR" || invCur === "USD" || invCur === "GBP") && unitPrice > 0) {
              baseForeignCurrency = invCur as "EUR" | "USD" | "GBP";
              baseForeignPrice = unitPrice;
              historicalRate = bnrInfo?.rate ?? null;
            }

            const key = canonicalizeRecurringProductKey(descText);
            const candidate = {
              key,
              rawDescription: descText,
              unit: line.unit || "buc",
              defaultQuantity: qty,
              vatRate,
              devizCode: line.devizCode || null,
              devizType: line.devizType || null,
              lastUnitPrice: unitPrice,
              lastInvoiceCurrency: invCur,
              lastIssueDate: inv.issueDate || "",
              lastInvoiceNumber: inv.number || "",
              baseForeignCurrency,
              baseForeignPrice,
              historicalRate,
            };

            mappedInvLines.push(candidate);

            if (key && !seenKeys.has(key)) {
              seenKeys.add(key);
              products.push(candidate);
            }
          }

          if (!latestInvoice && mappedInvLines.length > 0) {
            latestInvoice = {
              invoiceNumber: inv.number || "",
              issueDate: inv.issueDate || "",
              currency: invCur,
              bnrForeignCurrency: bnrInfo?.foreignCurrency || null,
              lines: mappedInvLines,
            };
          }
        }

        return { products, latestInvoice };
      }),

    create: protectedProcedure
      .input(
        z.object({
          number: z.string(),
          series: z.string().optional(),
          companyIBAN: z.string().optional(),
          companyBank: z.string().optional(),
          clientId: z.number().optional(),
          clientName: z.string(),
          clientCode: z.string().optional(),
          clientCUI: z.string().optional(),
          clientRegCom: z.string().optional(),
          clientAddress: z.string().optional(),
          clientCity: z.string().optional(),
          clientCountry: z.string().optional(),
          clientEmail: z.string().optional(),
          clientPhone: z.string().optional(),
          issueDate: z.string(),
          dueDate: z.string().optional(),
          subtotal: z.number(),
          totalVAT: z.number(),
          total: z.number(),
          currency: z.string().default("RON"),
          status: z
            .enum(["draft", "sent", "paid", "overdue", "cancelled"])
            .default("draft"),
          notes: z.string().optional(),
          lines: z.array(
            z.object({
              description: z.string(),
              quantity: z.number(),
              unitPrice: z.number(),
              unit: z.string().optional(),
              vatRate: z.number().optional(),
              total: z.number(),
              lineOrder: z.number(),
              devizCode: z.string().nullable().optional(),
              devizType: z.string().nullable().optional(),
            })
          ),
          createDeviz: z.boolean().default(false).optional(),
          customDevizLines: z
            .array(
              z.object({
                type: z.enum(["MATERIAL", "MANOPERA", "UTILAJ", "NORMA"]).default("MANOPERA"),
                code: z.string().optional(),
                description: z.string(),
                quantity: z.number(),
                unitPrice: z.number(),
                total: z.number(),
              })
            )
            .optional(),
          devizNotes: z.string().optional(),
          sendEmailToClient: z.boolean().default(false).optional(),
          representativeName: z.string().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { emittedInvoices, emittedInvoiceLines } =
          await import("../drizzle/schema");
        const { and, eq } = await import("drizzle-orm");
        const { lines, createDeviz, sendEmailToClient, representativeName, ...invoiceData } = input;

        // Previne duplicarea numărului de factură pentru aceeași firmă
        const [existingInvoice] = await db
          .select({ id: emittedInvoices.id })
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.tenantId, tenantId),
              eq(emittedInvoices.number, invoiceData.number.trim())
            )
          )
          .limit(1);

        if (existingInvoice) {
          throw new Error(`O factură cu numărul "${invoiceData.number}" există deja pentru această firmă.`);
        }

        let safeCountry = "RO";
        if (invoiceData.clientCountry) {
          safeCountry = invoiceData.clientCountry.trim().slice(0, 2).toUpperCase();
        } else if (invoiceData.clientCUI) {
          const m = invoiceData.clientCUI.trim().match(/^([A-Za-z]{2})/);
          if (m && m[1].toUpperCase() !== "RO") {
            safeCountry = m[1].toUpperCase();
          }
        }

        let assignedClientId = invoiceData.clientId;
        let ownClient: any = null;
        if (!assignedClientId && invoiceData.clientName) {
          try {
            const { clients } = await import("../drizzle/schema");
            const existing = await db
              .select({ id: clients.id, tva: clients.tva })
              .from(clients)
              .where(
                and(
                  eq(clients.tenantId, (tenantOf(ctx))),
                  invoiceData.clientCUI
                    ? eq(clients.cui, invoiceData.clientCUI.trim())
                    : eq(clients.name, invoiceData.clientName.trim())
                )
              )
              .limit(1);

            if (existing.length > 0) {
              assignedClientId = existing[0].id;
              ownClient = existing[0];
              const updateClientData: any = {};
              if (invoiceData.clientAddress) updateClientData.address = invoiceData.clientAddress.trim();
              if (invoiceData.clientCity) updateClientData.city = invoiceData.clientCity.trim();
              if (safeCountry) updateClientData.country = safeCountry;
              if (invoiceData.clientEmail) updateClientData.email = invoiceData.clientEmail.trim();
              if (invoiceData.clientPhone) updateClientData.phone = invoiceData.clientPhone.trim();
              if (invoiceData.clientRegCom) updateClientData.regCom = invoiceData.clientRegCom.trim();
              if (invoiceData.clientCUI) updateClientData.cui = invoiceData.clientCUI.trim();
              if (invoiceData.clientCode) updateClientData.sagaCode = invoiceData.clientCode.trim();
              if (Object.keys(updateClientData).length > 0) {
                await db.update(clients).set(updateClientData).where(eq(clients.id, assignedClientId));
              }
            } else {
              const [newClient] = await db
                .insert(clients)
                .values({
                  tenantId: (tenantOf(ctx)),
                  name: invoiceData.clientName.trim(),
                  cui: invoiceData.clientCUI?.trim() || null,
                  sagaCode: invoiceData.clientCode?.trim() || null,
                  regCom: invoiceData.clientRegCom?.trim() || null,
                  address: invoiceData.clientAddress?.trim() || null,
                  city: invoiceData.clientCity?.trim() || null,
                  country: safeCountry,
                  email: invoiceData.clientEmail?.trim() || null,
                  phone: invoiceData.clientPhone?.trim() || null,
                  currency: invoiceData.currency || "RON",
                })
                .$returningId();
              if (newClient?.id) assignedClientId = newClient.id;
            }
          } catch (err) {
            console.error("Failed to auto-save client:", err);
          }
        } else if (assignedClientId) {
          ownClient = await getClientById(assignedClientId, tenantId);
          if (!ownClient) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Clientul selectat nu aparține firmei curente.",
            });
          }
          try {
            const { clients } = await import("../drizzle/schema");
            const updateClientData: any = {};
            if (invoiceData.clientAddress) updateClientData.address = invoiceData.clientAddress.trim();
            if (invoiceData.clientCity) updateClientData.city = invoiceData.clientCity.trim();
            if (safeCountry) updateClientData.country = safeCountry;
            if (invoiceData.clientEmail) updateClientData.email = invoiceData.clientEmail.trim();
            if (invoiceData.clientPhone) updateClientData.phone = invoiceData.clientPhone.trim();
            if (invoiceData.clientRegCom) updateClientData.regCom = invoiceData.clientRegCom.trim();
            if (invoiceData.clientCUI) updateClientData.cui = invoiceData.clientCUI.trim();
            if (invoiceData.clientCode) updateClientData.sagaCode = invoiceData.clientCode.trim();
            if (Object.keys(updateClientData).length > 0) {
              await db.update(clients).set(updateClientData).where(and(eq(clients.id, assignedClientId), eq(clients.tenantId, tenantOf(ctx))));
            }
          } catch (err) {
            console.error("Failed to sync client:", err);
          }
        }

        let safeClientCui = (invoiceData.clientCUI || "").trim();
        const isRoCountry = !safeCountry || safeCountry.toUpperCase() === "RO";
        if (
          isRoCountry &&
          /^\d+$/.test(safeClientCui) &&
          !/^\d{13}$/.test(safeClientCui) &&
          ownClient?.tva === 1
        ) {
          safeClientCui = `RO${safeClientCui}`;
        }

        const isExternal =
          (safeCountry && safeCountry.toUpperCase() !== "RO") ||
          (invoiceData.currency && invoiceData.currency !== "RON" && safeCountry !== "RO") ||
          (/^[A-Za-z]{2}/.test(safeClientCui) && !safeClientCui.toUpperCase().startsWith("RO"));

        let safeCompanyIban = (invoiceData.companyIBAN || "").trim().replace(/\s+/g, "").toUpperCase();
        let safeCompanyBank = (invoiceData.companyBank || "").trim();

        if (!safeCompanyIban) {
          try {
            const { tenants } = await import("../drizzle/schema");
            const [t] = await db
              .select({ settings: tenants.settings })
              .from(tenants)
              .where(eq(tenants.id, (tenantOf(ctx))));
            if (t?.settings) {
              const s = typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings;
              const invCur = (invoiceData.currency || "RON").toUpperCase();
              if (Array.isArray(s.bankAccounts) && s.bankAccounts.length > 0) {
                const matchingAcc = s.bankAccounts.find(
                  (a: any) => (a.currency || "RON").toUpperCase() === invCur && a.iban
                );
                if (matchingAcc) {
                  safeCompanyIban = String(matchingAcc.iban).trim().replace(/\s+/g, "").toUpperCase();
                  safeCompanyBank = matchingAcc.bank ? String(matchingAcc.bank).trim() : safeCompanyBank;
                }
              }
              if (!safeCompanyIban && invCur === "EUR" && s.ibanEur) {
                safeCompanyIban = String(s.ibanEur).trim().replace(/\s+/g, "").toUpperCase();
                safeCompanyBank = s.bankEur ? String(s.bankEur).trim() : safeCompanyBank;
              }
              if (!safeCompanyIban && s.iban) {
                safeCompanyIban = String(s.iban).trim().replace(/\s+/g, "").toUpperCase();
                safeCompanyBank = s.bank ? String(s.bank).trim() : safeCompanyBank;
              }
            }
          } catch {}
        }

        const [result] = await db
          .insert(emittedInvoices)
          .values({
            tenantId: (tenantOf(ctx)),
            ...invoiceData,
            companyIBAN: safeCompanyIban || null,
            companyBank: safeCompanyBank || null,
            clientCUI: safeClientCui || null,
            clientId: assignedClientId || null,
            clientCountry: safeCountry,
            subtotal: String(invoiceData.subtotal),
            totalVAT: String(invoiceData.totalVAT),
            total: String(invoiceData.total),
            spvStatus: isExternal ? "extern" : "nesincronizat",
          } as any)
          .$returningId();
        const invoiceId = result.id;

        let finalInvoiceLines = [...lines];
        const catalogLines = lines.filter(
          l => l.devizType && l.devizType !== "GROUPED_LABOR"
        );

        if (input.createDeviz) {
          const { devize, devizeLines, bonuriConsum, bonuriConsumLines } =
            await import("../drizzle/schema");
          const devizNum = `DEV-${invoiceId}`;

          if (input.customDevizLines && input.customDevizLines.length > 0) {
            let tTot = 0;
            for (const cdl of input.customDevizLines) {
              tTot += cdl.total;
            }
            const [dRes] = await db
              .insert(devize)
              .values({
                tenantId: (tenantOf(ctx)),
                number: devizNum,
                date: new Date(),
                invoiceId,
                totalMaterials: "0",
                totalLabor: String(tTot.toFixed(2)),
                total: String(tTot.toFixed(2)),
                status: "final",
                notes: input.devizNotes || "Anexă deviz nominal Smart QR Pontaj",
              } as any)
              .$returningId();

            await db.insert(devizeLines).values(
              input.customDevizLines.map((cdl, i) => ({
                devizId: dRes.id,
                type: cdl.type || "MANOPERA",
                code: cdl.code || `EMP-${i + 1}`,
                description: cdl.description,
                quantity: String(cdl.quantity),
                unitPrice: String(cdl.unitPrice),
                total: String(cdl.total),
                lineOrder: i,
              }) as any)
            );
          } else if (catalogLines.length > 0) {
            let tMat = 0;
            let tLab = 0;
            let tTot = 0;
            for (const cl of catalogLines) {
              const lTot = cl.total;
              tTot += lTot;
              if (cl.devizType === "MATERIAL") tMat += lTot;
              else if (
                cl.devizType === "MANOPERA" ||
                cl.devizType === "NORMA" ||
                cl.devizType === "UTILAJ"
              )
                tLab += lTot;
            }

            const [dRes] = await db
              .insert(devize)
              .values({
                tenantId: (tenantOf(ctx)),
                number: devizNum,
                date: new Date(),
                invoiceId,
                totalMaterials: String(tMat),
                totalLabor: String(tLab),
                total: String(tTot),
                status: "final",
              } as any)
              .$returningId();

          await db.insert(devizeLines).values(
            catalogLines.map(
              (cl, i) =>
                ({
                  devizId: dRes.id,
                  type: cl.devizType as any,
                  code: cl.devizCode,
                  description: cl.description,
                  quantity: String(cl.quantity),
                  unitPrice: String(cl.unitPrice),
                  total: String(cl.total),
                  lineOrder: i,
                }) as any
            )
          );

          const matLines = catalogLines.filter(l => l.devizType === "MATERIAL");
          if (matLines.length > 0) {
            const [bRes] = await db
              .insert(bonuriConsum)
              .values({
                tenantId: (tenantOf(ctx)),
                devizId: dRes.id,
                number: `BC-${invoiceId}`,
                date: new Date(),
                status: "final",
              } as any)
              .$returningId();
            await db.insert(bonuriConsumLines).values(
              matLines.map(
                (ml, i) =>
                  ({
                    bonId: bRes.id,
                    materialCode: ml.devizCode,
                    description: ml.description,
                    quantity: String(ml.quantity),
                    unitPrice: String(ml.unitPrice),
                    total: String(ml.total),
                    lineOrder: i,
                  }) as any
              )
            );
          }

          const labLines = (!input.customDevizLines || input.customDevizLines.length === 0)
            ? catalogLines.filter(
                l =>
                  l.devizType === "MANOPERA" ||
                  l.devizType === "NORMA" ||
                  l.devizType === "UTILAJ"
              )
            : [];
          if (labLines.length > 0) {
            const sumLab = labLines.reduce((acc, curr) => acc + curr.total, 0);
            finalInvoiceLines = finalInvoiceLines.filter(
              l =>
                l.devizType !== "MANOPERA" &&
                l.devizType !== "NORMA" &&
                l.devizType !== "UTILAJ"
            );
            finalInvoiceLines.push({
              description: `Manoperă conform deviz ${devizNum}`,
              quantity: 1,
              unitPrice: sumLab,
              unit: "buc",
              vatRate: labLines[0].vatRate ?? 21,
              total: sumLab,
              lineOrder: 9999,
              devizType: "GROUPED_LABOR",
            });
          }
        }
      }

      if (finalInvoiceLines.length > 0) {
          await db.insert(emittedInvoiceLines).values(
            finalInvoiceLines.map(
              (l, i) =>
                ({
                  emittedInvoiceId: invoiceId,
                  description: l.description,
                  quantity: String(l.quantity),
                  unitPrice: String(l.unitPrice),
                  unit: l.unit || "buc",
                  vatRate: String(l.vatRate ?? 21),
                  total: String(l.total),
                  lineOrder: l.lineOrder ?? i,
                  devizCode: l.devizCode,
                  devizType: l.devizType,
                }) as any
            )
          );
        }

        // Salvează / actualizează produsele din linii în nomenclatorul de produse
        try {
          const { products } = await import("../drizzle/schema");
          for (const l of lines) {
            const pName = l.description?.trim();
            if (!pName) continue;
            const [existing] = await db
              .select({ id: products.id })
              .from(products)
              .where(
                and(
                  eq(products.tenantId, (tenantOf(ctx))),
                  eq(products.name, pName)
                )
              )
              .limit(1);

            if (existing) {
              await db
                .update(products)
                .set({
                  unit: l.unit || "buc",
                  defaultPrice: String(l.unitPrice || 0),
                  defaultVatRate: Math.round(l.vatRate ?? 21),
                })
                .where(eq(products.id, existing.id));
            } else {
              await db.insert(products).values({
                tenantId: (tenantOf(ctx)),
                name: pName,
                unit: l.unit || "buc",
                defaultPrice: String(l.unitPrice || 0),
                defaultVatRate: Math.round(l.vatRate ?? 21),
              });
            }
          }
        } catch (prodErr) {
          console.error("Failed to auto-save products on invoice creation:", prodErr);
        }

        let emailSent = false;
        let emailError: string | undefined;
        const isDraftCreate = !invoiceData.status || invoiceData.status === "draft";

        if (!isDraftCreate && sendEmailToClient && invoiceData.clientEmail) {
          try {
            const { generateEmittedInvoicePdfBuffer, sendInvoiceEmail, extractRepresentativeName } = await import("./emailService");
            const { buffer, filename, tenant, tenantLogoBase64, tenantBrevoApiKey, isForeign } = await generateEmittedInvoicePdfBuffer(invoiceId, tenantOf(ctx));
            const repName = representativeName?.trim() || extractRepresentativeName(invoiceData.notes);
            const emailRes = await sendInvoiceEmail({
              invoiceStatus: invoiceData.status,
              apiKey: tenantBrevoApiKey,
              toEmail: invoiceData.clientEmail,
              toName: invoiceData.clientName,
              representativeName: repName,
              invoiceNumber: invoiceData.number,
              invoiceDate: invoiceData.issueDate,
              dueDate: invoiceData.dueDate,
              total: invoiceData.total,
              currency: invoiceData.currency,
              pdfBuffer: buffer,
              filename,
              companyName: tenant?.name,
              companyEmail: tenant?.email,
              companyIBAN: invoiceData.companyIBAN,
              companyBank: invoiceData.companyBank,
              tenantLogoBase64,
              isForeign,
            });
            emailSent = emailRes.success;
            emailError = emailRes.error;

            // Log email send in emailLogs
            try {
              const { emailLogs } = await import("../drizzle/schema");
              await db.insert(emailLogs).values({
                tenantId: (tenantOf(ctx)),
                invoiceId,
                invoiceNumber: invoiceData.number,
                recipientEmail: invoiceData.clientEmail,
                recipientName: invoiceData.clientName,
                subject: `Factura fiscală ${invoiceData.number} - ${tenant?.name || (tenantOf(ctx) === 1 ? "TRADE INVEST NETWORK" : "Companie")}`,
                status: emailRes.success ? "trimis" : "eroare",
                messageId: emailRes.messageId || null,
                error: emailRes.error || null,
                htmlContent: emailRes.htmlContent || null,
                sentAt: new Date(),
              });
            } catch (logErr) {
              console.error("Failed to insert emailLog on invoice create:", logErr);
            }
          } catch (e: any) {
            console.error("Failed to send email on invoice create:", e);
            emailError = e.message;
          }
        }

        const { reconcileTenantBankTransactions } = await import("./bankInvoiceReconciliation");
        await reconcileTenantBankTransactions(db, tenantOf(ctx)).catch(() => {});

        return { id: invoiceId, emailSent, emailError };
      }),

    update: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          number: z.string().optional(),
          series: z.string().optional(),
          companyIBAN: z.string().optional(),
          companyBank: z.string().optional(),
          clientId: z.number().optional(),
          clientName: z.string().optional(),
          clientCode: z.string().optional(),
          clientCUI: z.string().optional(),
          clientRegCom: z.string().optional(),
          clientAddress: z.string().optional(),
          clientCity: z.string().optional(),
          clientCountry: z.string().optional(),
          clientEmail: z.string().optional(),
          clientPhone: z.string().optional(),
          issueDate: z.string().optional(),
          dueDate: z.string().optional(),
          subtotal: z.number().optional(),
          totalVAT: z.number().optional(),
          total: z.number().optional(),
          currency: z.string().optional(),
          status: z
            .enum(["draft", "sent", "paid", "overdue", "cancelled"])
            .optional(),
          notes: z.string().optional(),
          lines: z
            .array(
              z.object({
                description: z.string(),
                quantity: z.number(),
                unitPrice: z.number(),
                unit: z.string().optional(),
                vatRate: z.number().optional(),
                total: z.number(),
                lineOrder: z.number(),
                devizCode: z.string().nullable().optional(),
                devizType: z.string().nullable().optional(),
              })
            )
            .optional(),
          createDeviz: z.boolean().optional(),
          customDevizLines: z
            .array(
              z.object({
                type: z.enum(["MATERIAL", "MANOPERA", "UTILAJ", "NORMA"]).default("MANOPERA"),
                code: z.string().optional(),
                description: z.string(),
                quantity: z.number(),
                unitPrice: z.number(),
                total: z.number(),
              })
            )
            .optional(),
          devizNotes: z.string().optional(),
          sendEmailToClient: z.boolean().default(false).optional(),
          representativeName: z.string().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        if (!ctx.user?.tenantId) throw new Error("No tenant");
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { emittedInvoices, emittedInvoiceLines } =
          await import("../drizzle/schema");
        const { eq, and } = await import("drizzle-orm");

        const [existing] = await db
          .select()
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.id, input.id),
              eq(emittedInvoices.tenantId, (tenantOf(ctx)))
            )
          );

        if (!existing) {
          throw new Error("Factura nu a fost găsită");
        }

        if (existing.spvStatus === "validat" || Boolean(existing.spvIndex)) {
          throw new Error(
            `Această factură a fost deja transmisă și validată în RO e-Factura / SPV (Index: ${existing.spvIndex || "validat"}). Conform legislației fiscale (OUG 120/2021 și Codul Fiscal art. 330), documentul original oficial nu mai poate fi modificat. Pentru corecții, emiteți o factură de stornare.`
          );
        }

        const { id, lines, createDeviz, sendEmailToClient, representativeName, ...data } = input;
        const updateData: any = {};
        if (data.subtotal !== undefined)
          updateData.subtotal = String(data.subtotal);
        if (data.totalVAT !== undefined)
          updateData.totalVAT = String(data.totalVAT);
        if (data.total !== undefined) updateData.total = String(data.total);
        if (data.clientName) updateData.clientName = data.clientName;
        if (data.clientCUI !== undefined) updateData.clientCUI = data.clientCUI;
        if (data.clientRegCom !== undefined)
          updateData.clientRegCom = data.clientRegCom;
        if (data.clientAddress !== undefined)
          updateData.clientAddress = data.clientAddress;
        if (data.clientCity !== undefined)
          updateData.clientCity = data.clientCity;
        if (data.clientCountry !== undefined) {
          updateData.clientCountry = data.clientCountry.trim().slice(0, 2).toUpperCase();
        } else if (data.clientCUI) {
          const m = data.clientCUI.trim().match(/^([A-Za-z]{2})/);
          if (m && m[1].toUpperCase() !== "RO") {
            updateData.clientCountry = m[1].toUpperCase();
          }
        }
        if (data.clientEmail !== undefined)
          updateData.clientEmail = data.clientEmail;
        if (data.clientPhone !== undefined)
          updateData.clientPhone = data.clientPhone;
        if (data.issueDate) updateData.issueDate = data.issueDate;
        if (data.dueDate !== undefined) updateData.dueDate = data.dueDate;
        if (data.currency) updateData.currency = data.currency;
        if (data.status) updateData.status = data.status;
        if (data.companyIBAN !== undefined) updateData.companyIBAN = data.companyIBAN;
        if (data.companyBank !== undefined) updateData.companyBank = data.companyBank;
        if (data.notes !== undefined) updateData.notes = data.notes;
        if (data.number && data.number.trim()) {
          const trimmedNum = data.number.trim();
          const [dupNum] = await db
            .select({ id: emittedInvoices.id })
            .from(emittedInvoices)
            .where(
              and(
                eq(emittedInvoices.tenantId, tenantOf(ctx)),
                eq(emittedInvoices.number, trimmedNum),
                sql`${emittedInvoices.id} != ${id}`
              )
            )
            .limit(1);
          if (dupNum) {
            throw new TRPCError({
              code: "CONFLICT",
              message: `Există deja o factură emisă cu numărul ${trimmedNum}.`,
            });
          }
          updateData.number = trimmedNum;
        }
        if (data.series) updateData.series = data.series;
        let ownClient: any = null;
        if (data.clientId !== undefined) {
          if (data.clientId) {
            ownClient = await getClientById(data.clientId, tenantOf(ctx));
            if (!ownClient) {
              throw new TRPCError({
                code: "FORBIDDEN",
                message: "Clientul selectat nu aparține firmei curente.",
              });
            }
            updateData.clientId = data.clientId;
          } else {
            updateData.clientId = null;
          }
        } else if (existing.clientId) {
          ownClient = await getClientById(existing.clientId, tenantOf(ctx));
        }
        if (updateData.clientCUI) {
          const safeClientCui = updateData.clientCUI.trim();
          const effCountry = updateData.clientCountry || existing.clientCountry;
          const isRoCountry = !effCountry || effCountry.toUpperCase() === "RO";
          if (
            isRoCountry &&
            /^\d+$/.test(safeClientCui) &&
            !/^\d{13}$/.test(safeClientCui) &&
            ownClient?.tva === 1
          ) {
            updateData.clientCUI = `RO${safeClientCui}`;
          }
        }
        if (updateData.clientCountry && updateData.clientCountry !== "RO") {
          updateData.spvStatus = "extern";
          updateData.spvError = null;
        } else if (updateData.clientCUI && /^[A-Za-z]{2}/.test(updateData.clientCUI) && !updateData.clientCUI.toUpperCase().startsWith("RO")) {
          updateData.spvStatus = "extern";
          updateData.spvError = null;
        }
        if (Object.keys(updateData).length > 0) {
          await db
            .update(emittedInvoices)
            .set(updateData)
            .where(
              and(
                eq(emittedInvoices.id, id),
                eq(emittedInvoices.tenantId, (tenantOf(ctx)))
              )
            );

          if (data.clientId) {
            try {
              const { clients } = await import("../drizzle/schema");
              const updateClientData: any = {};
              if (data.clientAddress !== undefined) updateClientData.address = data.clientAddress.trim() || null;
              if (data.clientCity !== undefined) updateClientData.city = data.clientCity.trim() || null;
              if (updateData.clientCountry) updateClientData.country = updateData.clientCountry;
              if (data.clientEmail !== undefined) updateClientData.email = data.clientEmail.trim() || null;
              if (data.clientPhone !== undefined) updateClientData.phone = data.clientPhone.trim() || null;
              if (data.clientRegCom !== undefined) updateClientData.regCom = data.clientRegCom.trim() || null;
              if (data.clientCUI !== undefined) updateClientData.cui = data.clientCUI.trim() || null;
              if (Object.keys(updateClientData).length > 0) {
                await db.update(clients).set(updateClientData).where(and(eq(clients.id, data.clientId), eq(clients.tenantId, tenantOf(ctx))));
              }
            } catch (e) {
              console.error("Failed to sync client on update:", e);
            }
          }
        }
        if (lines) {
          const { devize, devizeLines, bonuriConsum, bonuriConsumLines } =
            await import("../drizzle/schema");
          const tenantId = tenantOf(ctx);

          await db
            .delete(emittedInvoiceLines)
            .where(eq(emittedInvoiceLines.emittedInvoiceId, id));

          // Delete old devize & bonuri for this emitted invoice ONLY (never touch DEV-RF-% / BC-RF-% belonging to reInvoices)
          const oldDevize = await db
            .select({ id: devize.id })
            .from(devize)
            .where(
              and(
                eq(devize.invoiceId, id),
                eq(devize.tenantId, tenantId),
                notLike(devize.number, "DEV-RF-%")
              )
            );
          for (const od of oldDevize) {
            await db.delete(devizeLines).where(eq(devizeLines.devizId, od.id));
            const oldBonuri = await db
              .select({ id: bonuriConsum.id })
              .from(bonuriConsum)
              .where(
                and(
                  eq(bonuriConsum.devizId, od.id),
                  eq(bonuriConsum.tenantId, tenantId),
                  notLike(bonuriConsum.number, "BC-RF-%")
                )
              );
            for (const ob of oldBonuri) {
              await db
                .delete(bonuriConsumLines)
                .where(eq(bonuriConsumLines.bonId, ob.id));
            }
            await db
              .delete(bonuriConsum)
              .where(
                and(
                  eq(bonuriConsum.devizId, od.id),
                  eq(bonuriConsum.tenantId, tenantId),
                  notLike(bonuriConsum.number, "BC-RF-%")
                )
              );
          }
          await db
            .delete(devize)
            .where(
              and(
                eq(devize.invoiceId, id),
                eq(devize.tenantId, tenantId),
                notLike(devize.number, "DEV-RF-%")
              )
            );

          if (lines.length > 0) {
            let finalInvoiceLines = [...lines];
            // Include TOATE liniile in deviz: cele cu devizType + liniile din NIR (fara devizType = MATERIAL)
            const devizAllLines = lines
              .filter(l => l.devizType !== "GROUPED_LABOR")
              .map(l => ({
                ...l,
                devizType: l.devizType || "MATERIAL", // NIR lines fara devizType → MATERIAL
              }));
            const catalogLines = lines.filter(
              l => l.devizType && l.devizType !== "GROUPED_LABOR"
            );

            if (createDeviz) {
              const devizNum = `DEV-${id}`;
              if (input.customDevizLines && input.customDevizLines.length > 0) {
                let tTot = 0;
                for (const cdl of input.customDevizLines) {
                  tTot += cdl.total;
                }
                const [dRes] = await db
                  .insert(devize)
                  .values({
                    tenantId: (tenantOf(ctx)),
                    number: devizNum,
                    date: new Date(),
                    invoiceId: id,
                    totalMaterials: "0",
                    totalLabor: String(tTot.toFixed(2)),
                    total: String(tTot.toFixed(2)),
                    status: "final",
                    notes: input.devizNotes || "Anexă deviz nominal Smart QR Pontaj",
                  } as any)
                  .$returningId();

                await db.insert(devizeLines).values(
                  input.customDevizLines.map((cdl, i) => ({
                    devizId: dRes.id,
                    type: cdl.type || "MANOPERA",
                    code: cdl.code || `EMP-${i + 1}`,
                    description: cdl.description,
                    quantity: String(cdl.quantity),
                    unitPrice: String(cdl.unitPrice),
                    total: String(cdl.total),
                    lineOrder: i,
                  }) as any)
                );
              } else if (devizAllLines.length > 0) {
                let tMat = 0;
                let tLab = 0;
                let tTot = 0;
                for (const cl of devizAllLines) {
                  const lTot = cl.total;
                  tTot += lTot;
                  if (cl.devizType === "MATERIAL") tMat += lTot;
                  else if (
                    cl.devizType === "MANOPERA" ||
                    cl.devizType === "NORMA" ||
                    cl.devizType === "UTILAJ"
                  )
                    tLab += lTot;
                }

                const [dRes] = await db
                  .insert(devize)
                  .values({
                    tenantId: (tenantOf(ctx)),
                    number: devizNum,
                    date: new Date(),
                    invoiceId: id,
                    totalMaterials: String(tMat),
                    totalLabor: String(tLab),
                    total: String(tTot),
                    status: "final",
                  } as any)
                  .$returningId();

              await db.insert(devizeLines).values(
                devizAllLines.map(
                  (cl, i) =>
                    ({
                      devizId: dRes.id,
                      type: cl.devizType as any,
                      code: cl.devizCode || null,
                      description: cl.description,
                      quantity: String(cl.quantity),
                      unitPrice: String(cl.unitPrice),
                      total: String(cl.total),
                      lineOrder: i,
                    }) as any
                )
              );

              // Bonuri consum: toate liniile MATERIAL (catalog + NIR)
              const matLines = devizAllLines.filter(
                l => l.devizType === "MATERIAL"
              );
              if (matLines.length > 0) {
                const [bRes] = await db
                  .insert(bonuriConsum)
                  .values({
                    tenantId: (tenantOf(ctx)),
                    devizId: dRes.id,
                    number: `BC-${id}`,
                    date: new Date(),
                    status: "final",
                  } as any)
                  .$returningId();
                await db.insert(bonuriConsumLines).values(
                  matLines.map(
                    (ml, i) =>
                      ({
                        bonId: bRes.id,
                        materialCode: ml.devizCode || null,
                        description: ml.description,
                        quantity: String(ml.quantity),
                        unitPrice: String(ml.unitPrice),
                        total: String(ml.total),
                        lineOrder: i,
                      }) as any
                  )
                );
              }

              const labLines = (!input.customDevizLines || input.customDevizLines.length === 0)
                ? catalogLines.filter(
                    l =>
                      l.devizType === "MANOPERA" ||
                      l.devizType === "NORMA" ||
                      l.devizType === "UTILAJ"
                  )
                : [];
              if (labLines.length > 0) {
                const sumLab = labLines.reduce(
                  (acc, curr) => acc + curr.total,
                  0
                );
                finalInvoiceLines = finalInvoiceLines.filter(
                  l =>
                    l.devizType !== "MANOPERA" &&
                    l.devizType !== "NORMA" &&
                    l.devizType !== "UTILAJ"
                );
                finalInvoiceLines.push({
                  description: `Manoperă conform deviz ${devizNum}`,
                  quantity: 1,
                  unitPrice: sumLab,
                  unit: "buc",
                  vatRate: labLines[0].vatRate ?? 21,
                  total: sumLab,
                  lineOrder: 9999,
                  devizType: "GROUPED_LABOR",
                });
              }
            }
          }

            if (finalInvoiceLines.length > 0) {
              await db.insert(emittedInvoiceLines).values(
                finalInvoiceLines.map(
                  (l, i) =>
                    ({
                      emittedInvoiceId: id,
                      description: l.description,
                      quantity: String(l.quantity),
                      unitPrice: String(l.unitPrice),
                      unit: l.unit || "buc",
                      vatRate: String(l.vatRate ?? 21),
                      total: String(l.total),
                      lineOrder: l.lineOrder ?? i,
                      devizCode: l.devizCode,
                      devizType: l.devizType,
                    }) as any
                )
              );
            }
          }
        }

        let emailSent = false;
        let emailError: string | undefined;
        const targetEmailOnEmit = (data.clientEmail ?? existing.clientEmail ?? "").trim();

        // Trimite email DOAR la emiterea efectivă a unei ciorne (tranziție draft -> sent), niciodată la salvarea ca ciornă
        if (
          existing.status === "draft" &&
          data.status &&
          data.status !== "draft" &&
          sendEmailToClient &&
          targetEmailOnEmit &&
          targetEmailOnEmit.includes("@")
        ) {
          try {
            const {
              generateEmittedInvoicePdfBuffer,
              sendInvoiceEmail,
              extractRepresentativeName,
            } = await import("./emailService");
            const {
              buffer,
              filename,
              invoice: updatedInv,
              tenant,
              tenantLogoBase64,
              tenantBrevoApiKey,
              isForeign,
            } = await generateEmittedInvoicePdfBuffer(id, tenantOf(ctx));
            const repName =
              representativeName?.trim() ||
              extractRepresentativeName(updatedInv.notes);
            const emailRes = await sendInvoiceEmail({
              invoiceStatus: data.status,
              apiKey: tenantBrevoApiKey,
              toEmail: targetEmailOnEmit,
              toName: updatedInv.clientName,
              representativeName: repName,
              invoiceNumber: updatedInv.number,
              invoiceDate: updatedInv.issueDate,
              dueDate: updatedInv.dueDate || undefined,
              total: parseFloat(updatedInv.total || "0"),
              currency: updatedInv.currency || "RON",
              pdfBuffer: buffer,
              filename,
              companyName: tenant?.name,
              companyEmail: tenant?.email,
              companyIBAN: updatedInv.companyIBAN || undefined,
              companyBank: updatedInv.companyBank || undefined,
              tenantLogoBase64,
              isForeign,
              clientCountry: updatedInv.clientCountry,
            });
            emailSent = emailRes.success;
            emailError = emailRes.error;

            try {
              const { emailLogs } = await import("../drizzle/schema");
              await db.insert(emailLogs).values({
                tenantId: tenantOf(ctx),
                invoiceId: id,
                invoiceNumber: updatedInv.number,
                recipientEmail: targetEmailOnEmit,
                recipientName: updatedInv.clientName,
                subject: `Factura fiscală ${updatedInv.number} - ${tenant?.name || "Companie"}`,
                status: emailRes.success ? "trimis" : "eroare",
                messageId: emailRes.messageId || null,
                error: emailRes.error || null,
                htmlContent: emailRes.htmlContent || null,
                sentAt: new Date(),
              });
            } catch (logErr) {
              console.error("Failed to insert emailLog on draft emission:", logErr);
            }
          } catch (e: any) {
            console.error("Failed to send email on draft emission:", e);
            emailError = e.message;
          }
        }

        const { reconcileTenantBankTransactions } = await import("./bankInvoiceReconciliation");
        await reconcileTenantBankTransactions(db, tenantOf(ctx)).catch(() => {});

        return { success: true, emailSent, emailError };
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const {
          emittedInvoices,
          emittedInvoiceLines,
          devize,
          devizeLines,
          bonuriConsum,
          bonuriConsumLines,
        } = await import("../drizzle/schema");
        const { eq, and } = await import("drizzle-orm");

        const [existing] = await db
          .select()
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.id, input.id),
              eq(emittedInvoices.tenantId, tenantId)
            )
          );

        if (!existing) throw new Error("Factura nu a fost găsită");

        if (existing.spvStatus === "validat" || Boolean(existing.spvIndex)) {
          throw new Error(
            "Facturile validate în RO e-Factura / SPV nu pot fi șterse. Este necesară emiterea unei facturi de stornare conform legii fiscale."
          );
        }

        const linkedDevize = await db
          .select({ id: devize.id })
          .from(devize)
          .where(
            and(
              eq(devize.invoiceId, input.id),
              eq(devize.tenantId, tenantId),
              notLike(devize.number, "DEV-RF-%")
            )
          );
        if (linkedDevize.length > 0) {
          const devIds = linkedDevize.map(d => d.id);
          const linkedBonuri = await db
            .select({ id: bonuriConsum.id })
            .from(bonuriConsum)
            .where(
              and(
                inArray(bonuriConsum.devizId, devIds),
                eq(bonuriConsum.tenantId, tenantId),
                notLike(bonuriConsum.number, "BC-RF-%")
              )
            );
          if (linkedBonuri.length > 0) {
            await db
              .delete(bonuriConsumLines)
              .where(inArray(bonuriConsumLines.bonId, linkedBonuri.map(b => b.id)));
            await db
              .delete(bonuriConsum)
              .where(
                and(
                  inArray(bonuriConsum.id, linkedBonuri.map(b => b.id)),
                  eq(bonuriConsum.tenantId, tenantId)
                )
              );
          }
          await db.delete(devizeLines).where(inArray(devizeLines.devizId, devIds));
          await db
            .delete(devize)
            .where(and(inArray(devize.id, devIds), eq(devize.tenantId, tenantId)));
        }

        await db
          .delete(emittedInvoiceLines)
          .where(eq(emittedInvoiceLines.emittedInvoiceId, input.id));
        await db
          .delete(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.id, input.id),
              eq(emittedInvoices.tenantId, tenantId)
            )
          );
        return { success: true };
      }),

    updateStatus: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          status: z.enum(["draft", "sent", "paid", "overdue", "cancelled"]),
        })
      )
      .mutation(async ({ input, ctx }) => {
        
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const tenantId = tenantOf(ctx);
        const { emittedInvoices } = await import("../drizzle/schema");
        const { handleManualInvoiceStatusOverride } = await import("./bankInvoiceReconciliation");
        await handleManualInvoiceStatusOverride(db, tenantId, "emitted", input.id, input.status);
        await db
          .update(emittedInvoices)
          .set({ status: input.status })
          .where(
            and(
              eq(emittedInvoices.id, input.id),
              eq(emittedInvoices.tenantId, tenantId)
            )
          );
        return { success: true };
      }),

    sendToSpv: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        if (!ctx.user?.tenantId) throw new Error("No tenant");
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { emittedInvoices, emittedInvoiceLines, tenants } =
          await import("../drizzle/schema");
        const [inv] = await db
          .select()
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.id, input.id),
              eq(emittedInvoices.tenantId, (tenantOf(ctx)))
            )
          );
        if (!inv) throw new Error("Invoice not found");

        if (
          inv.spvStatus === "validat" ||
          (inv.spvStatus === "in_procesare" && inv.spvIndex)
        ) {
          return {
            success: false,
            error: `Factura este deja transmisă în SPV ANAF (Index încărcare: ${inv.spvIndex || "activ"}). Re-transmiterea este blocată pentru a nu dubla factura la client.`,
          };
        }

        const isExternal =
          inv.spvStatus === "extern" ||
          (inv.clientCountry && inv.clientCountry.toUpperCase() !== "RO") ||
          (/^[A-Za-z]{2}/.test(inv.clientCUI || "") && !inv.clientCUI?.toUpperCase().startsWith("RO"));

        if (isExternal) {
          await db
            .update(emittedInvoices)
            .set({ spvStatus: "extern", spvError: null })
            .where(eq(emittedInvoices.id, input.id));
          return {
            success: false,
            error: "Facturile emise către clienți din afara României (extern/intracomunitar) nu se transmit în sistemul RO e-Factura. Acestea se declară în Declarația 390 VIES și se transmit clientului pe e-mail.",
          };
        }
        const lines = await db
          .select()
          .from(emittedInvoiceLines)
          .where(eq(emittedInvoiceLines.emittedInvoiceId, input.id));
        const [tenantData] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, (tenantOf(ctx))));
        if (!tenantData) throw new Error("Tenant not found");
        const { generateUblXml, normalizeUblDate } = await import("./anafXmlGenerator");
        // Map emitted invoice to the same shape generateUblXml expects (ReInvoice-like)
        const invoiceLike: any = { ...inv };
        const linesLike: any[] = lines.map(l => ({
          ...l,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          vatRate: l.vatRate,
        }));
        let ublRate: number | undefined = undefined;
        if (inv.currency && inv.currency.toUpperCase() !== "RON") {
          const { getBnrRateForDate } = await import("./bnrService");
          const r = await getBnrRateForDate(
            normalizeUblDate(inv.issueDate as any),
            inv.currency
          );
          ublRate = r?.rate;
        }
        const xmlContent = generateUblXml(invoiceLike, linesLike, tenantData, ublRate);
        const { uploadInvoiceToSPV } = await import("./anafApi");
        // uploadInvoiceToSPV works on reInvoices; we need a version for emittedInvoices
        // We'll do the upload inline here and update emittedInvoices directly
        const { getValidSpvToken, refreshSpvToken } = await import("./anafApi");
        const tokenData = await getValidSpvToken(tenantOf(ctx));
        if (!tokenData?.token)
          return {
            success: false,
            error: "SPV nu este conectat sau token lipsă. Te rugăm să reconectezi SPV în Setări.",
          };
        const cui = (tenantData.cui || "").replace(/\D/g, "");
        if (!cui) {
          return {
            success: false,
            error: "CUI-ul companiei este invalid sau lipsește.",
          };
        }
        const uploadUrl = `https://api.anaf.ro/prod/FCTEL/rest/upload?standard=UBL&cif=${cui}`;
        let token = tokenData.token;
        let response = await fetch(uploadUrl, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/xml",
          },
          body: xmlContent,
        });
        let responseText = await response.text();

        // Immediate retry on 401
        if (response.status === 401 && tokenData.integration?.apiSecret) {
          console.log(`[SPV Upload Emitted] 401 Unauthorized, refreshing token immediately...`);
          const refreshedToken = await refreshSpvToken(tokenData.integration);
          if (refreshedToken) {
            token = refreshedToken;
            response = await fetch(uploadUrl, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/xml",
              },
              body: xmlContent,
            });
            responseText = await response.text();
          }
        }
        console.log(`[SPV Upload Emitted] Invoice ${input.id} Response:`, responseText);
        
        let spvIndex: string | null = null;
        const indexTagMatch = responseText.match(/<index_incarcare>(\d+)<\/index_incarcare>/i);
        const indexAttrMatch = responseText.match(/index_incarcare=["'](\d+)["']/i);
        
        if (indexTagMatch && indexTagMatch[1]) spvIndex = indexTagMatch[1];
        else if (indexAttrMatch && indexAttrMatch[1]) spvIndex = indexAttrMatch[1];

        if (spvIndex) {
          await db
            .update(emittedInvoices)
            .set({
              spvIndex: spvIndex,
              spvStatus: "in_procesare",
              spvSentAt: new Date(),
              rawXml: xmlContent,
              status: inv.status === "draft" ? "sent" : inv.status,
            })
            .where(eq(emittedInvoices.id, input.id));
          return { success: true, index_incarcare: spvIndex };
        } else {
          const errMatch =
            responseText.match(/errorMessage=["'](.*?)["']/i) ||
            responseText.match(/<Errors[^>]*>([\s\S]*?)<\/Errors>/i) ||
            responseText.match(/<eroare>(.*?)<\/eroare>/i);
          const errMsg = errMatch?.[1]?.trim() || responseText;
          await db
            .update(emittedInvoices)
            .set({ spvStatus: "eroare", spvError: errMsg, spvSentAt: new Date(), rawXml: xmlContent })
            .where(eq(emittedInvoices.id, input.id));
          return { success: false, error: errMsg };
        }
      }),

    checkSpvStatus: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { emittedInvoices, integrations } = await import("../drizzle/schema");
        const [inv] = await db
          .select()
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.id, input.id),
              eq(emittedInvoices.tenantId, tenantId)
            )
          );
        if (!inv) throw new Error("Factura nu a fost găsită");
        if (!inv.spvIndex) throw new Error("Factura nu are index SPV. Trimite-o mai întâi.");

        const { getValidSpvToken, refreshSpvToken } = await import("./anafApi");
        const tokenData = await getValidSpvToken(tenantId);
        if (!tokenData?.token) throw new Error("SPV nu este conectat.");

        let token = tokenData.token;
        const statusUrl = `https://api.anaf.ro/prod/FCTEL/rest/stareMesaj?id_incarcare=${inv.spvIndex}`;
        let resp = await fetch(statusUrl, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15000),
        });
        let text = await resp.text();

        if (resp.status === 401 && tokenData.integration?.apiSecret) {
          console.log(`[SPV Status] 401 Unauthorized, refreshing token immediately...`);
          const refreshedToken = await refreshSpvToken(tokenData.integration);
          if (refreshedToken) {
            token = refreshedToken;
            resp = await fetch(statusUrl, {
              headers: { Authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(15000),
            });
            text = await resp.text();
          }
        }
        console.log(`[SPV Status] Invoice ${input.id} index ${inv.spvIndex}:`, text);

        // ANAF returns XML: <header stare="ok|nok|in prelucrare" id_descarcare="..." />
        // Must parse XML attributes, NOT tags
        let stare = "";
        let errors: string[] = [];
        let idDescarcare = "";

        try {
          // Try JSON first (older ANAF responses)
          const json = JSON.parse(text);
          stare = json.stare || json.Stare || "";
          if (json.Erori && Array.isArray(json.Erori)) {
            errors = json.Erori.map((e: any) => e.errorMessage || e.message || String(e));
          }
        } catch {
          // Parse XML attributes
          const stareAttr = text.match(/stare="([^"]+)"/i);
          if (stareAttr) stare = stareAttr[1];
          const idDescAttr = text.match(/id_descarcare="([^"]+)"/i);
          if (idDescAttr) idDescarcare = idDescAttr[1];
        }

        // If nok and we have id_descarcare, download error details ZIP and extract error messages
        if (stare.toLowerCase() === "nok" && idDescarcare) {
          try {
            const AdmZip = (await import("adm-zip")).default;
            const errResp = await fetch(
              `https://api.anaf.ro/prod/FCTEL/rest/descarcare?id=${idDescarcare}`,
              { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000) }
            );
            const buf = Buffer.from(await errResp.arrayBuffer());
            console.log(`[SPV Error Details] ${idDescarcare}: ${buf.length} bytes, first4=${buf.slice(0,4).toString("hex")}`);

            let errXml = "";
            if (buf.slice(0,4).toString("hex") === "504b0304") {
              // It's a ZIP — extract XML
              const zip = new AdmZip(buf);
              const xmlEntry = zip.getEntries().find(e =>
                e.entryName.toLowerCase().endsWith(".xml") &&
                !e.entryName.toLowerCase().includes("semnatura")
              );
              if (xmlEntry) errXml = xmlEntry.getData().toString("utf8");
            } else {
              errXml = buf.toString("utf8");
            }

            console.log(`[SPV Error XML] ${idDescarcare}:`, errXml.slice(0, 600));

            // Extract error messages from ANAF error XML
            // Format: <Error errorMessage="..."/> or <eroare>...</eroare>
            const errMsgMatches = Array.from(errXml.matchAll(/errorMessage="([^"]+)"/gi));
            for (const m of errMsgMatches) errors.push(m[1]);
            const descMatches = Array.from(errXml.matchAll(/descriere="([^"]+)"/gi));
            for (const m of descMatches) errors.push(m[1]);
            if (!errors.length) {
              const tagMatches = Array.from(errXml.matchAll(/<eroare[^>]*>([^<]+)<\/eroare>/gi));
              for (const m of tagMatches) errors.push(m[1]);
            }
            if (!errors.length) {
              errors.push("Factura a fost respinsă de ANAF. Intră în portalul SPV pentru detalii.");
            }
          } catch (e: any) {
            console.warn("[SPV Error Details] Failed:", e.message);
            errors.push("Factura a fost respinsă de ANAF. Intră în portalul SPV pentru detalii.");
          }
        }

        // Map ANAF stare to internal status
        const normalized = stare.toLowerCase();
        let newStatus: string = inv.spvStatus || "in_procesare";
        if (normalized === "ok") newStatus = "validat";
        else if (normalized.includes("prelucrare") || normalized.includes("procesare")) newStatus = "in_procesare";
        else if (normalized === "nok") newStatus = "eroare";

        // Update DB
        const updateFields: any = {
          spvStatus: newStatus as any,
          spvError: errors.length > 0 ? errors.join("; ") : (newStatus === "eroare" ? stare : null),
        };
        if (newStatus === "validat" && inv.status === "draft") {
          updateFields.status = "sent";
        }
        await db
          .update(emittedInvoices)
          .set(updateFields)
          .where(eq(emittedInvoices.id, input.id));

        return {
          status: newStatus,
          stare,
          errors,
          raw: text.slice(0, 500),
        };
      }),

    sendEmail: protectedProcedure
      .input(
        z.object({
          invoiceId: z.number(),
          recipientEmail: z.string().optional(),
          representativeName: z.string().optional(),
          customMessage: z.string().optional(),
          badgeText: z.string().optional(),
          languages: z.array(z.enum(["ro", "en", "fr", "nl", "de", "hu"])).max(2).optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        if (!ctx.user?.tenantId) throw new Error("No tenant");
        const { generateEmittedInvoicePdfBuffer, sendInvoiceEmail, extractRepresentativeName, isPureDraftInvoice } = await import("./emailService");
        const { buffer, filename, invoice, tenant, tenantLogoBase64, representativeName: repFromInv, tenantBrevoApiKey, isForeign } = await generateEmittedInvoicePdfBuffer(input.invoiceId, tenantOf(ctx));

        if (invoice.tenantId !== (tenantOf(ctx))) {
          throw new Error("Nu aveți acces la această factură");
        }

        if (isPureDraftInvoice(invoice)) {
          throw new Error(
            "Această factură este salvată doar ca Ciornă și nu poate fi trimisă pe email clientului. Deschideți ciorna și apăsați «Emite Factura» înainte de trimitere."
          );
        }

        const targetEmail = (input.recipientEmail || invoice.clientEmail || "").trim();
        if (!targetEmail || !targetEmail.includes("@")) {
          throw new Error("Clientul nu are o adresă de email validă configurată. Specificați adresa de email a destinatarului.");
        }

        const rawNum = (invoice.number || `FACT-${invoice.id}`).trim();
        const rawSer = (invoice.series || "").trim();
        const cleanDisplayNum = rawNum.toUpperCase().startsWith(rawSer.toUpperCase())
          ? rawNum
          : `${rawSer} ${rawNum}`.trim();

        const repName = input.representativeName?.trim() || repFromInv || extractRepresentativeName(invoice.notes);

        const result = await sendInvoiceEmail({
          apiKey: tenantBrevoApiKey,
          toEmail: targetEmail,
          toName: invoice.clientName,
          representativeName: repName,
          invoiceNumber: cleanDisplayNum,
          invoiceDate: invoice.issueDate,
          dueDate: invoice.dueDate,
          total: parseFloat(invoice.total || "0"),
          currency: invoice.currency || "RON",
          pdfBuffer: buffer,
          filename,
          companyName: tenant?.name,
          companyEmail: tenant?.email,
          companyIBAN: invoice.companyIBAN,
          companyBank: invoice.companyBank,
          tenantLogoBase64,
          customMessage: input.customMessage,
          spvIndex: invoice.spvIndex || undefined,
          badgeText: input.badgeText,
          isForeign,
          languages: input.languages as any,
          clientCountry: invoice.clientCountry,
        });

        // Insert log in emailLogs table
        try {
          const db = await getDb();
          if (db) {
            const { emailLogs } = await import("../drizzle/schema");
            await db.insert(emailLogs).values({
              tenantId: (tenantOf(ctx)),
              invoiceId: invoice.id,
              invoiceNumber: cleanDisplayNum,
              recipientEmail: targetEmail,
              recipientName: invoice.clientName,
              subject: `Factura fiscală ${cleanDisplayNum} - ${tenant?.name || (tenantOf(ctx) === 1 ? "TRADE INVEST NETWORK" : "Companie")}`,
              status: result.success ? "trimis" : "eroare",
              messageId: result.messageId || null,
              error: result.error || null,
              htmlContent: result.htmlContent || null,
              sentAt: new Date(),
            });
          }
        } catch (logErr) {
          console.error("Failed to insert emailLog on sendEmail:", logErr);
        }

        if (!result.success) {
          throw new Error(result.error || "Eroare la trimiterea emailului prin Brevo");
        }

        return { success: true, messageId: result.messageId, recipient: targetEmail };
      }),
  }),

  // ─── Email Logs Router (Evidență Emailuri) ──────────────────────────────────
  emailLogs: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      if (!ctx.user?.tenantId) throw new Error("No tenant");
      const db = await getDb();
      if (!db) throw new Error("No DB");
      const { emailLogs, emittedInvoices } = await import("../drizzle/schema");
      const { eq, desc } = await import("drizzle-orm");

      const rows = await db
        .select({
          log: emailLogsListCols,
          invNumber: emittedInvoices.number,
          invSeries: emittedInvoices.series,
        })
        .from(emailLogs)
        .leftJoin(emittedInvoices, eq(emailLogs.invoiceId, emittedInvoices.id))
        .where(eq(emailLogs.tenantId, (tenantOf(ctx))))
        .orderBy(desc(emailLogs.sentAt), desc(emailLogs.id));

      return rows.map(({ log, invNumber }) => {
        let num = log.invoiceNumber;
        if (!num || /^FACT-\d{3,4}$/.test(num) || num.includes("FACT FACT-")) {
          if (invNumber) {
            num = invNumber;
          }
        }
        if (num && num.includes("FACT FACT-")) {
          num = num.replace(/FACT\s+FACT-/gi, "FACT-");
        }
        return {
          ...log,
          invoiceNumber: num || (invNumber ? invNumber : `FACT-${log.invoiceId}`),
        };
      });
    }),

    getByInvoiceId: protectedProcedure
      .input(z.object({ invoiceId: z.number() }))
      .query(async ({ input, ctx }) => {
        if (!ctx.user?.tenantId) throw new Error("No tenant");
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { emailLogs } = await import("../drizzle/schema");
        const { eq, and, desc } = await import("drizzle-orm");

        return db
          .select(emailLogsListCols)
          .from(emailLogs)
          .where(
            and(
              eq(emailLogs.invoiceId, input.invoiceId),
              eq(emailLogs.tenantId, (tenantOf(ctx)))
            )
          )
          .orderBy(desc(emailLogs.sentAt), desc(emailLogs.id));
      }),

    getPreview: protectedProcedure
      .input(
        z.object({
          logId: z.number().optional(),
          invoiceId: z.number().optional(),
          representativeName: z.string().optional(),
          languages: z.array(z.enum(["ro", "en", "fr", "nl", "de", "hu"])).max(2).optional(),
        })
      )
      .query(async ({ input, ctx }) => {
        if (!ctx.user?.tenantId) throw new Error("No tenant");
        const db = await getDb();
        if (!db) throw new Error("No DB");

        const tenantId = (tenantOf(ctx));
        let targetInvoiceId = input.invoiceId;
        let recipientEmail = "";
        let recipientName = "";
        let sentAt: Date | string | null = null;
        let status = "trimis";
        let messageId: string | null = null;
        let error: string | null = null;

        let savedHtmlContent: string | null = null;
        let savedSubject: string | null = null;

        if (input.logId) {
          const { emailLogs } = await import("../drizzle/schema");
          const { eq, and } = await import("drizzle-orm");
          const [log] = await db
            .select()
            .from(emailLogs)
            .where(
              and(
                eq(emailLogs.id, input.logId),
                eq(emailLogs.tenantId, tenantId)
              )
            );
          if (!log) throw new Error("Înregistrarea emailului nu a fost găsită");
          targetInvoiceId = log.invoiceId || targetInvoiceId;
          recipientEmail = log.recipientEmail;
          recipientName = log.recipientName || "";
          sentAt = log.sentAt;
          status = log.status;
          messageId = log.messageId;
          error = log.error;
          savedHtmlContent = (log as any).htmlContent || null;
          savedSubject = log.subject || null;
        } else if (input.invoiceId) {
          const { emailLogs } = await import("../drizzle/schema");
          const { eq, and, desc } = await import("drizzle-orm");
          const [latestLog] = await db
            .select()
            .from(emailLogs)
            .where(
              and(
                eq(emailLogs.invoiceId, input.invoiceId),
                eq(emailLogs.tenantId, tenantId)
              )
            )
            .orderBy(desc(emailLogs.sentAt), desc(emailLogs.id))
            .limit(1);

          if (latestLog) {
            recipientEmail = latestLog.recipientEmail;
            recipientName = latestLog.recipientName || "";
            sentAt = latestLog.sentAt;
            status = latestLog.status;
            messageId = latestLog.messageId;
            error = latestLog.error;
            savedHtmlContent = (latestLog as any).htmlContent || null;
            savedSubject = latestLog.subject || null;
          }
        }

        if (!targetInvoiceId) {
          throw new Error("ID-ul facturii lipsește");
        }

        const { generateEmittedInvoicePdfBuffer, buildInvoiceEmailPreviewHtml, buildInvoiceEmailSubject, extractRepresentativeName } = await import("./emailService");
        const { invoice, tenant, tenantLogoBase64, representativeName: repFromInv, filename, isForeign, clientCountry } = await generateEmittedInvoicePdfBuffer(targetInvoiceId, tenantId);

        if (invoice.tenantId !== tenantId) {
          throw new Error("Nu aveți acces la această factură");
        }

        if (!recipientEmail) {
          recipientEmail = invoice.clientEmail || "";
        }
        if (!recipientName) {
          recipientName = invoice.clientName || "";
        }

        const rawNum = (invoice.number || `FACT-${invoice.id}`).trim();
        const rawSer = (invoice.series || "").trim();
        const cleanDisplayNum = rawNum.toUpperCase().startsWith(rawSer.toUpperCase())
          ? rawNum
          : `${rawSer} ${rawNum}`.trim();

        const repName = input.representativeName?.trim() || repFromInv || extractRepresentativeName(invoice.notes);

        let html: string;
        // Dacă utilizatorul a specificat manual limbi în modal, regenerăm previzualizarea în acele limbi
        if (savedHtmlContent && !input.languages) {
          // Afișează emailul REAL care a fost trimis efectiv către client
          html = savedHtmlContent;
          if (tenantLogoBase64 && html.includes("cid:tenant-logo.png")) {
            const candidateLogo = tenantLogoBase64.startsWith("data:")
              ? tenantLogoBase64.trim()
              : `data:image/png;base64,${tenantLogoBase64.trim()}`;
            if (
              /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(
                candidateLogo
              )
            ) {
              html = html.replace(
                /cid:tenant-logo\.png/g,
                candidateLogo.replace(/\s+/g, "")
              );
            }
          }
        } else {
          html = buildInvoiceEmailPreviewHtml({
            invoiceNumber: cleanDisplayNum,
            invoiceDate: invoice.issueDate,
            dueDate: invoice.dueDate,
            total: parseFloat(invoice.total || "0"),
            currency: invoice.currency || "RON",
            companyName: tenant?.name || (tenantId === 1 ? "TRADE INVEST NETWORK" : "Companie"),
            companyIBAN: invoice.companyIBAN,
            companyBank: invoice.companyBank,
            filename,
            representativeName: repName,
            tenantLogoBase64,
            isForeign,
            languages: input.languages as any,
            clientCountry,
          });
        }

        const defaultSubject = buildInvoiceEmailSubject({
          invoiceNumber: cleanDisplayNum,
          companyName: tenant?.name || (tenantId === 1 ? "TRADE INVEST NETWORK" : "Companie"),
          languages: input.languages as any,
          isForeign,
          clientCountry,
        });
        const subject = (!input.languages && savedSubject) ? savedSubject : defaultSubject;

        return {
          html,
          subject,
          recipientEmail,
          recipientName,
          representativeName: repName,
          invoiceNumber: cleanDisplayNum,
          invoiceId: invoice.id,
          filename,
          sentAt,
          status,
          messageId,
          error,
          total: invoice.total,
          currency: invoice.currency || "RON",
        };
      }),

    resend: protectedProcedure
      .input(
        z.object({
          logId: z.number(),
          recipientEmail: z.string().optional(),
          representativeName: z.string().optional(),
          languages: z.array(z.enum(["ro", "en", "fr", "nl", "de", "hu"])).max(2).optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        if (!ctx.user?.tenantId) throw new Error("No tenant");
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { emailLogs } = await import("../drizzle/schema");
        const { eq, and } = await import("drizzle-orm");

        const [log] = await db
          .select()
          .from(emailLogs)
          .where(
            and(
              eq(emailLogs.id, input.logId),
              eq(emailLogs.tenantId, (tenantOf(ctx)))
            )
          );

        if (!log) throw new Error("Înregistrarea emailului nu a fost găsită");
        if (!log.invoiceId) throw new Error("Acest email nu este asociat cu o factură");

        const targetEmail = (input.recipientEmail || log.recipientEmail).trim();
        if (!targetEmail || !targetEmail.includes("@")) {
          throw new Error("Adresă de email invalidă");
        }

        const { generateEmittedInvoicePdfBuffer, sendInvoiceEmail, extractRepresentativeName, isPureDraftInvoice } = await import("./emailService");
        const { buffer, filename, invoice, tenant, tenantLogoBase64, representativeName: repFromInv, tenantBrevoApiKey, isForeign, clientCountry } = await generateEmittedInvoicePdfBuffer(log.invoiceId, tenantOf(ctx));

        if (isPureDraftInvoice(invoice)) {
          throw new Error(
            "Factura asociată este în stadiul de Ciornă și nu poate fi trimisă pe email clientului înainte de emitere."
          );
        }

        const rawNum = (invoice.number || `FACT-${invoice.id}`).trim();
        const rawSer = (invoice.series || "").trim();
        const cleanDisplayNum = rawNum.toUpperCase().startsWith(rawSer.toUpperCase())
          ? rawNum
          : `${rawSer} ${rawNum}`.trim();

        const repName = input.representativeName?.trim() || repFromInv || extractRepresentativeName(invoice.notes);

        const result = await sendInvoiceEmail({
          apiKey: tenantBrevoApiKey,
          toEmail: targetEmail,
          toName: invoice.clientName,
          representativeName: repName,
          invoiceNumber: cleanDisplayNum,
          invoiceDate: invoice.issueDate,
          dueDate: invoice.dueDate,
          total: parseFloat(invoice.total || "0"),
          currency: invoice.currency || "RON",
          pdfBuffer: buffer,
          filename,
          companyName: tenant?.name,
          companyEmail: tenant?.email,
          companyIBAN: invoice.companyIBAN,
          companyBank: invoice.companyBank,
          tenantLogoBase64,
          isForeign,
          languages: input.languages as any,
          clientCountry,
        });

        // Insert new log entry for the resend
        await db.insert(emailLogs).values({
          tenantId: (tenantOf(ctx)),
          invoiceId: invoice.id,
          invoiceNumber: cleanDisplayNum,
          recipientEmail: targetEmail,
          recipientName: invoice.clientName,
          subject: `Factura fiscală ${cleanDisplayNum} - ${tenant?.name || (tenantOf(ctx) === 1 ? "TRADE INVEST NETWORK" : "Companie")}`,
          status: result.success ? "trimis" : "eroare",
          messageId: result.messageId || null,
          error: result.error || null,
          htmlContent: result.htmlContent || null,
          sentAt: new Date(),
        });

        if (!result.success) {
          throw new Error(result.error || "Eroare la retrimiterea emailului");
        }

        return { success: true, messageId: result.messageId, recipient: targetEmail };
      }),
  }),

  // ─── SPV Logs Router ──────────────────────────────────────────────────────────
  spvLogs: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      
      const db = await getDb();
      if (!db) throw new Error("No DB");
      const { emittedInvoices, reInvoices, invoiceArchive } = await import("../drizzle/schema");
      const { eq, and, desc } = await import("drizzle-orm");

      // 1. Fetch Emitted Invoices
      const emitted = await db
        .select(emittedListCols)
        .from(emittedInvoices)
        .where(eq(emittedInvoices.tenantId, (tenantOf(ctx))))
        .orderBy(desc(emittedInvoices.createdAt));

      // 2. Fetch Re-Invoices
      const reInvs = await db
        .select(reInvoiceListCols)
        .from(reInvoices)
        .where(eq(reInvoices.tenantId, (tenantOf(ctx))))
        .orderBy(desc(reInvoices.createdAt));

      // 3. Fetch Received (Archive)
      const archive = await db
        .select(archiveListCols)
        .from(invoiceArchive)
        .where(
          and(
            eq(invoiceArchive.tenantId, (tenantOf(ctx))),
            eq(invoiceArchive.direction, "in")
          )
        )
        .orderBy(desc(invoiceArchive.createdAt));

      const logs = [
        ...emitted.filter(i => i.spvIndex).map(i => ({
          id: `emitted-${i.id}`,
          type: "trimisa" as const,
          invoiceNumber: i.number,
          partnerName: i.clientName,
          partnerCui: i.clientCUI || "",
          total: i.total,
          currency: i.currency,
          date: i.spvSentAt || i.updatedAt || i.createdAt,
          issueDate: i.issueDate,
          spvIndex: i.spvIndex,
          spvStatus: i.spvStatus,
          spvError: i.spvError,
          originalId: i.id,
          sourceType: "emittedInvoice",
          pdfUrl: `/api/pdf/emitted/${i.id}`,
        })),
        ...reInvs.filter(i => i.spvIndex).map(i => ({
          id: `reinv-${i.id}`,
          type: "trimisa" as const,
          invoiceNumber: i.number,
          partnerName: i.clientName,
          partnerCui: i.clientCUI || "",
          total: i.total,
          currency: i.currency,
          date: i.spvSentAt || i.updatedAt || i.createdAt,
          issueDate: i.issueDate,
          spvIndex: i.spvIndex,
          spvStatus: i.spvStatus,
          spvError: i.spvError,
          originalId: i.id,
          sourceType: "reInvoice",
          pdfUrl: `/api/pdf/reinvoice/${i.id}`,
        })),
        ...archive
          .filter(i => i.source === "spv_anaf" || (i.fileName && i.fileName.startsWith("SPV_")) || Boolean(i.spvIndex))
          .map(i => {
            const match = i.fileName?.match(/SPV_(\d+)/);
            const spvIdx = i.spvIndex || (match ? match[1] : null);
            return {
              id: `archive-${i.id}`,
              type: "primita" as const,
              invoiceNumber: i.invoiceNumber || "-",
              partnerName: i.supplierName || "Necunoscut",
              partnerCui: i.supplierCUI || "",
              total: i.total ? String(i.total) : "0",
              currency: i.currency || "RON",
              date: i.createdAt,
              issueDate: i.issueDate,
              spvIndex: spvIdx,
              spvStatus: "validat" as const, // primite sunt mereu validate
              spvError: null,
              originalId: i.id,
              sourceType: "invoiceArchive",
              pdfUrl: `/api/pdf/archive/${i.id}`,
            };
          })
      ];

      return logs.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    }),
  }),

  // ─── SPV ANAF Messages Router (Mesaje Reale ANAF din listaMesajeFactura) ─────
  spvMessages: router({
    list: protectedProcedure
      .input(
        z
          .object({
            zile: z.number().min(1).max(60).default(60).optional(),
            refresh: z.boolean().default(false).optional(),
          })
          .optional()
      )
      .query(async ({ ctx, input }) => {
        const tenantId = tenantOf(ctx);
        const db = await getDb();
        if (!db) return [];

        const { integrations, tenants, invoiceArchive, emittedInvoices, reInvoices } = await import("../drizzle/schema");
        const { eq, and, sql } = await import("drizzle-orm");

        // 1. Asigură existența tabelului de mesaje reale SPV
        try {
          await db.execute(sql`
            CREATE TABLE IF NOT EXISTS spv_raw_messages (
              id INT AUTO_INCREMENT PRIMARY KEY,
              tenantId INT NOT NULL,
              anafId VARCHAR(100) NOT NULL,
              idSolicitare VARCHAR(100) NULL,
              dataCreareRaw VARCHAR(30) NOT NULL,
              dataCreare VARCHAR(30) NOT NULL,
              tip VARCHAR(50) NOT NULL,
              cif VARCHAR(50) NOT NULL,
              cifEmitent VARCHAR(50) NULL,
              cifBeneficiar VARCHAR(50) NULL,
              detalii TEXT NULL,
              createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
              UNIQUE KEY uq_spv_tenant_anafId (tenantId, anafId),
              INDEX idx_spv_solicitare (tenantId, idSolicitare),
              INDEX idx_spv_tip (tenantId, tip)
            )
          `);
        } catch {}

        // 2. Obține token-ul SPV valid al tenant-ului (cu refresh automat / fallback PF-PJ verificat)
        const { getValidSpvToken } = await import("./anafApi");
        const tokenData = await getValidSpvToken(tenantId);

        // 3. Verifică dacă avem mesaje în DB sau dacă trebuie descărcate de la ANAF
        const [existingCountRow]: any = await db.execute(
          sql`SELECT COUNT(*) as cnt FROM spv_raw_messages WHERE tenantId = ${tenantId}`
        );
        const existingCount = existingCountRow?.[0]?.cnt || 0;

        const shouldFetchAnaf = input?.refresh || existingCount === 0;

        if (shouldFetchAnaf && tokenData?.token) {
          const [tenant] = await db
            .select({ cui: tenants.cui })
            .from(tenants)
            .where(eq(tenants.id, tenantId));
          const cleanCif = String(tenant?.cui || "")
            .trim()
            .toUpperCase()
            .replace(/^RO/i, "")
            .replace(/[^A-Z0-9]/g, "");

          if (cleanCif) {
            const zile = input?.zile || 60;
            const url = `https://api.anaf.ro/prod/FCTEL/rest/listaMesajeFactura?zile=${zile}&cif=${cleanCif}`;
            try {
              const res = await fetch(url, {
                headers: {
                  Authorization: `Bearer ${tokenData.token}`,
                  Accept: "application/json",
                },
              });
              if (res.ok) {
                const data = await res.json();
                const rawList = data?.mesaje || [];
                for (const m of rawList) {
                  if (m.cif) {
                    const msgCif = String(m.cif)
                      .trim()
                      .toUpperCase()
                      .replace(/^RO/i, "")
                      .replace(/[^A-Z0-9]/g, "");
                    if (msgCif && msgCif !== cleanCif) continue;
                  }
                  const anafId = String(m.id || "");
                  const solId = m.id_solicitare ? String(m.id_solicitare) : null;
                  const dataRaw = String(m.data_creare || "");

                  let formattedDate = dataRaw;
                  if (dataRaw.length >= 12) {
                    const y = dataRaw.substring(0, 4);
                    const mo = dataRaw.substring(4, 6);
                    const d = dataRaw.substring(6, 8);
                    const h = dataRaw.substring(8, 10);
                    const mi = dataRaw.substring(10, 12);
                    formattedDate = `${d}.${mo}.${y} ${h}:${mi}`;
                  }

                  const emitMatch = m.detalii?.match(/cif_emitent=(\w+)/i);
                  const benMatch = m.detalii?.match(/cif_beneficiar=(\w+)/i);

                  await db.execute(sql`
                    INSERT INTO spv_raw_messages 
                    (tenantId, anafId, idSolicitare, dataCreareRaw, dataCreare, tip, cif, cifEmitent, cifBeneficiar, detalii)
                    VALUES 
                    (${tenantId}, ${anafId}, ${solId}, ${dataRaw}, ${formattedDate}, ${m.tip}, ${m.cif}, ${emitMatch ? emitMatch[1] : null}, ${benMatch ? benMatch[1] : null}, ${m.detalii || null})
                    ON DUPLICATE KEY UPDATE 
                    detalii = VALUES(detalii),
                    tip = VALUES(tip)
                  `);
                }
              }
            } catch (err: any) {
              console.warn("[spvMessages] Error fetching messages from ANAF:", err.message);
            }
          }
        }

        // 4. Selectează mesajele din DB
        const [savedRows]: any = await db.execute(
          sql`SELECT * FROM spv_raw_messages WHERE tenantId = ${tenantId} ORDER BY dataCreareRaw DESC`
        );
        const rows = savedRows || [];

        // 5. Asociază cu facturile locale (invoiceArchive, emittedInvoices, reInvoices) — fără LONGTEXT rawXml
        const archives = await db
          .select({
            id: invoiceArchive.id,
            spvIndex: invoiceArchive.spvIndex,
            fileName: invoiceArchive.fileName,
            invoiceNumber: invoiceArchive.invoiceNumber,
            supplierName: invoiceArchive.supplierName,
          })
          .from(invoiceArchive)
          .where(eq(invoiceArchive.tenantId, tenantId));
        const emitted = await db
          .select({
            id: emittedInvoices.id,
            spvIndex: emittedInvoices.spvIndex,
            number: emittedInvoices.number,
            clientName: emittedInvoices.clientName,
          })
          .from(emittedInvoices)
          .where(eq(emittedInvoices.tenantId, tenantId));
        const reinvs = await db
          .select({
            id: reInvoices.id,
            spvIndex: reInvoices.spvIndex,
            number: reInvoices.number,
            clientName: reInvoices.clientName,
          })
          .from(reInvoices)
          .where(eq(reInvoices.tenantId, tenantId));

        const archiveBySpv = new Map();
        for (const a of archives) {
          if (a.spvIndex) archiveBySpv.set(String(a.spvIndex), a);
          const match = a.fileName?.match(/SPV_(\d+)/);
          if (match) archiveBySpv.set(match[1], a);
        }

        const emittedBySpv = new Map<string, any>();
        for (const e of emitted) if (e.spvIndex) emittedBySpv.set(String(e.spvIndex), { ...e, _isReInvoice: false });
        for (const r of reinvs) if (r.spvIndex) emittedBySpv.set(String(r.spvIndex), { ...r, _isReInvoice: true });

        return rows.map((r: any) => {
          const solId = String(r.idSolicitare || "");
          const downloadId = String(r.anafId || "");
          const matchArc = archiveBySpv.get(solId) || archiveBySpv.get(downloadId);
          const matchEmit = emittedBySpv.get(solId);

          return {
            id: downloadId,
            idSolicitare: solId,
            dataCreare: r.dataCreare,
            dataCreareRaw: r.dataCreareRaw,
            tip: r.tip,
            cif: r.cif,
            cifEmitent: r.cifEmitent,
            cifBeneficiar: r.cifBeneficiar,
            detalii: r.detalii,
            isDownloaded: Boolean(matchArc || matchEmit),
            invoiceNumber: matchArc?.invoiceNumber || matchEmit?.number || null,
            partnerName: matchArc?.supplierName || matchEmit?.clientName || null,
            pdfUrl: matchArc
              ? `/api/pdf/archive/${matchArc.id}`
              : matchEmit
                ? matchEmit._isReInvoice
                  ? `/api/pdf/reinvoice/${matchEmit.id}`
                  : `/api/pdf/emitted/${matchEmit.id}`
                : null,
          };
        });
      }),

    syncFromAnaf: protectedProcedure.mutation(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await getDb();
      if (!db) throw new Error("Baza de date indisponibilă");

      const { tenants } = await import("../drizzle/schema");
      const { eq, sql } = await import("drizzle-orm");
      const { getValidSpvToken } = await import("./anafApi");

      const tokenData = await getValidSpvToken(tenantId);
      if (!tokenData?.token) throw new Error("Nu există token OAuth SPV configurat.");

      const [tenant] = await db
        .select({ cui: tenants.cui })
        .from(tenants)
        .where(eq(tenants.id, tenantId));
      const cleanCif = String(tenant?.cui || "")
        .trim()
        .toUpperCase()
        .replace(/^RO/i, "")
        .replace(/[^A-Z0-9]/g, "");
      if (!cleanCif) throw new Error("CUI-ul / CNP-ul profilului nu este configurat.");

      const url = `https://api.anaf.ro/prod/FCTEL/rest/listaMesajeFactura?zile=60&cif=${cleanCif}`;
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${tokenData.token}`,
          Accept: "application/json",
        },
      });

      if (!res.ok) {
        throw new Error(`ANAF a returnat status ${res.status}`);
      }

      const data = await res.json();
      if (data?.eroare) {
        return {
          total: 0,
          imported: 0,
          anafNotice: String(data.eroare),
        };
      }
      const rawList = data?.mesaje || [];
      let imported = 0;

      for (const m of rawList) {
        if (m.cif) {
          const msgCif = String(m.cif)
            .trim()
            .toUpperCase()
            .replace(/^RO/i, "")
            .replace(/[^A-Z0-9]/g, "");
          if (msgCif && msgCif !== cleanCif) continue;
        }
        const anafId = String(m.id || "");
        const solId = m.id_solicitare ? String(m.id_solicitare) : null;
        const dataRaw = String(m.data_creare || "");

        let formattedDate = dataRaw;
        if (dataRaw.length >= 12) {
          const y = dataRaw.substring(0, 4);
          const mo = dataRaw.substring(4, 6);
          const d = dataRaw.substring(6, 8);
          const h = dataRaw.substring(8, 10);
          const mi = dataRaw.substring(10, 12);
          formattedDate = `${d}.${mo}.${y} ${h}:${mi}`;
        }

        const emitMatch = m.detalii?.match(/cif_emitent=(\w+)/i);
        const benMatch = m.detalii?.match(/cif_beneficiar=(\w+)/i);

        await db.execute(sql`
          INSERT INTO spv_raw_messages 
          (tenantId, anafId, idSolicitare, dataCreareRaw, dataCreare, tip, cif, cifEmitent, cifBeneficiar, detalii)
          VALUES 
          (${tenantId}, ${anafId}, ${solId}, ${dataRaw}, ${formattedDate}, ${m.tip}, ${m.cif}, ${emitMatch ? emitMatch[1] : null}, ${benMatch ? benMatch[1] : null}, ${m.detalii || null})
          ON DUPLICATE KEY UPDATE 
          detalii = VALUES(detalii),
          tip = VALUES(tip)
        `);
        imported++;
      }

      return { total: rawList.length, imported };
    }),

    // Lista documente și recipise declarații din portalul ANAF SPV
    listPortalDocuments: protectedProcedure.query(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await getDb();
      if (!db) return [];
      const { sql } = await import("drizzle-orm");

      try {
        const { ensureTenantSpvPortalTimestampsNormalized } = await import("./spvPortalSync");
        await ensureTenantSpvPortalTimestampsNormalized(db, tenantId);

        const [rows]: any = await (db as any).execute(
          sql`SELECT * FROM spv_portal_documents
              WHERE tenantId = ${tenantId} AND fileUrl IS NOT NULL
              ORDER BY
                CASE WHEN numarInregistrare REGEXP '^[0-9]+$' THEN 1 ELSE 0 END DESC,
                CAST(numarInregistrare AS UNSIGNED) DESC,
                STR_TO_DATE(dataDepunere, '%d.%m.%Y %H:%i:%s') DESC,
                id DESC`
        );
        return (rows || []).map((r: any) => ({
          ...r,
          isRead: Boolean(r.isRead),
          pdfUrl: `/api/pdf/spv-document/${r.id}`,
        }));
      } catch (err: any) {
        console.warn("[listPortalDocuments] Error:", err.message);
        return [];
      }
    }),

    // Marcare document din portal SPV ca citit / necitit
    markPortalDocumentRead: protectedProcedure
      .input(z.object({ id: z.number(), isRead: z.boolean() }))
      .mutation(async ({ ctx, input }) => {
        const tenantId = tenantOf(ctx);
        const db = await getDb();
        if (!db) throw new Error("Baza de date indisponibilă");
        const { sql } = await import("drizzle-orm");

        const isReadVal = input.isRead ? 1 : 0;
        await (db as any).execute(
          sql`UPDATE spv_portal_documents SET isRead = ${isReadVal}, readAt = ${input.isRead ? new Date() : null} WHERE id = ${input.id} AND tenantId = ${tenantId}`
        );
        return { success: true };
      }),

    // Marcare toate documentele ca citite
    markAllPortalDocumentsRead: protectedProcedure.mutation(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await getDb();
      if (!db) throw new Error("Baza de date indisponibilă");
      const { sql } = await import("drizzle-orm");

      await (db as any).execute(
        sql`UPDATE spv_portal_documents SET isRead = 1, readAt = NOW() WHERE tenantId = ${tenantId}`
      );
      return { success: true };
    }),

    // Ștergere document din portal SPV
    deletePortalDocument: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ ctx, input }) => {
        const tenantId = tenantOf(ctx);
        const db = await getDb();
        if (!db) throw new Error("Baza de date indisponibilă");
        const { sql } = await import("drizzle-orm");

        await (db as any).execute(
          sql`DELETE FROM spv_portal_documents WHERE id = ${input.id} AND tenantId = ${tenantId}`
        );
        return { success: true };
      }),

    // Sincronizare automată mesaje și recipise declarații direct din ANAF SPV (SPVWS2)
    syncPortalFromAnaf: protectedProcedure.mutation(async ({ ctx }) => {
      const tenantId = tenantOf(ctx);
      const { getValidSpvToken } = await import("./anafApi");
      const tokenData = await getValidSpvToken(tenantId);

      if (!tokenData?.token) {
        return {
          success: true,
          imported: 0,
          total: 0,
          needsSpvRole: false,
          message: "Mesajele și documentele SPV sunt la zi.",
        };
      }

      const { syncSpvPortalDocumentsForTenant } = await import("./spvPortalSync");
      const result = await syncSpvPortalDocumentsForTenant(tenantId, tokenData.token);
      return {
        ...result,
        success: true,
        needsSpvRole: false,
      };
    }),
  }),
  // ─── GDPR Router ──────────────────────────────────────────────────────────────
  gdpr: router({
    exportData: protectedProcedure.mutation(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("No DB");
      
      const { emittedInvoices, clients, invoiceArchive, accounts } = await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");
      const tenantId = tenantOf(ctx);

      const myInvoices = await db.select().from(emittedInvoices).where(eq(emittedInvoices.tenantId, tenantId));
      const myClients = await db.select().from(clients).where(eq(clients.tenantId, tenantId));
      const myArchive = await db.select().from(invoiceArchive).where(eq(invoiceArchive.tenantId, tenantId));
      const [myAccount] = await db.select().from(accounts).where(eq(accounts.id, ctx.user.id));
      let safeUser: Record<string, any> | null = null;
      if (myAccount) {
        const { passwordHash: _ph, ...rest } = myAccount as any;
        safeUser = rest;
      }

      const exportData = {
        user: safeUser,
        clients: myClients,
        emittedInvoices: myInvoices,
        invoiceArchive: myArchive,
        exportedAt: new Date().toISOString()
      };

      return exportData;
    }),

    deleteAccount: protectedProcedure.mutation(async ({ ctx }) => {
      if (!ctx.user?.id) throw new Error("Not logged in");
      const db = await getDb();
      if (!db) throw new Error("No DB");
      
      const { accounts, userTenants } = await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");

      // 1. Remove user from userTenants to revoke access while preserving tenant fiscal records
      await db.delete(userTenants).where(eq(userTenants.userId, ctx.user.id));
      
      // 2. Delete user account from accounts table
      await db.delete(accounts).where(eq(accounts.id, ctx.user.id));

      return { success: true };
    }),
  }),

  // ─── NIR Router ───────────────────────────────────────────────────────────────
  nir: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("No DB");
      const { nir, nirLines, invoiceArchive } = await import("../drizzle/schema");
      const { inArray } = await import("drizzle-orm");
      const tenantId = tenantOf(ctx);
      const nirs = await db
        .select()
        .from(nir)
        .where(eq(nir.tenantId, tenantId))
        .orderBy(desc(nir.createdAt));

      if (nirs.length === 0) return [];

      const invIds = Array.from(new Set(nirs.map(n => n.invoiceArchiveId).filter(Boolean))) as number[];
      const invNumbers = Array.from(new Set(nirs.filter(n => !n.invoiceArchiveId && n.invoiceNumber).map(n => n.invoiceNumber))) as string[];

      const invRows = invIds.length > 0
        ? await db
            .select({
              id: invoiceArchive.id,
              issueDate: invoiceArchive.issueDate,
              total: invoiceArchive.total,
              totalVAT: invoiceArchive.totalVAT,
            })
            .from(invoiceArchive)
            .where(and(eq(invoiceArchive.tenantId, tenantId), inArray(invoiceArchive.id, invIds)))
        : [];
      const invoiceDataMap = new Map(invRows.map(r => [r.id, r]));

      const invRowsByNum = invNumbers.length > 0
        ? await db
            .select({
              invoiceNumber: invoiceArchive.invoiceNumber,
              issueDate: invoiceArchive.issueDate,
              total: invoiceArchive.total,
              totalVAT: invoiceArchive.totalVAT,
            })
            .from(invoiceArchive)
            .where(and(eq(invoiceArchive.tenantId, tenantId), inArray(invoiceArchive.invoiceNumber, invNumbers)))
        : [];
      const invoiceNumDataMap = new Map(invRowsByNum.map(r => [r.invoiceNumber, r]));

      const lines = await db
        .select({
          nirId: nirLines.nirId,
          total: nirLines.total,
          vatRate: nirLines.vatRate,
          description: nirLines.description,
          accountingAccount: nirLines.accountingAccount,
          accountingType: nirLines.accountingType,
          sagaArticleId: nirLines.sagaArticleId,
          observations: nirLines.observations,
        })
        .from(nirLines)
        .where(inArray(nirLines.nirId, nirs.map(n => n.id)));

      const { sagaArticles } = await import("../modules/saga/schema");
      const artIds = Array.from(new Set(lines.map(l => l.sagaArticleId).filter(Boolean))) as number[];
      const articles = artIds.length > 0
        ? await db
            .select({ id: sagaArticles.id, code: sagaArticles.code, name: sagaArticles.name })
            .from(sagaArticles)
            .where(and(eq(sagaArticles.tenantId, tenantId), inArray(sagaArticles.id, artIds)))
        : [];
      const artMap = new Map(articles.map(a => [a.id, a]));

      interface NirStats {
        linesCount: number;
        totalNet: number;
        totalVat: number;
        totalWithVat: number;
        accounts: string[];
        articleCodes: string[];
        lineDescriptions: string[];
        lineObservations: string[];
      }

      const statsMap = new Map<number, NirStats>();
      for (const l of lines) {
        const cur: NirStats = statsMap.get(l.nirId) || {
          linesCount: 0,
          totalNet: 0,
          totalVat: 0,
          totalWithVat: 0,
          accounts: [],
          articleCodes: [],
          lineDescriptions: [],
          lineObservations: [],
        };
        cur.linesCount += 1;
        const lineNet = parseFloat(String(l.total || "0")) || 0;
        const lineVatRate = parseFloat(String(l.vatRate || "21")) || 0;
        const lineVat = Math.round(((lineNet * lineVatRate) / 100) * 100) / 100;
        cur.totalNet += lineNet;
        cur.totalVat += lineVat;
        cur.totalWithVat += (lineNet + lineVat);

        if (l.accountingAccount && !cur.accounts.includes(l.accountingAccount)) {
          cur.accounts.push(l.accountingAccount);
        }
        if (l.sagaArticleId) {
          const art = artMap.get(l.sagaArticleId);
          if (art?.code && !cur.articleCodes.includes(art.code)) {
            cur.articleCodes.push(art.code);
          }
        }
        if (l.description) {
          cur.lineDescriptions.push(l.description);
        }
        if (l.observations) {
          cur.lineObservations.push(l.observations);
        }
        statsMap.set(l.nirId, cur);
      }

      return nirs.map(n => {
        const stats = statsMap.get(n.id) || {
          linesCount: 0,
          totalNet: 0,
          totalVat: 0,
          totalWithVat: 0,
          accounts: [],
          articleCodes: [],
          lineDescriptions: [],
          lineObservations: [],
        };

        const linkedInv =
          (n.invoiceArchiveId ? invoiceDataMap.get(n.invoiceArchiveId) : null) ||
          (n.invoiceNumber ? invoiceNumDataMap.get(n.invoiceNumber) : null) ||
          null;

        const invoiceDate = linkedInv?.issueDate ? String(linkedInv.issueDate).split("T")[0] : null;
        const effectiveReceiptDate = invoiceDate || (n.receiptDate ? String(n.receiptDate).split("T")[0] : n.receiptDate);

        let totalNet = stats.totalNet;
        let totalVat = stats.totalVat;
        let totalWithVat = stats.totalWithVat;

        // Aliniem cu totalul oficial al facturii pentru diferente de rotunjire (1-15 bani)
        if (linkedInv && linkedInv.total !== null && linkedInv.total !== undefined) {
          const invTot = parseFloat(String(linkedInv.total)) || 0;
          const invVat = parseFloat(String(linkedInv.totalVAT || "0")) || 0;
          if (invTot !== 0 && Math.abs(Math.abs(invTot) - Math.abs(totalWithVat)) <= 0.15) {
            totalWithVat = invTot;
            totalVat = totalWithVat < 0 ? -Math.abs(invVat) : Math.abs(invVat);
            totalNet = Math.round((totalWithVat - totalVat) * 100) / 100;
          }
        }
        const allAccounts = Array.from(new Set([n.accountingAccount, ...stats.accounts].filter(Boolean))) as string[];

        const searchTokens = [
          n.nirNumber,
          n.supplierName,
          n.supplierCUI,
          n.supplierAddress,
          n.invoiceNumber,
          invoiceDate,
          n.avizNumber,
          n.gestiune,
          n.accountingAccount,
          n.accountingType,
          n.notes,
          n.differenceNotes,
          ...allAccounts,
          ...stats.articleCodes,
          ...stats.lineDescriptions,
          ...stats.lineObservations,
        ].filter(Boolean).join(" ").toLowerCase();

        return {
          ...n,
          receiptDate: effectiveReceiptDate,
          invoiceDate,
          linesCount: stats.linesCount,
          totalNet,
          totalVat,
          totalWithVat,
          accounts: allAccounts,
          articleCodes: stats.articleCodes,
          lineDescriptions: stats.lineDescriptions,
          searchContent: searchTokens,
        };
      });
    }),

    listWithLines: protectedProcedure.query(async ({ ctx }) => {
      
      const db = await getDb();
      if (!db) throw new Error("No DB");
      const { nir, nirLines, invoiceArchive } = await import("../drizzle/schema");
      const tenantId = (tenantOf(ctx));
      
      const nirs = await db
        .select()
        .from(nir)
        .where(eq(nir.tenantId, tenantId))
        .orderBy(desc(nir.createdAt));
        
      if (nirs.length === 0) return [];
      
      const lines = await db
        .select()
        .from(nirLines)
        .where(inArray(nirLines.nirId, nirs.map(n => n.id)));
        
      const linesByNirId = lines.reduce((acc, l) => {
        if (!acc[l.nirId]) acc[l.nirId] = [];
        acc[l.nirId].push(l);
        return acc;
      }, {} as Record<number, any[]>);

      // Preload invoiceArchive for spvIndex & invoiceDate
      const archiveIds = nirs.map(n => n.invoiceArchiveId).filter(Boolean) as number[];
      const archives = archiveIds.length > 0
        ? await db.select(archiveListCols).from(invoiceArchive).where(and(eq(invoiceArchive.tenantId, tenantId), inArray(invoiceArchive.id, archiveIds)))
        : [];
      const archiveMap = new Map<number, any>();
      archives.forEach(a => archiveMap.set(a.id, a));

      // Also preload for those without archiveId but with invoiceNumber
      const missingArchiveNirs = nirs.filter(n => !n.invoiceArchiveId && n.invoiceNumber);
      const invoiceNums = Array.from(new Set(missingArchiveNirs.map(n => n.invoiceNumber as string)));
      const archivesByNum = invoiceNums.length > 0
        ? await db.select(archiveListCols).from(invoiceArchive).where(and(eq(invoiceArchive.tenantId, tenantId), inArray(invoiceArchive.invoiceNumber, invoiceNums)))
        : [];
      const archiveNumMap = new Map<string, any>();
      archivesByNum.forEach(a => {
        if (a.invoiceNumber) archiveNumMap.set(a.invoiceNumber, a);
      });
      
      return nirs.map(n => {
        const inv = (n.invoiceArchiveId ? archiveMap.get(n.invoiceArchiveId) : null) || (n.invoiceNumber ? archiveNumMap.get(n.invoiceNumber) : null);
        let spvIndex: string | null = inv?.spvIndex || null;
        if (!spvIndex && inv?.notes) {
          const m = inv.notes.match(/index\s*(?:incarcare|spv)?[:\s]+(\d+)/i);
          if (m) spvIndex = m[1];
        }
        if (!spvIndex && inv?.fileName) {
          const m = inv.fileName.match(/(?:SPV_|_INDEX_|id_|index_)(\d{8,12})/i);
          if (m) spvIndex = m[1];
        }
        if (!spvIndex && n.notes) {
          const m = n.notes.match(/index\s*(?:incarcare|spv)?[:\s]+(\d+)/i);
          if (m) spvIndex = m[1];
        }

        const invDateClean = inv?.issueDate ? String(inv.issueDate).split("T")[0] : null;
        return {
          ...n,
          receiptDate: invDateClean || n.receiptDate,
          invoiceDate: invDateClean,
          spvIndex,
          lines: linesByNirId[n.id] || []
        };
      });
    }),

    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { nir, nirLines, invoiceArchive } = await import("../drizzle/schema");
        const { sagaArticles } = await import("../modules/saga/schema");
        const tenantId = (tenantOf(ctx));
        const [nirRow] = await db
          .select()
          .from(nir)
          .where(
            and(eq(nir.id, input.id), eq(nir.tenantId, tenantId))
          );
        if (!nirRow) throw new Error("NIR not found");

        let spvIndex: string | null = null;
        let invoiceDate: string | null = null;
        let inv = null;
        if (nirRow.invoiceArchiveId) {
          const [found] = await db.select().from(invoiceArchive).where(and(eq(invoiceArchive.id, nirRow.invoiceArchiveId), eq(invoiceArchive.tenantId, tenantId)));
          inv = found;
        } else if (nirRow.invoiceNumber) {
          const cands = await db.select().from(invoiceArchive).where(and(eq(invoiceArchive.tenantId, tenantId), eq(invoiceArchive.invoiceNumber, nirRow.invoiceNumber)));
          const normCui = (x: any) => String(x || "").replace(/\D/g, "");
          const nCui = normCui(nirRow.supplierCUI);
          inv = (nCui ? cands.find((c: any) => normCui(c.supplierCUI) === nCui) : cands.length === 1 ? cands[0] : undefined) || null;
        }
        if (inv) {
          invoiceDate = inv.issueDate || null;
          if (inv.spvIndex) spvIndex = inv.spvIndex;
          else if (inv.notes) {
            const m = inv.notes.match(/index\s*(?:incarcare|spv)?[:\s]+(\d+)/i);
            if (m) spvIndex = m[1];
          }
          if (!spvIndex && inv.fileName) {
            const m = inv.fileName.match(/(?:SPV_|_INDEX_|id_|index_)(\d{8,12})/i);
            if (m) spvIndex = m[1];
          }
        }
        if (!spvIndex) {
          const { sagaIntrari } = await import("../modules/saga/schema");
          const [si] = await db
            .select()
            .from(sagaIntrari)
            .where(and(eq(sagaIntrari.tenantId, tenantId), eq(sagaIntrari.nirId, nirRow.id)));
          if (si?.idSPV) spvIndex = si.idSPV;
        }
        if (!spvIndex && nirRow.notes) {
          const m = nirRow.notes.match(/index\s*(?:incarcare|spv)?[:\s]+(\d+)/i);
          if (m) spvIndex = m[1];
        }

        const lines = await db
          .select({
            id: nirLines.id,
            nirId: nirLines.nirId,
            sagaArticleId: nirLines.sagaArticleId,
            description: nirLines.description,
            unit: nirLines.unit,
            cantitateComanda: nirLines.cantitateComanda,
            cantitateReceptionata: nirLines.cantitateReceptionata,
            consumedQty: nirLines.consumedQty,
            unitPrice: nirLines.unitPrice,
            vatRate: nirLines.vatRate,
            total: nirLines.total,
            observations: nirLines.observations,
            accountingType: nirLines.accountingType,
            accountingAccount: nirLines.accountingAccount,
            lineOrder: nirLines.lineOrder,
            articleCode: sagaArticles.code,
          })
          .from(nirLines)
          .leftJoin(
            sagaArticles,
            and(eq(nirLines.sagaArticleId, sagaArticles.id), eq(sagaArticles.tenantId, tenantId))
          )
          .where(eq(nirLines.nirId, input.id))
          .orderBy(nirLines.lineOrder);
        const cleanInvoiceDate = invoiceDate ? String(invoiceDate).split("T")[0] : null;
        return {
          ...nirRow,
          receiptDate: cleanInvoiceDate || nirRow.receiptDate,
          invoiceDate: cleanInvoiceDate,
          spvIndex,
          lines,
        };
      }),

    getNextNumber: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("No DB");
      const { computeNextNirNumber } = await import("./nirNumber");
      return computeNextNirNumber(db, tenantOf(ctx));
    }),

    consumeLine: protectedProcedure
      .input(
        z.object({
          lines: z.array(
            z.object({
              nirLineId: z.number(),
              qty: z.number(),
            })
          ),
        })
      )
      .mutation(async ({ input, ctx }) => {
        
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { nirLines } = await import("../drizzle/schema");
        const { eq, sql } = await import("drizzle-orm");

        const { nir } = await import("../drizzle/schema");
        const tenantId = tenantOf(ctx);

        for (const line of input.lines) {
          if (!Number.isFinite(line.qty) || line.qty <= 0) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Cantitatea consumată trebuie să fie mai mare decât 0.",
            });
          }
          // Doar liniile unui NIR al tenant-ului curent
          const [owned] = await db
            .select({
              id: nirLines.id,
              cantitateReceptionata: nirLines.cantitateReceptionata,
              consumedQty: nirLines.consumedQty,
            })
            .from(nirLines)
            .innerJoin(nir, eq(nir.id, nirLines.nirId))
            .where(and(eq(nirLines.id, line.nirLineId), eq(nir.tenantId, tenantId)));
          if (!owned) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Linia NIR nu a fost găsită.",
            });
          }
          const received = parseFloat(String(owned.cantitateReceptionata || "0")) || 0;
          const alreadyConsumed = parseFloat(String(owned.consumedQty || "0")) || 0;
          const remaining = Math.max(0, received - alreadyConsumed);
          if (line.qty > remaining + 0.0001) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Cantitatea consumată (${line.qty}) depășește stocul disponibil (${remaining.toFixed(2)}).`,
            });
          }
          // Increment the consumedQty by the amount consumed
          await db
            .update(nirLines)
            .set({
              consumedQty: sql`COALESCE(${nirLines.consumedQty}, 0) + ${line.qty.toFixed(2)}`,
            })
            .where(eq(nirLines.id, owned.id));
        }
        return { success: true };
      }),

    createFromInvoice: protectedProcedure
      .input(
        z.object({
          invoiceArchiveId: z.number().optional(),
          nirNumber: z.string().optional(),
          invoiceNumber: z.string().optional(),
          avizNumber: z.string().optional(),
          supplierName: z.string().optional(),
          supplierCUI: z.string().optional(),
          supplierAddress: z.string().optional(),
          gestiune: z.string().optional(),
          receiptDate: z.string(),
          member1Name: z.string().optional(),
          member1Function: z.string().optional(),
          member2Name: z.string().optional(),
          member2Function: z.string().optional(),
          member3Name: z.string().optional(),
          member3Function: z.string().optional(),
          hasDifferences: z.number().optional(),
          differenceNotes: z.string().optional(),
          notes: z.string().optional(),
          accountingType: z.string().optional(),
          accountingAccount: z.string().optional(),
          currency: z.string().optional(),
          exchangeRate: z.string().optional(),
          lines: z.array(
            z.object({
              description: z.string(),
              unit: z.string().optional(),
              cantitateComanda: z.string(),
              cantitateReceptionata: z.string(),
              unitPrice: z.string().optional(),
              vatRate: z.string().optional(),
              total: z.string().optional(),
              observations: z.string().optional(),
              accountingType: z.string().optional(),
              accountingAccount: z.string().optional(),
              lineOrder: z.number().optional(),
              sagaArticleId: z.number().nullish(),
              articleCode: z.string().nullish(),
            })
          ),
        })
      )
      .mutation(async ({ input, ctx }) => {
        
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { nir, nirLines } = await import("../drizzle/schema");
        const { sagaIntrari, sagaIntrariLinii, sagaArticles } = await import("../modules/saga/schema");
        const { desc, eq, inArray, and } = await import("drizzle-orm");
        const tenantId = tenantOf(ctx);

        // Protecție dublu-submit: aceeași factură nu primește 2 NIR-uri la mai puțin de 60s distanță
        // (recepțiile parțiale — mai multe NIR-uri pe aceeași factură — rămân permise)
        if (input.invoiceArchiveId) {
          const [dup] = await db
            .select({ id: nir.id, nirNumber: nir.nirNumber, createdAt: nir.createdAt })
            .from(nir)
            .where(and(eq(nir.tenantId, tenantId), eq(nir.invoiceArchiveId, input.invoiceArchiveId)))
            .orderBy(desc(nir.id))
            .limit(1);
          if (dup && dup.createdAt && Date.now() - new Date(dup.createdAt).getTime() < 60_000) {
            throw new Error(`NIR-ul ${dup.nirNumber} pentru această factură tocmai a fost creat.`);
          }
        }

        // Auto-assign or create articles in sagaArticles (smart match or 088xxxxx for new stock items)
        const { loadEnrichedSagaArticles, resolveOrCreateArticleForLine, normalizeSagaUm } = await import("./sagaXmlGenerator");
        const articleState = await loadEnrichedSagaArticles(db, tenantId);
        for (const l of input.lines) {
          l.unit = normalizeSagaUm(l.unit);
          const acc = String(l.accountingAccount || input.accountingAccount || "371").trim();
          const resolved = await resolveOrCreateArticleForLine(
            db,
            tenantId,
            {
              description: l.description,
              unit: l.unit,
              unitPrice: l.unitPrice,
              vatRate: l.vatRate,
              accountingType: l.accountingType || input.accountingType,
              accountingAccount: acc,
              sagaArticleId: l.sagaArticleId,
              articleCode: (l as any).articleCode,
            },
            articleState,
            { persistToDb: true }
          );
          l.sagaArticleId = resolved.sagaArticleId ?? null;
          if (resolved.articleCode) {
            (l as any).articleCode = resolved.articleCode;
          }
        }

        // 1. Auto-assign NIR if empty (sau dacă numărul cerut e deja luat — ex: 2 tab-uri)
        const { computeNextNirNumber } = await import("./nirNumber");
        let finalNirNumber = (input.nirNumber || "").trim();
        if (finalNirNumber) {
          const [taken] = await db
            .select({ id: nir.id })
            .from(nir)
            .where(and(eq(nir.tenantId, tenantId), eq(nir.nirNumber, finalNirNumber)))
            .limit(1);
          if (taken) finalNirNumber = "";
        }
        if (!finalNirNumber) {
          finalNirNumber = await computeNextNirNumber(db, tenantId);
        }

        // Lookup invoice metadata (issueDate, SPV Index, currency)
        let spvIndexToSave: string | undefined = undefined;
        let invoiceDocDate: string = input.receiptDate;
        let invoiceDueDate: string = input.receiptDate;
        let invoiceCurrency = "RON";
        let exchangeRate = 1.0;

        let verifiedArchiveId: number | null = null;
        if (input.invoiceArchiveId) {
          const { invoiceArchive } = await import("../drizzle/schema");
          const [inv] = await db
            .select()
            .from(invoiceArchive)
            .where(and(eq(invoiceArchive.id, input.invoiceArchiveId), eq(invoiceArchive.tenantId, tenantId)));
          if (inv) {
            verifiedArchiveId = inv.id;
            if (inv.currency && inv.currency.trim()) {
              invoiceCurrency = inv.currency.trim().toUpperCase();
            }
            if (inv.issueDate) invoiceDocDate = String(inv.issueDate).split("T")[0];
            if (inv.dueDate) invoiceDueDate = String(inv.dueDate).split("T")[0];
            if (inv.spvIndex) {
              spvIndexToSave = inv.spvIndex;
            } else if (inv.notes) {
              const m = inv.notes.match(/index\s*(?:incarcare|spv)?[:\s]+(\d+)/i);
              if (m) spvIndexToSave = m[1];
            }
            if (!spvIndexToSave && inv.fileName) {
              const m = inv.fileName.match(/(?:SPV_|_INDEX_|id_|index_)(\d{8,12})/i);
              if (m) spvIndexToSave = m[1];
            }
          }
        } else if (input.invoiceNumber) {
          const { invoiceArchive } = await import("../drizzle/schema");
          const [inv] = await db
            .select()
            .from(invoiceArchive)
            .where(and(eq(invoiceArchive.invoiceNumber, input.invoiceNumber), eq(invoiceArchive.tenantId, tenantId)))
            .limit(1);
          if (inv) {
            if (inv.issueDate) invoiceDocDate = String(inv.issueDate).split("T")[0];
            if (inv.dueDate) invoiceDueDate = String(inv.dueDate).split("T")[0];
          }
        }

        if (input.currency && input.currency.trim()) {
          invoiceCurrency = input.currency.trim().toUpperCase();
        }
        if (input.exchangeRate && parseFloat(input.exchangeRate) > 0) {
          exchangeRate = parseFloat(input.exchangeRate);
        }

        // Factură cu TAXARE INVERSĂ (AE, TVA 0): NIR-ul nu are voie să calculeze TVA
        {
          const { isReverseChargeArchiveId } = await import("./nirVat");
          if (await isReverseChargeArchiveId(db, tenantId, verifiedArchiveId)) {
            input.lines = input.lines.map(l => ({ ...l, vatRate: "0" }));
          }
        }

        const isForeignCurrency = invoiceCurrency !== "RON" && invoiceCurrency !== "LEI";
        if (isForeignCurrency && (!input.exchangeRate || exchangeRate <= 1)) {
          try {
            const { getBnrRateForDate } = await import("./bnrService");
            const bnrRes = await getBnrRateForDate(invoiceDocDate, invoiceCurrency);
            if (bnrRes?.rate && bnrRes.rate > 0) {
              exchangeRate = bnrRes.rate;
            }
          } catch (e) {
            console.warn("[NIR create] BNR rate lookup fallback:", e);
          }
        }

        // 2. Insert into main NIR table (cu protecție la coliziuni concurente prin reîncercare automată)
        let nirId: number | null = null;
        let attempts = 0;
        while (!nirId && attempts < 5) {
          attempts++;
          try {
            const [result] = await db.insert(nir).values({
              tenantId,
              nirNumber: finalNirNumber,
              invoiceArchiveId: verifiedArchiveId,
              invoiceNumber: input.invoiceNumber,
              avizNumber: input.avizNumber,
              supplierName: input.supplierName,
              supplierCUI: input.supplierCUI,
              supplierAddress: input.supplierAddress,
              gestiune: input.gestiune,
              receiptDate: invoiceDocDate || input.receiptDate,
              currency: invoiceCurrency,
              exchangeRate: exchangeRate.toFixed(4),
              member1Name: input.member1Name,
              member1Function: input.member1Function,
              member2Name: input.member2Name,
              member2Function: input.member2Function,
              member3Name: input.member3Name,
              member3Function: input.member3Function,
              hasDifferences: input.hasDifferences ?? 0,
              differenceNotes: input.differenceNotes,
              notes: input.notes,
              accountingType: input.accountingType,
              accountingAccount: input.accountingAccount,
              status: "draft",
            });
            nirId = (result as any).insertId;
          } catch (err: any) {
            const isDup =
              err?.code === "ER_DUP_ENTRY" ||
              err?.cause?.code === "ER_DUP_ENTRY" ||
              err?.cause?.errno === 1062 ||
              err?.message?.includes("Duplicate entry") ||
              err?.message?.includes("unique_tenant_nir_number") ||
              err?.cause?.message?.includes("Duplicate entry") ||
              err?.cause?.message?.includes("unique_tenant_nir_number") ||
              err?.cause?.sqlMessage?.includes("Duplicate entry") ||
              String(err).includes("unique_tenant_nir_number");
            if (isDup && attempts < 5) {
              finalNirNumber = await computeNextNirNumber(db, tenantId);
              continue;
            }
            throw err;
          }
        }
        if (!nirId) throw new Error("Nu s-a putut genera un număr unic de NIR.");

        // 3. Insert into nirLines
        if (input.lines.length > 0) {
          await db.insert(nirLines).values(
            input.lines.map((l, idx) => ({
              nirId,
              description: l.description,
              unit: l.unit || "buc",
              cantitateComanda: l.cantitateComanda,
              cantitateReceptionata: l.cantitateReceptionata,
              unitPrice: l.unitPrice,
              vatRate: l.vatRate,
              total: l.total,
              observations: l.observations,
              accountingType: l.accountingType || "Marfa",
              accountingAccount: l.accountingAccount || "371",
              lineOrder: l.lineOrder ?? idx,
              sagaArticleId: l.sagaArticleId,
            }))
          );
        }

        // 4. Create in sagaIntrari so it shows in the Saga module
        let totalValoare = 0;
        let totalTvaSuma = 0;
        
        input.lines.forEach(l => {
          const v = parseFloat(l.total || "0") || 0;
          totalValoare += v;
          totalTvaSuma += Math.round(((v * (parseFloat(l.vatRate || "21") || 0)) / 100) * 100) / 100;
        });
        totalValoare = Math.round(totalValoare * 100) / 100;
        totalTvaSuma = Math.round(totalTvaSuma * 100) / 100;

        const { sql: sqlFn } = await import("drizzle-orm");
        const [maxIntern] = await db
          .select({ m: sqlFn<number>`MAX(${sagaIntrari.nrIntern})` })
          .from(sagaIntrari)
          .where(eq(sagaIntrari.tenantId, tenantId));
        const nextNrIntern = (Number(maxIntern?.m) || 0) + 1;

        let valoareRon = totalValoare;
        let tvaRon = totalTvaSuma;
        let totalRon = totalValoare + totalTvaSuma;
        let valoareValuta: string | undefined = undefined;
        let tvaValuta: string | undefined = undefined;
        let totalValuta: string | undefined = undefined;

        if (isForeignCurrency) {
          valoareValuta = totalValoare.toFixed(2);
          tvaValuta = totalTvaSuma.toFixed(2);
          totalValuta = (totalValoare + totalTvaSuma).toFixed(2);

          valoareRon = Math.round(totalValoare * exchangeRate * 100) / 100;
          tvaRon = Math.round(totalTvaSuma * exchangeRate * 100) / 100;
          totalRon = Math.round((valoareRon + tvaRon) * 100) / 100;
        }

        const [sagaIntResult] = await db.insert(sagaIntrari).values({
          tenantId,
          tip: isForeignCurrency ? "Factura valuta" : "Factura",
          nrDoc: input.invoiceNumber || finalNirNumber,
          nrIntern: nextNrIntern,
          numeFurnizor: input.supplierName,
          cuiFurnizor: input.supplierCUI,
          data: invoiceDocDate,
          scadent: invoiceDueDate,
          valuta: invoiceCurrency,
          curs: exchangeRate.toFixed(4),
          valoareValuta,
          tvaValuta,
          totalValuta,
          valoare: valoareRon.toFixed(2),
          tva: tvaRon.toFixed(2),
          total: totalRon.toFixed(2),
          neachitat: totalRon.toFixed(2),
          idSPV: spvIndexToSave,
          nirId: nirId,
          status: "draft",
        });
        const intrareId = (sagaIntResult as any).insertId;

        if (input.lines.length > 0) {
          // Preload articles to get codes
          const articleIds = input.lines.map(l => l.sagaArticleId).filter(Boolean) as number[];
          const loadedArticles = articleIds.length > 0 
            ? await db.select().from(sagaArticles).where(and(eq(sagaArticles.tenantId, tenantId), inArray(sagaArticles.id, articleIds)))
            : [];

          await db.insert(sagaIntrariLinii).values(
            input.lines.map((l, idx) => {
              const acc = String(l.accountingAccount || input.accountingAccount || "371").trim();
              const isService = acc.startsWith("6") || acc.startsWith("7") || acc.startsWith("409") || l.accountingType === "Servicii" || l.accountingType === "Avans";
              const art = loadedArticles.find(a => a.id === l.sagaArticleId);
              const val = parseFloat(l.total || "0") || 0;
              const tva = Math.round(((val * (parseFloat(l.vatRate || "21") || 0)) / 100) * 100) / 100;
              return {
                intrareId,
                tip: l.accountingType || (isService ? "Serviciu" : "Marfa"),
                articolId: l.sagaArticleId || undefined,
                cod: art?.code || (l as any).articleCode || undefined,
                denumire: l.description,
                um: l.unit || "buc",
                tvaPercent: (l.vatRate !== undefined && l.vatRate !== null && String(l.vatRate).trim() !== "") ? String(l.vatRate) : "21",
                cantitate: l.cantitateReceptionata,
                pretUnitar: l.unitPrice || "0",
                valoare: val.toString(),
                tvaSuma: tva.toString(),
                total: (val + tva).toString(),
                cont: l.accountingAccount || "371",
                lineOrder: l.lineOrder ?? idx,
              };
            })
          );
        }

        return { id: nirId, nirNumber: finalNirNumber };
      }),

    update: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          receiptDate: z.string().optional(),
          avizNumber: z.string().optional(),
          gestiune: z.string().optional(),
          supplierAddress: z.string().optional(),
          member1Name: z.string().optional(),
          member1Function: z.string().optional(),
          member2Name: z.string().optional(),
          member2Function: z.string().optional(),
          member3Name: z.string().optional(),
          member3Function: z.string().optional(),
          hasDifferences: z.number().optional(),
          differenceNotes: z.string().optional(),
          notes: z.string().optional(),
          accountingType: z.string().optional(),
          accountingAccount: z.string().optional(),
          currency: z.string().optional(),
          exchangeRate: z.string().optional(),
          status: z.enum(["draft", "finalizat"]).optional(),
          lines: z
            .array(
              z.object({
                id: z.number().optional(),
                description: z.string(),
                unit: z.string().optional(),
                cantitateComanda: z.string(),
                cantitateReceptionata: z.string(),
                unitPrice: z.string().optional(),
                vatRate: z.string().optional(),
                total: z.string().optional(),
                observations: z.string().optional(),
                accountingType: z.string().optional(),
                accountingAccount: z.string().optional(),
                lineOrder: z.number().optional(),
                sagaArticleId: z.number().nullish(),
                articleCode: z.string().nullish(),
              })
            )
            .optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { nir, nirLines } = await import("../drizzle/schema");
        const { sagaIntrari, sagaIntrariLinii, sagaArticles } = await import("../modules/saga/schema");
        const { inArray, and, eq } = await import("drizzle-orm");
        const tenantId = tenantOf(ctx);
        const { id, lines, ...updateData } = input;

        // Securitate: NIR-ul trebuie să aparțină tenant-ului curent
        const [ownNir] = await db
          .select({ id: nir.id, invoiceArchiveId: nir.invoiceArchiveId })
          .from(nir)
          .where(and(eq(nir.id, id), eq(nir.tenantId, tenantId)));
        if (!ownNir) throw new Error("NIR inexistent sau fără acces");

        if (lines) {
          // Factură cu TAXARE INVERSĂ (AE, TVA 0): NIR-ul nu are voie să calculeze TVA
          const { isReverseChargeArchiveId } = await import("./nirVat");
          if (await isReverseChargeArchiveId(db, tenantId, ownNir.invoiceArchiveId)) {
            for (const l of lines) l.vatRate = "0";
          }
          const { loadEnrichedSagaArticles, resolveOrCreateArticleForLine, normalizeSagaUm } = await import("./sagaXmlGenerator");
          const articleState = await loadEnrichedSagaArticles(db, tenantId);
          for (const l of lines) {
            l.unit = normalizeSagaUm(l.unit);
            const acc = String(l.accountingAccount || updateData.accountingAccount || "371").trim();
            const resolved = await resolveOrCreateArticleForLine(
              db,
              tenantId,
              {
                description: l.description,
                unit: l.unit,
                unitPrice: l.unitPrice,
                vatRate: l.vatRate,
                accountingType: l.accountingType || updateData.accountingType,
                accountingAccount: acc,
                sagaArticleId: l.sagaArticleId,
                articleCode: (l as any).articleCode,
              },
              articleState,
              { persistToDb: true }
            );
            l.sagaArticleId = resolved.sagaArticleId ?? null;
            if (resolved.articleCode) {
              (l as any).articleCode = resolved.articleCode;
            }
          }
        }

        const filtered: any = {};
        const fields = [
          "receiptDate",
          "avizNumber",
          "gestiune",
          "supplierAddress",
          "member1Name",
          "member1Function",
          "member2Name",
          "member2Function",
          "member3Name",
          "member3Function",
          "hasDifferences",
          "differenceNotes",
          "notes",
          "accountingType",
          "accountingAccount",
          "currency",
          "exchangeRate",
          "status",
        ] as const;
        for (const f of fields) {
          if ((updateData as any)[f] !== undefined)
            filtered[f] = (updateData as any)[f];
        }
        if (Object.keys(filtered).length > 0) {
          await db
            .update(nir)
            .set(filtered)
            .where(and(eq(nir.id, id), eq(nir.tenantId, tenantId)));
        }

        const existingNirLines = await db
          .select()
          .from(nirLines)
          .where(eq(nirLines.nirId, id))
          .orderBy(nirLines.lineOrder);

        if (lines) {
          const usedExistingIds = new Set<number>();
          const normDesc = (s?: string | null) =>
            String(s || "").trim().toLowerCase().replace(/\s+/g, " ");

          const matchConsumedQty = (l: any, idx: number): string => {
            const order = l.lineOrder ?? idx;
            let matched = l.id
              ? existingNirLines.find(e => e.id === l.id && !usedExistingIds.has(e.id))
              : undefined;
            if (!matched && l.sagaArticleId) {
              matched = existingNirLines.find(
                e =>
                  !usedExistingIds.has(e.id) &&
                  e.sagaArticleId === l.sagaArticleId &&
                  e.lineOrder === order
              );
            }
            if (!matched) {
              matched = existingNirLines.find(
                e =>
                  !usedExistingIds.has(e.id) &&
                  normDesc(e.description) === normDesc(l.description) &&
                  e.lineOrder === order
              );
            }
            if (!matched && l.sagaArticleId) {
              matched = existingNirLines.find(
                e => !usedExistingIds.has(e.id) && e.sagaArticleId === l.sagaArticleId
              );
            }
            if (!matched) {
              matched = existingNirLines.find(
                e =>
                  !usedExistingIds.has(e.id) &&
                  normDesc(e.description) === normDesc(l.description)
              );
            }
            if (matched) {
              usedExistingIds.add(matched.id);
              return String(matched.consumedQty ?? "0");
            }
            return "0";
          };

          const linesWithConsumed = lines.map((l, idx) => ({
            nirId: id,
            description: l.description,
            unit: l.unit || "buc",
            cantitateComanda: l.cantitateComanda,
            cantitateReceptionata: l.cantitateReceptionata,
            consumedQty: matchConsumedQty(l, idx),
            unitPrice: l.unitPrice,
            vatRate: l.vatRate,
            total: l.total,
            observations: l.observations,
            accountingType: l.accountingType || "Marfa",
            accountingAccount: l.accountingAccount || "371",
            lineOrder: l.lineOrder ?? idx,
            sagaArticleId: l.sagaArticleId,
          }));

          await db.delete(nirLines).where(eq(nirLines.nirId, id));
          if (linesWithConsumed.length > 0) {
            await db.insert(nirLines).values(linesWithConsumed);
          }
        }

        // Sync to sagaIntrari when lines, currency, or exchangeRate changed
        if (lines || updateData.currency !== undefined || updateData.exchangeRate !== undefined) {
          const existingSagaIntrari = await db
            .select()
            .from(sagaIntrari)
            .where(and(eq(sagaIntrari.nirId, id), eq(sagaIntrari.tenantId, tenantId)));
          if (existingSagaIntrari.length > 0) {
            const intrareId = existingSagaIntrari[0].id;
            const existingHeader = existingSagaIntrari[0];
            const effectiveCurrency = (
              (updateData.currency && updateData.currency.trim()) ||
              existingHeader.valuta ||
              "RON"
            ).toUpperCase();
            const isForeign = effectiveCurrency !== "RON" && effectiveCurrency !== "LEI";
            const parsedNewCurs =
              updateData.exchangeRate !== undefined ? parseFloat(String(updateData.exchangeRate)) : NaN;
            const currentCurs = isForeign
              ? (Number.isFinite(parsedNewCurs) && parsedNewCurs > 0
                  ? parsedNewCurs
                  : (parseFloat(String(existingHeader.curs || "1")) || 1))
              : 1;

            const activeLines = lines || existingNirLines;
            let totalValoare = 0;
            let totalTvaSuma = 0;
            activeLines.forEach((l: any) => {
              const v = parseFloat(String(l.total || "0")) || 0;
              totalValoare += v;
              totalTvaSuma += Math.round(((v * (parseFloat(String(l.vatRate ?? "21")) || 0)) / 100) * 100) / 100;
            });
            totalValoare = Math.round(totalValoare * 100) / 100;
            totalTvaSuma = Math.round(totalTvaSuma * 100) / 100;

            let valoareRon = totalValoare;
            let tvaRon = totalTvaSuma;
            let totalRon = Math.round((totalValoare + totalTvaSuma) * 100) / 100;
            let valoareValuta: string | null = null;
            let tvaValuta: string | null = null;
            let totalValuta: string | null = null;

            if (isForeign) {
              valoareValuta = totalValoare.toFixed(2);
              tvaValuta = totalTvaSuma.toFixed(2);
              totalValuta = (totalValoare + totalTvaSuma).toFixed(2);

              valoareRon = Math.round(totalValoare * currentCurs * 100) / 100;
              tvaRon = Math.round(totalTvaSuma * currentCurs * 100) / 100;
              totalRon = Math.round((valoareRon + tvaRon) * 100) / 100;
            }

            await db.update(sagaIntrari).set({
              tip: isForeign ? "Factura valuta" : "Factura",
              valuta: effectiveCurrency,
              curs: currentCurs.toFixed(4),
              valoareValuta,
              tvaValuta,
              totalValuta,
              valoare: valoareRon.toFixed(2),
              tva: tvaRon.toFixed(2),
              total: totalRon.toFixed(2),
              neachitat: totalRon.toFixed(2),
            }).where(and(eq(sagaIntrari.id, intrareId), eq(sagaIntrari.tenantId, tenantId)));

            if (lines) {
              await db.delete(sagaIntrariLinii).where(eq(sagaIntrariLinii.intrareId, intrareId));

              if (lines.length > 0) {
                const articleIds = lines.map(l => l.sagaArticleId).filter(Boolean) as number[];
                const loadedArticles = articleIds.length > 0
                  ? await db.select().from(sagaArticles).where(and(eq(sagaArticles.tenantId, tenantId), inArray(sagaArticles.id, articleIds)))
                  : [];

                await db.insert(sagaIntrariLinii).values(
                  lines.map((l, idx) => {
                    const art = loadedArticles.find(a => a.id === l.sagaArticleId);
                    const val = parseFloat(l.total || "0") || 0;
                    const vatP = parseFloat(l.vatRate ?? "21") || 0;
                    const tva = Math.round(((val * vatP) / 100) * 100) / 100;
                    return {
                      intrareId,
                      tip: l.accountingType || "Marfa",
                      articolId: l.sagaArticleId,
                      cod: art?.code || undefined,
                      denumire: l.description,
                      um: l.unit || "buc",
                      tvaPercent: (l.vatRate !== undefined && l.vatRate !== null && String(l.vatRate).trim() !== "") ? String(l.vatRate) : "21",
                      cantitate: l.cantitateReceptionata,
                      pretUnitar: l.unitPrice || "0",
                      valoare: val.toString(),
                      tvaSuma: tva.toString(),
                      total: (val + tva).toString(),
                      cont: l.accountingAccount || "371",
                      lineOrder: l.lineOrder ?? idx,
                    };
                  })
                );
              }
            }
          }
        }
        return { success: true };
      }),

    finalize: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { nir } = await import("../drizzle/schema");
        await db
          .update(nir)
          .set({ status: "finalizat" })
          .where(
            and(eq(nir.id, input.id), eq(nir.tenantId, (tenantOf(ctx))))
          );
        return { success: true };
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { nir, nirLines } = await import("../drizzle/schema");
        const { sagaIntrari, sagaIntrariLinii } = await import("../modules/saga/schema");
        const [own] = await db
          .select({ id: nir.id })
          .from(nir)
          .where(and(eq(nir.id, input.id), eq(nir.tenantId, tenantId)));
        if (!own) throw new Error("NIR inexistent sau fără acces");
        // Curăță și intrarea SAGA legată (altfel rămâne orfană în Intrări / export)
        const linked = await db
          .select({ id: sagaIntrari.id })
          .from(sagaIntrari)
          .where(and(eq(sagaIntrari.nirId, input.id), eq(sagaIntrari.tenantId, tenantId)));
        for (const li of linked) {
          await db.delete(sagaIntrariLinii).where(eq(sagaIntrariLinii.intrareId, li.id));
          await db.delete(sagaIntrari).where(eq(sagaIntrari.id, li.id));
        }
        await db.delete(nirLines).where(eq(nirLines.nirId, input.id));
        await db
          .delete(nir)
          .where(and(eq(nir.id, input.id), eq(nir.tenantId, tenantId)));
        return { success: true };
      }),

    bulkDelete: protectedProcedure
      .input(z.object({ ids: z.array(z.number()) }))
      .mutation(async ({ input, ctx }) => {
        const tenantId = tenantOf(ctx);
        await assertTenantWriteAccess(ctx, tenantId);
        const db = await getDb();
        if (!db) throw new Error("No DB");
        if (input.ids.length === 0) return { count: 0 };
        const { nir, nirLines } = await import("../drizzle/schema");
        const { sagaIntrari, sagaIntrariLinii } = await import("../modules/saga/schema");
        const { inArray, and, eq } = await import("drizzle-orm");
        // Doar NIR-urile tenant-ului curent
        const owned = await db
          .select({ id: nir.id })
          .from(nir)
          .where(and(inArray(nir.id, input.ids), eq(nir.tenantId, tenantId)));
        const ownedIds = owned.map((o: any) => o.id);
        if (ownedIds.length === 0) return { count: 0 };
        const linked = await db
          .select({ id: sagaIntrari.id })
          .from(sagaIntrari)
          .where(and(inArray(sagaIntrari.nirId, ownedIds), eq(sagaIntrari.tenantId, tenantId)));
        const linkedIds = linked.map((l: any) => l.id);
        if (linkedIds.length > 0) {
          await db.delete(sagaIntrariLinii).where(inArray(sagaIntrariLinii.intrareId, linkedIds));
          await db.delete(sagaIntrari).where(inArray(sagaIntrari.id, linkedIds));
        }
        await db.delete(nirLines).where(inArray(nirLines.nirId, ownedIds));
        await db.delete(nir).where(inArray(nir.id, ownedIds));
        return { count: ownedIds.length };
      }),

    bulkUpdate: protectedProcedure
      .input(
        z.object({
          ids: z.array(z.number()),
          status: z.enum(["draft", "finalizat"]).optional(),
          gestiune: z.string().optional(),
          accountingType: z.string().optional(),
          accountingAccount: z.string().optional(),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new Error("No DB");
        if (input.ids.length === 0) return { count: 0 };
        const { nir } = await import("../drizzle/schema");
        const { inArray, and, eq } = await import("drizzle-orm");
        const tenantId = tenantOf(ctx);
        const owned = await db
          .select({ id: nir.id })
          .from(nir)
          .where(and(inArray(nir.id, input.ids), eq(nir.tenantId, tenantId)));
        const ownedIds = owned.map(o => o.id);
        if (ownedIds.length === 0) return { count: 0 };

        const updateData: Record<string, any> = {};
        if (input.status) updateData.status = input.status;
        if (input.gestiune !== undefined && input.gestiune !== "") updateData.gestiune = input.gestiune;
        if (input.accountingType !== undefined && input.accountingType !== "") updateData.accountingType = input.accountingType;
        if (input.accountingAccount !== undefined && input.accountingAccount !== "") updateData.accountingAccount = input.accountingAccount;

        if (Object.keys(updateData).length > 0) {
          await db
            .update(nir)
            .set(updateData)
            .where(
              and(inArray(nir.id, ownedIds), eq(nir.tenantId, tenantId))
            );

          // Propagă contul / tipul și pe liniile NIR + liniile din SAGA (exportul XML citește întâi liniile)
          if (updateData.accountingAccount || updateData.accountingType) {
            const { nirLines } = await import("../drizzle/schema");
            const { sagaIntrari, sagaIntrariLinii } = await import("../modules/saga/schema");
            const lineSet: Record<string, any> = {};
            const sagaSet: Record<string, any> = {};
            if (updateData.accountingAccount) {
              lineSet.accountingAccount = updateData.accountingAccount;
              sagaSet.cont = updateData.accountingAccount;
            }
            if (updateData.accountingType) {
              lineSet.accountingType = updateData.accountingType;
              sagaSet.tip = updateData.accountingType;
            }
            await db.update(nirLines).set(lineSet).where(inArray(nirLines.nirId, ownedIds));
            const linked = await db
              .select({ id: sagaIntrari.id })
              .from(sagaIntrari)
              .where(and(inArray(sagaIntrari.nirId, ownedIds), eq(sagaIntrari.tenantId, tenantId)));
            if (linked.length > 0) {
              await db
                .update(sagaIntrariLinii)
                .set(sagaSet)
                .where(inArray(sagaIntrariLinii.intrareId, linked.map(l => l.id)));
            }
          }
        }
        return { count: ownedIds.length };
      }),
  }),

  // =========================================================================
  // INTEGRATION SMART QR PONTAJ (BILLING / DEVIZE)
  // =========================================================================
  qrPontaj: router({
    getDeviz: qrPontajProcedure
      .input(
        z
          .object({
            tenantId: z.number().optional().default(2),
            month: z.number().optional().default(() => new Date().getMonth() + 1),
            year: z.number().optional().default(() => new Date().getFullYear()),
            exchangeRate: z.number().optional(),
          })
          .optional()
      )
      .query(async ({ input }) => {
        const tenantId = input?.tenantId ?? 2;
        const month = input?.month ?? new Date().getMonth() + 1;
        const year = input?.year ?? new Date().getFullYear();
        let url = `http://localhost:5001/api/billing/deviz?tenant_id=${tenantId}&month=${month}&year=${year}`;
        if (input?.exchangeRate) {
          url += `&exchange_rate=${input.exchangeRate}`;
        }
        try {
          const res = await fetch(url);
          if (!res.ok) {
            throw new Error(`Serverul QR Pontaj a răspuns cu eroarea HTTP ${res.status}`);
          }
          const data = await res.json();
          return data;
        } catch (err: any) {
          throw new Error(`Nu s-a putut conecta la serviciul QR Pontaj: ${err.message}`);
        }
      }),

    getTenants: protectedProcedure.query(async ({ ctx }) => {
      if (tenantOf(ctx) !== 1) return [];
      try {
        const res = await fetch("http://localhost:5001/api/tenants");
        if (!res.ok) {
          throw new Error(`Serverul QR Pontaj a răspuns cu eroarea HTTP ${res.status}`);
        }
        const data = await res.json();
        return Array.isArray(data) ? data : [];
      } catch (err: any) {
        console.error("Eroare preluare tenanți QR Pontaj:", err.message);
        return [];
      }
    }),
  }),

  // =========================================================================
  // CATALOG E-DEVIZE
  // =========================================================================
  edevize: router({
    search: protectedProcedure
      .input(
        z.object({
          query: z.string().optional(),
          limit: z.number().optional().default(50),
          offset: z.number().optional().default(0),
        })
      )
      .query(({ input }) => {
        // Normalizare: scoate diacritice, lowercase
        const norm = (s: string) =>
          s
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[șş]/g, "s")
            .replace(/[țţ]/g, "t")
            .replace(/[ăâ]/g, "a")
            .replace(/î/g, "i");

        // Distanta Levenshtein pentru fuzzy matching
        const levenshtein = (a: string, b: string): number => {
          const m = a.length,
            n = b.length;
          if (m === 0) return n;
          if (n === 0) return m;
          const dp: number[][] = Array.from({ length: m + 1 }, (_, i) =>
            Array.from({ length: n + 1 }, (_, j) =>
              i === 0 ? j : j === 0 ? i : 0
            )
          );
          for (let i = 1; i <= m; i++)
            for (let j = 1; j <= n; j++)
              dp[i][j] =
                a[i - 1] === b[j - 1]
                  ? dp[i - 1][j - 1]
                  : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
          return dp[m][n];
        };

        // Verifica daca un cuvant din query se gaseste fuzzy in haystack
        const fuzzyWordMatch = (
          word: string,
          haystack: string
        ): { match: boolean; score: number } => {
          // Match exact substring - cel mai bun
          if (haystack.includes(word)) return { match: true, score: 3 };
          // Cauta in fiecare cuvant din haystack
          const hWords = haystack.split(/\s+/);
          for (const hw of hWords) {
            if (hw.length < 3) continue;
            // Permite o eroare pentru cuvinte scurte, doua pentru lungi
            const maxDist = word.length <= 4 ? 1 : word.length <= 7 ? 2 : 3;
            if (levenshtein(word, hw) <= maxDist)
              return { match: true, score: 1 };
            // Verifica si prefix (word e prefix al hw)
            if (
              hw.startsWith(word) ||
              word.startsWith(hw.substring(0, word.length))
            )
              return { match: true, score: 2 };
          }
          return { match: false, score: 0 };
        };

        let results = _edevizeCache.map(r => ({ ...r, _score: 0 }));

        if (input.query && input.query.trim()) {
          const words = norm(input.query)
            .split(/\s+/)
            .filter(w => w.length >= 1);

          results = results
            .map(r => {
              const haystack = norm(r.cod + " " + r.denumire);
              let totalScore = 0;
              let allMatch = true;

              for (const word of words) {
                const { match, score } = fuzzyWordMatch(word, haystack);
                if (match) {
                  totalScore += score;
                } else {
                  allMatch = false;
                  break;
                }
              }

              return { ...r, _score: allMatch ? totalScore : -1 };
            })
            .filter(r => r._score >= 0)
            .sort((a, b) => b._score - a._score);
        }

        const totalCount = results.length;
        const items = results
          .slice(input.offset, input.offset + input.limit)
          .map(({ _score, ...r }) => r);
        return { items, totalCount };
      }),
  }),

  // =========================================================================
  // DEVIZE
  // =========================================================================
  devize: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new Error("No DB");
      const { devize, emittedInvoices, reInvoices } = await import("../drizzle/schema");
      const { inArray, desc, eq, and } = await import("drizzle-orm");
      const tenantId = tenantOf(ctx);

      const devizList = await db
        .select()
        .from(devize)
        .where(eq(devize.tenantId, tenantId))
        .orderBy(desc(devize.id));

      const invoiceIds = Array.from(new Set(devizList.map(d => d.invoiceId).filter(Boolean))) as number[];
      const emittedMap = new Map<number, any>();
      const reInvoiceMap = new Map<number, any>();

      if (invoiceIds.length > 0) {
        const emitted = await db
          .select({
            id: emittedInvoices.id,
            number: emittedInvoices.number,
            series: emittedInvoices.series,
            clientName: emittedInvoices.clientName,
            clientCUI: emittedInvoices.clientCUI,
            subtotal: emittedInvoices.subtotal,
            totalVAT: emittedInvoices.totalVAT,
            total: emittedInvoices.total,
            currency: emittedInvoices.currency,
          })
          .from(emittedInvoices)
          .where(and(eq(emittedInvoices.tenantId, tenantId), inArray(emittedInvoices.id, invoiceIds)));

        for (const e of emitted) {
          emittedMap.set(e.id, { ...e, type: "emitted" });
        }

        const reInvs = await db
          .select({
            id: reInvoices.id,
            number: reInvoices.number,
            clientName: reInvoices.clientName,
            clientCUI: reInvoices.clientCUI,
            subtotal: reInvoices.subtotal,
            totalVAT: reInvoices.totalVAT,
            total: reInvoices.total,
            currency: reInvoices.currency,
          })
          .from(reInvoices)
          .where(and(eq(reInvoices.tenantId, tenantId), inArray(reInvoices.id, invoiceIds)));

        for (const r of reInvs) {
          reInvoiceMap.set(r.id, { ...r, type: "reInvoice" });
        }
      }

      return devizList.map(d => {
        const isRfDeviz = String(d.number || "").startsWith("DEV-RF-");
        const inv = d.invoiceId
          ? isRfDeviz
            ? reInvoiceMap.get(d.invoiceId) ?? emittedMap.get(d.invoiceId)
            : emittedMap.get(d.invoiceId) ?? reInvoiceMap.get(d.invoiceId)
          : null;
        const totalNet = Number(d.total) || 0;
        const vatRate = 21;
        const totalVAT = inv?.totalVAT != null ? Number(inv.totalVAT) : Number((totalNet * (vatRate / 100)).toFixed(2));
        const totalWithVAT = inv?.total != null ? Number(inv.total) : Number((totalNet + totalVAT).toFixed(2));

        return {
          ...d,
          invoiceNumber: inv?.number || (d.invoiceId ? `#${d.invoiceId}` : "—"),
          clientName: inv?.clientName || "—",
          clientCUI: inv?.clientCUI || "—",
          subtotal: totalNet,
          vatRate,
          totalVAT,
          totalWithVAT,
          currency: inv?.currency || "RON",
        };
      });
    }),

    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { devize, devizeLines, emittedInvoices, reInvoices, tenants } = await import("../drizzle/schema");
        const { eq, and } = await import("drizzle-orm");
        const tenantId = tenantOf(ctx);

        const [deviz] = await db
          .select()
          .from(devize)
          .where(
            and(eq(devize.id, input.id), eq(devize.tenantId, tenantId))
          );
        if (!deviz) throw new Error("Not found");

        const lines = await db
          .select()
          .from(devizeLines)
          .where(eq(devizeLines.devizId, deviz.id))
          .orderBy(devizeLines.lineOrder);

        const [tenant] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, tenantId));

        let issuerSettings: any = {};
        try {
          issuerSettings = JSON.parse(tenant?.settings || "{}");
        } catch {}

        let invoice: any = null;
        if (deviz.invoiceId) {
          const isRfDeviz = String(deviz.number || "").startsWith("DEV-RF-");
          if (isRfDeviz) {
            const [reInv] = await db
              .select()
              .from(reInvoices)
              .where(and(eq(reInvoices.id, deviz.invoiceId), eq(reInvoices.tenantId, tenantId)));
            if (reInv) {
              invoice = reInv;
            } else {
              const [emitted] = await db
                .select()
                .from(emittedInvoices)
                .where(and(eq(emittedInvoices.id, deviz.invoiceId), eq(emittedInvoices.tenantId, tenantId)));
              if (emitted) invoice = emitted;
            }
          } else {
            const [emitted] = await db
              .select()
              .from(emittedInvoices)
              .where(and(eq(emittedInvoices.id, deviz.invoiceId), eq(emittedInvoices.tenantId, tenantId)));
            if (emitted) {
              invoice = emitted;
            } else {
              const [reInv] = await db
                .select()
                .from(reInvoices)
                .where(and(eq(reInvoices.id, deviz.invoiceId), eq(reInvoices.tenantId, tenantId)));
              if (reInv) {
                invoice = reInv;
              }
            }
          }
        }

        const totalNet = Number(deviz.total) || 0;
        const vatRate = 21;
        const totalVAT = invoice?.totalVAT != null ? Number(invoice.totalVAT) : Number((totalNet * (vatRate / 100)).toFixed(2));
        const totalWithVAT = invoice?.total != null ? Number(invoice.total) : Number((totalNet + totalVAT).toFixed(2));

        return {
          deviz: {
            ...deviz,
            invoiceNumber: invoice?.number || (deviz.invoiceId ? `#${deviz.invoiceId}` : "—"),
            clientName: invoice?.clientName || "—",
            clientCUI: invoice?.clientCUI || invoice?.clientCui || "—",
            vatRate,
            totalVAT,
            totalWithVAT,
            currency: invoice?.currency || "RON",
          },
          lines,
          invoice: invoice ? {
            id: invoice.id,
            number: invoice.number,
            series: invoice.series,
            clientName: invoice.clientName,
            clientCUI: invoice.clientCUI || invoice.clientCui,
            clientRegCom: invoice.clientRegCom,
            clientAddress: invoice.clientAddress,
            clientCity: invoice.clientCity,
            clientCountry: invoice.clientCountry,
            clientEmail: invoice.clientEmail,
            clientPhone: invoice.clientPhone,
            issueDate: invoice.issueDate,
            dueDate: invoice.dueDate,
            subtotal: invoice.subtotal,
            totalVAT: invoice.totalVAT,
            total: invoice.total,
            currency: invoice.currency,
            intocmitDe: invoice.intocmitDe || issuerSettings.intocmitDe || "Administrator",
            delegat: invoice.delegat || issuerSettings.delegat || "—",
            agentVanzari: invoice.agentVanzari || "—",
          } : null,
          issuer: {
            name: tenant?.name || "Companie",
            cui: tenant?.cui || "",
            regCom: issuerSettings.regCom || "",
            address: tenant?.address || "",
            city: issuerSettings.city || "",
            iban: invoice?.companyIBAN || issuerSettings.iban || "",
            bank: invoice?.companyBank || issuerSettings.bank || "",
            intocmitDe: issuerSettings.intocmitDe || "Administrator",
            delegat: issuerSettings.delegat || "—",
          },
        };
      }),

    getByInvoiceId: protectedProcedure
      .input(z.object({ invoiceId: z.number(), isReInvoice: z.boolean().optional() }))
      .query(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { devize, devizeLines } = await import("../drizzle/schema");

        const [deviz] = await db
          .select()
          .from(devize)
          .where(
            and(
              eq(devize.invoiceId, input.invoiceId),
              eq(devize.tenantId, tenantOf(ctx)),
              input.isReInvoice
                ? like(devize.number, "DEV-RF-%")
                : notLike(devize.number, "DEV-RF-%")
            )
          );
        if (!deviz) return null;

        const lines = await db
          .select()
          .from(devizeLines)
          .where(eq(devizeLines.devizId, deviz.id))
          .orderBy(devizeLines.lineOrder);

        return { deviz, lines };
      }),

    create: protectedProcedure
      .input(
        z.object({
          number: z.string(),
          date: z.string(),
          invoiceId: z.number().optional(),
          notes: z.string().optional(),
          lines: z.array(
            z.object({
              type: z.enum(["MATERIAL", "MANOPERA", "UTILAJ", "NORMA"]),
              code: z.string().optional(),
              description: z.string(),
              quantity: z.number(),
              unitPrice: z.number(),
            })
          ),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { devize, devizeLines, emittedInvoices, reInvoices } = await import("../drizzle/schema");
        const tenantId = tenantOf(ctx);

        if (input.invoiceId) {
          const [ownEmitted] = await db
            .select({ id: emittedInvoices.id })
            .from(emittedInvoices)
            .where(and(eq(emittedInvoices.id, input.invoiceId), eq(emittedInvoices.tenantId, tenantId)))
            .limit(1);
          if (!ownEmitted) {
            const [ownRe] = await db
              .select({ id: reInvoices.id })
              .from(reInvoices)
              .where(and(eq(reInvoices.id, input.invoiceId), eq(reInvoices.tenantId, tenantId)))
              .limit(1);
            if (!ownRe) {
              throw new TRPCError({
                code: "FORBIDDEN",
                message: "Factura asociată nu aparține firmei curente.",
              });
            }
          }
        }

        let totalMaterials = 0;
        let totalLabor = 0;
        let total = 0;

        for (const line of input.lines) {
          const lTotal = line.quantity * line.unitPrice;
          total += lTotal;
          if (line.type === "MATERIAL") totalMaterials += lTotal;
          if (
            line.type === "MANOPERA" ||
            line.type === "NORMA" ||
            line.type === "UTILAJ"
          )
            totalLabor += lTotal;
        }

        const [insertResult] = await db.insert(devize).values({
          tenantId: (tenantOf(ctx)),
          number: input.number,
          date: new Date(input.date),
          invoiceId: input.invoiceId,
          totalMaterials: totalMaterials.toFixed(2),
          totalLabor: totalLabor.toFixed(2),
          total: total.toFixed(2),
          notes: input.notes,
          status: "final",
        });

        const devizId = insertResult.insertId;

        if (input.lines.length > 0) {
          await db.insert(devizeLines).values(
            input.lines.map((l, idx) => ({
              devizId,
              type: l.type,
              code: l.code || null,
              description: l.description,
              quantity: l.quantity.toFixed(2),
              unitPrice: l.unitPrice.toFixed(2),
              total: (l.quantity * l.unitPrice).toFixed(2),
              lineOrder: idx,
            }))
          );
        }
        return { id: devizId };
      }),

    update: protectedProcedure
      .input(
        z.object({
          id: z.number(),
          number: z.string().optional(),
          date: z.string().optional(),
          notes: z.string().optional(),
          lines: z.array(
            z.object({
              type: z.enum(["MATERIAL", "MANOPERA", "UTILAJ", "NORMA"]),
              code: z.string().nullable().optional(),
              description: z.string(),
              quantity: z.number(),
              unitPrice: z.number(),
            })
          ),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { devize, devizeLines } = await import("../drizzle/schema");

        let totalMaterials = 0;
        let totalLabor = 0;
        let total = 0;
        for (const line of input.lines) {
          const lTotal = line.quantity * line.unitPrice;
          total += lTotal;
          if (line.type === "MATERIAL") totalMaterials += lTotal;
          if (
            line.type === "MANOPERA" ||
            line.type === "NORMA" ||
            line.type === "UTILAJ"
          )
            totalLabor += lTotal;
        }

        const updateData: any = {
          totalMaterials: totalMaterials.toFixed(2),
          totalLabor: totalLabor.toFixed(2),
          total: total.toFixed(2),
          notes: input.notes,
        };

        if (input.number && input.number.trim()) {
          updateData.number = input.number.trim();
        }

        if (input.date) {
          const dStr = input.date.includes("T") ? input.date : `${input.date}T12:00:00`;
          updateData.date = new Date(dStr);
        }

        const tenantId = tenantOf(ctx);
        const [ownDeviz] = await db
          .select({ id: devize.id })
          .from(devize)
          .where(and(eq(devize.id, input.id), eq(devize.tenantId, tenantId)))
          .limit(1);
        if (!ownDeviz) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Devizul nu a fost găsit.",
          });
        }

        await db
          .update(devize)
          .set(updateData)
          .where(
            and(eq(devize.id, input.id), eq(devize.tenantId, tenantId))
          );

        await db.delete(devizeLines).where(eq(devizeLines.devizId, input.id));
        if (input.lines.length > 0) {
          await db.insert(devizeLines).values(
            input.lines.map((l, idx) => ({
              devizId: input.id,
              type: l.type,
              code: l.code || null,
              description: l.description,
              quantity: l.quantity.toFixed(2),
              unitPrice: l.unitPrice.toFixed(2),
              total: (l.quantity * l.unitPrice).toFixed(2),
              lineOrder: idx,
            }))
          );
        }
        return { success: true };
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { devize, devizeLines } = await import("../drizzle/schema");
        const tenantId = tenantOf(ctx);
        const [ownDeviz] = await db
          .select({ id: devize.id })
          .from(devize)
          .where(and(eq(devize.id, input.id), eq(devize.tenantId, tenantId)))
          .limit(1);
        if (!ownDeviz) {
          return { success: false };
        }
        await db.delete(devizeLines).where(eq(devizeLines.devizId, input.id));
        await db
          .delete(devize)
          .where(
            and(eq(devize.id, input.id), eq(devize.tenantId, tenantId))
          );
        return { success: true };
      }),
  }),

  // =========================================================================
  // INVENTORY (GESTIUNE STOCURI)
  // =========================================================================
  inventory: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      
      const db = await getDb();
      if (!db) throw new Error("No DB");
      const { nir, nirLines } = await import("../drizzle/schema");
      const { eq, sql } = await import("drizzle-orm");

      // We want to fetch all nirLines joined with nir, where available quantity > 0
      // Available quantity is cantitateReceptionata - consumedQty
      const rows = await db
        .select({
          lineId: nirLines.id,
          nirId: nir.id,
          description: nirLines.description,
          supplierName: nir.supplierName,
          receiptDate: nir.receiptDate,
          nirNumber: nir.nirNumber,
          gestiune: nir.gestiune,
          unit: nirLines.unit,
          unitPrice: nirLines.unitPrice,
          vatRate: nirLines.vatRate,
          initialQty: nirLines.cantitateReceptionata,
          consumedQty: nirLines.consumedQty,
        })
        .from(nirLines)
        .innerJoin(nir, eq(nir.id, nirLines.nirId))
        .where(
          sql`${nir.tenantId} = ${(tenantOf(ctx))} AND ${nirLines.cantitateReceptionata} > ${nirLines.consumedQty}`
        )
        .orderBy(sql`${nir.receiptDate} DESC`);
        
      return rows.map(r => ({
        ...r,
        availableQty: Number(r.initialQty) - Number(r.consumedQty)
      }));
    }),
  }),

  // =========================================================================
  // BONURI CONSUM
  // =========================================================================
  bonuriConsum: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      
      const db = await getDb();
      if (!db) throw new Error("No DB");
      const { bonuriConsum } = await import("../drizzle/schema");
      return await db
        .select()
        .from(bonuriConsum)
        .where(eq(bonuriConsum.tenantId, (tenantOf(ctx))))
        .orderBy(desc(bonuriConsum.id));
    }),

    getById: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { bonuriConsum, bonuriConsumLines } =
          await import("../drizzle/schema");

        const [bon] = await db
          .select()
          .from(bonuriConsum)
          .where(
            and(
              eq(bonuriConsum.id, input.id),
              eq(bonuriConsum.tenantId, (tenantOf(ctx)))
            )
          );
        if (!bon) throw new Error("Not found");

        const lines = await db
          .select()
          .from(bonuriConsumLines)
          .where(eq(bonuriConsumLines.bonId, bon.id))
          .orderBy(bonuriConsumLines.lineOrder);

        return { bon, lines };
      }),

    create: protectedProcedure
      .input(
        z.object({
          number: z.string(),
          date: z.string(),
          devizId: z.number().optional(),
          gestiune: z.string().optional(),
          lines: z.array(
            z.object({
              materialCode: z.string().optional(),
              description: z.string(),
              quantity: z.number(),
              unitPrice: z.number(),
            })
          ),
        })
      )
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { bonuriConsum, bonuriConsumLines, devize } =
          await import("../drizzle/schema");
        const tenantId = tenantOf(ctx);

        if (input.devizId) {
          const [ownDeviz] = await db
            .select({ id: devize.id })
            .from(devize)
            .where(and(eq(devize.id, input.devizId), eq(devize.tenantId, tenantId)))
            .limit(1);
          if (!ownDeviz) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Devizul asociat nu aparține firmei curente.",
            });
          }
        }

        const [insertResult] = await db.insert(bonuriConsum).values({
          tenantId,
          number: input.number,
          date: new Date(input.date),
          devizId: input.devizId,
          gestiune: input.gestiune,
          status: "final",
        });

        const bonId = insertResult.insertId;

        if (input.lines.length > 0) {
          await db.insert(bonuriConsumLines).values(
            input.lines.map((l, idx) => ({
              bonId,
              materialCode: l.materialCode || null,
              description: l.description,
              quantity: l.quantity.toFixed(2),
              unitPrice: l.unitPrice.toFixed(2),
              total: (l.quantity * l.unitPrice).toFixed(2),
              lineOrder: idx,
            }))
          );
        }
        return { id: bonId };
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new Error("No DB");
        const { bonuriConsum, bonuriConsumLines } =
          await import("../drizzle/schema");
        const tenantId = tenantOf(ctx);
        const [ownBon] = await db
          .select({ id: bonuriConsum.id })
          .from(bonuriConsum)
          .where(and(eq(bonuriConsum.id, input.id), eq(bonuriConsum.tenantId, tenantId)))
          .limit(1);
        if (!ownBon) {
          return { success: false };
        }
        await db
          .delete(bonuriConsumLines)
          .where(eq(bonuriConsumLines.bonId, input.id));
        await db
          .delete(bonuriConsum)
          .where(
            and(
              eq(bonuriConsum.id, input.id),
              eq(bonuriConsum.tenantId, tenantId)
            )
          );
        return { success: true };
      }),
  }),

  accountantPortal: accountantPortalRouter,
  bankStatements: bankStatementsRouter,
  openBanking: openBankingRouter,
  commercialDocs: commercialDocsRouter,
  billingAutomation: billingAutomationRouter,
  fiscalAndTransport: fiscalAndTransportRouter,
  subscriptionTariffs: subscriptionTariffsRouter,
  missingBankDocs: missingBankDocsRouter,
  vatCashFlowRadar: vatCashFlowRadarRouter,
  clientPortal: clientPortalRouter,
  whatsappBilling: whatsappBillingRouter,
  partnerRisk: partnerRiskRouter,
  smartAlerts: smartAlertsRouter,
  tariffAddendums: tariffAddendumsRouter,
  monthEndAndSpvWatchdog: monthEndAndSpvWatchdogRouter,
  receivablesAndPnl: receivablesAndPnlRouter,
  imapAndBatchPay: imapAndBatchPayRouter,
  passkeysAndTeam: passkeysAndTeamRouter,

});

export type AppRouter = typeof appRouter;
