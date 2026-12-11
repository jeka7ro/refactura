import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { accounts, tenants, userTenants } from "../drizzle/schema";
import { protectedProcedure, publicProcedure, router } from "./_core/trpc";
import { getAccountByEmail, getAccountById, verifyPassword } from "./auth";
import { getDb } from "./db";
import { createSessionToken } from "./session";
import { resolveVerifiedAccountTenant, tenantOf } from "./tenant";
import {
  addOrInviteTenantTeamMember,
  consumeWebAuthnChallenge,
  createWebAuthnChallenge,
  deleteAccountPasskey,
  getAccountBiometricLockState,
  getPasskeyByCredentialId,
  listAccountPasskeys,
  listTenantTeamMembers,
  resolveUserTeamPermissions,
  resolveWebAuthnRpFromRequest,
  saveAccountPasskey,
  setTenantTeamMemberActive,
  toBase64Url,
  touchPasskeyUsage,
  updateTenantTeamMemberRole,
  upsertAccountBiometricLockPrefs,
  verifyPasskeyAuthenticationResponse,
  verifyPasskeyRegistrationResponse,
} from "./webauthnPasskeysAndTeamService";

type RateLimitEntry = { count: number; resetAt: number };
const passkeyLoginRateLimit = new Map<string, RateLimitEntry>();
const PASSKEY_RATE_WINDOW_MS = 15 * 60 * 1000;
const PASSKEY_MAX_FAILED_ATTEMPTS = 20;

function pruneExpiredEntries(store: Map<string, RateLimitEntry>, now: number) {
  for (const [k, entry] of Array.from(store.entries())) {
    if (now >= entry.resetAt) {
      store.delete(k);
    }
  }
}

function getClientIp(req: any): string {
  return req?.ip || req?.socket?.remoteAddress || "unknown";
}

async function resolvePasskeyLoginTenantId(
  db: any,
  account: {
    id: number;
    email: string;
    role: "superadmin" | "admin" | "user";
    tenantId: number | null;
  }
): Promise<number | null> {
  if (account.role === "superadmin") {
    let activeTenantId = account.tenantId;
    if (
      account.email !== "jeka7ro@gmail.com" &&
      account.email !== "contact@getapp.ro"
    ) {
      return activeTenantId;
    }
    if (activeTenantId && activeTenantId !== 1 && db) {
      try {
        const [t] = await db
          .select({
            id: tenants.id,
            cui: tenants.cui,
            settings: tenants.settings,
          })
          .from(tenants)
          .where(eq(tenants.id, activeTenantId))
          .limit(1);
        if (t) {
          let s: any = {};
          try {
            const parsed = JSON.parse(t.settings || "{}");
            s =
              parsed && typeof parsed === "object" && !Array.isArray(parsed)
                ? parsed
                : {};
          } catch {}
          const cleanCode = String(t.cui || "")
            .replace(/^RO/i, "")
            .trim();
          const isPf = s?.entityType === "pf" || /^\d{13}$/.test(cleanCode);
          if (isPf) {
            const [owned] = await db
              .select({ id: userTenants.id })
              .from(userTenants)
              .where(
                and(
                  eq(userTenants.userId, account.id),
                  eq(userTenants.tenantId, t.id),
                  eq(userTenants.isActive, 1)
                )
              )
              .limit(1);
            if (owned || Number(s?.pairedPjTenantId) === 1) {
              return activeTenantId;
            }
          }
        }
      } catch {}
    }

    activeTenantId = 1;
    if (db) {
      try {
        await db
          .update(accounts)
          .set({ tenantId: 1 })
          .where(eq(accounts.id, account.id));
      } catch {}
    }
    return activeTenantId;
  }

  const resolved = await resolveVerifiedAccountTenant(db, account);
  const nextTenantId = resolved.tenantId ?? null;
  if (db && nextTenantId && account.tenantId !== nextTenantId) {
    try {
      await db
        .update(accounts)
        .set({ tenantId: nextTenantId })
        .where(eq(accounts.id, account.id));
    } catch {}
  }
  return nextTenantId;
}

async function assertTeamAdminPermission(ctx: any): Promise<{
  db: any;
  tenantId: number;
  actorUserId: number;
}> {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Neautentificat." });
  }
  const tenantId = tenantOf(ctx);
  const db = await getDb();
  if (!db) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Baza de date nu este disponibilă.",
    });
  }
  const perms = await resolveUserTeamPermissions(db, ctx.user);
  if (!perms.canManageTeamAndSecurity) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Doar un Administrator complet pe această firmă poate gestiona membrii echipei și rolurile.",
    });
  }
  const actorUserId = Number(ctx.user.accountId || ctx.user.id);
  return { db, tenantId, actorUserId };
}

const teamRoleSchema = z.enum(["admin", "facturare", "gestiune", "contabil"]);

export const passkeysAndTeamRouter = router({
  /**
   * Step 1 of Face ID / Touch ID sign-in (public).
   * Never leaks whether an email exists — returns empty allowCredentials if none found
   * so discoverable resident passkeys (iCloud Keychain) work seamlessly.
   */
  beginPasskeyLogin: publicProcedure
    .input(
      z
        .object({
          email: z.string().trim().email().optional().or(z.literal("")),
        })
        .optional()
    )
    .mutation(async ({ input, ctx }) => {
      const now = Date.now();
      pruneExpiredEntries(passkeyLoginRateLimit, now);
      const ipKey = getClientIp(ctx.req);
      const rateEntry = passkeyLoginRateLimit.get(ipKey);
      if (
        rateEntry &&
        now < rateEntry.resetAt &&
        rateEntry.count >= PASSKEY_MAX_FAILED_ATTEMPTS
      ) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message:
            "Prea multe încercări eșuate. Te rugăm să încerci din nou peste 15 minute.",
        });
      }

      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }

      const { rpId, origin } = resolveWebAuthnRpFromRequest(ctx.req);
      let allowCredentials: Array<{
        id: string;
        type: "public-key";
        transports?: string[];
      }> = [];

      const cleanEmail = input?.email?.trim().toLowerCase() || "";
      if (cleanEmail) {
        try {
          const acc = await getAccountByEmail(cleanEmail);
          if (acc && acc.isActive) {
            const creds = await listAccountPasskeys(db, acc.id);
            allowCredentials = creds.map((c) => ({
              id: c.credentialId,
              type: "public-key" as const,
              ...(c.transports.length > 0 ? { transports: c.transports } : {}),
            }));
          }
        } catch {}
      }

      const { challenge } = await createWebAuthnChallenge(db, {
        accountId: null,
        purpose: "authenticate",
        rpId,
        origin,
      });

      return {
        challenge,
        rpId,
        allowCredentials,
        userVerification: "preferred" as const,
        timeout: 60000,
      };
    }),

  /**
   * Step 2 of Face ID / Touch ID sign-in (public).
   * Verifies ECDSA/RSA cryptographic assertion, updates signCount, resolves verified tenantId,
   * and issues a 7-day JWT session token.
   */
  finishPasskeyLogin: publicProcedure
    .input(
      z.object({
        challenge: z.string().min(10),
        credentialId: z.string().min(4),
        rawId: z.string().optional(),
        clientDataJSON: z.string().min(10),
        authenticatorData: z.string().min(10),
        signature: z.string().min(10),
        userHandle: z.string().nullable().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const now = Date.now();
      pruneExpiredEntries(passkeyLoginRateLimit, now);
      const ipKey = getClientIp(ctx.req);
      const rateEntry = passkeyLoginRateLimit.get(ipKey);
      if (
        rateEntry &&
        now < rateEntry.resetAt &&
        rateEntry.count >= PASSKEY_MAX_FAILED_ATTEMPTS
      ) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message:
            "Prea multe încercări eșuate. Te rugăm să încerci din nou peste 15 minute.",
        });
      }

      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }

      try {
        const consumed = await consumeWebAuthnChallenge(db, {
          challenge: input.challenge,
          purpose: "authenticate",
        });

        const storedCred =
          (await getPasskeyByCredentialId(db, input.credentialId)) ||
          (input.rawId
            ? await getPasskeyByCredentialId(db, input.rawId)
            : null);

        if (!storedCred) {
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message:
              "Acest Passkey nu este asociat niciunui cont pe platformă. Conectează-te cu email și parolă, apoi activează Face ID / Touch ID din Setări → Securitate.",
          });
        }

        const verified = verifyPasskeyAuthenticationResponse({
          clientDataJSON: input.clientDataJSON,
          authenticatorData: input.authenticatorData,
          signature: input.signature,
          expectedChallenge: consumed.challenge,
          expectedOrigin: consumed.origin,
          expectedRpId: consumed.rpId,
          publicKeyPem: storedCred.publicKeyPem,
          coseAlg: storedCred.coseAlg,
          storedSignCount: storedCred.signCount,
        });

        const account = await getAccountById(storedCred.accountId);
        if (!account || !account.isActive) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Contul asociat acestui Passkey este inactiv.",
          });
        }

        await touchPasskeyUsage(db, storedCred.id, verified.newSignCount);
        await db
          .update(accounts)
          .set({ lastLoginAt: new Date() })
          .where(eq(accounts.id, account.id));

        passkeyLoginRateLimit.delete(ipKey);

        const activeTenantId = await resolvePasskeyLoginTenantId(db, account);
        const token = await createSessionToken({
          accountId: account.id,
          email: account.email,
          role: account.role,
          tenantId: activeTenantId || undefined,
        });

        return {
          success: true,
          token,
          account: {
            id: account.id,
            email: account.email,
            role: account.role,
            tenantId: activeTenantId,
          },
        };
      } catch (err: any) {
        const prev = passkeyLoginRateLimit.get(ipKey);
        const count = prev && now < prev.resetAt ? prev.count + 1 : 1;
        const resetAt =
          prev && now < prev.resetAt
            ? prev.resetAt
            : now + PASSKEY_RATE_WINDOW_MS;
        passkeyLoginRateLimit.set(ipKey, { count, resetAt });

        if (err instanceof TRPCError) throw err;
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message:
            err?.message ||
            "Verificarea biometrică Face ID / Touch ID a eșuat.",
        });
      }
    }),

  /**
   * Step 1 of registering Face ID / Touch ID on the logged-in user's account.
   */
  beginPasskeyRegistration: protectedProcedure
    .input(
      z
        .object({
          deviceName: z.string().max(160).optional(),
        })
        .optional()
    )
    .mutation(async ({ ctx }) => {
      const accountId = Number(ctx.user?.accountId || ctx.user?.id || 0);
      if (!accountId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Neautentificat.",
        });
      }

      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }

      const { rpId, origin, rpName } = resolveWebAuthnRpFromRequest(ctx.req);
      const existingPasskeys = await listAccountPasskeys(db, accountId);

      const { challenge } = await createWebAuthnChallenge(db, {
        accountId,
        purpose: "register",
        rpId,
        origin,
      });

      const userEmail = ctx.user?.email || `utilizator-${accountId}`;
      const userIdBase64Url = toBase64Url(
        Buffer.from(String(accountId), "utf8")
      );

      return {
        challenge,
        rp: {
          name: rpName,
          id: rpId,
        },
        user: {
          id: userIdBase64Url,
          name: userEmail,
          displayName: userEmail,
        },
        pubKeyCredParams: [
          { type: "public-key" as const, alg: -7 },
          { type: "public-key" as const, alg: -257 },
        ],
        excludeCredentials: existingPasskeys.map((c) => ({
          id: c.credentialId,
          type: "public-key" as const,
          ...(c.transports.length > 0 ? { transports: c.transports } : {}),
        })),
        authenticatorSelection: {
          residentKey: "preferred" as const,
          requireResidentKey: false,
          userVerification: "preferred" as const,
        },
        attestation: "none" as const,
        timeout: 60000,
      };
    }),

  /**
   * Step 2 of registering Face ID / Touch ID on the logged-in user's account.
   */
  finishPasskeyRegistration: protectedProcedure
    .input(
      z.object({
        challenge: z.string().min(10),
        credentialId: z.string().optional(),
        clientDataJSON: z.string().min(10),
        attestationObject: z.string().min(10),
        transports: z.array(z.string()).optional(),
        deviceName: z.string().max(160).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const accountId = Number(ctx.user?.accountId || ctx.user?.id || 0);
      if (!accountId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Neautentificat.",
        });
      }

      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }

      const consumed = await consumeWebAuthnChallenge(db, {
        challenge: input.challenge,
        purpose: "register",
        expectedAccountId: accountId,
      });

      let verified;
      try {
        verified = verifyPasskeyRegistrationResponse({
          clientDataJSON: input.clientDataJSON,
          attestationObject: input.attestationObject,
          expectedChallenge: consumed.challenge,
          expectedOrigin: consumed.origin,
          expectedRpId: consumed.rpId,
        });
      } catch (err: any) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            err?.message ||
            "Înregistrarea cheii biometrice Passkey nu a putut fi validată.",
        });
      }

      const saved = await saveAccountPasskey(db, {
        accountId,
        credentialId: verified.credentialId,
        publicKeyPem: verified.publicKeyPem,
        coseAlg: verified.coseAlg,
        signCount: verified.signCount,
        deviceName: input.deviceName,
        transports: input.transports,
      });

      return {
        success: true,
        id: saved.id,
        credentialId: saved.credentialId,
      };
    }),

  /**
   * Lists all registered Passkeys for the currently logged-in account.
   */
  listMyPasskeys: protectedProcedure.query(async ({ ctx }) => {
    const accountId = Number(ctx.user?.accountId || ctx.user?.id || 0);
    if (!accountId) return [];
    const db = await getDb();
    if (!db) return [];
    return listAccountPasskeys(db, accountId);
  }),

  /**
   * Revokes/deletes a Passkey belonging strictly to the currently logged-in account.
   */
  deleteMyPasskey: protectedProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const accountId = Number(ctx.user?.accountId || ctx.user?.id || 0);
      if (!accountId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Neautentificat.",
        });
      }
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      return deleteAccountPasskey(db, accountId, input.id);
    }),

  /**
   * Returns the logged-in account's Biometric App Lock settings (`Face ID` / `Touch ID` gate on app open).
   */
  getBiometricLockSettings: protectedProcedure.query(async ({ ctx }) => {
    const accountId = Number(ctx.user?.accountId || ctx.user?.id || 0);
    const db = await getDb();
    return getAccountBiometricLockState(db, accountId);
  }),

  /**
   * Updates the logged-in account's Biometric App Lock settings.
   */
  updateBiometricLockSettings: protectedProcedure
    .input(
      z.object({
        appLockEnabled: z.boolean().optional(),
        appLockScope: z.enum(["mobile_pwa", "all"]).optional(),
        reLockAfterSeconds: z.number().int().min(0).max(3600).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const accountId = Number(ctx.user?.accountId || ctx.user?.id || 0);
      if (!accountId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Neautentificat.",
        });
      }
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      return upsertAccountBiometricLockPrefs(db, accountId, input);
    }),

  /**
   * Step 1 of unlocking an active authenticated session via Face ID / Touch ID (App Lock).
   * Strictly scoped to the logged-in user's own registered credentials (`allowCredentials`).
   */
  beginBiometricUnlock: protectedProcedure.mutation(async ({ ctx }) => {
    const accountId = Number(ctx.user?.accountId || ctx.user?.id || 0);
    if (!accountId) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "Neautentificat.",
      });
    }

    const db = await getDb();
    if (!db) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Baza de date nu este disponibilă.",
      });
    }

    const { rpId, origin } = resolveWebAuthnRpFromRequest(ctx.req);
    const creds = await listAccountPasskeys(db, accountId);
    if (creds.length === 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Nu există niciun Passkey activ pe contul tău. Poți debloca sesiunea cu parola.",
      });
    }

    const allowCredentials = creds.map((c) => ({
      id: c.credentialId,
      type: "public-key" as const,
      ...(c.transports.length > 0 ? { transports: c.transports } : {}),
    }));

    const { challenge } = await createWebAuthnChallenge(db, {
      accountId,
      purpose: "authenticate",
      rpId,
      origin,
    });

    return {
      challenge,
      rpId,
      allowCredentials,
      userVerification: "preferred" as const,
      timeout: 60000,
    };
  }),

  /**
   * Step 2 of unlocking an active authenticated session via Face ID / Touch ID (App Lock).
   * Cryptographically verifies that the assertion comes from a Passkey registered on `ctx.user.accountId`.
   */
  finishBiometricUnlock: protectedProcedure
    .input(
      z.object({
        challenge: z.string().min(10),
        credentialId: z.string().min(4),
        rawId: z.string().optional(),
        clientDataJSON: z.string().min(10),
        authenticatorData: z.string().min(10),
        signature: z.string().min(10),
        userHandle: z.string().nullable().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const accountId = Number(ctx.user?.accountId || ctx.user?.id || 0);
      if (!accountId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Neautentificat.",
        });
      }

      const now = Date.now();
      pruneExpiredEntries(passkeyLoginRateLimit, now);
      const rateKey = `unlock:${getClientIp(ctx.req)}:${accountId}`;
      const rateEntry = passkeyLoginRateLimit.get(rateKey);
      if (
        rateEntry &&
        now < rateEntry.resetAt &&
        rateEntry.count >= PASSKEY_MAX_FAILED_ATTEMPTS
      ) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message:
            "Prea multe încercări eșuate. Te rugăm să încerci din nou peste 15 minute.",
        });
      }

      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }

      try {
        const consumed = await consumeWebAuthnChallenge(db, {
          challenge: input.challenge,
          purpose: "authenticate",
          expectedAccountId: accountId,
        });

        const storedCred =
          (await getPasskeyByCredentialId(db, input.credentialId)) ||
          (input.rawId
            ? await getPasskeyByCredentialId(db, input.rawId)
            : null);

        if (!storedCred || Number(storedCred.accountId) !== accountId) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "Acest Passkey nu aparține contului curent. Folosește Face ID-ul înregistrat pe acest cont sau parola.",
          });
        }

        const verified = verifyPasskeyAuthenticationResponse({
          clientDataJSON: input.clientDataJSON,
          authenticatorData: input.authenticatorData,
          signature: input.signature,
          expectedChallenge: consumed.challenge,
          expectedOrigin: consumed.origin,
          expectedRpId: consumed.rpId,
          publicKeyPem: storedCred.publicKeyPem,
          coseAlg: storedCred.coseAlg,
          storedSignCount: storedCred.signCount,
        });

        await touchPasskeyUsage(db, storedCred.id, verified.newSignCount);
        passkeyLoginRateLimit.delete(rateKey);

        return {
          success: true as const,
          deviceName: storedCred.deviceName,
          unlockedAt: new Date().toISOString(),
        };
      } catch (err: any) {
        const prev = passkeyLoginRateLimit.get(rateKey);
        const count = prev && now < prev.resetAt ? prev.count + 1 : 1;
        const resetAt =
          prev && now < prev.resetAt
            ? prev.resetAt
            : now + PASSKEY_RATE_WINDOW_MS;
        passkeyLoginRateLimit.set(rateKey, { count, resetAt });

        if (err instanceof TRPCError) throw err;
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message:
            err?.message ||
            "Verificarea biometrică Face ID / Touch ID a eșuat.",
        });
      }
    }),

  /**
   * Fallback unlock on the Biometric App Lock Screen using the logged-in account's password
   * (zero-lockout guarantee if a device does not yet have the passkey synced in Keychain).
   */
  unlockWithPassword: protectedProcedure
    .input(
      z.object({
        password: z.string().min(1, "Introdu parola contului."),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const accountId = Number(ctx.user?.accountId || ctx.user?.id || 0);
      if (!accountId) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Neautentificat.",
        });
      }

      const now = Date.now();
      pruneExpiredEntries(passkeyLoginRateLimit, now);
      const rateKey = `pwdunlock:${getClientIp(ctx.req)}:${accountId}`;
      const rateEntry = passkeyLoginRateLimit.get(rateKey);
      if (
        rateEntry &&
        now < rateEntry.resetAt &&
        rateEntry.count >= 12
      ) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message:
            "Prea multe încercări eșuate. Te rugăm să încerci din nou peste 15 minute.",
        });
      }

      const account = await getAccountById(accountId);
      if (!account || !account.isActive) {
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Contul nu este disponibil.",
        });
      }

      const ok = await verifyPassword(input.password, account.passwordHash);
      if (!ok) {
        const prev = passkeyLoginRateLimit.get(rateKey);
        const count = prev && now < prev.resetAt ? prev.count + 1 : 1;
        const resetAt =
          prev && now < prev.resetAt
            ? prev.resetAt
            : now + PASSKEY_RATE_WINDOW_MS;
        passkeyLoginRateLimit.set(rateKey, { count, resetAt });

        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Parola introdusă este incorectă.",
        });
      }

      passkeyLoginRateLimit.delete(rateKey);
      return {
        success: true as const,
        unlockedAt: new Date().toISOString(),
      };
    }),

  /**
   * Returns the current user's granular team permissions for the active company (`tenantId`).
   */
  myPermissions: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    return resolveUserTeamPermissions(db, ctx.user);
  }),

  /**
   * Lists all team members on the active company (`tenantId`). Requires `canManageTeamAndSecurity`.
   */
  listTeamMembers: protectedProcedure.query(async ({ ctx }) => {
    const { db, tenantId } = await assertTeamAdminPermission(ctx);
    return listTenantTeamMembers(db, tenantId);
  }),

  /**
   * Adds or links a colleague on the active company (`tenantId`) with a granular role.
   */
  addTeamMember: protectedProcedure
    .input(
      z.object({
        email: z.string().trim().email("Adresa de email este invalidă."),
        displayName: z.string().max(160).optional(),
        initialPassword: z.string().max(128).optional(),
        teamRole: teamRoleSchema,
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { db, tenantId } = await assertTeamAdminPermission(ctx);
      return addOrInviteTenantTeamMember(db, tenantId, input);
    }),

  /**
   * Updates a colleague's granular role (and optional display name) on the active company (`tenantId`).
   */
  updateTeamMemberRole: protectedProcedure
    .input(
      z.object({
        membershipId: z.number().int().positive(),
        teamRole: teamRoleSchema,
        displayName: z.string().max(160).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { db, tenantId, actorUserId } = await assertTeamAdminPermission(ctx);
      return updateTenantTeamMemberRole(db, tenantId, actorUserId, input);
    }),

  /**
   * Activates or deactivates a colleague's access on the active company (`tenantId`).
   */
  toggleTeamMemberActive: protectedProcedure
    .input(
      z.object({
        membershipId: z.number().int().positive(),
        isActive: z.boolean(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { db, tenantId, actorUserId } = await assertTeamAdminPermission(ctx);
      return setTenantTeamMemberActive(db, tenantId, actorUserId, input);
    }),
});

export type PasskeysAndTeamRouter = typeof passkeysAndTeamRouter;
