import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure, router } from "./_core/trpc";
import {
  listTenantPartnerRiskChecks,
  listTenantSmartAlerts,
  markTenantSmartAlertsRead,
  scanTenantPartnersAnafRisk,
  syncTenantContractExpiryAlerts,
} from "./anafPartnerRiskService";
import { getDb, getUserRole } from "./db";
import {
  createTariffAddendumAndUpdateTariff,
  linkTariffToContract,
  listClientContractsForTariffs,
} from "./tariffContractAddendumService";
import { tenantOf } from "./tenant";

async function assertTenantWriteAccess(ctx: any, tenantId: number) {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Neautentificat." });
  }
  if (ctx.user.role === "superadmin") return;
  const role = await getUserRole(ctx.user.id, tenantId);
  if (role === "viewer") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Contul cu rol de vizualizare (viewer) nu poate efectua modificări.",
    });
  }
}

export const partnerRiskRouter = router({
  list: protectedProcedure
    .input(
      z
        .object({
          autoScanIfEmpty: z.boolean().optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        return {
          rows: [],
          stats: {
            totalChecked: 0,
            criticalCount: 0,
            warningCount: 0,
            deductibilityAlertsCount: 0,
            tvaLaIncasareCount: 0,
            vatPayersCount: 0,
            nonVatPayersCount: 0,
            riskSpvTotalRon: 0,
            riskSpvInvoicesCount: 0,
          },
          lastCheckedAt: null,
          anafReachable: true,
        };
      }
      const tenantId = tenantOf(ctx);
      const initial = await listTenantPartnerRiskChecks(db, tenantId);

      if (initial.rows.length === 0 && input?.autoScanIfEmpty !== false) {
        const scanned = await scanTenantPartnersAnafRisk(db, tenantId, {
          forceRefresh: false,
        });
        return {
          rows: scanned.rows,
          stats: scanned.stats,
          lastCheckedAt: scanned.lastCheckedAt,
          anafReachable: scanned.anafReachable,
        };
      }

      return {
        ...initial,
        anafReachable: true,
      };
    }),

  scan: protectedProcedure
    .input(
      z
        .object({
          forceRefresh: z.boolean().default(true),
          onlyCui: z.string().max(32).optional(),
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
      await assertTenantWriteAccess(ctx, tenantId);

      return scanTenantPartnersAnafRisk(db, tenantId, {
        forceRefresh: input?.forceRefresh ?? true,
        onlyCui: input?.onlyCui,
      });
    }),

  checkSingleCui: protectedProcedure
    .input(
      z.object({
        cui: z.string().min(2).max(32),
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

      return scanTenantPartnersAnafRisk(db, tenantId, {
        forceRefresh: true,
        onlyCui: input.cui,
      });
    }),
});

const listSmartAlertsInputSchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(30),
    unreadOnly: z.boolean().optional(),
  })
  .optional();

const markSmartAlertsReadInputSchema = z
  .object({
    id: z.number().int().positive().optional(),
    markAll: z.boolean().optional(),
  })
  .optional();

import { syncTenantOverdueSmartAlerts } from "./billingAutomationService";

const _lastOverdueSmartAlertSyncByTenant = new Map<number, number>();

async function maybeRefreshOverdueSmartAlerts(db: any, tenantId: number) {
  const now = Date.now();
  const last = _lastOverdueSmartAlertSyncByTenant.get(tenantId) || 0;
  if (now - last < 3 * 60 * 1000) return;
  _lastOverdueSmartAlertSyncByTenant.set(tenantId, now);
  try {
    await syncTenantOverdueSmartAlerts(db, tenantId);
  } catch {}
}

export const smartAlertsRouter = router({
  listSmartAlerts: protectedProcedure
    .input(listSmartAlertsInputSchema)
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        return {
          items: [],
          alerts: [],
          unreadCount: 0,
          criticalUnreadCount: 0,
        };
      }
      const tenantId = tenantOf(ctx);
      await maybeRefreshOverdueSmartAlerts(db, tenantId);
      return listTenantSmartAlerts(db, tenantId, input);
    }),

  list: protectedProcedure
    .input(listSmartAlertsInputSchema)
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        return {
          items: [],
          alerts: [],
          unreadCount: 0,
          criticalUnreadCount: 0,
        };
      }
      const tenantId = tenantOf(ctx);
      return listTenantSmartAlerts(db, tenantId, input);
    }),

  markSmartAlertsRead: protectedProcedure
    .input(markSmartAlertsReadInputSchema)
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      return markTenantSmartAlertsRead(db, tenantId, input);
    }),

  markRead: protectedProcedure
    .input(markSmartAlertsReadInputSchema)
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      return markTenantSmartAlertsRead(db, tenantId, input);
    }),

  syncContractExpiry: protectedProcedure.mutation(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return { syncedCount: 0 };
    const tenantId = tenantOf(ctx);
    return syncTenantContractExpiryAlerts(db, tenantId);
  }),
});

const createTariffAddendumSchema = z.object({
  tariffId: z.number().int().positive(),
  parentContractId: z.number().int().positive().nullable().optional(),
  baseContractNumber: z.string().max(100).optional(),
  baseContractDate: z.string().max(30).optional(),
  addendumNumber: z.string().max(100).optional(),
  addendumDate: z.string().min(1).max(30),
  effectiveDate: z.string().min(1).max(30),
  previousServiceName: z.string().max(500).optional(),
  newServiceName: z
    .string()
    .min(1, "Completează denumirea serviciului / abonamentului.")
    .max(500),
  previousQuantity: z.number().positive(),
  newQuantity: z
    .number()
    .positive("Cantitatea nouă trebuie să fie mai mare ca 0."),
  unit: z.string().min(1).max(32).default("buc"),
  previousUnitPrice: z.number().nonnegative(),
  newUnitPrice: z.number().nonnegative("Tariful unitar nu poate fi negativ."),
  tariffCurrency: z.enum(["EUR", "RON", "USD", "GBP"]).default("EUR"),
  billingCurrency: z.enum(["RON", "EUR", "USD", "GBP"]).default("RON"),
  vatRate: z.number().min(0).max(100).default(21),
  reason: z.string().max(500).optional(),
  language: z.enum(["ro", "en"]).default("ro"),
  applyToTariff: z.boolean().optional(),
});

const linkContractInputSchema = z.object({
  tariffId: z.number().int().positive(),
  contractId: z.number().int().positive().nullable(),
  updateContractRef: z.boolean().optional(),
});

export const tariffAddendumsRouter = router({
  listClientContracts: protectedProcedure
    .input(
      z
        .object({
          clientId: z.number().nullable().optional(),
          clientCUI: z.string().max(64).nullable().optional(),
          clientName: z.string().max(255).nullable().optional(),
          tariffId: z.number().nullable().optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        return {
          contracts: [],
          clientContracts: [],
          totalAddendums: 0,
          suggestedContract: null,
          suggestedContractByTariffId: {},
        };
      }
      const tenantId = tenantOf(ctx);
      return listClientContractsForTariffs(db, tenantId, input);
    }),

  linkTariffToContract: protectedProcedure
    .input(linkContractInputSchema)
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
      return linkTariffToContract(
        db,
        tenantId,
        input.tariffId,
        input.contractId,
        { updateContractRef: input.updateContractRef }
      );
    }),

  linkContract: protectedProcedure
    .input(linkContractInputSchema)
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
      return linkTariffToContract(
        db,
        tenantId,
        input.tariffId,
        input.contractId,
        { updateContractRef: input.updateContractRef }
      );
    }),

  createAddendum: protectedProcedure
    .input(createTariffAddendumSchema)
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
      return createTariffAddendumAndUpdateTariff(
        db,
        tenantId,
        ctx.user || null,
        input
      );
    }),

  generateAddendum: protectedProcedure
    .input(createTariffAddendumSchema)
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
      return createTariffAddendumAndUpdateTariff(
        db,
        tenantId,
        ctx.user || null,
        input
      );
    }),
});

export const partnerRiskSubRouters = {
  partnerRisk: partnerRiskRouter,
  smartAlerts: smartAlertsRouter,
  tariffAddendums: tariffAddendumsRouter,
};

export const partnerRiskAndAddendumRouter = router(partnerRiskSubRouters);
