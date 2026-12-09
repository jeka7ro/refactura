import { TRPCError } from "@trpc/server";
import { and, eq, sql } from "drizzle-orm";
import { clients, emittedInvoices, tenants } from "../drizzle/schema";
import {
  diffDaysIso,
  getInvoicePaymentsForTarget,
  normalizeIsoDate,
  todayIsoBucharest,
  unwrapSqlInsertId,
  unwrapSqlRows,
} from "./billingAutomationService";
import { getOrCreateClientPortalLink } from "./clientSelfServicePortalService";
import {
  ensureCommercialDocsTables,
  getCommercialDocById,
} from "./commercialDocsService";
import { doesTariffMatchClient } from "./subscriptionTariffsService";
import { assertSafeWebhookUrl, parseSettingsJson } from "./tenant";

// ─── Types & Interfaces ───────────────────────────────────────────────────────

export type WhatsappDocType = "invoice" | "proforma" | "portal";

export type WhatsappTemplateKind =
  | "new_invoice"
  | "due_reminder"
  | "overdue_reminder"
  | "portal_access";

export type WhatsappDeliveryMode = "wa_link" | "ultramsg_api";

export interface TenantWhatsappConfig {
  provider: "ultramsg";
  instanceId: string;
  hasToken: boolean;
  tokenMasked: string;
  autoSendOnOverdue: boolean;
}

export interface PrepareWhatsappBillingInput {
  docType: WhatsappDocType;
  docId?: number;
  templateKind?: WhatsappTemplateKind;
  clientId?: number | null;
  clientName?: string | null;
  clientCUI?: string | null;
  clientPhone?: string | null;
  origin: string;
}

export interface PreparedWhatsappBillingPayload {
  clientId: number | null;
  clientName: string;
  clientCUI: string | null;
  clientPhone: string;
  normalizedPhone: string;
  isForeignClient: boolean;
  docType: WhatsappDocType;
  docId: number | null;
  docNumber: string | null;
  issueDate: string | null;
  dueDate: string | null;
  currency: string;
  totalAmount: number;
  remainingAmount: number;
  daysOverdue: number;
  portalToken: string;
  portalUrl: string;
  templateKind: WhatsappTemplateKind;
  messageBody: string;
  templates: Record<WhatsappTemplateKind, string>;
  ultramsgConfigured: boolean;
  preferredMode: WhatsappDeliveryMode;
}

export interface DispatchWhatsappInput {
  docType: WhatsappDocType;
  docId?: number | null;
  docNumber?: string | null;
  templateKind: WhatsappTemplateKind;
  clientId?: number | null;
  clientName: string;
  clientCUI?: string | null;
  clientPhone: string;
  messageBody: string;
  mode: WhatsappDeliveryMode;
}

export interface WhatsappDispatchLogRecord {
  id: number;
  tenantId: number;
  clientId: number | null;
  clientName: string;
  clientPhone: string;
  docType: WhatsappDocType;
  docId: number | null;
  docNumber: string | null;
  templateKind: WhatsappTemplateKind;
  deliveryMode: WhatsappDeliveryMode;
  status: string;
  errorMessage: string | null;
  messageBody: string;
  createdAt: string | null;
}

// ─── Internal Helpers ─────────────────────────────────────────────────────────

const _ensuredWaDbs = new WeakSet<object>();

function round2(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function formatDateRo(iso?: string | null): string {
  if (!iso) return "—";
  const m = String(iso).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  return String(iso);
}

function formatMoneyDisplay(amount: number, isForeign = false): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return safe.toLocaleString(isForeign ? "en-GB" : "ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatDisplayNumber(
  series?: string | null,
  number?: string | null,
  fallbackPrefix = "FACT",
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
  return cleanSer
    ? `${cleanSer}-${fallbackId || ""}`
    : `${fallbackPrefix}-${fallbackId || ""}`;
}

function maskToken(raw?: string | null): string {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  if (clean.length <= 6) return "••••••";
  return `${clean.slice(0, 3)}••••••${clean.slice(-3)}`;
}

function sanitizeOrigin(rawOrigin?: string | null): string {
  const candidate = String(rawOrigin || "").trim();
  if (candidate) {
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin.replace(/\/+$/, "");
      }
    } catch {
      /* fallback below */
    }
  }
  return "https://facturaspv.ro";
}

function detectForeignNonRomanianClient(params: {
  clientCountry?: string | null;
  clientCUI?: string | null;
}): boolean {
  const country = String(params.clientCountry || "")
    .trim()
    .toUpperCase();
  if (
    country &&
    country !== "RO" &&
    country !== "ROU" &&
    country !== "ROMANIA" &&
    country !== "ROMÂNIA"
  ) {
    return true;
  }
  const cui = String(params.clientCUI || "")
    .trim()
    .toUpperCase();
  if (cui && /^[A-Z]{2}/.test(cui) && !cui.startsWith("RO")) {
    return true;
  }
  return false;
}

/**
 * Strips spaces/dashes/parentheses and normalizes Romanian & International mobile numbers
 * into clean E.164 digits without leading `+` (ready for `https://wa.me/<digits>` or UltraMsg `+<digits>`).
 * Examples:
 * - "0722 123 456" -> "40722123456"
 * - "+40722-123-456" -> "40722123456"
 * - "0040 722 123 456" -> "40722123456"
 * - "+32 475 12 34 56" -> "32475123456" (Belgium)
 * - "+49 151 23456789" -> "4915123456789" (Germany)
 * - "+44 7700 900077" -> "447700900077" (UK)
 */
export function normalizeRomanianOrIntlPhone(raw?: string | null): string {
  if (!raw) return "";
  let cleaned = String(raw)
    .trim()
    .replace(/[\s\-().\u00A0]+/g, "");
  if (!cleaned) return "";

  const hadExplicitIntlPrefix =
    cleaned.startsWith("+") || cleaned.startsWith("00");

  if (cleaned.startsWith("+")) {
    cleaned = cleaned.slice(1);
  } else if (cleaned.startsWith("00")) {
    cleaned = cleaned.slice(2);
  }

  const digits = cleaned.replace(/\D/g, "");
  if (!digits) return "";

  // Fix common "+40 07xx xxx xxx" entry -> "407xxxxxxxx"
  if (/^400[237]\d{8}$/.test(digits)) {
    return `40${digits.slice(3)}`;
  }

  // Standard Romanian national mobile/landline "07xxxxxxxx" / "02xxxxxxxx" / "03xxxxxxxx"
  if (!hadExplicitIntlPrefix && /^0[237]\d{8}$/.test(digits)) {
    return `40${digits.slice(1)}`;
  }

  // Bare 9-digit Romanian mobile "7xxxxxxxx"
  if (!hadExplicitIntlPrefix && /^7\d{8}$/.test(digits)) {
    return `40${digits}`;
  }

  // Preserve valid international digits (e.g. 40..., 32..., 49..., 44..., 33..., 39..., 1...)
  return digits;
}

function formatPhoneForClientColumn(cleanDigits: string): string {
  if (!cleanDigits) return "";
  return `+${cleanDigits}`.slice(0, 20);
}

// ─── 1. Idempotent Table Migration ────────────────────────────────────────────

export async function ensureWhatsappBillingTables(db: any): Promise<void> {
  if (!db) return;
  if (typeof db === "object" && _ensuredWaDbs.has(db)) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS whatsappDispatchLogs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      clientId INT NULL,
      clientName VARCHAR(255) NOT NULL,
      clientPhone VARCHAR(64) NOT NULL,
      docType VARCHAR(24) NOT NULL,
      docId INT NULL,
      docNumber VARCHAR(100) NULL,
      templateKind VARCHAR(32) NOT NULL,
      deliveryMode VARCHAR(24) NOT NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'sent',
      errorMessage VARCHAR(500) NULL,
      messageBody TEXT NOT NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_wa_tenant_created (tenantId, createdAt)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  if (typeof db === "object") {
    _ensuredWaDbs.add(db);
  }
}

// ─── 2. Tenant UltraMsg API Configuration ─────────────────────────────────────

interface RawUltramsgSettings {
  provider: "ultramsg";
  instanceId: string;
  token: string;
  autoSendOnOverdue: boolean;
}

async function readRawTenantWhatsappSettings(
  db: any,
  tenantId: number
): Promise<{
  tenantName: string;
  settings: Record<string, any>;
  wa: RawUltramsgSettings;
}> {
  const [tenantRow] = await db
    .select({
      id: tenants.id,
      name: tenants.name,
      settings: tenants.settings,
    })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  if (!tenantRow) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Firma curentă nu a fost găsită.",
    });
  }

  const settings = parseSettingsJson(tenantRow.settings);
  const rawCfg =
    settings.whatsappConfig &&
    typeof settings.whatsappConfig === "object" &&
    !Array.isArray(settings.whatsappConfig)
      ? settings.whatsappConfig
      : {};

  return {
    tenantName: String(tenantRow.name || "Furnizor").trim(),
    settings,
    wa: {
      provider: "ultramsg",
      instanceId: String(rawCfg.instanceId || "").trim(),
      token: String(rawCfg.token || "").trim(),
      autoSendOnOverdue: Boolean(rawCfg.autoSendOnOverdue),
    },
  };
}

export async function getWhatsappConfig(
  db: any,
  tenantId: number
): Promise<TenantWhatsappConfig> {
  const { wa } = await readRawTenantWhatsappSettings(db, tenantId);
  return {
    provider: "ultramsg",
    instanceId: wa.instanceId,
    hasToken: Boolean(wa.token),
    tokenMasked: maskToken(wa.token),
    autoSendOnOverdue: wa.autoSendOnOverdue,
  };
}

export async function saveWhatsappConfig(
  db: any,
  tenantId: number,
  input: {
    instanceId: string;
    token?: string;
    clearToken?: boolean;
    autoSendOnOverdue?: boolean;
  }
): Promise<TenantWhatsappConfig> {
  const { settings, wa } = await readRawTenantWhatsappSettings(db, tenantId);

  const cleanInstanceId = String(input.instanceId || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 64);

  let nextToken = wa.token;
  if (input.clearToken) {
    nextToken = "";
  } else if (
    input.token !== undefined &&
    input.token.trim() !== "" &&
    !input.token.includes("••••")
  ) {
    nextToken = input.token.trim().slice(0, 256);
  }

  const nextConfig = {
    provider: "ultramsg" as const,
    instanceId: cleanInstanceId,
    token: nextToken,
    autoSendOnOverdue: Boolean(input.autoSendOnOverdue),
  };

  const mergedSettings = {
    ...settings,
    whatsappConfig: nextConfig,
  };

  await db
    .update(tenants)
    .set({ settings: JSON.stringify(mergedSettings) })
    .where(eq(tenants.id, tenantId));

  return {
    provider: "ultramsg",
    instanceId: nextConfig.instanceId,
    hasToken: Boolean(nextConfig.token),
    tokenMasked: maskToken(nextConfig.token),
    autoSendOnOverdue: nextConfig.autoSendOnOverdue,
  };
}

// ─── 3. Message Template Builder (RO + EN for Foreign Clients) ────────────────

function buildWhatsappTemplates(params: {
  isForeign: boolean;
  supplierName: string;
  clientName: string;
  docType: WhatsappDocType;
  docNumber: string | null;
  issueDate: string | null;
  dueDate: string | null;
  currency: string;
  totalAmount: number;
  remainingAmount: number;
  daysOverdue: number;
  portalUrl: string;
}): Record<WhatsappTemplateKind, string> {
  const {
    isForeign,
    supplierName,
    clientName,
    docType,
    docNumber,
    issueDate,
    dueDate,
    currency,
    totalAmount,
    remainingAmount,
    daysOverdue,
    portalUrl,
  } = params;

  const isProforma = docType === "proforma";
  const labelNum = docNumber || (isProforma ? "PROFORMA" : "FACT");
  const effectiveAmount =
    remainingAmount > 0.005 ? remainingAmount : totalAmount;
  const formattedTotal = `${formatMoneyDisplay(totalAmount, isForeign)} ${currency}`;
  const formattedRemaining = `${formatMoneyDisplay(effectiveAmount, isForeign)} ${currency}`;
  const issueFormatted = formatDateRo(issueDate);
  const dueFormatted = formatDateRo(dueDate || issueDate);

  if (isForeign) {
    const docWordCap = isProforma ? "Proforma Invoice" : "Invoice";
    const docWordLow = isProforma ? "proforma invoice" : "invoice";
    const overdueDaysNote =
      daysOverdue > 0
        ? ` (${daysOverdue} ${daysOverdue === 1 ? "day" : "days"} past due)`
        : "";

    return {
      new_invoice: [
        `Hello ${clientName},`,
        ``,
        `We have issued ${docWordLow} ${labelNum} from ${supplierName}:`,
        `• Issue date: ${issueFormatted}`,
        `• Due date: ${dueFormatted}`,
        `• Total amount: ${formattedTotal}`,
        ``,
        `You can view/download the PDF and pay instantly in your secure Client Portal:`,
        portalUrl,
        ``,
        `Thank you,`,
        supplierName,
      ].join("\n"),

      due_reminder: [
        `Hello ${clientName},`,
        ``,
        `Friendly reminder that ${docWordLow} ${labelNum} (${formattedRemaining}) is due on ${dueFormatted}.`,
        ``,
        `You can download the ${docWordCap} PDF or complete payment anytime via your Client Portal:`,
        portalUrl,
        ``,
        `If payment has already been sent, please disregard this message. Thank you!`,
        supplierName,
      ].join("\n"),

      overdue_reminder: [
        `Hello ${clientName},`,
        ``,
        `Kind reminder regarding ${docWordLow} ${labelNum}, due on ${dueFormatted}${overdueDaysNote}, with an open balance of ${formattedRemaining}.`,
        ``,
        `You can access the PDF invoice and instant payment details in your secure Client Portal:`,
        portalUrl,
        ``,
        `If you have already completed the transfer recently, thank you and please disregard this reminder.`,
        supplierName,
      ].join("\n"),

      portal_access: [
        `Hello ${clientName},`,
        ``,
        `Here is your secure self-service Client Portal link from ${supplierName}, where you can access all your invoices, active subscriptions, and payment details anytime:`,
        portalUrl,
        ``,
        `Best regards,`,
        supplierName,
      ].join("\n"),
    };
  }

  const docLabelNom = isProforma ? "factura proformă" : "factura fiscală";
  const overdueTextRo =
    daysOverdue > 0
      ? `, scadentă la ${dueFormatted} (${daysOverdue} ${daysOverdue === 1 ? "zi depășire" : "zile depășire"})`
      : dueDate
        ? `, cu scadența la ${dueFormatted}`
        : "";

  return {
    new_invoice: [
      `Bună ziua, ${clientName},`,
      ``,
      `Vă transmitem ${docLabelNom} ${labelNum} emisă de ${supplierName}:`,
      `• Data emiterii: ${issueFormatted}`,
      `• Scadența: ${dueFormatted}`,
      `• Total de plată: ${formattedTotal}`,
      ``,
      `Puteți descărca PDF-ul și achita rapid (cod QR bancar / card) direct din Portalul Client:`,
      portalUrl,
      ``,
      `Vă mulțumim pentru colaborare!`,
      supplierName,
    ].join("\n"),

    due_reminder: [
      `Bună ziua, ${clientName},`,
      ``,
      `Vă reamintim cu amabilitate că ${docLabelNom} ${labelNum}, în valoare de ${formattedRemaining}, are scadența la data de ${dueFormatted}.`,
      ``,
      `Găsiți documentul PDF și detaliile de plată rapidă (QR bancar / IBAN) în Portalul Client:`,
      portalUrl,
      ``,
      `Dacă plata a fost deja efectuată, vă mulțumim și vă rugăm să ignorați acest mesaj.`,
      supplierName,
    ].join("\n"),

    overdue_reminder: [
      `Bună ziua, ${clientName},`,
      ``,
      `Revenim cu o reamintire politicoasă privind ${docLabelNom} ${labelNum}${overdueTextRo}, cu un rest de plată de ${formattedRemaining}.`,
      ``,
      `Puteți vizualiza factura PDF și efectua plata rapid din Portalul Client:`,
      portalUrl,
      ``,
      `Dacă ați achitat deja în ultimele ore, vă mulțumim și vă rugăm să ignorați acest mesaj.`,
      supplierName,
    ].join("\n"),

    portal_access: [
      `Bună ziua, ${clientName},`,
      ``,
      `Vă transmitem link-ul securizat către Portalul Client ${supplierName}, unde aveți acces oricând la toate facturile, abonamentul activ, fișierele PDF / e-Factura XML și plata rapidă prin QR bancar:`,
      portalUrl,
      ``,
      `Cu stimă,`,
      supplierName,
    ].join("\n"),
  };
}

// ─── 4. Prepare WhatsApp Billing Payload ──────────────────────────────────────

export async function prepareWhatsappBillingPayload(
  db: any,
  tenantId: number,
  input: PrepareWhatsappBillingInput
): Promise<PreparedWhatsappBillingPayload> {
  await ensureWhatsappBillingTables(db);
  const { tenantName, wa } = await readRawTenantWhatsappSettings(db, tenantId);
  const cleanOrigin = sanitizeOrigin(input.origin);
  const todayIso = todayIsoBucharest();

  let resolvedClientId: number | null =
    input.clientId && Number(input.clientId) > 0 ? Number(input.clientId) : null;
  let resolvedClientName = String(input.clientName || "").trim();
  let resolvedClientCui: string | null = input.clientCUI
    ? String(input.clientCUI).trim()
    : null;
  let resolvedClientEmail: string | null = null;
  let resolvedClientCountry: string | null = null;
  let docPhoneCandidate: string | null = input.clientPhone
    ? String(input.clientPhone).trim()
    : null;

  let resolvedDocId: number | null =
    input.docId && Number(input.docId) > 0 ? Number(input.docId) : null;
  let docNumber: string | null = null;
  let issueDate: string | null = null;
  let dueDate: string | null = null;
  let currency = "RON";
  let totalAmount = 0;
  let remainingAmount = 0;
  let daysOverdue = 0;

  if (input.docType === "invoice" && resolvedDocId) {
    const [inv] = await db
      .select()
      .from(emittedInvoices)
      .where(
        and(
          eq(emittedInvoices.id, resolvedDocId),
          eq(emittedInvoices.tenantId, tenantId)
        )
      )
      .limit(1);

    if (!inv) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Factura selectată nu a fost găsită pentru firma curentă.",
      });
    }

    resolvedClientId = inv.clientId ? Number(inv.clientId) : resolvedClientId;
    resolvedClientName = String(inv.clientName || resolvedClientName || "Client").trim();
    resolvedClientCui = inv.clientCUI
      ? String(inv.clientCUI).trim()
      : resolvedClientCui;
    resolvedClientEmail = inv.clientEmail ? String(inv.clientEmail).trim() : null;
    resolvedClientCountry = inv.clientCountry
      ? String(inv.clientCountry).trim()
      : null;
    if (!docPhoneCandidate && inv.clientPhone) {
      docPhoneCandidate = String(inv.clientPhone).trim();
    }

    docNumber = formatDisplayNumber(inv.series, inv.number, "FACT", inv.id);
    issueDate = inv.issueDate ? String(inv.issueDate).slice(0, 10) : todayIso;
    dueDate = inv.dueDate ? String(inv.dueDate).slice(0, 10) : issueDate;
    currency = String(inv.currency || "RON").trim().toUpperCase() || "RON";
    totalAmount = round2(parseFloat(String(inv.total || "0")) || 0);

    try {
      const payInfo = await getInvoicePaymentsForTarget(
        db,
        tenantId,
        "emitted",
        inv.id
      );
      remainingAmount =
        String(inv.status || "").toLowerCase() === "paid" ||
        payInfo.progress.state === "paid"
          ? 0
          : round2(payInfo.progress.remainingAmount);
    } catch {
      remainingAmount =
        String(inv.status || "").toLowerCase() === "paid" ? 0 : totalAmount;
    }

    if (dueDate && remainingAmount > 0.05) {
      const delta = diffDaysIso(normalizeIsoDate(dueDate, todayIso), todayIso);
      if (delta > 0) daysOverdue = delta;
    }
  } else if (input.docType === "proforma" && resolvedDocId) {
    await ensureCommercialDocsTables(db);
    const commDoc = await getCommercialDocById(db, tenantId, resolvedDocId);
    if (!commDoc || commDoc.docType !== "proforma") {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Factura proformă nu a fost găsită pentru firma curentă.",
      });
    }

    resolvedClientId = commDoc.clientId
      ? Number(commDoc.clientId)
      : resolvedClientId;
    resolvedClientName = String(
      commDoc.clientName || resolvedClientName || "Client"
    ).trim();
    resolvedClientCui = commDoc.clientCUI
      ? String(commDoc.clientCUI).trim()
      : resolvedClientCui;
    resolvedClientEmail = commDoc.clientEmail
      ? String(commDoc.clientEmail).trim()
      : null;
    resolvedClientCountry = commDoc.clientCountry
      ? String(commDoc.clientCountry).trim()
      : null;

    docNumber = formatDisplayNumber(
      commDoc.series,
      commDoc.number,
      "PROF",
      commDoc.id
    );
    issueDate = String(commDoc.issueDate || todayIso).slice(0, 10);
    dueDate = String(
      commDoc.dueDate || commDoc.validUntil || commDoc.issueDate || todayIso
    ).slice(0, 10);
    currency = String(commDoc.currency || "RON").trim().toUpperCase() || "RON";
    totalAmount = round2(Number(commDoc.total) || 0);
    remainingAmount =
      commDoc.status === "converted" || commDoc.status === "cancelled"
        ? 0
        : totalAmount;

    if (dueDate && remainingAmount > 0.05) {
      const delta = diffDaysIso(normalizeIsoDate(dueDate, todayIso), todayIso);
      if (delta > 0) daysOverdue = delta;
    }
  }

  // Match client dossier from `clients` table (strictly scoped to tenantId)
  const tenantClients = await db
    .select()
    .from(clients)
    .where(eq(clients.tenantId, tenantId));

  const matchedClient =
    (resolvedClientId
      ? tenantClients.find((c: any) => Number(c.id) === resolvedClientId)
      : null) ||
    tenantClients.find((c: any) =>
      doesTariffMatchClient(
        {
          clientId: c.id,
          clientCUI: c.cui || null,
          clientName: c.name || "",
        },
        {
          clientId: resolvedClientId,
          clientCUI: resolvedClientCui,
          clientName: resolvedClientName,
        }
      )
    );

  if (matchedClient) {
    resolvedClientId = Number(matchedClient.id);
    if (!resolvedClientName && matchedClient.name) {
      resolvedClientName = String(matchedClient.name).trim();
    }
    if (!resolvedClientCui && matchedClient.cui) {
      resolvedClientCui = String(matchedClient.cui).trim();
    }
    if (!resolvedClientEmail && matchedClient.email) {
      resolvedClientEmail = String(matchedClient.email).trim();
    }
    if (!resolvedClientCountry && matchedClient.country) {
      resolvedClientCountry = String(matchedClient.country).trim();
    }
  }

  if (!resolvedClientName) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Selectează un client valid pentru pregătirea mesajului WhatsApp.",
    });
  }

  const rawPhone =
    docPhoneCandidate ||
    (matchedClient?.phone ? String(matchedClient.phone).trim() : "") ||
    "";
  const normalizedPhone = normalizeRomanianOrIntlPhone(rawPhone);

  // Backfill `clients.phone` if client had empty phone in dossier and we found a valid one
  if (
    matchedClient &&
    !String(matchedClient.phone || "").trim() &&
    normalizedPhone.length >= 8
  ) {
    await db
      .update(clients)
      .set({ phone: formatPhoneForClientColumn(normalizedPhone) })
      .where(
        and(eq(clients.id, matchedClient.id), eq(clients.tenantId, tenantId))
      );
  }

  // Always get or create the Client Self-Service Portal Link
  const portalLink = await getOrCreateClientPortalLink(db, tenantId, {
    clientId: resolvedClientId,
    clientName: resolvedClientName,
    clientCUI: resolvedClientCui,
    clientEmail: resolvedClientEmail,
    clientPhone: normalizedPhone ? `+${normalizedPhone}` : rawPhone || null,
  });

  const finalPhone =
    rawPhone || (portalLink.clientPhone ? portalLink.clientPhone : "");
  const finalNormalizedPhone =
    normalizedPhone || normalizeRomanianOrIntlPhone(finalPhone);

  const querySuffix =
    input.docType === "invoice" && resolvedDocId
      ? `?invoice=${resolvedDocId}`
      : input.docType === "proforma" && resolvedDocId
        ? `?proforma=${resolvedDocId}`
        : "";
  const portalUrl = `${cleanOrigin}${portalLink.urlPath}${querySuffix}`;

  const isForeignClient = detectForeignNonRomanianClient({
    clientCountry: resolvedClientCountry,
    clientCUI: resolvedClientCui,
  });

  const defaultTemplateKind: WhatsappTemplateKind = input.templateKind
    ? input.templateKind
    : input.docType === "portal"
      ? "portal_access"
      : daysOverdue > 0 && remainingAmount > 0.05
        ? "overdue_reminder"
        : "new_invoice";

  const templates = buildWhatsappTemplates({
    isForeign: isForeignClient,
    supplierName: tenantName,
    clientName: resolvedClientName,
    docType: input.docType,
    docNumber,
    issueDate,
    dueDate,
    currency,
    totalAmount,
    remainingAmount,
    daysOverdue,
    portalUrl,
  });

  const ultramsgConfigured = Boolean(wa.instanceId && wa.token);

  return {
    clientId: resolvedClientId,
    clientName: resolvedClientName,
    clientCUI: resolvedClientCui,
    clientPhone: finalPhone,
    normalizedPhone: finalNormalizedPhone,
    isForeignClient,
    docType: input.docType,
    docId: resolvedDocId,
    docNumber,
    issueDate,
    dueDate,
    currency,
    totalAmount,
    remainingAmount,
    daysOverdue,
    portalToken: portalLink.token,
    portalUrl,
    templateKind: defaultTemplateKind,
    messageBody: templates[defaultTemplateKind],
    templates,
    ultramsgConfigured,
    preferredMode: ultramsgConfigured ? "ultramsg_api" : "wa_link",
  };
}

// ─── 5. Dispatch WhatsApp Message (wa.me Link or Direct UltraMsg API) ─────────

export async function dispatchWhatsappMessage(
  db: any,
  tenantId: number,
  input: DispatchWhatsappInput
): Promise<{
  success: boolean;
  mode: WhatsappDeliveryMode;
  logId: number;
  cleanPhone: string;
  waUrl: string | null;
}> {
  await ensureWhatsappBillingTables(db);

  const cleanPhone = normalizeRomanianOrIntlPhone(input.clientPhone);
  if (!/^\d{8,16}$/.test(cleanPhone)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Numărul de telefon WhatsApp este invalid. Introdu un număr valid (ex: 0722 123 456 sau +32 475 12 34 56).",
    });
  }

  const cleanMessage = String(input.messageBody || "").trim();
  if (!cleanMessage) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Conținutul mesajului WhatsApp nu poate fi gol.",
    });
  }

  // Persist entered/updated phone back to client dossier & portal link (strictly tenant-scoped)
  const phoneForClientsCol = formatPhoneForClientColumn(cleanPhone);
  let targetClientId =
    input.clientId && Number(input.clientId) > 0 ? Number(input.clientId) : null;

  if (targetClientId) {
    await db
      .update(clients)
      .set({ phone: phoneForClientsCol })
      .where(
        and(eq(clients.id, targetClientId), eq(clients.tenantId, tenantId))
      );
  } else {
    const tenantClients = await db
      .select({
        id: clients.id,
        cui: clients.cui,
        name: clients.name,
      })
      .from(clients)
      .where(eq(clients.tenantId, tenantId));

    const matched = tenantClients.find((c: any) =>
      doesTariffMatchClient(
        {
          clientId: c.id,
          clientCUI: c.cui || null,
          clientName: c.name || "",
        },
        {
          clientId: null,
          clientCUI: input.clientCUI || null,
          clientName: input.clientName,
        }
      )
    );
    if (matched) {
      targetClientId = Number(matched.id);
      await db
        .update(clients)
        .set({ phone: phoneForClientsCol })
        .where(and(eq(clients.id, matched.id), eq(clients.tenantId, tenantId)));
    }
  }

  // Keep `clientPortalLinks.clientPhone` synced if link exists
  try {
    if (targetClientId) {
      await db.execute(sql`
        UPDATE clientPortalLinks
        SET clientPhone = ${`+${cleanPhone}`.slice(0, 64)}
        WHERE tenantId = ${tenantId} AND clientId = ${targetClientId}
      `);
    }
  } catch {
    /* ignore if portal table not yet initialized */
  }

  if (input.mode === "ultramsg_api") {
    const { wa } = await readRawTenantWhatsappSettings(db, tenantId);
    const cleanInstanceId = String(wa.instanceId || "").trim();
    const cleanToken = String(wa.token || "").trim();

    if (
      !cleanInstanceId ||
      !cleanToken ||
      !/^[A-Za-z0-9_-]{3,64}$/.test(cleanInstanceId)
    ) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "UltraMsg Instance ID și Token nu sunt configurate. Deschide setările API sau folosește trimiterea prin WhatsApp Web / App.",
      });
    }

    const endpointUrl = `https://api.ultramsg.com/${encodeURIComponent(
      cleanInstanceId
    )}/messages/chat`;
    assertSafeWebhookUrl(endpointUrl);

    let sendOk = false;
    let errorDetail: string | null = null;

    try {
      const formBody = new URLSearchParams();
      formBody.set("token", cleanToken);
      formBody.set("to", `+${cleanPhone}`);
      formBody.set("body", cleanMessage);

      const response = await fetch(endpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: formBody.toString(),
        signal: AbortSignal.timeout(15_000),
      });

      const respJson: any = await response.json().catch(() => null);
      if (
        response.ok &&
        !respJson?.error &&
        (respJson?.sent === "true" ||
          respJson?.sent === true ||
          Boolean(respJson?.id))
      ) {
        sendOk = true;
      } else {
        errorDetail = String(
          respJson?.error ||
            respJson?.message ||
            `UltraMsg HTTP ${response.status}`
        ).slice(0, 500);
      }
    } catch (err: any) {
      errorDetail = String(
        err?.message || "Eroare de conexiune către API-ul UltraMsg."
      ).slice(0, 500);
    }

    const insertRes = await db.execute(sql`
      INSERT INTO whatsappDispatchLogs (
        tenantId, clientId, clientName, clientPhone,
        docType, docId, docNumber, templateKind,
        deliveryMode, status, errorMessage, messageBody
      ) VALUES (
        ${tenantId},
        ${targetClientId},
        ${input.clientName.trim().slice(0, 255)},
        ${`+${cleanPhone}`.slice(0, 64)},
        ${input.docType},
        ${input.docId ?? null},
        ${input.docNumber ? String(input.docNumber).slice(0, 100) : null},
        ${input.templateKind},
        ${"ultramsg_api"},
        ${sendOk ? "sent" : "failed"},
        ${errorDetail},
        ${cleanMessage}
      )
    `);

    const logId = unwrapSqlInsertId(insertRes);

    if (!sendOk) {
      throw new TRPCError({
        code: "BAD_GATEWAY",
        message:
          errorDetail ||
          "Trimiterea prin UltraMsg API a eșuat. Verifică Instance ID / Token sau trimite prin WhatsApp Web.",
      });
    }

    return {
      success: true,
      mode: "ultramsg_api",
      logId,
      cleanPhone,
      waUrl: null,
    };
  }

  // Default mode: `wa_link` (1-Click WhatsApp Web / Mobile App)
  const waUrl = `https://wa.me/${cleanPhone}?text=${encodeURIComponent(
    cleanMessage
  )}`;

  const insertRes = await db.execute(sql`
    INSERT INTO whatsappDispatchLogs (
      tenantId, clientId, clientName, clientPhone,
      docType, docId, docNumber, templateKind,
      deliveryMode, status, errorMessage, messageBody
    ) VALUES (
      ${tenantId},
      ${targetClientId},
      ${input.clientName.trim().slice(0, 255)},
      ${`+${cleanPhone}`.slice(0, 64)},
      ${input.docType},
      ${input.docId ?? null},
      ${input.docNumber ? String(input.docNumber).slice(0, 100) : null},
      ${input.templateKind},
      ${"wa_link"},
      ${"sent"},
      ${null},
      ${cleanMessage}
    )
  `);

  const logId = unwrapSqlInsertId(insertRes);

  return {
    success: true,
    mode: "wa_link",
    logId,
    cleanPhone,
    waUrl,
  };
}

export async function listWhatsappDispatchLogs(
  db: any,
  tenantId: number,
  limit = 50
): Promise<WhatsappDispatchLogRecord[]> {
  await ensureWhatsappBillingTables(db);
  const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));
  const res = await db.execute(sql`
    SELECT *
    FROM whatsappDispatchLogs
    WHERE tenantId = ${tenantId}
    ORDER BY createdAt DESC, id DESC
    LIMIT ${safeLimit}
  `);

  return unwrapSqlRows<any>(res).map((row) => ({
    id: Number(row.id),
    tenantId: Number(row.tenantId),
    clientId: row.clientId ? Number(row.clientId) : null,
    clientName: String(row.clientName || ""),
    clientPhone: String(row.clientPhone || ""),
    docType: (row.docType || "invoice") as WhatsappDocType,
    docId: row.docId ? Number(row.docId) : null,
    docNumber: row.docNumber ? String(row.docNumber) : null,
    templateKind: (row.templateKind || "new_invoice") as WhatsappTemplateKind,
    deliveryMode: (row.deliveryMode || "wa_link") as WhatsappDeliveryMode,
    status: String(row.status || "sent"),
    errorMessage: row.errorMessage ? String(row.errorMessage) : null,
    messageBody: String(row.messageBody || ""),
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
  }));
}
