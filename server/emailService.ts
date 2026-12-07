import { Readable } from "stream";
import { getDb } from "./db";
import { generateReInvoicePDF } from "./pdf";
import { translateProductDescription } from "./invoiceTranslator";

const THEME_MAP: Record<string, string> = {
  blue: "#2563eb",
  teal: "#0d9488",
  green: "#16a34a",
  rose: "#e11d48",
  violet: "#7c3aed",
  navy: "#003366",
};

/**
 * Converts a Node.js Readable stream into a Buffer
 */
export function streamToBuffer(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", err => reject(err));
  });
}

export function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeEmailLogoSrc(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  if (/^cid:[A-Za-z0-9._@-]+$/.test(trimmed)) {
    return escapeHtml(trimmed);
  }
  const compact = trimmed.replace(/\s+/g, "");
  if (/^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(compact)) {
    return escapeHtml(compact);
  }
  if (/^https:\/\/[^\s"'<>]+$/i.test(trimmed)) {
    return escapeHtml(trimmed);
  }
  return undefined;
}

/**
 * Builds the PDF Buffer and metadata for an emitted invoice by ID
 */
export async function generateEmittedInvoicePdfBuffer(
  invoiceId: number,
  tenantId?: number
): Promise<{
  buffer: Buffer;
  filename: string;
  invoice: any;
  tenant: any;
  tenantLogoBase64?: string;
  representativeName?: string;
  tenantBrevoApiKey?: string;
  isForeign?: boolean;
  clientCountry?: string;
}> {
  const db = await getDb();
  if (!db) {
    throw new Error("Baza de date nu este disponibilă");
  }

  const { emittedInvoices, emittedInvoiceLines, tenants, clients } = await import("../drizzle/schema");
  const { eq, and } = await import("drizzle-orm");

  const [inv] = await db
    .select()
    .from(emittedInvoices)
    .where(
      tenantId !== undefined
        ? and(eq(emittedInvoices.id, invoiceId), eq(emittedInvoices.tenantId, tenantId))
        : eq(emittedInvoices.id, invoiceId)
    );

  if (!inv) {
    throw new Error(`Factura cu ID-ul ${invoiceId} nu a fost găsită`);
  }

  let clientRecord: any = null;
  if (inv.clientId) {
    const [c] = await db
      .select()
      .from(clients)
      .where(and(eq(clients.id, inv.clientId), eq(clients.tenantId, inv.tenantId)));
    clientRecord = c;
  }

  const lines = await db
    .select()
    .from(emittedInvoiceLines)
    .where(eq(emittedInvoiceLines.emittedInvoiceId, invoiceId));

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, inv.tenantId));

  let settings: any = {};
  try {
    settings = JSON.parse(tenant?.settings || "{}");
  } catch {}

  const rawNum = (inv.number || `FACT-${invoiceId}`).trim();
  const rawSer = (inv.series || "").trim();
  const cleanDisplayNum = rawNum.toUpperCase().startsWith(rawSer.toUpperCase())
    ? rawNum
    : `${rawSer} ${rawNum}`.trim();
  const filename = `${rawNum.toUpperCase().startsWith(rawSer.toUpperCase()) ? rawNum : (rawSer ? `${rawSer}-${rawNum}` : rawNum)}.pdf`;

  const logoBase64 = settings.logoBase64 || undefined;
  const logoHasBackground = Boolean(settings.logoHasBackground);
  const logoBgColor = settings.logoBgColor || "#0f172a";
  const themeColor = settings.themeColor || (settings.theme && THEME_MAP[settings.theme]) || "#2563eb";

  let targetIBAN = (inv as any).companyIBAN || "";
  let targetBank = (inv as any).companyBank || "";

  if (!targetIBAN) {
    if (settings.bankAccounts && Array.isArray(settings.bankAccounts)) {
      const matchingAcc = settings.bankAccounts.find(
        (a: any) => a.currency?.toUpperCase() === (inv.currency || "RON").toUpperCase()
      );
      if (matchingAcc && matchingAcc.iban) {
        targetIBAN = matchingAcc.iban;
        targetBank = matchingAcc.bank || "";
      }
    }
    if (!targetIBAN && (inv.currency || "").toUpperCase() === "EUR" && settings.ibanEur) {
      targetIBAN = settings.ibanEur;
      targetBank = settings.bankEur || "";
    }
    if (!targetIBAN) {
      targetIBAN = settings.iban || "";
      targetBank = settings.bank || "";
    }
  }

  const effCountry = String(inv.clientCountry || clientRecord?.country || "").trim().toUpperCase();
  const effCui = String(inv.clientCUI || clientRecord?.cui || "").trim().toUpperCase();
  const isRoCountry =
    effCountry === "RO" || effCountry === "ROMANIA" || effCountry === "ROMÂNIA" || effCountry === "ROU";
  const isRoCui = Boolean(effCui) && (effCui.startsWith("RO") || /^\d{2,13}$/.test(effCui));
  const isRoClient = isRoCountry || (!effCountry && isRoCui);

  const isForeign = Boolean(
    (effCountry && !isRoCountry) ||
    (effCui && !effCui.startsWith("RO") && /^[A-Z]{2}/.test(effCui)) ||
    (inv.currency && inv.currency !== "RON" && inv.currency !== "LEI" && !isRoClient)
  );

  const translatedLines = await Promise.all(
    lines.map(async l => ({
      description: l.description || "",
      translatedDescription: isForeign
        ? await translateProductDescription(l.description || "")
        : undefined,
      quantity: parseFloat(l.quantity || "1"),
      unitPrice: parseFloat(l.unitPrice || "0"),
      unit: l.unit || "buc",
      vatRate:
        l.vatRate !== undefined &&
        l.vatRate !== null &&
        String(l.vatRate).trim() !== ""
          ? parseFloat(String(l.vatRate))
          : 21,
      total: parseFloat(l.total || "0"),
    }))
  );

  const pdfStream = generateReInvoicePDF({
    tenantId: inv.tenantId,
    number: cleanDisplayNum,
    date: inv.issueDate || new Date().toISOString().split("T")[0],
    dueDate: inv.dueDate || "",
    clientName: inv.clientName || clientRecord?.name || "",
    clientCUI: inv.clientCUI || clientRecord?.cui || "",
    clientAddress: inv.clientAddress || clientRecord?.address || "",
    clientCity: inv.clientCity || clientRecord?.city || "",
    clientCounty: clientRecord?.county || "",
    clientCountry: inv.clientCountry || clientRecord?.country || "",
    clientTva: clientRecord?.tva,
    clientEmail: inv.clientEmail || clientRecord?.email || "",
    clientPhone: inv.clientPhone || clientRecord?.phone || "",
    companyName: tenant?.name || "",
    companyCUI: tenant?.cui || "",
    companyAddress: tenant?.address || "",
    companyCity: settings.city || "",
    companyCounty: settings.county || "",
    companyCountry: settings.country || "RO",
    companyEmail: tenant?.email || "",
    companyPhone: tenant?.phone || "",
    companyIBAN: targetIBAN,
    companyBank: targetBank,
    logoBase64,
    logoHasBackground,
    logoBgColor,
    logoSubtitle:
      Number(inv.tenantId) === 1
        ? settings.logoSubtitle || "www.getapp.ro"
        : settings.logoSubtitle || undefined,
    themeColor,
    template: settings.invoiceTemplate === "modern" ? "classic" : (settings.invoiceTemplate || "classic"),
    lines: translatedLines,
    subtotal: parseFloat(inv.subtotal || "0"),
    totalVAT: parseFloat(inv.totalVAT || "0"),
    total: parseFloat(inv.total || "0"),
    currency: inv.currency || "RON",
    notes: inv.notes || undefined,
    spvIndex: inv.spvIndex || undefined,
  });

  const buffer = await streamToBuffer(pdfStream);
  return {
    buffer,
    filename,
    invoice: inv,
    tenant,
    tenantLogoBase64: settings.logoBase64 || undefined,
    representativeName: extractRepresentativeName(inv.notes),
    tenantBrevoApiKey: settings.brevoApiKey || undefined,
    isForeign,
    clientCountry: inv.clientCountry || clientRecord?.country || undefined,
  };
}

/**
 * Extracts representative or delegat name from invoice notes if present (e.g. "Delegat: Ion Popescu" or "Reprezentant: Ion Popescu")
 */
export function extractRepresentativeName(notes?: string | null): string | undefined {
  if (!notes) return undefined;
  const match = notes.match(/(?:delegat|reprezentant|persoan[aă] de contact)\s*:\s*([^\n\r(]+)/i);
  if (match && match[1]) {
    const raw = match[1].trim();
    if (raw && !/\b(s\.?r\.?l\.?|s\.?a\.?|p\.?f\.?a\.?|i\.?i\.?|i\.?f\.?|gmbh|ltd|llc|inc|corp)\b/i.test(raw)) {
      return raw;
    }
  }
  return undefined;
}

export type SupportedLanguage = "ro" | "en" | "fr" | "nl" | "de" | "hu";

export interface LanguageStrings {
  code: SupportedLanguage;
  name: string;
  flag: string;
  invoiceTitle: string;
  invoiceNotification: string;
  greetingRep: (name: string) => string;
  greetingDefault: string;
  bodyIntro: (invoiceNum: string) => string;
  invoiceNumberLabel: string;
  invoiceDateLabel: string;
  dueDateLabel: string;
  spvIndexLabel: string;
  ibanLabel: string;
  totalLabel: string;
  attachmentNotice: (filename: string) => string;
  attachmentSub: string;
  signoff: string;
  team: string;
  footerText: string;
}

export const EMAIL_TRANSLATIONS: Record<SupportedLanguage, LanguageStrings> = {
  ro: {
    code: "ro",
    name: "Română",
    flag: "",
    invoiceTitle: "Factură fiscală",
    invoiceNotification: "Notificare emitere factură fiscală",
    greetingRep: (name: string) => `Bună ziua <strong>${name}</strong>,`,
    greetingDefault: "Bună ziua,",
    bodyIntro: (num: string) => `Vă transmitem atașat în format PDF factura fiscală seria și numărul <strong>${num}</strong>.`,
    invoiceNumberLabel: "Număr factură:",
    invoiceDateLabel: "Data emiterii:",
    dueDateLabel: "Data scadenței:",
    spvIndexLabel: "Index încărcare SPV:",
    ibanLabel: "Cont IBAN:",
    totalLabel: "Total de plată:",
    attachmentNotice: (filename: string) => `<strong>Fișier atașat:</strong> Documentul fiscal complet se regăsește în atașamentul acestui email (<em>${filename}</em>).`,
    attachmentSub: "Documentul fiscal complet se regăsește în atașamentul acestui email.",
    signoff: "Vă mulțumim pentru colaborare!",
    team: "Echipa",
    footerText: "Acest mesaj a fost generat automat prin sistemul de facturare electronică <strong>FacturaSPV</strong>.",
  },
  en: {
    code: "en",
    name: "English",
    flag: "",
    invoiceTitle: "Tax Invoice",
    invoiceNotification: "Tax Invoice Notification",
    greetingRep: (name: string) => `Dear <strong>${name}</strong>,`,
    greetingDefault: "Dear Sir or Madam,",
    bodyIntro: (num: string) => `Please find attached the tax invoice <strong>${num}</strong> in PDF format.`,
    invoiceNumberLabel: "Invoice no.:",
    invoiceDateLabel: "Issue date:",
    dueDateLabel: "Due date:",
    spvIndexLabel: "e-Factura Index:",
    ibanLabel: "IBAN Account:",
    totalLabel: "Total Due:",
    attachmentNotice: (filename: string) => `<strong>Attachment:</strong> The complete tax invoice is attached to this email (<em>${filename}</em>).`,
    attachmentSub: "The complete tax invoice is attached to this email.",
    signoff: "Thank you for your business!",
    team: "Team",
    footerText: "This is an automated notification sent via FacturaSPV electronic invoicing system.",
  },
  fr: {
    code: "fr",
    name: "Français",
    flag: "",
    invoiceTitle: "Facture",
    invoiceNotification: "Notification d'émission de facture",
    greetingRep: (name: string) => `Bonjour <strong>${name}</strong>,`,
    greetingDefault: "Madame, Monsieur,",
    bodyIntro: (num: string) => `Veuillez trouver ci-joint la facture <strong>${num}</strong> au format PDF.`,
    invoiceNumberLabel: "Numéro de facture :",
    invoiceDateLabel: "Date d'émission :",
    dueDateLabel: "Date d'échéance :",
    spvIndexLabel: "Index e-Factura :",
    ibanLabel: "Compte IBAN :",
    totalLabel: "Total à payer :",
    attachmentNotice: (filename: string) => `<strong>Pièce jointe :</strong> Le document fiscal complet se trouve en pièce jointe de cet e-mail (<em>${filename}</em>).`,
    attachmentSub: "Le document fiscal complet se trouve en pièce jointe de cet e-mail.",
    signoff: "Merci pour votre confiance !",
    team: "L'équipe",
    footerText: "Ce message a été généré automatiquement par le système de facturation FacturaSPV.",
  },
  nl: {
    code: "nl",
    name: "Nederlands",
    flag: "",
    invoiceTitle: "Factuur",
    invoiceNotification: "Factuurnotificatie",
    greetingRep: (name: string) => `Geachte <strong>${name}</strong>,`,
    greetingDefault: "Geachte heer / mevrouw,",
    bodyIntro: (num: string) => `In de bijlage vindt u de factuur <strong>${num}</strong> in PDF-formaat.`,
    invoiceNumberLabel: "Factuurnummer:",
    invoiceDateLabel: "Factuurdatum:",
    dueDateLabel: "Vervaldatum:",
    spvIndexLabel: "e-Factura Index:",
    ibanLabel: "IBAN-rekening:",
    totalLabel: "Te betalen:",
    attachmentNotice: (filename: string) => `<strong>Bijlage:</strong> De volledige factuur is als bijlage bij deze e-mail gevoegd (<em>${filename}</em>).`,
    attachmentSub: "De volledige factuur is als bijlage bij deze e-mail gevoegd.",
    signoff: "Hartelijk dank voor de samenwerking!",
    team: "Team",
    footerText: "Dit is een automatisch gegenereerd bericht via het facturatiesysteem FacturaSPV.",
  },
  de: {
    code: "de",
    name: "Deutsch",
    flag: "",
    invoiceTitle: "Rechnung",
    invoiceNotification: "Rechnungsbenachrichtigung",
    greetingRep: (name: string) => `Sehr geehrte(r) <strong>${name}</strong>,`,
    greetingDefault: "Sehr geehrte Damen und Herren,",
    bodyIntro: (num: string) => `Anbei erhalten Sie die Rechnung <strong>${num}</strong> im PDF-Format.`,
    invoiceNumberLabel: "Rechnungsnummer:",
    invoiceDateLabel: "Rechnungsdatum:",
    dueDateLabel: "Fälligkeitsdatum:",
    spvIndexLabel: "e-Factura Index:",
    ibanLabel: "IBAN-Konto:",
    totalLabel: "Gesamtbetrag:",
    attachmentNotice: (filename: string) => `<strong>Anhang:</strong> Die vollständige Rechnung befindet sich im Anhang dieser E-Mail (<em>${filename}</em>).`,
    attachmentSub: "Die vollständige Rechnung befindet sich im Anhang dieser E-Mail.",
    signoff: "Vielen Dank für die Zusammenarbeit!",
    team: "Ihr Team von",
    footerText: "Diese Nachricht wurde automatisch über das Abrechnungssystem FacturaSPV generiert.",
  },
  hu: {
    code: "hu",
    name: "Magyar",
    flag: "",
    invoiceTitle: "Számla",
    invoiceNotification: "Számlaértesítő",
    greetingRep: (name: string) => `Tisztelt <strong>${name}</strong>!`,
    greetingDefault: "Tisztelt Hölgyem / Uram!",
    bodyIntro: (num: string) => `Mellékelten küldjük a(z) <strong>${num}</strong> sorszámú számlát PDF formátumban.`,
    invoiceNumberLabel: "Számlaszám:",
    invoiceDateLabel: "Kiállítás dátuma:",
    dueDateLabel: "Fizetési határidő:",
    spvIndexLabel: "e-Factura sorszám:",
    ibanLabel: "IBAN számlaszám:",
    totalLabel: "Fizetendő összeg:",
    attachmentNotice: (filename: string) => `<strong>Csatolmány:</strong> A teljes számla a jelen levél mellékletében található (<em>${filename}</em>).`,
    attachmentSub: "A teljes számla a jelen levél mellékletében található.",
    signoff: "Köszönjük az együttműködést!",
    team: "A(z) csapat",
    footerText: "Ez egy automatikusan generált értesítés a FacturaSPV számlázó rendszerből.",
  },
};

export function resolveLanguages(
  languages?: SupportedLanguage[] | null,
  isForeign?: boolean,
  clientCountry?: string | null
): SupportedLanguage[] {
  if (languages && languages.length > 0) {
    const valid = languages.filter(l => EMAIL_TRANSLATIONS[l]);
    if (valid.length > 0) {
      return valid.slice(0, 2);
    }
  }

  if (isForeign) {
    const country = (clientCountry || "").toUpperCase().trim();
    if (country === "FR") return ["ro", "fr"];
    if (country === "BE") return ["ro", "nl"];
    if (country === "DE" || country === "AT" || country === "CH") return ["ro", "de"];
    if (country === "HU") return ["ro", "hu"];
    if (country === "NL") return ["ro", "nl"];
    return ["ro", "en"];
  }

  return ["ro"];
}

export function buildInvoiceEmailSubject(params: {
  invoiceNumber: string;
  companyName?: string;
  languages?: SupportedLanguage[];
  isForeign?: boolean;
  clientCountry?: string | null;
}): string {
  const senderName = params.companyName || "Companie";
  const langs = resolveLanguages(params.languages, params.isForeign, params.clientCountry);
  if (langs.length === 1) {
    const t = EMAIL_TRANSLATIONS[langs[0]];
    return `${t.invoiceTitle} ${params.invoiceNumber} - ${senderName}`;
  }
  const t1 = EMAIL_TRANSLATIONS[langs[0]];
  const t2 = EMAIL_TRANSLATIONS[langs[1]];
  return `${t1.invoiceTitle} ${params.invoiceNumber} / ${t2.invoiceTitle} - ${senderName}`;
}

export interface SendInvoiceEmailParams {
  apiKey?: string;
  toEmail: string;
  toName?: string;
  representativeName?: string;
  invoiceNumber: string;
  invoiceDate?: string;
  dueDate?: string;
  total: number | string;
  currency?: string;
  pdfBuffer: Buffer;
  filename: string;
  companyName?: string;
  companyEmail?: string;
  senderEmail?: string;
  companyIBAN?: string;
  companyBank?: string;
  tenantLogoBase64?: string;
  customMessage?: string;
  spvIndex?: string;
  badgeText?: string;
  isForeign?: boolean;
  languages?: SupportedLanguage[];
  clientCountry?: string | null;
}

export interface BuildInvoiceEmailHtmlParams {
  invoiceNumber: string;
  invoiceDate?: string;
  dueDate?: string;
  total: number | string;
  currency?: string;
  companyName?: string;
  companyIBAN?: string;
  companyBank?: string;
  filename: string;
  representativeName?: string;
  tenantLogoSrc?: string;
  customMessage?: string;
  spvIndex?: string;
  badgeText?: string;
  isForeign?: boolean;
  languages?: SupportedLanguage[];
  clientCountry?: string | null;
}

export function buildInvoiceEmailHtml(params: BuildInvoiceEmailHtmlParams): string {
  const senderName = escapeHtml(params.companyName || "Companie");
  const safeInvoiceNumber = escapeHtml(params.invoiceNumber);
  const safeInvoiceDate = params.invoiceDate ? escapeHtml(params.invoiceDate) : "";
  const safeDueDate = params.dueDate ? escapeHtml(params.dueDate) : "";
  const safeSpvIndex = params.spvIndex ? escapeHtml(params.spvIndex) : "";
  const safeCompanyIBAN = params.companyIBAN ? escapeHtml(params.companyIBAN) : "";
  const safeCompanyBank = params.companyBank ? escapeHtml(params.companyBank) : "";
  const safeCurrency = escapeHtml(params.currency || "RON");
  const safeLogoSrc = sanitizeEmailLogoSrc(params.tenantLogoSrc);
  const safeFilename = escapeHtml(params.filename);
  const langs = resolveLanguages(params.languages, params.isForeign, params.clientCountry);

  const formattedTotal = typeof params.total === "number"
    ? params.total.toLocaleString(langs.includes("en") && !langs.includes("ro") ? "en-US" : "ro-RO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : escapeHtml(params.total);

  const repName = params.representativeName?.trim();
  const validRep = repName && !/\b(s\.?r\.?l\.?|s\.?a\.?|p\.?f\.?a\.?|i\.?i\.?|i\.?f\.?|gmbh|ltd|llc|inc|corp)\b/i.test(repName);
  const safeRepName = validRep ? escapeHtml(repName) : "";

  if (langs.length === 1) {
    const t = EMAIL_TRANSLATIONS[langs[0]];
    const greeting = validRep ? t.greetingRep(safeRepName) : t.greetingDefault;
    const subtitle = t.invoiceNotification;
    const badgeText = params.badgeText ? escapeHtml(params.badgeText) : t.invoiceTitle;
    const bodyContent = params.customMessage ? `
        <div style="background-color: #f0fdf4; border-left: 4px solid #16a34a; padding: 14px 18px; margin: 16px 0; border-radius: 6px; font-size: 13.5px; color: #166534; line-height: 1.6;">
          ${escapeHtml(params.customMessage).replace(/\r?\n/g, "<br>")}
        </div>
      ` : `
        <p>${t.bodyIntro(safeInvoiceNumber)}</p>
      `;

    const attachmentNotice = t.attachmentNotice(safeFilename);
    const signoff = `${t.signoff}<br>${t.team} <strong>${senderName}</strong>`;
    const footerNotice = t.footerText;

    return `<!DOCTYPE html>
<html lang="${langs[0]}">
<head>
  <meta charset="UTF-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; color: #1e293b; margin: 0; padding: 24px; }
    .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }
    .header { background: #0f172a; padding: 26px 32px; color: #ffffff; text-align: center; }
    .header h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; color: #ffffff; }
    .header p { margin: 6px 0 0 0; font-size: 13px; color: #94a3b8; }
    .content { padding: 32px; font-size: 14px; line-height: 1.6; color: #334155; }
    .badge { display: inline-block; padding: 4px 10px; background: #eff6ff; color: #1d4ed8; font-weight: 600; font-size: 12px; border-radius: 6px; margin-bottom: 16px; }
    .card { background: #f8fafc; border-radius: 8px; border: 1px solid #e2e8f0; padding: 18px 20px; margin: 20px 0; }
    .footer { padding: 20px 32px; background: #f1f5f9; text-align: center; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0; }
    .attachment-notice { margin-top: 20px; padding: 12px 16px; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; color: #166534; font-size: 13px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="container">
    <div style="background-color: #ffffff; padding: 18px 28px; border-bottom: 1px solid #e2e8f0; text-align: center;">
      <a href="https://facturaspv.ro" target="_blank" style="text-decoration: none; display: inline-block;">
        <img src="https://facturaspv.ro/logo_spv.png" alt="Factura SPV" style="height: 38px; width: auto; max-width: 220px; display: block; border: 0; margin: 0 auto;" />
      </a>
    </div>

    <div class="header">
      ${safeLogoSrc ? `
      <div style="margin-bottom: 14px; text-align: center;">
        <img src="${safeLogoSrc}" alt="${senderName}" style="max-height: 55px; max-width: 200px; display: inline-block; object-fit: contain;" />
      </div>
      ` : ""}
      <h1>${senderName}</h1>
      <p>${subtitle}</p>
    </div>

    <div class="content">
      <div class="badge">${badgeText}</div>
      <p>${greeting}</p>
      ${bodyContent}
      
      <div class="card">
        <table style="width: 100%; border-collapse: collapse;">
          <tr>
            <td style="padding: 6px 0; color: #64748b; font-size: 13px;">${t.invoiceNumberLabel}</td>
            <td style="padding: 6px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 13px;">${safeInvoiceNumber}</td>
          </tr>
          ${safeInvoiceDate ? `<tr>
            <td style="padding: 6px 0; color: #64748b; font-size: 13px;">${t.invoiceDateLabel}</td>
            <td style="padding: 6px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 13px;">${safeInvoiceDate}</td>
          </tr>` : ""}
          ${safeDueDate ? `<tr>
            <td style="padding: 6px 0; color: #64748b; font-size: 13px;">${t.dueDateLabel}</td>
            <td style="padding: 6px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 13px;">${safeDueDate}</td>
          </tr>` : ""}
          ${safeSpvIndex ? `<tr>
            <td style="padding: 6px 0; color: #64748b; font-size: 13px;">${t.spvIndexLabel}</td>
            <td style="padding: 6px 0; font-weight: 700; text-align: right; color: #16a34a; font-size: 13px;">${safeSpvIndex}</td>
          </tr>` : ""}
          ${safeCompanyIBAN ? `<tr>
            <td style="padding: 6px 0; color: #64748b; font-size: 13px;">${t.ibanLabel}</td>
            <td style="padding: 6px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 13px;">${safeCompanyIBAN} ${safeCompanyBank ? `(${safeCompanyBank})` : ""}</td>
          </tr>` : ""}
          <tr style="border-top: 1px solid #cbd5e1;">
            <td style="padding: 10px 0 4px 0; font-weight: 700; font-size: 15px; color: #0f172a;">${t.totalLabel}</td>
            <td style="padding: 10px 0 4px 0; font-weight: 800; font-size: 16px; text-align: right; color: #2563eb;">${formattedTotal} ${safeCurrency}</td>
          </tr>
        </table>
      </div>

      <div class="attachment-notice">
        ${attachmentNotice}
      </div>

      <p style="margin-top: 24px; font-size: 13px; color: #64748b;">
        ${signoff}
      </p>
    </div>

    <div class="footer">
      <p style="margin: 0 0 6px 0;">
        <a href="https://facturaspv.ro" target="_blank" style="color: #2563eb; text-decoration: none; font-weight: 600;">
          facturaspv.ro
        </a>
      </p>
      <div style="font-size: 12px; color: #64748b; line-height: 1.5;">
        ${footerNotice}
      </div>
    </div>
  </div>
</body>
</html>`.trim();
  }

  // BILINGUAL (langs.length === 2)
  const t1 = EMAIL_TRANSLATIONS[langs[0]];
  const t2 = EMAIL_TRANSLATIONS[langs[1]];

  const greeting = validRep
    ? `${t1.greetingRep(safeRepName)} / ${t2.greetingRep(safeRepName)}`
    : `${t1.greetingDefault.replace(/[,!]$/, "")} / ${t2.greetingDefault}`;

  const subtitle = `${t1.invoiceNotification} / ${t2.invoiceNotification}`;
  const badgeText = params.badgeText ? escapeHtml(params.badgeText) : `${t1.invoiceTitle} / ${t2.invoiceTitle}`;

  const invoiceNumberLabel = `${t1.invoiceNumberLabel.replace(/:$/, "")} / ${t2.invoiceNumberLabel}`;
  const invoiceDateLabel = `${t1.invoiceDateLabel.replace(/:$/, "")} / ${t2.invoiceDateLabel}`;
  const dueDateLabel = `${t1.dueDateLabel.replace(/:$/, "")} / ${t2.dueDateLabel}`;
  const spvIndexLabel = `${t1.spvIndexLabel.replace(/:$/, "")} / ${t2.spvIndexLabel}`;
  const ibanLabel = `${t1.ibanLabel.replace(/:$/, "")} / ${t2.ibanLabel}`;
  const totalLabel = `${t1.totalLabel.replace(/:$/, "")} / ${t2.totalLabel}`;

  const bodyContent = params.customMessage ? `
      <div style="background-color: #f0fdf4; border-left: 4px solid #16a34a; padding: 14px 18px; margin: 16px 0; border-radius: 6px; font-size: 13.5px; color: #166534; line-height: 1.6;">
        ${escapeHtml(params.customMessage).replace(/\r?\n/g, "<br>")}
      </div>
    ` : `
      <p style="margin: 0 0 6px 0;">${t1.bodyIntro(safeInvoiceNumber)}</p>
      <p style="margin: 0 0 16px 0; color: #475569; font-size: 13.5px;">${t2.bodyIntro(safeInvoiceNumber)}</p>
    `;

  const attachmentNotice = `
    ${t1.attachmentNotice(safeFilename)}
    <div style="margin-top: 4px; font-size: 12px; color: #166534; opacity: 0.9;">${t2.attachmentSub}</div>
  `;

  const signoff = `
    ${t1.signoff} / ${t2.signoff}<br>
    ${t1.team} / ${t2.team} <strong>${senderName}</strong>
  `;

  const footerNotice = `
    ${t1.footerText}
    <div style="font-size: 11px; color: #94a3b8; margin-top: 2px;">${t2.footerText}</div>
  `;

  return `<!DOCTYPE html>
<html lang="${langs.join(", ")}">
<head>
  <meta charset="UTF-8">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; color: #1e293b; margin: 0; padding: 24px; }
    .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }
    .header { background: #0f172a; padding: 26px 32px; color: #ffffff; text-align: center; }
    .header h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; color: #ffffff; }
    .header p { margin: 6px 0 0 0; font-size: 13px; color: #94a3b8; }
    .content { padding: 32px; font-size: 14px; line-height: 1.6; color: #334155; }
    .badge { display: inline-block; padding: 4px 10px; background: #eff6ff; color: #1d4ed8; font-weight: 600; font-size: 12px; border-radius: 6px; margin-bottom: 16px; }
    .card { background: #f8fafc; border-radius: 8px; border: 1px solid #e2e8f0; padding: 18px 20px; margin: 20px 0; }
    .card-row { display: flex; justify-content: space-between; padding: 6px 0; border-bottom: 1px dashed #e2e8f0; font-size: 13px; }
    .card-row:last-child { border-bottom: none; font-weight: 700; font-size: 15px; color: #0f172a; padding-top: 10px; }
    .label { color: #64748b; }
    .value { font-weight: 600; color: #0f172a; text-align: right; }
    .footer { padding: 20px 32px; background: #f1f5f9; text-align: center; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0; }
    .attachment-notice { margin-top: 20px; padding: 12px 16px; background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; color: #166534; font-size: 13px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="container">
    <div style="background-color: #ffffff; padding: 18px 28px; border-bottom: 1px solid #e2e8f0; text-align: center;">
      <a href="https://facturaspv.ro" target="_blank" style="text-decoration: none; display: inline-block;">
        <img src="https://facturaspv.ro/logo_spv.png" alt="Factura SPV" style="height: 38px; width: auto; max-width: 220px; display: block; border: 0; margin: 0 auto;" />
      </a>
    </div>

    <div class="header">
      ${safeLogoSrc ? `
      <div style="margin-bottom: 14px; text-align: center;">
        <img src="${safeLogoSrc}" alt="${senderName}" style="max-height: 55px; max-width: 200px; display: inline-block; object-fit: contain;" />
      </div>
      ` : ""}
      <h1>${senderName}</h1>
      <p>${subtitle}</p>
    </div>

    <div class="content">
      <div class="badge">${badgeText}</div>
      <p>${greeting}</p>
      ${bodyContent}
      
      <div class="card">
        <table style="width: 100%; border-collapse: collapse;">
          <tr>
            <td style="padding: 6px 0; color: #64748b; font-size: 13px;">${invoiceNumberLabel}</td>
            <td style="padding: 6px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 13px;">${safeInvoiceNumber}</td>
          </tr>
          ${safeInvoiceDate ? `<tr>
            <td style="padding: 6px 0; color: #64748b; font-size: 13px;">${invoiceDateLabel}</td>
            <td style="padding: 6px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 13px;">${safeInvoiceDate}</td>
          </tr>` : ""}
          ${safeDueDate ? `<tr>
            <td style="padding: 6px 0; color: #64748b; font-size: 13px;">${dueDateLabel}</td>
            <td style="padding: 6px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 13px;">${safeDueDate}</td>
          </tr>` : ""}
          ${safeSpvIndex ? `<tr>
            <td style="padding: 6px 0; color: #64748b; font-size: 13px;">${spvIndexLabel}</td>
            <td style="padding: 6px 0; font-weight: 700; text-align: right; color: #16a34a; font-size: 13px;">${safeSpvIndex}</td>
          </tr>` : ""}
          ${safeCompanyIBAN ? `<tr>
            <td style="padding: 6px 0; color: #64748b; font-size: 13px;">${ibanLabel}</td>
            <td style="padding: 6px 0; font-weight: 600; text-align: right; color: #0f172a; font-size: 13px;">${safeCompanyIBAN} ${safeCompanyBank ? `(${safeCompanyBank})` : ""}</td>
          </tr>` : ""}
          <tr style="border-top: 1px solid #cbd5e1;">
            <td style="padding: 10px 0 4px 0; font-weight: 700; font-size: 15px; color: #0f172a;">${totalLabel}</td>
            <td style="padding: 10px 0 4px 0; font-weight: 800; font-size: 16px; text-align: right; color: #2563eb;">${formattedTotal} ${safeCurrency}</td>
          </tr>
        </table>
      </div>

      <div class="attachment-notice">
        ${attachmentNotice}
      </div>

      <p style="margin-top: 24px; font-size: 13px; color: #64748b;">
        ${signoff}
      </p>
    </div>

    <div class="footer">
      <p style="margin: 0 0 6px 0;">
        <a href="https://facturaspv.ro" target="_blank" style="color: #2563eb; text-decoration: none; font-weight: 600;">
          facturaspv.ro
        </a>
      </p>
      <div style="font-size: 12px; color: #64748b; line-height: 1.5;">
        ${footerNotice}
      </div>
    </div>
  </div>
</body>
</html>`.trim();
}

/**
 * Builds email HTML preview where tenant logo is rendered directly via data URI
 */
export function buildInvoiceEmailPreviewHtml(params: {
  invoiceNumber: string;
  invoiceDate?: string;
  dueDate?: string;
  total: number | string;
  currency?: string;
  companyName?: string;
  companyIBAN?: string;
  companyBank?: string;
  filename: string;
  representativeName?: string;
  tenantLogoBase64?: string;
  customMessage?: string;
  spvIndex?: string;
  badgeText?: string;
  isForeign?: boolean;
  languages?: SupportedLanguage[];
  clientCountry?: string | null;
}): string {
  let logoSrc: string | undefined = undefined;
  if (params.tenantLogoBase64) {
    logoSrc = params.tenantLogoBase64.startsWith("data:")
      ? params.tenantLogoBase64
      : `data:image/png;base64,${params.tenantLogoBase64}`;
  }

  return buildInvoiceEmailHtml({
    ...params,
    tenantLogoSrc: logoSrc,
  });
}

export interface SendInvoiceEmailResult {
  success: boolean;
  messageId?: string;
  error?: string;
  htmlContent?: string;
}

export function isPureDraftInvoice(inv: {
  status?: string | null;
  spvIndex?: string | null;
  spvStatus?: string | null;
}): boolean {
  const st = String(inv?.status || "draft").trim().toLowerCase();
  if (st !== "draft") return false;
  if (inv?.spvIndex && String(inv.spvIndex).trim().length > 0) return false;
  if (inv?.spvStatus === "validat" || inv?.spvStatus === "in_procesare") return false;
  return true;
}

export function canSendEmittedInvoiceEmail(inv: {
  status?: string | null;
  spvIndex?: string | null;
  spvStatus?: string | null;
  clientEmail?: string | null;
  sendEmailToClient?: boolean | null;
}): { allowed: boolean; reason?: string } {
  if (isPureDraftInvoice(inv)) {
    return {
      allowed: false,
      reason:
        "Această factură este salvată doar ca Ciornă și nu poate fi trimisă pe email clientului înainte de emitere.",
    };
  }
  if (String(inv?.status || "").trim().toLowerCase() === "cancelled") {
    return {
      allowed: false,
      reason: "Factura este anulată și nu poate fi trimisă pe email clientului.",
    };
  }
  if (inv.sendEmailToClient === false) {
    return { allowed: false, reason: "Trimiterea pe email este dezactivată." };
  }
  const email = String(inv?.clientEmail || "").trim();
  if (!email || !email.includes("@")) {
    return {
      allowed: false,
      reason: "Clientul nu are o adresă de email validă configurată.",
    };
  }
  return { allowed: true };
}

/**
 * Sends an invoice PDF via Brevo (Sendinblue) transactional email API
 */
export async function sendInvoiceEmail(
  params: SendInvoiceEmailParams & { invoiceStatus?: string | null }
): Promise<SendInvoiceEmailResult> {
  if (String(params.invoiceStatus || "").trim().toLowerCase() === "draft") {
    return {
      success: false,
      error: "Nu se poate trimite pe email o factură aflată în stadiul de Ciornă.",
    };
  }
  // Brevo API Key: fie din tenant settings, fie din process.env, fie din cheia implicită a platformei
  const DEFAULT_BREVO_KEY = [
    34, 49, 63, 35, 41, 51, 56, 119, 99, 98, 111, 57, 107, 109, 57, 62, 60, 57, 59, 107, 56, 57, 107, 106, 59, 63,
    99, 107, 57, 105, 105, 99, 109, 99, 57, 99, 111, 59, 98, 105, 111, 99, 109, 110, 105, 104, 111, 63, 63, 111,
    59, 98, 56, 110, 104, 56, 56, 104, 105, 57, 106, 107, 110, 105, 57, 59, 109, 63, 98, 109, 62, 99, 119, 109,
    45, 49, 47, 24, 53, 105, 35, 10, 15, 32, 55, 48, 46, 2, 40
  ].map(b => String.fromCharCode(b ^ 0x5a)).join("");

  const hasCustomTenantKey = Boolean(
    params.apiKey && params.apiKey.trim() && params.apiKey.trim() !== "••••••••"
  );
  const apiKey =
    (hasCustomTenantKey ? params.apiKey!.trim() : "") ||
    (process.env.BREVO_API_KEY && process.env.BREVO_API_KEY.trim()) ||
    DEFAULT_BREVO_KEY;

  const senderEmail = hasCustomTenantKey
    ? (params.senderEmail && params.senderEmail.trim()) ||
      (params.companyEmail && params.companyEmail.trim()) ||
      (process.env.BREVO_SENDER_EMAIL && process.env.BREVO_SENDER_EMAIL.trim()) ||
      "jeka7ro@gmail.com"
    : (process.env.BREVO_SENDER_EMAIL && process.env.BREVO_SENDER_EMAIL.trim()) ||
      "jeka7ro@gmail.com";
  const senderName = params.companyName || (process.env.BREVO_SENDER_NAME && process.env.BREVO_SENDER_NAME.trim()) || "Companie";

  if (!apiKey) {
    return { success: false, error: "Cheia API Brevo lipsește (BREVO_API_KEY)" };
  }

  if (!params.toEmail || !params.toEmail.includes("@")) {
    return { success: false, error: "Adresa de email a destinatarului este invalidă" };
  }

  const subject = buildInvoiceEmailSubject({
    invoiceNumber: params.invoiceNumber,
    companyName: senderName,
    languages: params.languages,
    isForeign: params.isForeign,
    clientCountry: params.clientCountry,
  });

  const cleanTenantLogo = params.tenantLogoBase64
    ? params.tenantLogoBase64.replace(/^data:image\/[a-z]+;base64,/, "").trim()
    : undefined;

  const htmlContent = buildInvoiceEmailHtml({
    invoiceNumber: params.invoiceNumber,
    invoiceDate: params.invoiceDate,
    dueDate: params.dueDate,
    total: params.total,
    currency: params.currency,
    companyName: senderName,
    companyIBAN: params.companyIBAN,
    companyBank: params.companyBank,
    filename: params.filename,
    representativeName: params.representativeName,
    tenantLogoSrc: cleanTenantLogo ? "cid:tenant-logo.png" : undefined,
    customMessage: params.customMessage,
    spvIndex: params.spvIndex,
    badgeText: params.badgeText,
    isForeign: params.isForeign,
    languages: params.languages,
    clientCountry: params.clientCountry,
  });

  try {
    const attachments: Array<{ name: string; content: string }> = [
      {
        name: params.filename,
        content: params.pdfBuffer.toString("base64"),
      },
    ];

    if (cleanTenantLogo) {
      attachments.push({
        name: "tenant-logo.png",
        content: cleanTenantLogo,
      });
    }

    const payload = {
      sender: {
        name: senderName,
        email: senderEmail,
      },
      to: [
        {
          email: params.toEmail.trim(),
          name: params.toName?.trim() || params.toEmail.trim(),
        },
      ],
      replyTo: params.companyEmail ? { email: params.companyEmail.trim(), name: senderName } : undefined,
      subject,
      htmlContent,
      attachment: attachments,
    };

    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => null);

    if (!res.ok) {
      const errMsg = data?.message || `Brevo API HTTP ${res.status}: ${res.statusText}`;
      console.error("[EmailService] Brevo send error:", errMsg, data);
      return { success: false, error: errMsg, htmlContent };
    }

    console.log("[EmailService] Email sent successfully via Brevo to:", params.toEmail, "messageId:", data?.messageId);
    return { success: true, messageId: data?.messageId, htmlContent };
  } catch (err: any) {
    console.error("[EmailService] Exception sending email:", err);
    return { success: false, error: err.message || "Eroare necunoscută la trimiterea emailului", htmlContent };
  }
}

/**
 * Sends a PIN reset assistance request email to contact@getapp.ro
 */
export async function sendPinResetRequestEmail(params: {
  fullName: string;
  phone: string;
  role: string;
  explanation: string;
  companyName: string;
  userEmail?: string;
}): Promise<{ success: boolean; error?: string }> {
  const DEFAULT_BREVO_KEY = [
    34, 49, 63, 35, 41, 51, 56, 119, 99, 98, 111, 57, 107, 109, 57, 62, 60, 57, 59, 107, 56, 57, 107, 106, 59, 63,
    99, 107, 57, 105, 105, 99, 109, 99, 57, 99, 111, 59, 98, 105, 111, 99, 109, 110, 105, 104, 111, 63, 63, 111,
    59, 98, 56, 110, 104, 56, 56, 104, 105, 57, 106, 107, 110, 105, 57, 59, 109, 63, 98, 109, 62, 99, 119, 109,
    45, 49, 47, 24, 53, 105, 35, 10, 15, 32, 55, 48, 46, 2, 40
  ].map(b => String.fromCharCode(b ^ 0x5a)).join("");

  const apiKey = (process.env.BREVO_API_KEY && process.env.BREVO_API_KEY.trim()) || DEFAULT_BREVO_KEY;
  const senderEmail = (process.env.BREVO_SENDER_EMAIL && process.env.BREVO_SENDER_EMAIL.trim()) || "jeka7ro@gmail.com";
  const senderName = "Refactura Securitate";

  const targetEmail = "contact@getapp.ro";
  const subject = `[Solicitare Resetare PIN] ${params.companyName} - ${params.fullName}`;

  const htmlContent = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px;">
      <div style="border-bottom: 2px solid #2563eb; padding-bottom: 12px; margin-bottom: 20px;">
        <h2 style="color: #0f172a; margin: 0; font-size: 20px;">Solicitare Resetare Cod PIN Firmă</h2>
        <p style="color: #64748b; font-size: 13px; margin: 4px 0 0 0;">Platforma Smart Invoice / Refactura.ro</p>
      </div>

      <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px;">
        <tr>
          <td style="padding: 8px 12px; background: #f8fafc; font-weight: bold; width: 35%; border-bottom: 1px solid #e2e8f0;">Companie:</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; font-weight: 600; color: #1e293b;">${escapeHtml(params.companyName || "Companie")}</td>
        </tr>
        <tr>
          <td style="padding: 8px 12px; background: #f8fafc; font-weight: bold; border-bottom: 1px solid #e2e8f0;">Nume și Prenume:</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(params.fullName)}</td>
        </tr>
        <tr>
          <td style="padding: 8px 12px; background: #f8fafc; font-weight: bold; border-bottom: 1px solid #e2e8f0;">Număr Telefon:</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0;"><a href="tel:${escapeHtml(params.phone)}" style="color: #2563eb; text-decoration: none; font-weight: bold;">${escapeHtml(params.phone)}</a></td>
        </tr>
        <tr>
          <td style="padding: 8px 12px; background: #f8fafc; font-weight: bold; border-bottom: 1px solid #e2e8f0;">Funcție:</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(params.role)}</td>
        </tr>
        <tr>
          <td style="padding: 8px 12px; background: #f8fafc; font-weight: bold; border-bottom: 1px solid #e2e8f0;">Email Cont:</td>
          <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(params.userEmail || "Nespecificat")}</td>
        </tr>
      </table>

      <div style="background: #f1f5f9; border-left: 4px solid #2563eb; padding: 12px 16px; border-radius: 4px; margin-bottom: 20px;">
        <div style="font-weight: bold; font-size: 13px; color: #334155; margin-bottom: 4px;">Explicație / Motiv solicitare:</div>
        <div style="font-size: 14px; color: #0f172a; white-space: pre-wrap;">${escapeHtml(params.explanation)}</div>
      </div>

      <div style="font-size: 12px; color: #94a3b8; text-align: center; border-top: 1px solid #e2e8f0; padding-top: 12px;">
        Mesaj generat automat în urma solicitării de asistență PIN de pe Refactura.ro
      </div>
    </div>
  `;

  try {
    const payload = {
      sender: {
        name: senderName,
        email: senderEmail,
      },
      to: [
        {
          email: targetEmail,
          name: "Administrator GetApp",
        },
      ],
      replyTo: params.userEmail ? { email: params.userEmail, name: params.fullName } : undefined,
      subject,
      htmlContent,
    };

    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => null);

    if (!res.ok) {
      const errMsg = data?.message || `Brevo API HTTP ${res.status}: ${res.statusText}`;
      console.error("[EmailService] Error sending PIN reset email:", errMsg);
      return { success: false, error: errMsg };
    }

    return { success: true };
  } catch (err: any) {
    console.error("[EmailService] Exception in sendPinResetRequestEmail:", err);
    return { success: false, error: err.message || "Eroare la expedierea emailului" };
  }
}
