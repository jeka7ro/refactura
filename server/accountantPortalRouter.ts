import { z } from "zod";
import * as crypto from "crypto";
import { publicProcedure, router } from "./_core/trpc";
import { TRPCError } from "@trpc/server";
import { getDb } from "./db";
import { eq, and, desc, or, isNotNull, ne, sql, getTableColumns } from "drizzle-orm";
import * as schema from "../drizzle/schema";

const { rawXml: _omitPortalArchiveXml, ...portalArchiveListCols } =
  getTableColumns(schema.invoiceArchive);
const { rawXml: _omitPortalEmittedXml, ...portalEmittedListCols } =
  getTableColumns(schema.emittedInvoices);
const { rawXml: _omitPortalReInvoiceXml, ...portalReInvoicesListCols } =
  getTableColumns(schema.reInvoices);
import { getEffectiveJwtSecret } from "./session";

function getPortalHmacSecret(): string {
  return getEffectiveJwtSecret();
}

function parseTenantSettingsSafe(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === "object") {
    return !Array.isArray(raw) ? (raw as Record<string, any>) : {};
  }
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

export function computeAccountantCredFingerprint(settingsObj: unknown): string {
  const s = parseTenantSettingsSafe(settingsObj);
  const portal =
    s.accountantPortal &&
    typeof s.accountantPortal === "object" &&
    !Array.isArray(s.accountantPortal)
      ? s.accountantPortal
      : {};
  const material = `${String(portal.token || "")}|${String(portal.pinHash || "")}|${
    s.accessPinEnabled ? String(s.accessPinHash || "") : ""
  }`;
  return crypto
    .createHmac("sha256", getPortalHmacSecret())
    .update(material)
    .digest("hex")
    .slice(0, 16);
}

function safeTimingEqualHex(aStr: string, bStr: unknown): boolean {
  if (typeof bStr !== "string" || !aStr || !bStr) return false;
  const a = Buffer.from(aStr, "utf8");
  const b = Buffer.from(bStr, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function formatEmittedDisplayNumber(
  series?: string | null,
  number?: string | null,
  fallbackId?: number
): string {
  const cleanNum = String(number || "").trim();
  const cleanSer = String(series || "").trim();
  if (cleanNum) {
    if (
      !cleanSer ||
      cleanSer.toUpperCase() === "EXT" ||
      cleanNum.toUpperCase().startsWith(cleanSer.toUpperCase())
    ) {
      return cleanNum;
    }
    return `${cleanSer}-${cleanNum}`;
  }
  return cleanSer ? `${cleanSer}-${fallbackId || ""}` : `FACT-${fallbackId || ""}`;
}

function normInvoiceDedupNum(s?: string | null): string {
  return String(s || "")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase()
    .replace(/^0+/, "");
}

function normPartnerDedupKey(cui?: string | null, name?: string | null): string {
  const cleanCui = String(cui || "")
    .replace(/^RO/i, "")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase();
  if (cleanCui && cleanCui !== "0000000000000") return `CUI:${cleanCui}`;
  const cleanName = String(name || "")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase();
  return cleanName ? `NAME:${cleanName}` : "";
}

const PIN_SALT = "_accountant_portal_salt_smart_invoice";
const ACCESS_PIN_SALT = "_pin_salt_smart_invoice";

function hasPortalPin(portal: any, settings: any): boolean {
  return Boolean(portal?.pinHash || (settings?.accessPinEnabled && settings?.accessPinHash));
}

const portalPinRateLimit = new Map<string, { count: number; resetAt: number }>();
const PORTAL_PIN_MAX_ATTEMPTS = 5;
const PORTAL_PIN_WINDOW_MS = 60_000;

function prunePortalPinRateLimit(now: number) {
  for (const [k, v] of Array.from(portalPinRateLimit.entries())) {
    if (now >= v.resetAt) {
      portalPinRateLimit.delete(k);
    }
  }
}

function recordFailedPinAttempt(key: string, now: number) {
  const existing = portalPinRateLimit.get(key);
  const count = existing && now < existing.resetAt ? existing.count + 1 : 1;
  const resetAt =
    existing && now < existing.resetAt
      ? existing.resetAt
      : now + PORTAL_PIN_WINDOW_MS;
  portalPinRateLimit.set(key, { count, resetAt });
}

/**
 * Emite un session token semnat HMAC valabil 7 zile, legat de amprenta credențialelor curente
 */
export function createAccountantSessionToken(
  tenantId: number,
  credFp: string = computeAccountantCredFingerprint({})
): string {
  const expiresAt = Date.now() + 7 * 24 * 3600 * 1000;
  const payload = `${tenantId}:${expiresAt}:${credFp}`;
  const signature = crypto
    .createHmac("sha256", getPortalHmacSecret())
    .update(payload)
    .digest("hex");
  return `${payload}.${signature}`;
}

/**
 * Validează un session token semnat HMAC, apartenența la tenantId și amprenta credențialelor
 */
export function verifyAccountantSessionToken(
  tenantId: number,
  tokenStr: string,
  expectedCredFp?: string
): boolean {
  try {
    if (!tokenStr) return false;
    const dotParts = tokenStr.split(".");
    if (dotParts.length !== 2) return false;
    const [payload, signature] = dotParts;
    if (!payload || !signature) return false;

    const expected = crypto
      .createHmac("sha256", getPortalHmacSecret())
      .update(payload)
      .digest("hex");
    if (!safeTimingEqualHex(expected, signature)) return false;

    const parts = payload.split(":");
    if (parts.length !== 3) return false;
    const [tIdStr, expStr, tokenCredFp] = parts;
    const tokenTenantId = parseInt(tIdStr, 10);
    const expiresAt = parseInt(expStr, 10);

    if (tokenTenantId !== tenantId) return false;
    if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return false;
    if (!tokenCredFp || !/^[0-9a-f]{16}$/.test(tokenCredFp)) return false;

    if (expectedCredFp !== undefined && !safeTimingEqualHex(expectedCredFp, tokenCredFp)) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Validează un session token contabil și extrage tenantId-ul + credFp garantate de HMAC
 */
export function verifyAndExtractAccountantSession(
  tokenStr: string
): { tenantId: number; credFp: string } | null {
  try {
    if (!tokenStr) return null;
    const dotParts = tokenStr.split(".");
    if (dotParts.length !== 2) return null;
    const [payload, signature] = dotParts;
    if (!payload || !signature) return null;

    const expected = crypto
      .createHmac("sha256", getPortalHmacSecret())
      .update(payload)
      .digest("hex");
    if (!safeTimingEqualHex(expected, signature)) {
      return null;
    }

    const parts = payload.split(":");
    if (parts.length !== 3) return null;
    const [tIdStr, expStr, tokenCredFp] = parts;
    const tokenTenantId = parseInt(tIdStr, 10);
    const expiresAt = parseInt(expStr, 10);

    if (isNaN(tokenTenantId) || tokenTenantId <= 0) return null;
    if (!Number.isFinite(expiresAt) || Date.now() > expiresAt) return null;
    if (!tokenCredFp || !/^[0-9a-f]{16}$/.test(tokenCredFp)) return null;

    return { tenantId: tokenTenantId, credFp: tokenCredFp };
  } catch {
    return null;
  }
}

/**
 * Găsește un tenant strict după token-ul criptografic (prioritar pe toate rândurile)
 * sau slug-ul explicit al portalului.
 */
async function findTenantByPortalToken(token: string) {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Baza de date indisponibilă" });

  const cleanToken = token.trim().toLowerCase();
  if (!cleanToken || cleanToken.length > 128 || !/^[a-z0-9._-]+$/.test(cleanToken)) {
    return null;
  }

  const escapedLike = cleanToken.replace(/[\\%]/g, "\\$&");
  const candidateTenants = await db
    .select({
      id: schema.tenants.id,
      name: schema.tenants.name,
      cui: schema.tenants.cui,
      address: schema.tenants.address,
      settings: schema.tenants.settings,
    })
    .from(schema.tenants)
    .where(sql`LOWER(${schema.tenants.settings}) LIKE ${`%${escapedLike}%`}`);

  const parsedRows = candidateTenants.map((t) => {
    const s = parseTenantSettingsSafe(t.settings);
    const portal =
      s.accountantPortal &&
      typeof s.accountantPortal === "object" &&
      !Array.isArray(s.accountantPortal)
        ? s.accountantPortal
        : {};
    const portalToken = String(portal.token || "").trim().toLowerCase();
    const portalSlug = String(portal.customSlug || "").trim().toLowerCase();
    return { tenant: t, settings: s, portal, portalToken, portalSlug };
  });

  // 1. Verificăm întâi potrivirea exactă pe portal.token pe toate rândurile
  for (const row of parsedRows) {
    if (row.portalToken && row.portalToken === cleanToken) {
      return { tenant: row.tenant, settings: row.settings, portal: row.portal };
    }
  }

  // 2. Doar dacă niciun portal.token nu s-a potrivit, verificăm customSlug
  for (const row of parsedRows) {
    if (Boolean(row.portal.enabled) === true && row.portalSlug && row.portalSlug === cleanToken) {
      return { tenant: row.tenant, settings: row.settings, portal: row.portal };
    }
  }

  return null;
}

export const accountantPortalRouter = router({
  /**
   * Returnează informațiile publice ale tenantului pentru afișarea ecranului de blocare / date firmă
   */
  getPublicInfo: publicProcedure
    .input(z.object({ token: z.string().trim().min(1) }))
    .query(async ({ input }) => {
      const match = await findTenantByPortalToken(input.token);
      if (!match) {
        return {
          found: false,
          isEnabled: false,
          message: "Portalul contabil nu a fost găsit sau link-ul este incorect.",
        };
      }

      const { tenant, settings, portal } = match;
      const isEnabled = Boolean(portal.enabled) === true;
      if (!isEnabled) {
        return {
          found: true,
          isEnabled: false,
          message: "Portalul contabil este dezactivat de administrator.",
        };
      }

      const hasPin = hasPortalPin(portal, settings);
      const credFp = computeAccountantCredFingerprint(settings);

      return {
        found: true,
        isEnabled: true,
        tenantId: tenant.id,
        companyName: tenant.name,
        cui: tenant.cui || "",
        address: tenant.address || "",
        logoUrl: settings.logoBase64 || "",
        logoBgColor: settings.logoBgColor || (settings.logoHasBackground ? "#0f172a" : ""),
        logoHasBackground: Boolean(settings.logoHasBackground),
        themeColor: settings.themeColor || "#16a34a",
        defaultViewMode: (portal.defaultViewMode === "modern" ? "modern" : "saga") as "modern" | "saga",
        requiresPin: hasPin,
        autoSessionToken: isEnabled && !hasPin ? createAccountantSessionToken(tenant.id, credFp) : undefined,
      };
    }),

  /**
   * Verifică codul PIN și emite un session token pentru contabil
   */
  verifyPin: publicProcedure
    .input(
      z.object({
        token: z.string().trim().min(1),
        pin: z.string().trim().min(1),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const now = Date.now();
      prunePortalPinRateLimit(now);

      const ip = ctx.req?.socket?.remoteAddress || "unknown";
      const ipRateKey = `ip:${ip}`;
      const existingIpRate = portalPinRateLimit.get(ipRateKey);
      if (
        existingIpRate &&
        now < existingIpRate.resetAt &&
        existingIpRate.count >= PORTAL_PIN_MAX_ATTEMPTS
      ) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Prea multe încercări eșuate. Te rugăm să aștepți un minut.",
        });
      }

      const match = await findTenantByPortalToken(input.token);
      if (!match) {
        recordFailedPinAttempt(ipRateKey, now);
        throw new TRPCError({ code: "NOT_FOUND", message: "Portalul nu a fost găsit." });
      }

      const { tenant, settings, portal } = match;
      const tenantRateKey = `tenant:${tenant.id}`;
      const existingTenantRate = portalPinRateLimit.get(tenantRateKey);
      if (
        existingTenantRate &&
        now < existingTenantRate.resetAt &&
        existingTenantRate.count >= PORTAL_PIN_MAX_ATTEMPTS
      ) {
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Prea multe încercări eșuate. Te rugăm să aștepți un minut.",
        });
      }

      if (Boolean(portal.enabled) !== true) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Portalul contabil este dezactivat de administrator." });
      }

      const candidatePin = input.pin.trim();

      // Verificăm PIN-ul: merg ambele PIN-uri (cel separat al contabilei și cel general al firmei)
      let pinOk = false;

      // 1. PIN-ul dedicat al contabilei (setat în Setări -> Portal Contabilitate)
      if (portal.pinHash) {
        const computed = crypto.createHash("sha256").update(candidatePin + PIN_SALT).digest("hex");
        if (safeTimingEqualHex(computed, portal.pinHash)) pinOk = true;
      }

      // 2. PIN-ul general al firmei (dacă e activat pe firmă, merge și acesta)
      if (!pinOk && settings.accessPinEnabled && settings.accessPinHash) {
        const computedGeneral = crypto.createHash("sha256").update(candidatePin + ACCESS_PIN_SALT).digest("hex");
        if (safeTimingEqualHex(computedGeneral, settings.accessPinHash)) pinOk = true;
      }

      // 3. Dacă nu este setat niciun PIN pe portal și nici pe firmă, accesul este permis
      if (!hasPortalPin(portal, settings)) {
        pinOk = true;
      }

      if (!pinOk) {
        recordFailedPinAttempt(tenantRateKey, now);
        recordFailedPinAttempt(ipRateKey, now);
        throw new TRPCError({
          code: "UNAUTHORIZED",
          message: "Codul PIN introdus este incorect.",
        });
      }

      portalPinRateLimit.delete(tenantRateKey);
      portalPinRateLimit.delete(ipRateKey);
      const credFp = computeAccountantCredFingerprint(settings);
      const sessionToken = createAccountantSessionToken(tenant.id, credFp);
      return {
        success: true,
        sessionToken,
        tenantId: tenant.id,
        companyName: tenant.name,
      };
    }),

  /**
   * Verifică dacă un session token salvat local este încă valid
   */
  validateSession: publicProcedure
    .input(
      z.object({
        token: z.string().trim(),
        sessionToken: z.string().trim(),
      })
    )
    .query(async ({ input }) => {
      const match = await findTenantByPortalToken(input.token);
      if (!match) return { valid: false };

      const { tenant, settings, portal } = match;
      if (Boolean(portal.enabled) !== true) return { valid: false };

      const credFp = computeAccountantCredFingerprint(settings);
      const valid = verifyAccountantSessionToken(tenant.id, input.sessionToken, credFp);
      return {
        valid,
        tenantId: tenant.id,
        companyName: tenant.name,
      };
    }),

  /**
   * Returnează lista facturilor și NIR-urilor pentru portalul contabil
   */
  getData: publicProcedure
    .input(
      z.object({
        token: z.string().trim(),
        sessionToken: z.string().trim(),
        month: z.number().optional(), // 1 - 12 sau 0 pentru tot anul
        year: z.number().optional(),
        nirFilter: z.enum(["all", "cu_nir", "fara_nir"]).optional().default("all"),
      })
    )
    .query(async ({ input }) => {
      const match = await findTenantByPortalToken(input.token);
      if (!match) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Portalul nu a fost găsit." });
      }

      const { tenant, settings, portal } = match;
      if (Boolean(portal.enabled) !== true) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Portalul contabil este dezactivat." });
      }

      const hasPin = hasPortalPin(portal, settings);
      const credFp = computeAccountantCredFingerprint(settings);
      if (
        (hasPin || Boolean(input.sessionToken)) &&
        !verifyAccountantSessionToken(tenant.id, input.sessionToken, credFp)
      ) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Sesiune expirată sau neautorizată." });
      }

      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibil" });

      // 1. Preluăm facturile primite (direction = 'in')
      const invoices = await db
        .select(portalArchiveListCols)
        .from(schema.invoiceArchive)
        .where(
          and(
            eq(schema.invoiceArchive.tenantId, tenant.id),
            eq(schema.invoiceArchive.direction, "in")
          )
        )
        .orderBy(desc(schema.invoiceArchive.createdAt));

      // 2. Preluăm NIR-urile tenantului
      const nirs = await db
        .select()
        .from(schema.nir)
        .where(eq(schema.nir.tenantId, tenant.id))
        .orderBy(desc(schema.nir.createdAt));

      // Creăm map-uri de asociere NIR la factură
      const nirByArchiveId = new Map<number, any>();
      const nirByInvoiceNumber = new Map<string, any>();
      for (const n of nirs) {
        if (n.invoiceArchiveId) {
          nirByArchiveId.set(Number(n.invoiceArchiveId), n);
        }
        if (n.invoiceNumber) {
          const clean = n.invoiceNumber.trim().toLowerCase();
          if (clean && !nirByInvoiceNumber.has(clean)) {
            nirByInvoiceNumber.set(clean, n);
          }
        }
      }

      // Cursuri BNR live pentru conversia în RON a facturilor externe în valută (EUR, USD, GBP, CHF etc.)
      const { fetchBnrExchangeRates } = await import("./bnrService");
      const bnrData = await fetchBnrExchangeRates().catch(() => null);
      const fxRates: Record<string, number> = {
        RON: 1,
        LEI: 1,
        EUR: bnrData?.rates?.EUR || 4.977,
        USD: bnrData?.rates?.USD || 4.58,
        GBP: bnrData?.rates?.GBP || 5.85,
        CHF: bnrData?.rates?.CHF || 5.32,
        MDL: bnrData?.rates?.MDL || 0.26,
        PLN: bnrData?.rates?.PLN || 1.15,
        HUF: bnrData?.rates?.HUF || 0.0125,
      };
      const getFxToRon = (currency?: string | null): number => {
        const cur = String(currency || "RON").trim().toUpperCase();
        if (!cur || cur === "RON" || cur === "LEI") return 1;
        return fxRates[cur] || 1;
      };

      // 3. Îmbinăm datele
      const enrichedInvoices = invoices.map((inv) => {
        const cleanInvNum = (inv.invoiceNumber || "").trim().toLowerCase();
        const matchedNir =
          nirByArchiveId.get(Number(inv.id)) ||
          (cleanInvNum ? nirByInvoiceNumber.get(cleanInvNum) : null);

        const totalNum = parseFloat(String(inv.total || 0));
        const vatNum = parseFloat(String(inv.totalVAT || 0));
        const baseNum = Math.round((totalNum - vatNum) * 100) / 100;
        const cur = (inv.currency || "RON").toUpperCase();
        const fx = getFxToRon(cur);

        const spvIdx =
          (inv.spvIndex || "").trim() ||
          (inv.fileName ? inv.fileName.match(/SPV_(\d+)/i)?.[1] : null) ||
          (inv.notes ? inv.notes.match(/index\s*(?:incarcare|spv)?[:\s]+(\d+)/i)?.[1] : null) ||
          "";

        const isExternal = inv.source !== "spv_anaf" && !spvIdx;

        return {
          id: inv.id,
          invoiceNumber: inv.invoiceNumber || "Fără număr",
          supplierName: inv.supplierName || "Furnizor necunoscut",
          supplierCUI: inv.supplierCUI || "",
          issueDate: inv.issueDate || "",
          dueDate: inv.dueDate || "",
          total: totalNum,
          totalVAT: vatNum,
          totalBase: baseNum,
          fxRateToRon: fx,
          totalRon: Math.round(totalNum * fx * 100) / 100,
          totalVatRon: Math.round(vatNum * fx * 100) / 100,
          totalBaseRon: Math.round(baseNum * fx * 100) / 100,
          currency: cur,
          source: inv.source,
          isExternal,
          fileType: inv.fileType || "pdf",
          pdfUrl: `/api/pdf/archive/${inv.id}`,
          hasNir: Boolean(matchedNir),
          nirId: matchedNir ? matchedNir.id : null,
          nirNumber: matchedNir ? matchedNir.nirNumber : null,
          nirDate: matchedNir ? matchedNir.receiptDate : null,
          gestiune: matchedNir ? matchedNir.gestiune : null,
          spvIndex: spvIdx,
          notes: inv.notes || "",
        };
      });

      // 3. Preluăm facturile emise (emittedInvoices + reInvoices + invoiceArchive direction='out')
      const emittedRows = await db
        .select(portalEmittedListCols)
        .from(schema.emittedInvoices)
        .where(eq(schema.emittedInvoices.tenantId, tenant.id))
        .orderBy(desc(schema.emittedInvoices.createdAt));

      const reInvoiceRows = await db
        .select(portalReInvoicesListCols)
        .from(schema.reInvoices)
        .where(eq(schema.reInvoices.tenantId, tenant.id))
        .orderBy(desc(schema.reInvoices.createdAt));

      const outArchiveRows = await db
        .select(portalArchiveListCols)
        .from(schema.invoiceArchive)
        .where(
          and(
            eq(schema.invoiceArchive.tenantId, tenant.id),
            eq(schema.invoiceArchive.direction, "out")
          )
        )
        .orderBy(desc(schema.invoiceArchive.createdAt));

      const seenSpvIndexes = new Set<string>();
      const seenEmittedDocPartnerKeys = new Set<string>();

      const combinedEmitted: any[] = [];

      for (const inv of emittedRows) {
        if (inv.status === "cancelled") continue;
        if (
          inv.status === "draft" &&
          !inv.spvIndex &&
          inv.spvStatus !== "validat" &&
          inv.spvStatus !== "in_procesare"
        ) {
          continue;
        }
        const num = formatEmittedDisplayNumber(inv.series, inv.number, inv.id);
        const spvIdx = String(inv.spvIndex || "").trim();
        const partnerKey = normPartnerDedupKey(inv.clientCUI, inv.clientName);
        const docPartnerKey = `${normInvoiceDedupNum(num)}|${partnerKey}`;
        if (spvIdx) seenSpvIndexes.add(spvIdx);
        if (docPartnerKey !== "|") seenEmittedDocPartnerKeys.add(docPartnerKey);
        const cur = (inv.currency || "RON").toUpperCase();
        const fx = getFxToRon(cur);
        const tBase = parseFloat(String(inv.subtotal || 0));
        const tVat = parseFloat(String(inv.totalVAT || 0));
        const tGross = parseFloat(String(inv.total || 0));
        combinedEmitted.push({
          id: inv.id,
          source: "emitted",
          isExternal: false,
          invoiceNumber: num,
          clientName: inv.clientName || "Client necunoscut",
          clientCUI: inv.clientCUI || "",
          issueDate: inv.issueDate || "",
          dueDate: inv.dueDate || "",
          totalBase: tBase,
          totalVAT: tVat,
          total: tGross,
          fxRateToRon: fx,
          totalBaseRon: Math.round(tBase * fx * 100) / 100,
          totalVatRon: Math.round(tVat * fx * 100) / 100,
          totalRon: Math.round(tGross * fx * 100) / 100,
          currency: cur,
          status: inv.status || "draft",
          pdfUrl: `/api/pdf/emitted/${inv.id}`,
          spvIndex: spvIdx,
          notes: inv.notes || "",
        });
      }

      for (const inv of reInvoiceRows) {
        if (inv.status === "cancelled") continue;
        if (
          inv.status === "draft" &&
          !inv.spvIndex &&
          inv.spvStatus !== "validat" &&
          inv.spvStatus !== "in_procesare"
        ) {
          continue;
        }
        const num = String(inv.number || "").trim() || `REF-${inv.id}`;
        const spvIdx = String(inv.spvIndex || "").trim();
        const partnerKey = normPartnerDedupKey(inv.clientCUI, inv.clientName);
        const docPartnerKey = `${normInvoiceDedupNum(num)}|${partnerKey}`;
        const isDup =
          (spvIdx && seenSpvIndexes.has(spvIdx)) ||
          (docPartnerKey !== "|" && seenEmittedDocPartnerKeys.has(docPartnerKey));
        if (!isDup) {
          if (spvIdx) seenSpvIndexes.add(spvIdx);
          if (docPartnerKey !== "|") seenEmittedDocPartnerKeys.add(docPartnerKey);
          const cur = (inv.currency || "RON").toUpperCase();
          const fx = getFxToRon(cur);
          const tBase = parseFloat(String(inv.subtotal || 0));
          const tVat = parseFloat(String(inv.totalVAT || 0));
          const tGross = parseFloat(String(inv.total || 0));
          combinedEmitted.push({
            id: inv.id,
            source: "reinvoice",
            isExternal: false,
            invoiceNumber: num,
            clientName: inv.clientName || "Client necunoscut",
            clientCUI: inv.clientCUI || "",
            issueDate: inv.issueDate || "",
            dueDate: inv.dueDate || "",
            totalBase: tBase,
            totalVAT: tVat,
            total: tGross,
            fxRateToRon: fx,
            totalBaseRon: Math.round(tBase * fx * 100) / 100,
            totalVatRon: Math.round(tVat * fx * 100) / 100,
            totalRon: Math.round(tGross * fx * 100) / 100,
            currency: cur,
            status: inv.status || "draft",
            pdfUrl: `/api/pdf/reinvoice/${inv.id}`,
            spvIndex: spvIdx,
            notes: inv.notes || "",
          });
        }
      }

      for (const inv of outArchiveRows) {
        const num = String(inv.invoiceNumber || "").trim() || `FACT-SPV-${inv.id}`;
        const spvIdx = String(inv.spvIndex || "").trim();
        const partnerKey = normPartnerDedupKey(inv.supplierCUI, inv.supplierName);
        const docPartnerKey = `${normInvoiceDedupNum(num)}|${partnerKey}`;
        const isDup =
          (spvIdx && seenSpvIndexes.has(spvIdx)) ||
          (docPartnerKey !== "|" && seenEmittedDocPartnerKeys.has(docPartnerKey));
        if (!isDup) {
          if (spvIdx) seenSpvIndexes.add(spvIdx);
          if (docPartnerKey !== "|") seenEmittedDocPartnerKeys.add(docPartnerKey);
          const totalNum = parseFloat(String(inv.total || 0));
          const vatNum = parseFloat(String(inv.totalVAT || 0));
          const baseNum = Math.round((totalNum - vatNum) * 100) / 100;
          const cur = (inv.currency || "RON").toUpperCase();
          const fx = getFxToRon(cur);
          const isExternal = inv.source !== "spv_anaf" && !spvIdx;
          combinedEmitted.push({
            id: inv.id,
            source: isExternal ? "archive_out" : "spv_out",
            isExternal,
            invoiceNumber: num,
            clientName: inv.supplierName || "Client necunoscut",
            clientCUI: inv.supplierCUI || "",
            issueDate: inv.issueDate || "",
            dueDate: inv.dueDate || "",
            totalBase: baseNum,
            totalVAT: vatNum,
            total: totalNum,
            fxRateToRon: fx,
            totalBaseRon: Math.round(baseNum * fx * 100) / 100,
            totalVatRon: Math.round(vatNum * fx * 100) / 100,
            totalRon: Math.round(totalNum * fx * 100) / 100,
            currency: cur,
            status: inv.status || "emisa",
            pdfUrl: `/api/pdf/archive/${inv.id}`,
            spvIndex: spvIdx,
            notes: inv.notes || "",
          });
        }
      }

      combinedEmitted.sort((a, b) => (b.issueDate || "").localeCompare(a.issueDate || ""));

      let emittedTotalBase = 0;
      let emittedTotalVat = 0;
      let emittedTotalGross = 0;
      for (const e of combinedEmitted) {
        emittedTotalBase += e.totalBaseRon ?? e.totalBase;
        emittedTotalVat += e.totalVatRon ?? e.totalVAT;
        emittedTotalGross += e.totalRon ?? e.total;
      }

      // 4. Calculăm sumarul statistic (Dashboard KPIs în RON echivalent BNR) pentru facturile primite
      let totalCount = enrichedInvoices.length;
      let totalBase = 0;
      let totalVat = 0;
      let totalGross = 0;
      let withNirCount = 0;
      let withoutNirCount = 0;

      for (const inv of enrichedInvoices) {
        totalBase += inv.totalBaseRon ?? inv.totalBase;
        totalVat += inv.totalVatRon ?? inv.totalVAT;
        totalGross += inv.totalRon ?? inv.total;
        if (inv.hasNir) withNirCount++;
        else withoutNirCount++;
      }

      // 5. Statistici și Alerte REALE direct din SPV ANAF (Fără mock)
      const [spvIntg] = await db
        .select()
        .from(schema.integrations)
        .where(
          and(
            eq(schema.integrations.tenantId, tenant.id),
            eq(schema.integrations.provider, "spv")
          )
        )
        .limit(1);

      const isSpvConnected = spvIntg?.status === "active";
      const spvTokenExpiresAt = spvIntg?.tokenExpiresAt || null;

      // Toate facturile din arhivă provenite din SPV ANAF
      const spvArchiveList = await db
        .select()
        .from(schema.invoiceArchive)
        .where(
          and(
            eq(schema.invoiceArchive.tenantId, tenant.id),
            or(
              eq(schema.invoiceArchive.source, "spv_anaf"),
              isNotNull(schema.invoiceArchive.spvIndex)
            )
          )
        )
        .orderBy(desc(schema.invoiceArchive.id));

      const spvTotalReceived = spvArchiveList.length;
      const spvUnreadReceived = spvArchiveList.filter(
        (i) => !i.isRead || i.status === "pending"
      ).length;

      // Facturi emise transmise în SPV
      const spvEmittedList = await db
        .select()
        .from(schema.emittedInvoices)
        .where(
          and(
            eq(schema.emittedInvoices.tenantId, tenant.id),
            or(
              isNotNull(schema.emittedInvoices.spvIndex),
              ne(schema.emittedInvoices.spvStatus, "nesincronizat")
            )
          )
        )
        .orderBy(desc(schema.emittedInvoices.id));

      const spvValidatedCount = spvEmittedList.filter(
        (i) => i.spvStatus === "validat"
      ).length;
      const spvErrorsList = spvEmittedList.filter(
        (i) => i.spvStatus === "eroare"
      );

      // Alerte reale (erori de validare ANAF, facturi fără NIR, termene depășite)
      const alerts: Array<{
        id: string;
        type: "spv_error" | "spv_pending" | "missing_nir" | "overdue";
        severity: "error" | "warning" | "info";
        title: string;
        description: string;
        docNumber: string;
        partnerName: string;
        spvIndex?: string | null;
        date?: string | null;
        amount?: number;
      }> = [];

      // Erori reale din SPV ANAF
      for (const errInv of spvErrorsList) {
        const dispNum = formatEmittedDisplayNumber(errInv.series, errInv.number, errInv.id);
        alerts.push({
          id: `spv-err-${errInv.id}`,
          type: "spv_error",
          severity: "error",
          title: `Eroare validare SPV ANAF (${dispNum})`,
          description:
            errInv.spvError ||
            `Factura a fost respinsă de ANAF (Index încărcare: ${errInv.spvIndex || "—"})`,
          docNumber: dispNum,
          partnerName: errInv.clientName || "Client",
          spvIndex: errInv.spvIndex,
          date: errInv.issueDate,
          amount: parseFloat(String(errInv.total || 0)),
        });
      }

      // Facturi primite fără recepție NIR efectuată (alertă contabilă)
      const missingNirInvoices = enrichedInvoices.filter((i) => !i.hasNir);
      for (const noNir of missingNirInvoices.slice(0, 5)) {
        alerts.push({
          id: `no-nir-${noNir.id}`,
          type: "missing_nir",
          severity: "warning",
          title: `Factură fără recepție NIR (${noNir.invoiceNumber})`,
          description: `Documentul de la ${noNir.supplierName} în valoare de ${noNir.total} ${noNir.currency || "RON"} nu are NIR întocmit.`,
          docNumber: noNir.invoiceNumber,
          partnerName: noNir.supplierName,
          spvIndex: noNir.spvIndex,
          date: noNir.issueDate,
          amount: noNir.total,
        });
      }

      // Mesajele reale din SPV (fără dublare între spvArchiveList direction='out' și spvEmittedList)
      const emittedMsgSpvSet = new Set(
        spvEmittedList.map((e) => String(e.spvIndex || "").trim()).filter(Boolean)
      );
      const spvMessages = [
        ...spvArchiveList
          .filter((a) => {
            if (a.direction === "out" && a.spvIndex && emittedMsgSpvSet.has(String(a.spvIndex).trim())) {
              return false;
            }
            return true;
          })
          .map((a) => {
            const cleanInvNum = (a.invoiceNumber || "").trim().toLowerCase();
            const matchedNir =
              nirByArchiveId.get(Number(a.id)) ||
              (cleanInvNum ? nirByInvoiceNumber.get(cleanInvNum) : null);
            const isOut = a.direction === "out";
            return {
              id: `spv-${isOut ? "out-arch" : "in"}-${a.id}`,
              originalId: a.id,
              direction: (isOut ? "out" : "in") as "in" | "out",
              typeLabel: isOut ? "Factură emisă (Client)" : "Factură primită (Furnizor)",
              invoiceNumber: a.invoiceNumber || "—",
              partnerName: a.supplierName || "—",
              partnerCui: a.supplierCUI || "",
              issueDate: a.issueDate || "",
              total: parseFloat(String(a.total || 0)),
              spvIndex: a.spvIndex || "",
              status: "validat" as const,
              isRead: Boolean(a.isRead),
              hasNir: !isOut && Boolean(matchedNir),
              nirId: !isOut && matchedNir ? matchedNir.id : null,
              nirNumber: !isOut && matchedNir ? matchedNir.nirNumber : null,
              pdfUrl:
                a.source === "spv_anaf" || a.fileUrl === "spv_import"
                  ? `/api/pdf/archive/${a.id}`
                  : a.fileUrl || `/api/pdf/archive/${a.id}`,
            };
          }),
        ...spvEmittedList.map((e) => ({
          id: `spv-out-${e.id}`,
          originalId: e.id,
          direction: "out" as const,
          typeLabel: "Factură emisă (Client)",
          invoiceNumber: formatEmittedDisplayNumber(e.series, e.number, e.id),
          partnerName: e.clientName || "—",
          partnerCui: e.clientCUI || "",
          issueDate: e.issueDate || "",
          total: parseFloat(String(e.total || 0)),
          spvIndex: e.spvIndex || "",
          status: (e.spvStatus || "validat") as any,
          isRead: true,
          hasNir: false,
          nirId: null,
          nirNumber: null,
          pdfUrl: `/api/pdf/emitted/${e.id}`,
        })),
      ].sort((a, b) => (b.issueDate || "").localeCompare(a.issueDate || ""));

      // 6. Extrase de cont bancare reale încărcate de administrator
      const { ensureBankStatementsTable } = await import("./bankStatementsRouter");
      const { ensureTenantStatementsIndexed } = await import(
        "./bankStatementTransactions"
      );
      const { getTenantBankReconciliationMaps } = await import(
        "./bankInvoiceReconciliation"
      );
      await ensureBankStatementsTable(db);
      await ensureTenantStatementsIndexed(db, tenant.id).catch(() => {});
      const { countByStatementId, byTransactionId } =
        await getTenantBankReconciliationMaps(db, tenant.id).catch(() => ({
          countByStatementId: new Map<number, number>(),
          byTransactionId: new Map<number, any>(),
        }));
      const [portalTxRows]: any = await db
        .execute(
          sql`SELECT id, statementId, txDate, direction, operationType, amount, debit, credit, runningBalance, counterparty, counterpartyCui, counterpartyIban, counterpartyBank, reference, operationRef, rawDescription FROM bankStatementTransactions WHERE tenantId = ${tenant.id} ORDER BY statementId ASC, txIndex ASC`
        )
        .catch(() => [[]]);
      const portalTxsByStmtId = new Map<number, any[]>();
      for (const t of portalTxRows || []) {
        const sid = Number(t.statementId);
        const matchedInv = byTransactionId.get(Number(t.id)) || null;
        const entry = {
          id: Number(t.id),
          txDate: String(t.txDate || ""),
          direction: String(t.direction || "debit") as "credit" | "debit",
          operationType: String(t.operationType || "plata"),
          amount: Number(t.amount || 0),
          debit: t.debit !== null && t.debit !== undefined ? Number(t.debit) : null,
          credit: t.credit !== null && t.credit !== undefined ? Number(t.credit) : null,
          runningBalance:
            t.runningBalance !== null && t.runningBalance !== undefined
              ? Number(t.runningBalance)
              : null,
          counterparty: t.counterparty || null,
          counterpartyCui: t.counterpartyCui || null,
          counterpartyIban: t.counterpartyIban || null,
          counterpartyBank: t.counterpartyBank || null,
          reference: t.reference || null,
          operationRef: t.operationRef || null,
          rawDescription: String(t.rawDescription || ""),
          matchedInvoiceNumber: matchedInv?.invoiceNumber || null,
        };
        const arr = portalTxsByStmtId.get(sid);
        if (arr) arr.push(entry);
        else portalTxsByStmtId.set(sid, [entry]);
      }

      const rawStatements = await db
        .select()
        .from(schema.bankStatements)
        .where(eq(schema.bankStatements.tenantId, tenant.id))
        .orderBy(
          desc(schema.bankStatements.statementMonth),
          desc(schema.bankStatements.periodEnd),
          desc(schema.bankStatements.id)
        );

      const bankStatementsList = rawStatements.map((s) => ({
        id: s.id,
        bankName: s.bankName,
        iban: s.iban || "",
        currency: s.currency || "RON",
        statementNumber: s.statementNumber || "",
        statementMonth: s.statementMonth,
        periodStart: s.periodStart || "",
        periodEnd: s.periodEnd || "",
        openingBalance: s.openingBalance !== null ? parseFloat(String(s.openingBalance)) : null,
        closingBalance: s.closingBalance !== null ? parseFloat(String(s.closingBalance)) : null,
        totalDebit: s.totalDebit !== null ? parseFloat(String(s.totalDebit)) : null,
        totalCredit: s.totalCredit !== null ? parseFloat(String(s.totalCredit)) : null,
        transactionsCount: s.transactionsCount ?? null,
        matchedInvoicesCount: countByStatementId.get(s.id) || 0,
        transactions: portalTxsByStmtId.get(s.id) || [],
        fileName: s.fileName,
        fileType: (s.fileType || "pdf").toLowerCase(),
        fileSize: s.fileSize ?? null,
        notes: s.notes || "",
        createdAt: s.createdAt,
        downloadUrl: `/api/pdf/bank-statement/${s.id}`,
      }));

      const uniqueStatementMonths = new Set(bankStatementsList.map((s) => s.statementMonth).filter(Boolean));
      const uniqueStatementBanks = new Set(bankStatementsList.map((s) => s.bankName).filter(Boolean));

      return {
        company: {
          id: tenant.id,
          name: tenant.name,
          cui: tenant.cui || "",
          address: tenant.address || "",
          logoUrl: settings.logoBase64 || "",
          logoBgColor: settings.logoBgColor || "",
          logoHasBackground: Boolean(settings.logoHasBackground),
          themeColor: settings.themeColor || "#16a34a",
        },
        bnrRates: fxRates,
        invoices: enrichedInvoices,
        emittedInvoices: combinedEmitted,
        bankStatements: bankStatementsList,
        bankStatementsKpis: {
          totalCount: bankStatementsList.length,
          monthsCount: uniqueStatementMonths.size,
          banksCount: uniqueStatementBanks.size,
        },
        spvStats: {
          isConnected: isSpvConnected,
          tokenExpiresAt: spvTokenExpiresAt,
          totalReceived: spvTotalReceived,
          unreadReceived: spvUnreadReceived,
          totalEmitted: spvEmittedList.length,
          validatedEmitted: spvValidatedCount,
          errorsCount: spvErrorsList.length,
          alertsCount: alerts.length,
          alerts,
          messages: spvMessages,
        },
        kpis: {
          totalCount,
          totalBase: Math.round(totalBase * 100) / 100,
          totalVat: Math.round(totalVat * 100) / 100,
          totalGross: Math.round(totalGross * 100) / 100,
          withNirCount,
          withoutNirCount,
          nirCoveragePercent: totalCount > 0 ? Math.round((withNirCount / totalCount) * 100) : 0,
        },
        emittedKpis: {
          totalCount: combinedEmitted.length,
          totalBase: Math.round(emittedTotalBase * 100) / 100,
          totalVat: Math.round(emittedTotalVat * 100) / 100,
          totalGross: Math.round(emittedTotalGross * 100) / 100,
        },
      };
    }),

  /**
   * Sincronizare live cu SPV ANAF direct din modulul contabil
   */
  syncSpv: publicProcedure
    .input(
      z.object({
        token: z.string().trim(),
        sessionToken: z.string().trim(),
        zile: z.number().min(1).max(365).optional().default(60),
      })
    )
    .mutation(async ({ input }) => {
      const match = await findTenantByPortalToken(input.token);
      if (!match) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Portalul nu a fost găsit." });
      }

      const { tenant, settings, portal } = match;
      if (Boolean(portal.enabled) !== true) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Portalul contabil este dezactivat." });
      }
      const hasPin = hasPortalPin(portal, settings);
      const credFp = computeAccountantCredFingerprint(settings);
      if (
        (hasPin || Boolean(input.sessionToken)) &&
        !verifyAccountantSessionToken(tenant.id, input.sessionToken, credFp)
      ) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Sesiune neautorizată." });
      }

      const { syncAllSpv } = await import("./spvCron");
      const result = await syncAllSpv(input.zile || 60, tenant.id);
      return {
        success: true,
        imported: result?.imported || 0,
        limitHit: result?.limitHit || 0,
      };
    }),

  /**
   * Testează conexiunea live SPV ANAF direct din portalul contabil
   */
  testSpvConnection: publicProcedure
    .input(
      z.object({
        token: z.string().trim(),
        sessionToken: z.string().trim(),
      })
    )
    .mutation(async ({ input }) => {
      const match = await findTenantByPortalToken(input.token);
      if (!match) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Portalul nu a fost găsit." });
      }

      const { tenant, settings, portal } = match;
      if (Boolean(portal.enabled) !== true) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Portalul contabil este dezactivat." });
      }
      const hasPin = hasPortalPin(portal, settings);
      const credFp = computeAccountantCredFingerprint(settings);
      if (
        (hasPin || Boolean(input.sessionToken)) &&
        !verifyAccountantSessionToken(tenant.id, input.sessionToken, credFp)
      ) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Sesiune neautorizată." });
      }

      const { testSpvConnection } = await import("./spvDiagnostic");
      return await testSpvConnection(tenant.id);
    }),

  /**
   * Descarcă fișierul XML compatibil SAGA C pentru o lună sau pentru un NIR anume
   */
  downloadSagaXml: publicProcedure
    .input(
      z.object({
        token: z.string().trim(),
        sessionToken: z.string().trim(),
        month: z.number(), // 1-12 sau 0
        year: z.number(),
        nirId: z.number().optional(),
        startDate: z.string().trim().optional(),
        endDate: z.string().trim().optional(),
      })
    )
    .mutation(async ({ input }) => {
      const match = await findTenantByPortalToken(input.token);
      if (!match) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Portalul nu a fost găsit." });
      }

      const { tenant, settings, portal } = match;
      if (Boolean(portal.enabled) !== true) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Portalul contabil este dezactivat." });
      }
      const hasPin = hasPortalPin(portal, settings);
      const credFp = computeAccountantCredFingerprint(settings);
      if (
        (hasPin || Boolean(input.sessionToken)) &&
        !verifyAccountantSessionToken(tenant.id, input.sessionToken, credFp)
      ) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Sesiune expirată sau neautorizată." });
      }

      const { generateSagaExportXML, generateSagaNirXML, getTenantCompanyProfile, toSagaXmlBuffer } = await import("./sagaXmlGenerator");

      let xml: string;
      let filename: string;
      const company = await getTenantCompanyProfile(tenant.id);
      const safeCui = company.cui.replace(/^RO/i, "").trim() || "EXPORT";

      if (input.nirId) {
        xml = await generateSagaNirXML(tenant.id, input.nirId);
        filename = `NIR_${input.nirId}_${safeCui}.xml`;
      } else {
        xml = await generateSagaExportXML(tenant.id, input.month, input.year, {
          startDate: input.startDate || undefined,
          endDate: input.endDate || undefined,
        });
        if (input.startDate && input.endDate && input.month === 0) {
          const sClean = input.startDate.replace(/[^0-9]/g, "").slice(0, 8);
          const eClean = input.endDate.replace(/[^0-9]/g, "").slice(0, 8);
          filename = `F_${safeCui}_${sClean}_${eClean}.xml`;
        } else if (input.month === 0) {
          filename = `F_${safeCui}_ALL_${input.year}.xml`;
        } else {
          filename = `F_${safeCui}_${input.month}_${input.year}.xml`;
        }
      }

      const buffer = toSagaXmlBuffer(xml);
      return {
        xml,
        filename,
        base64: buffer.toString("base64"),
      };
    }),

  /**
   * Returnează pozițiile/liniile unui document (pentru afișarea în grila de jos din modulul SAGA)
   */
  getDocumentLines: publicProcedure
    .input(
      z.object({
        token: z.string().trim(),
        sessionToken: z.string().trim(),
        docType: z.enum(["received", "emitted"]),
        docId: z.number(),
        nirId: z.number().optional().nullable(),
        source: z.enum(["emitted", "reinvoice", "spv_out", "archive_out"]).optional(),
      })
    )
    .query(async ({ input }) => {
      const match = await findTenantByPortalToken(input.token);
      if (!match) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Portalul nu a fost găsit." });
      }

      const { tenant, settings, portal } = match;
      if (Boolean(portal.enabled) !== true) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Portalul contabil este dezactivat." });
      }

      const hasPin = hasPortalPin(portal, settings);
      const credFp = computeAccountantCredFingerprint(settings);
      if (
        (hasPin || Boolean(input.sessionToken)) &&
        !verifyAccountantSessionToken(tenant.id, input.sessionToken, credFp)
      ) {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Sesiune expirată sau neautorizată." });
      }

      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB indisponibil" });

      if (input.docType === "received") {
        // 1. Dacă are NIR atașat, verificăm că NIR-ul aparține tenantului curent înainte de a returna liniile
        if (input.nirId) {
          const [nirRec] = await db
            .select()
            .from(schema.nir)
            .where(and(eq(schema.nir.id, input.nirId), eq(schema.nir.tenantId, tenant.id)))
            .limit(1);

          if (nirRec) {
            const gestiuneNir = nirRec.gestiune || "Depozit";
            const nLines = await db
              .select()
              .from(schema.nirLines)
              .where(eq(schema.nirLines.nirId, nirRec.id))
              .orderBy(schema.nirLines.lineOrder, schema.nirLines.id);

            if (nLines.length > 0) {
              return nLines.map((l, idx) => {
                const qty = parseFloat(String(l.cantitateReceptionata || l.cantitateComanda || 0));
                const price = parseFloat(String(l.unitPrice || 0));
                const tot = parseFloat(String(l.total || (qty * price)));
                const vat = parseFloat(String(l.vatRate || 21));
                const val = Math.round(qty * price * 100) / 100;
                const tvaSum = Math.round((tot - val) * 100) / 100;
                return {
                  lineOrder: idx + 1,
                  type: l.accountingType || "Materiale auxiliare",
                  gestiune: gestiuneNir,
                  description: l.description,
                  code: String(l.sagaArticleId || (idx + 1)).padStart(8, "0"),
                  unit: (l.unit || "buc").toUpperCase(),
                  quantity: qty,
                  unitPrice: price,
                  valoare: val,
                  vatRate: vat,
                  total: tot,
                  tva: tvaSum,
                  nedeductibil: 0,
                  account: l.accountingAccount || "3028",
                  pretVanzare: 0,
                  adaosUnitar: 0,
                  adaosProcent: 0,
                  infoSuplimentare: l.observations || "",
                };
              });
            }
          }
        }

        // 2. Altfel, verificăm că factura din arhivă aparține tenantului curent înainte de a returna liniile
        const [ownArchive] = await db
          .select({
            id: schema.invoiceArchive.id,
            source: schema.invoiceArchive.source,
            spvIndex: schema.invoiceArchive.spvIndex,
            total: schema.invoiceArchive.total,
            totalVAT: schema.invoiceArchive.totalVAT,
            supplierName: schema.invoiceArchive.supplierName,
            invoiceNumber: schema.invoiceArchive.invoiceNumber,
          })
          .from(schema.invoiceArchive)
          .where(
            and(
              eq(schema.invoiceArchive.id, input.docId),
              eq(schema.invoiceArchive.tenantId, tenant.id)
            )
          )
          .limit(1);

        if (ownArchive) {
          const isExternalNonSpv =
            ownArchive.source !== "spv_anaf" &&
            !String(ownArchive.spvIndex || "").trim();
          const aLines = await db
            .select()
            .from(schema.invoiceArchiveLines)
            .where(eq(schema.invoiceArchiveLines.invoiceArchiveId, ownArchive.id));

          if (aLines.length > 0) {
            return aLines.map((l, idx) => {
              const qty = parseFloat(String(l.quantity || 0));
              const price = parseFloat(String(l.unitPrice || 0));
              const vat =
                l.vatRate !== null && l.vatRate !== undefined && String(l.vatRate).trim() !== ""
                  ? parseFloat(String(l.vatRate))
                  : isExternalNonSpv
                    ? 0
                    : 21;
              const rawLineTotal = parseFloat(String(l.total || 0));
              const val =
                qty !== 0 && price !== 0
                  ? Math.round(qty * price * 100) / 100
                  : Math.round(rawLineTotal * 100) / 100;
              // În invoiceArchiveLines, l.total stochează de regulă LineExtensionAmount (valoarea netă fără TVA)
              const isRawAlreadyGross =
                vat > 0 && Math.abs(rawLineTotal) > Math.abs(val) + 0.02;
              const tvaSum = isRawAlreadyGross
                ? Math.round((rawLineTotal - val) * 100) / 100
                : Math.round(val * (vat / 100) * 100) / 100;
              const tot = isRawAlreadyGross
                ? Math.round(rawLineTotal * 100) / 100
                : Math.round((val + tvaSum) * 100) / 100;
              return {
                lineOrder: idx + 1,
                type: isExternalNonSpv ? "Servicii" : "Mărfuri",
                gestiune: isExternalNonSpv ? "—" : "Depozit",
                description: l.description,
                code: isExternalNonSpv ? "" : String(idx + 1).padStart(8, "0"),
                unit: (l.unit || "buc").toUpperCase(),
                quantity: qty,
                unitPrice: price,
                valoare: val,
                vatRate: vat,
                total: tot,
                tva: tvaSum,
                nedeductibil: 0,
                account: isExternalNonSpv ? "628" : "371",
                pretVanzare: 0,
                adaosUnitar: 0,
                adaosProcent: 0,
                infoSuplimentare: "",
              };
            });
          }

          if (isExternalNonSpv) {
            const totGross = parseFloat(String(ownArchive.total || 0)) || 0;
            const totVat = parseFloat(String(ownArchive.totalVAT || 0)) || 0;
            const totNet = Math.round((totGross - totVat) * 100) / 100;
            const vatRate =
              totNet !== 0 && totVat !== 0
                ? Math.round(Math.abs(totVat / totNet) * 100)
                : 0;
            return [
              {
                lineOrder: 1,
                type: "Servicii",
                gestiune: "—",
                description: `Servicii conform factură ${ownArchive.invoiceNumber || ""} - ${ownArchive.supplierName || ""}`.trim(),
                code: "",
                unit: "BUC",
                quantity: totNet < 0 ? -1 : 1,
                unitPrice: Math.abs(totNet),
                valoare: totNet,
                vatRate,
                total: totGross,
                tva: totVat,
                nedeductibil: 0,
                account: "628",
                pretVanzare: 0,
                adaosUnitar: 0,
                adaosProcent: 0,
                infoSuplimentare: "",
              },
            ];
          }
        }

        return [];
      } else {
        const round2 = (n: number) => Math.round(n * 100) / 100;

        const queryEmittedTable = async () => {
          const [ownEmitted] = await db
            .select({ id: schema.emittedInvoices.id })
            .from(schema.emittedInvoices)
            .where(
              and(
                eq(schema.emittedInvoices.id, input.docId),
                eq(schema.emittedInvoices.tenantId, tenant.id)
              )
            )
            .limit(1);
          if (!ownEmitted) return null;
          const eLines = await db
            .select()
            .from(schema.emittedInvoiceLines)
            .where(eq(schema.emittedInvoiceLines.emittedInvoiceId, ownEmitted.id))
            .orderBy(schema.emittedInvoiceLines.lineOrder, schema.emittedInvoiceLines.id);
          return eLines.map((l, idx) => {
            const qty = parseFloat(String(l.quantity || 0));
            const price = parseFloat(String(l.unitPrice || 0));
            const vatPct =
              l.vatRate !== null && l.vatRate !== undefined && String(l.vatRate).trim() !== ""
                ? parseFloat(String(l.vatRate))
                : 21;
            const val = round2(qty * price);
            const tvaSum = round2(val * (vatPct / 100));
            const tot = round2(val + tvaSum);
            return {
              lineOrder: idx + 1,
              type: l.devizType === "MANOPERA" ? "Servicii" : "Marfuri",
              gestiune: "—",
              description: l.description,
              code: String(idx + 1).padStart(8, "0"),
              unit: (l.unit || "buc").toUpperCase(),
              quantity: qty,
              unitPrice: price,
              valoare: val,
              vatRate: vatPct,
              total: tot,
              tva: tvaSum,
              nedeductibil: 0,
              account: l.devizType === "MANOPERA" ? "704" : "707",
              pretVanzare: price,
              adaosUnitar: 0,
              adaosProcent: 0,
              infoSuplimentare: "",
            };
          });
        };

        const queryReInvoiceTable = async () => {
          const [ownReInv] = await db
            .select({ id: schema.reInvoices.id })
            .from(schema.reInvoices)
            .where(
              and(
                eq(schema.reInvoices.id, input.docId),
                eq(schema.reInvoices.tenantId, tenant.id)
              )
            )
            .limit(1);
          if (!ownReInv) return null;
          const rLines = await db
            .select()
            .from(schema.reInvoiceLines)
            .where(eq(schema.reInvoiceLines.reInvoiceId, ownReInv.id));
          return rLines.map((l, idx) => {
            const qty = parseFloat(String(l.quantity || 0));
            const price = parseFloat(String(l.unitPrice || 0));
            const vatPct =
              l.vatRate !== null && l.vatRate !== undefined && String(l.vatRate).trim() !== ""
                ? parseFloat(String(l.vatRate))
                : 21;
            const val = round2(qty * price);
            const tvaSum = round2(val * (vatPct / 100));
            const tot = round2(val + tvaSum);
            return {
              lineOrder: idx + 1,
              type: "Servicii",
              gestiune: "—",
              description: l.description,
              code: String(idx + 1).padStart(8, "0"),
              unit: (l.unit || "buc").toUpperCase(),
              quantity: qty,
              unitPrice: price,
              valoare: val,
              vatRate: vatPct,
              total: tot,
              tva: tvaSum,
              nedeductibil: 0,
              account: "704",
              pretVanzare: price,
              adaosUnitar: 0,
              adaosProcent: 0,
              infoSuplimentare: "",
            };
          });
        };

        const queryArchiveOutTable = async () => {
          const [ownOutArchive] = await db
            .select({ id: schema.invoiceArchive.id })
            .from(schema.invoiceArchive)
            .where(
              and(
                eq(schema.invoiceArchive.id, input.docId),
                eq(schema.invoiceArchive.tenantId, tenant.id),
                eq(schema.invoiceArchive.direction, "out")
              )
            )
            .limit(1);
          if (!ownOutArchive) return null;
          const aLines = await db
            .select()
            .from(schema.invoiceArchiveLines)
            .where(eq(schema.invoiceArchiveLines.invoiceArchiveId, ownOutArchive.id));
          return aLines.map((l, idx) => {
            const qty = parseFloat(String(l.quantity || 0));
            const price = parseFloat(String(l.unitPrice || 0));
            const vatPct =
              l.vatRate !== null && l.vatRate !== undefined && String(l.vatRate).trim() !== ""
                ? parseFloat(String(l.vatRate))
                : 21;
            const val = qty !== 0 && price !== 0 ? round2(qty * price) : round2(parseFloat(String(l.total || 0)));
            const tvaSum = round2(val * (vatPct / 100));
            const tot = round2(val + tvaSum);
            return {
              lineOrder: idx + 1,
              type: "Marfuri",
              gestiune: "—",
              description: l.description,
              code: String(idx + 1).padStart(8, "0"),
              unit: (l.unit || "buc").toUpperCase(),
              quantity: qty,
              unitPrice: price,
              valoare: val,
              vatRate: vatPct,
              total: tot,
              tva: tvaSum,
              nedeductibil: 0,
              account: "707",
              pretVanzare: price,
              adaosUnitar: 0,
              adaosProcent: 0,
              infoSuplimentare: "",
            };
          });
        };

        if (input.source === "emitted") {
          return (await queryEmittedTable()) ?? [];
        }
        if (input.source === "reinvoice") {
          return (await queryReInvoiceTable()) ?? [];
        }
        if (input.source === "spv_out" || input.source === "archive_out") {
          return (await queryArchiveOutTable()) ?? [];
        }

        const fromEmitted = await queryEmittedTable();
        if (fromEmitted && fromEmitted.length > 0) return fromEmitted;

        const fromReInvoice = await queryReInvoiceTable();
        if (fromReInvoice && fromReInvoice.length > 0) return fromReInvoice;

        const fromArchiveOut = await queryArchiveOutTable();
        if (fromArchiveOut && fromArchiveOut.length > 0) return fromArchiveOut;

        return [];
      }
    }),
});
