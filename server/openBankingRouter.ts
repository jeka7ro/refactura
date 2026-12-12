import type { Express, Request, Response } from "express";
import crypto from "crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { eq, sql } from "drizzle-orm";
import { protectedProcedure as baseProtectedProcedure, router } from "./_core/trpc";
import { assertBankingAndPnlAccess } from "./webauthnPasskeysAndTeamService";

const protectedProcedure = baseProtectedProcedure.use(async ({ ctx, next }) => {
  await assertBankingAndPnlAccess(ctx);
  return next({ ctx });
});
import { tenantOf } from "./tenant";
import { getDb, getUserRole } from "./db";
import { tenants } from "../drizzle/schema";
import {
  completeEnableBankingCallback,
  createEnableBankingJwt,
  disconnectOpenBankingConnection,
  enrichOpenBankingNotificationsWithMatches,
  ensureOpenBankingTables,
  generateEnableBankingKeyAndCert,
  listEnableBankingAspsps,
  resolveTenantEnableBankingCredentials,
  startEnableBankingAuthorization,
  syncOpenBankingConnection,
} from "./openBankingService";

async function assertOpenBankingWriteAccess(ctx: any, tenantId: number) {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Neautentificat." });
  }
  if (ctx.user.role === "superadmin") return;
  const memberRole = await getUserRole(ctx.user.id, tenantId);
  if (memberRole === "viewer") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Contul are rol doar de vizualizare (viewer) și nu poate modifica conexiunile bancare.",
    });
  }
}

function extractClientPublicIp(req: any): string | null {
  const candidates = [
    req?.headers?.["cf-connecting-ip"],
    req?.headers?.["true-client-ip"],
    req?.headers?.["x-real-ip"],
    req?.headers?.["x-forwarded-for"],
    req?.ip,
  ];
  const joined = candidates
    .filter((v) => typeof v === "string" && v.trim().length > 0)
    .join(",");
  return joined || null;
}

function extractRequestOrigin(req: any, explicitOrigin?: string | null): string {
  const envCb = String(process.env.OPEN_BANKING_CALLBACK_URL || "").trim();
  if (envCb && /^https:\/\/[A-Za-z0-9._:-]+/i.test(envCb)) {
    try {
      return new URL(envCb).origin;
    } catch {}
  }

  // Enable Banking Production requires https:// redirect URLs; canonical production domain is https://facturaspv.ro
  const fallbackHttpsOrigin = "https://facturaspv.ro";

  if (explicitOrigin && /^https?:\/\/[A-Za-z0-9._:-]+$/i.test(explicitOrigin.trim())) {
    const cleanExp = explicitOrigin.trim().replace(/\/+$/, "");
    if (/^http:\/\/(localhost|127\.0\.0\.1)/i.test(cleanExp)) {
      return fallbackHttpsOrigin;
    }
    return cleanExp;
  }
  const protoHeader = String(req?.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim();
  const hostHeader = String(
    req?.headers?.["x-forwarded-host"] || req?.headers?.host || "localhost:3000"
  )
    .split(",")[0]
    .trim();
  const isLocalHost =
    hostHeader.startsWith("localhost") || hostHeader.startsWith("127.0.0.1");
  if (isLocalHost) {
    return fallbackHttpsOrigin;
  }
  const proto = protoHeader || "https";
  return `${proto}://${hostHeader}`;
}

export const openBankingRouter = router({
  getStatus: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) {
      return {
        isConfigured: false,
        configSource: "none" as const,
        applicationId: "",
        hasPrivateKey: false,
        publicCertPem: null as string | null,
        autoSyncEnabled: true,
        callbackUrl: "/api/open-banking/callback",
        connections: [],
      };
    }

    const tenantId = tenantOf(ctx);
    await ensureOpenBankingTables(db);

    const [cfgRows]: any = await db.execute(
      sql`SELECT applicationId, privateKeyPem, publicCertPem, autoSyncEnabled FROM openBankingConfigs WHERE tenantId = ${tenantId} LIMIT 1`
    );
    const cfg = cfgRows?.[0];
    const creds = await resolveTenantEnableBankingCredentials(db, tenantId);

    const [connRows]: any = await db.execute(
      sql`
      SELECT id, provider, aspspName, aspspCountry, psuType, status, validUntil, lastSyncedAt,
             UNIX_TIMESTAMP(lastSyncedAt) AS lastSyncedEpoch, lastError, createdAt
      FROM openBankingConnections
      WHERE tenantId = ${tenantId}
        AND status IN ('active', 'expired', 'error')
      ORDER BY FIELD(status, 'active', 'expired', 'error'), id DESC
    `
    );

    const [accRows]: any = await db.execute(
      sql`
      SELECT id, connectionId, accountUid, iban, currency, accountName, aspspName, latestBalance, balanceType,
             balanceUpdatedAt, UNIX_TIMESTAMP(balanceUpdatedAt) AS balanceUpdatedEpoch,
             lastSyncedAt, UNIX_TIMESTAMP(lastSyncedAt) AS lastSyncedEpoch, syncedTxCount
      FROM openBankingAccounts
      WHERE tenantId = ${tenantId}
      ORDER BY FIELD(currency, 'RON', 'EUR', 'USD'), iban ASC, id ASC
    `
    );

    const toIsoOrNull = (epochVal: any, rawVal: any): string | null => {
      const sec = Number(epochVal);
      if (Number.isFinite(sec) && sec > 0) {
        return new Date(sec * 1000).toISOString();
      }
      return rawVal ? String(rawVal) : null;
    };

    const accountsByConn = new Map<number, any[]>();
    for (const a of accRows || []) {
      const cid = Number(a.connectionId);
      const list = accountsByConn.get(cid) || [];
      list.push({
        id: Number(a.id),
        accountUid: String(a.accountUid || ""),
        iban: a.iban || null,
        currency: String(a.currency || "RON"),
        accountName: a.accountName || null,
        aspspName: String(a.aspspName || ""),
        latestBalance:
          a.latestBalance !== null && a.latestBalance !== undefined
            ? Number(a.latestBalance)
            : null,
        balanceType: a.balanceType || null,
        balanceUpdatedAt: toIsoOrNull(a.balanceUpdatedEpoch, a.balanceUpdatedAt),
        lastSyncedAt: toIsoOrNull(a.lastSyncedEpoch, a.lastSyncedAt),
        syncedTxCount: Number(a.syncedTxCount || 0),
      });
      accountsByConn.set(cid, list);
    }

    const origin = extractRequestOrigin(ctx.req);

    return {
      isConfigured: Boolean(creds),
      configSource: creds?.source || ("none" as const),
      applicationId:
        creds?.source === "tenant"
          ? creds.applicationId
          : cfg?.applicationId
            ? String(cfg.applicationId)
            : "",
      hasPrivateKey: Boolean(
        (cfg?.privateKeyPem && String(cfg.privateKeyPem).trim()) ||
          creds?.source === "env"
      ),
      publicCertPem: cfg?.publicCertPem ? String(cfg.publicCertPem) : null,
      autoSyncEnabled: cfg ? Number(cfg.autoSyncEnabled) === 1 : true,
      callbackUrl: `${origin}/api/open-banking/callback`,
      connections: (connRows || []).map((c: any) => ({
        id: Number(c.id),
        provider: String(c.provider || "enable_banking"),
        aspspName: String(c.aspspName || ""),
        aspspCountry: String(c.aspspCountry || "RO"),
        psuType: String(c.psuType || "business") as "business" | "personal",
        status: String(c.status || "active") as "active" | "expired" | "error",
        validUntil: c.validUntil || null,
        lastSyncedAt: toIsoOrNull(c.lastSyncedEpoch, c.lastSyncedAt),
        lastError: c.lastError || null,
        createdAt: c.createdAt || null,
        accounts: accountsByConn.get(Number(c.id)) || [],
      })),
    };
  }),

  generateCertificate: protectedProcedure.mutation(async ({ ctx }) => {
    const db = await getDb();
    if (!db) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Baza de date indisponibilă.",
      });
    }
    const tenantId = tenantOf(ctx);
    await assertOpenBankingWriteAccess(ctx, tenantId);
    await ensureOpenBankingTables(db);

    const [tRow] = await db
      .select({ name: tenants.name })
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .limit(1);

    const cn = tRow?.name
      ? `${String(tRow.name).replace(/[^A-Za-z0-9 ._-]/g, "").trim().slice(0, 42)} PSD2`
      : `Smart Invoice T${tenantId} PSD2`;

    const generated = generateEnableBankingKeyAndCert(cn);

    await db.execute(sql`
      INSERT INTO openBankingConfigs (
        tenantId, provider, privateKeyPem, publicCertPem, autoSyncEnabled
      ) VALUES (
        ${tenantId}, 'enable_banking', ${generated.privateKeyPem}, ${generated.publicCertPem}, 1
      )
      ON DUPLICATE KEY UPDATE
        privateKeyPem = VALUES(privateKeyPem),
        publicCertPem = VALUES(publicCertPem)
    `);

    return {
      publicCertPem: generated.publicCertPem,
      fingerprintSha256: generated.fingerprintSha256,
      fileName: `enable-banking-t${tenantId}.pem`,
    };
  }),

  saveConfig: protectedProcedure
    .input(
      z.object({
        applicationId: z.string().min(4, "Introdu Application ID din Enable Banking.").max(128),
        privateKeyPem: z.string().max(16000).optional().nullable(),
        autoSyncEnabled: z.boolean().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date indisponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertOpenBankingWriteAccess(ctx, tenantId);
      await ensureOpenBankingTables(db);

      const cleanAppId = input.applicationId.trim();
      const [existingRows]: any = await db.execute(
        sql`SELECT privateKeyPem, publicCertPem, autoSyncEnabled FROM openBankingConfigs WHERE tenantId = ${tenantId} LIMIT 1`
      );
      const existing = existingRows?.[0];

      const candidatePem =
        input.privateKeyPem && input.privateKeyPem.trim()
          ? input.privateKeyPem.replace(/\\n/g, "\n").trim()
          : existing?.privateKeyPem
            ? String(existing.privateKeyPem).trim()
            : "";

      if (!candidatePem) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Apasă mai întâi «Generează Certificat (.pem)» sau lipește cheia privată RSA.",
        });
      }

      // Validate that privateKeyPem is a valid RSA key capable of RS256 JWT signing
      try {
        crypto.createPrivateKey(candidatePem);
        await createEnableBankingJwt({
          applicationId: cleanAppId,
          privateKeyPem: candidatePem,
        });
      } catch (e: any) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: e?.message || "Cheia privată RSA este invalidă.",
        });
      }

      const autoSync =
        input.autoSyncEnabled !== undefined
          ? input.autoSyncEnabled
            ? 1
            : 0
          : existing
            ? Number(existing.autoSyncEnabled)
            : 1;

      await db.execute(sql`
        INSERT INTO openBankingConfigs (
          tenantId, provider, applicationId, privateKeyPem, publicCertPem, autoSyncEnabled
        ) VALUES (
          ${tenantId}, 'enable_banking', ${cleanAppId}, ${candidatePem}, ${existing?.publicCertPem || null}, ${autoSync}
        )
        ON DUPLICATE KEY UPDATE
          applicationId = VALUES(applicationId),
          privateKeyPem = VALUES(privateKeyPem),
          autoSyncEnabled = VALUES(autoSyncEnabled)
      `);

      return { success: true };
    }),

  listBanks: protectedProcedure
    .input(
      z
        .object({
          country: z.string().min(2).max(2).default("RO"),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return { configured: false, banks: [], error: null as string | null };
      const tenantId = tenantOf(ctx);
      const creds = await resolveTenantEnableBankingCredentials(db, tenantId);
      if (!creds) {
        return { configured: false, banks: [], error: null as string | null };
      }

      try {
        const banks = await listEnableBankingAspsps(creds, input?.country || "RO");
        return { configured: true, banks, error: null as string | null };
      } catch (err: any) {
        return {
          configured: true,
          banks: [],
          error: err?.message || "Nu s-a putut prelua lista de bănci din Enable Banking.",
        };
      }
    }),

  startAuth: protectedProcedure
    .input(
      z.object({
        aspspName: z.string().min(1).max(160),
        aspspCountry: z.string().min(2).max(2).default("RO"),
        psuType: z.enum(["business", "personal"]).default("business"),
        origin: z.string().max(200).optional().nullable(),
        returnPath: z.string().max(150).optional(),
        consentDays: z.number().int().min(1).max(180).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date indisponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertOpenBankingWriteAccess(ctx, tenantId);

      const redirectOrigin = extractRequestOrigin(ctx.req, input.origin);
      const psuIp = extractClientPublicIp(ctx.req);
      const psuUserAgent =
        String(ctx.req?.headers?.["user-agent"] || "").trim() || null;

      try {
        const res = await startEnableBankingAuthorization({
          db,
          tenantId,
          aspspName: input.aspspName,
          aspspCountry: input.aspspCountry,
          psuType: input.psuType,
          redirectOrigin,
          returnPath: input.returnPath || "/extrase-cont",
          consentDays: input.consentDays || 90,
          psuIp,
          psuUserAgent,
        });
        return res;
      } catch (err: any) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: err?.message || "Nu s-a putut iniția autorizarea bancară PSD2.",
        });
      }
    }),

  syncNow: protectedProcedure
    .input(
      z
        .object({
          connectionId: z.number().int().positive().optional(),
          daysBack: z.number().int().min(7).max(365).optional(),
        })
        .optional()
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date indisponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertOpenBankingWriteAccess(ctx, tenantId);

      const psuIp = extractClientPublicIp(ctx.req);
      const psuUserAgent =
        String(ctx.req?.headers?.["user-agent"] || "").trim() || null;

      try {
        return await syncOpenBankingConnection(
          db,
          tenantId,
          input?.connectionId,
          {
            daysBack: input?.daysBack || 90,
            psuIp,
            psuUserAgent,
          }
        );
      } catch (err: any) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: err?.message || "Eroare la sincronizarea conturilor PSD2.",
        });
      }
    }),

  disconnect: protectedProcedure
    .input(
      z.object({
        connectionId: z.number().int().positive(),
        removeSyncedTransactions: z.boolean().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date indisponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertOpenBankingWriteAccess(ctx, tenantId);
      await disconnectOpenBankingConnection(db, tenantId, input.connectionId, {
        removeSyncedTransactions: Boolean(input.removeSyncedTransactions),
      });
      return { success: true };
    }),

  listNotifications: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) {
      return { items: [], unreadCount: 0 };
    }
    const tenantId = tenantOf(ctx);
    await ensureOpenBankingTables(db);

    const [unreadRows]: any = await db.execute(
      sql`SELECT COUNT(*) AS cnt FROM openBankingNotifications WHERE tenantId = ${tenantId} AND isRead = 0`
    );
    const unreadCount = Number(unreadRows?.[0]?.cnt || 0);

    const [rows]: any = await db.execute(sql`
      SELECT
        id,
        accountId,
        statementId,
        transactionId,
        transactionIds,
        bankName,
        iban,
        currency,
        previousBalance,
        newBalance,
        deltaAmount,
        newTxCount,
        summary,
        isRead,
        createdAt,
        UNIX_TIMESTAMP(createdAt) AS createdEpoch
      FROM openBankingNotifications
      WHERE tenantId = ${tenantId}
      ORDER BY id DESC
      LIMIT 25
    `);

    const rawItems = (rows || []).map((r: any) => {
      const sec = Number(r.createdEpoch);
      const createdAtIso =
        Number.isFinite(sec) && sec > 0
          ? new Date(sec * 1000).toISOString()
          : r.createdAt
            ? String(r.createdAt)
            : null;
      const parsedIds = String(r.transactionIds || "")
        .split(",")
        .map((x) => parseInt(x.trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0);
      const singleTxId = r.transactionId ? Number(r.transactionId) : null;
      if (singleTxId && !parsedIds.includes(singleTxId)) {
        parsedIds.unshift(singleTxId);
      }
      return {
        id: Number(r.id),
        accountId: r.accountId ? Number(r.accountId) : null,
        statementId: r.statementId ? Number(r.statementId) : null,
        transactionId: parsedIds[0] || singleTxId,
        transactionIds: parsedIds,
        bankName: String(r.bankName || "Bancă"),
        iban: r.iban ? String(r.iban) : null,
        currency: String(r.currency || "RON"),
        previousBalance: Number(r.previousBalance || 0),
        newBalance: Number(r.newBalance || 0),
        deltaAmount: Number(r.deltaAmount || 0),
        newTxCount: Number(r.newTxCount || 0),
        summary: r.summary ? String(r.summary) : null,
        isRead: Number(r.isRead) === 1,
        createdAt: createdAtIso,
      };
    });

    const items = await enrichOpenBankingNotificationsWithMatches(
      db,
      tenantId,
      rawItems
    );

    return { items, unreadCount };
  }),

  markNotificationsRead: protectedProcedure
    .input(
      z
        .object({
          id: z.number().int().positive().optional(),
        })
        .optional()
    )
    .mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) return { success: false };
      const tenantId = tenantOf(ctx);
      await ensureOpenBankingTables(db);
      if (input?.id) {
        await db.execute(
          sql`UPDATE openBankingNotifications SET isRead = 1 WHERE tenantId = ${tenantId} AND id = ${input.id}`
        );
      } else {
        await db.execute(
          sql`UPDATE openBankingNotifications SET isRead = 1 WHERE tenantId = ${tenantId} AND isRead = 0`
        );
      }
      return { success: true };
    }),
});

export function registerOpenBankingRoutes(app: Express): void {
  app.get("/api/open-banking/callback", async (req: Request, res: Response) => {
    const code = req.query.code ? String(req.query.code) : null;
    const state = req.query.state ? String(req.query.state) : null;
    const error = req.query.error ? String(req.query.error) : null;
    const errorDescription = req.query.error_description
      ? String(req.query.error_description)
      : null;

    const psuIp = extractClientPublicIp(req);
    const psuUserAgent = String(req.headers["user-agent"] || "").trim() || null;

    const outcome = await completeEnableBankingCallback({
      code,
      state,
      error,
      errorDescription,
      psuIp,
      psuUserAgent,
    });

    const base = outcome.returnPath.startsWith("/")
      ? outcome.returnPath
      : "/extrase-cont";
    const sep = base.includes("?") ? "&" : "?";

    if (outcome.success) {
      const qs = new URLSearchParams({
        ob_connected: "1",
        accounts: String(outcome.accountsCount ?? 0),
        synced: String(outcome.syncedTransactions ?? 0),
        reconciled: String(outcome.autoReconciledInvoices ?? 0),
      });
      res.redirect(`${base}${sep}${qs.toString()}`);
      return;
    }

    const qs = new URLSearchParams({
      ob_error: outcome.errorMessage || "Autorizarea bancară a fost anulată.",
    });
    res.redirect(`${base}${sep}${qs.toString()}`);
  });
}
