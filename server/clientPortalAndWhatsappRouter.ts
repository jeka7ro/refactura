import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { protectedProcedure, publicProcedure, router } from "./_core/trpc";
import {
  createPublicPortalStripeCheckout,
  extractRequestIp,
  getOrCreateClientPortalLink,
  getPublicClientPortalOverview,
  listClientPortalLinks,
  regenerateClientPortalLink,
  registerClientPortalPublicRoutes,
  toggleClientPortalLink,
} from "./clientSelfServicePortalService";
import { getDb, getUserRole } from "./db";
import { tenantOf } from "./tenant";
import {
  dispatchWhatsappMessage,
  getWhatsappConfig,
  listWhatsappDispatchLogs,
  normalizeRomanianOrIntlPhone,
  prepareWhatsappBillingPayload,
  saveWhatsappConfig,
} from "./whatsappBillingService";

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

async function assertTenantWriteAccess(
  ctx: { user: { id: number; role: string } },
  tenantId: number
): Promise<void> {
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

// ─── Module 3: Portal Client Self-Service Sub-Router ──────────────────────────

export const clientPortalRouter = router({
  getOrCreateLink: protectedProcedure
    .input(
      z.object({
        clientId: z.number().int().positive().nullable().optional(),
        clientName: z.string().trim().min(1, "Numele clientului este obligatoriu.").max(255),
        clientCUI: z.string().trim().max(64).nullable().optional(),
        clientEmail: z.string().trim().max(255).nullable().optional(),
        clientPhone: z.string().trim().max(64).nullable().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return getOrCreateClientPortalLink(db, tenantId, input);
    }),

  regenerateLink: protectedProcedure
    .input(
      z.object({
        linkId: z.number().int().positive(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return regenerateClientPortalLink(db, tenantId, input.linkId);
    }),

  toggleLink: protectedProcedure
    .input(
      z.object({
        linkId: z.number().int().positive(),
        isEnabled: z.boolean(),
        allowXmlDownload: z.boolean().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return toggleClientPortalLink(
        db,
        tenantId,
        input.linkId,
        input.isEnabled,
        input.allowXmlDownload
      );
    }),

  listLinks: protectedProcedure.query(async ({ ctx }) => {
    const tenantId = tenantOf(ctx);
    const db = await requireDb();
    return listClientPortalLinks(db, tenantId);
  }),

  // Public self-service endpoints (cryptographic CSPRNG token + IP rate-limited)
  getPublicOverview: publicProcedure
    .input(
      z.object({
        token: z.string().trim().min(10).max(128),
      })
    )
    .query(async ({ input, ctx }) => {
      const db = await requireDb();
      const ip = extractRequestIp(ctx.req);
      return getPublicClientPortalOverview(db, input.token, ip);
    }),

  createPublicStripeCheckout: publicProcedure
    .input(
      z.object({
        token: z.string().trim().min(10).max(128),
        invoiceId: z.number().int().positive(),
        origin: z.string().trim().max(300).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await requireDb();
      const ip = extractRequestIp(ctx.req);
      return createPublicPortalStripeCheckout(
        db,
        input.token,
        input.invoiceId,
        input.origin,
        ip
      );
    }),
});

// ─── Module 5: WhatsApp Billing & Due Reminders Sub-Router ────────────────────

const whatsappDocTypeSchema = z.enum(["invoice", "proforma", "portal"]);
const whatsappTemplateKindSchema = z.enum([
  "new_invoice",
  "due_reminder",
  "overdue_reminder",
  "portal_access",
]);

export const whatsappBillingRouter = router({
  preparePayload: protectedProcedure
    .input(
      z.object({
        docType: whatsappDocTypeSchema,
        docId: z.number().int().positive().optional(),
        templateKind: whatsappTemplateKindSchema.optional(),
        clientId: z.number().int().positive().nullable().optional(),
        clientName: z.string().trim().max(255).nullable().optional(),
        clientCUI: z.string().trim().max(64).nullable().optional(),
        clientPhone: z.string().trim().max(64).nullable().optional(),
        origin: z.string().trim().min(1).max(300),
      })
    )
    .query(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return prepareWhatsappBillingPayload(db, tenantId, input);
    }),

  dispatch: protectedProcedure
    .input(
      z.object({
        docType: whatsappDocTypeSchema,
        docId: z.number().int().positive().nullable().optional(),
        docNumber: z.string().trim().max(100).nullable().optional(),
        templateKind: whatsappTemplateKindSchema,
        clientId: z.number().int().positive().nullable().optional(),
        clientName: z.string().trim().min(1).max(255),
        clientCUI: z.string().trim().max(64).nullable().optional(),
        clientPhone: z.string().trim().min(4).max(64),
        messageBody: z.string().trim().min(1).max(5000),
        mode: z.enum(["wa_link", "ultramsg_api"]).default("wa_link"),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return dispatchWhatsappMessage(db, tenantId, input);
    }),

  getWhatsappConfig: protectedProcedure.query(async ({ ctx }) => {
    const tenantId = tenantOf(ctx);
    const db = await requireDb();
    return getWhatsappConfig(db, tenantId);
  }),

  saveWhatsappConfig: protectedProcedure
    .input(
      z.object({
        instanceId: z.string().trim().max(100).default(""),
        token: z.string().trim().max(300).optional(),
        clearToken: z.boolean().optional(),
        autoSendOnOverdue: z.boolean().optional().default(false),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      const db = await requireDb();
      return saveWhatsappConfig(db, tenantId, input);
    }),

  listLogs: protectedProcedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(200).optional().default(50),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const tenantId = tenantOf(ctx);
      const db = await requireDb();
      return listWhatsappDispatchLogs(db, tenantId, input?.limit ?? 50);
    }),

  normalizePhone: publicProcedure
    .input(z.object({ phone: z.string().max(64) }))
    .query(({ input }) => ({
      normalized: normalizeRomanianOrIntlPhone(input.phone),
    })),
});

export const clientPortalAndWhatsappRouter = router({
  clientPortal: clientPortalRouter,
  whatsappBilling: whatsappBillingRouter,
});

export { registerClientPortalPublicRoutes };
