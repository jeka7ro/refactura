/**
 * PDF HTTP Route — /api/pdf/reinvoice/:id
 * Generează PDF-ul re-facturii direct și îl returnează ca stream HTTP.
 * Poate fi deschis în browser (previzualizare) sau descărcat.
 */
import { Router, type Request, type Response } from "express";
import fs from "fs";
import path from "path";
import { generateReInvoicePDF, attachSafeRobotoFonts } from "./pdf";
import { translateProductDescription } from "./invoiceTranslator";
import { requirePdfAccess, resolveRequestTenant } from "./fileAuth";
import { readStoredFileBuffer, guessMimeTypeFromName } from "./fileStore";

function safeHeaderFilename(raw: string): string {
  return String(raw).replace(/["\r\n]/g, "_");
}

function isExistingRegularFile(candidatePath: string): boolean {
  try {
    return fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function streamFileSafely(filePath: string, res: Response): void {
  const stream = fs.createReadStream(filePath);
  stream.on("error", (err: any) => {
    console.error("[PDF File Stream Error]:", err?.message || err);
    if (!res.headersSent) {
      res.status(404).json({ error: "Fișierul nu poate fi citit." });
    } else {
      try {
        res.end();
      } catch {}
    }
  });
  res.on("close", () => {
    try {
      stream.destroy();
    } catch {}
  });
  stream.pipe(res);
}

function normalizeSupplierCui(raw?: string | null): string {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/^RO/i, "")
    .replace(/[^A-Z0-9]/g, "");
}

function isNonRomanianClient(country?: string | null, cui?: string | null): boolean {
  const c = (country || "").trim().toUpperCase();
  const cleanCui = (cui || "").trim().toUpperCase();
  const cuiPrefix = cleanCui.match(/^([A-Z]{2})/)?.[1] || "";
  if (c && c !== "RO" && c !== "ROMANIA" && c !== "ROMÂNIA") return true;
  if (cuiPrefix && cuiPrefix !== "RO") return true;
  return false;
}

function isPathWithinAllowedDirs(candidatePath: string, allowedDirs: string[]): boolean {
  const resolved = path.resolve(candidatePath);
  return allowedDirs.some((dir) => {
    const base = path.resolve(dir);
    return resolved.startsWith(base + path.sep);
  });
}

const THEME_MAP: Record<string, string> = {
  blue: "#2563eb",
  teal: "#0d9488",
  green: "#16a34a",
  rose: "#e11d48",
  violet: "#7c3aed",
  navy: "#003366",
};
import { getDb } from "./db";
import { tenants } from "../drizzle/schema";
import { eq, sql, and } from "drizzle-orm";

import { unitLabel } from "../shared/unitLabels";
function getXmlText(node: any, fallback = ""): string {
  if (node === null || node === undefined) return fallback;
  if (typeof node === "string") return node.trim() || fallback;
  if (typeof node === "number") return String(node);
  if (typeof node === "object") {
    if (node["#text"] !== undefined) return String(node["#text"]).trim() || fallback;
    if (node["_text"] !== undefined) return String(node["_text"]).trim() || fallback;
  }
  const str = String(node).trim();
  return str === "[object Object]" ? fallback : (str || fallback);
}

function parseXmlNumber(node: any, fallback = 0): number {
  if (node === null || node === undefined) return fallback;
  if (typeof node === "number") return isNaN(node) ? fallback : node;
  if (typeof node === "object") {
    if (node["#text"] !== undefined) return parseXmlNumber(node["#text"], fallback);
    if (node["_text"] !== undefined) return parseXmlNumber(node["_text"], fallback);
    if (node["text"] !== undefined) return parseXmlNumber(node["text"], fallback);
    return fallback;
  }
  const str = String(node).trim().replace(",", ".");
  const num = parseFloat(str);
  return isNaN(num) ? fallback : num;
}



export function registerPdfRoute(app: any) {
  const router = Router();
  // Securitate: toate PDF-urile cer autentificare și aparțin firmei utilizatorului
  router.use(requirePdfAccess);

  // GET /api/pdf/contract/:id?download=1 — Contract comercial / Act Adițional PDF
  router.get("/contract/:id", async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id, 10);
      if (isNaN(id) || id <= 0) {
        res.status(400).json({ error: "ID contract invalid." });
        return;
      }
      const tenantId = resolveRequestTenant(req);
      if (!tenantId) {
        res.status(401).json({ error: "Sesiune invalidă." });
        return;
      }
      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "Baza de date nu este disponibilă." });
        return;
      }
      const { generateContractOrAddendumPdfBuffer } = await import(
        "./tariffContractAddendumService"
      );
      const { buffer, filename } = await generateContractOrAddendumPdfBuffer(
        db,
        tenantId,
        id
      );
      const isDownload = req.query.download === "1";
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(filename)}"`
      );
      res.setHeader("Content-Length", buffer.length);
      res.send(buffer);
    } catch (err: any) {
      const status =
        err?.code === "NOT_FOUND"
          ? 404
          : err?.code === "FORBIDDEN"
            ? 403
            : 500;
      res
        .status(status)
        .json({ error: err?.message || "Eroare la generarea PDF-ului." });
    }
  });

  // GET /api/pdf/reinvoice/:id?download=1
  // Returnează PDF ca stream. download=1 → attachment, altfel inline (previzualizare)
  router.get("/reinvoice/:id", async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ error: "ID invalid" });
        return;
      }

      // Obținem sesiunea din cookie (dacă există) — fără auth strict pt simplitate
      // Fetch re-invoice from DB direct
      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "DB unavailable" });
        return;
      }

      // Import schema
      const { reInvoices, reInvoiceLines } = await import("../drizzle/schema");
      const { eq, and } = await import("drizzle-orm");

      const [ri] = await db
        .select()
        .from(reInvoices)
        .where(eq(reInvoices.id, id));
      if (!ri) {
        res.status(404).json({ error: "Re-factura nu a fost găsită" });
        return;
      }

      // Fetch lines
      const lines = await db
        .select()
        .from(reInvoiceLines)
        .where(eq(reInvoiceLines.reInvoiceId, id));

      // Fetch tenant settings
      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, ri.tenantId));
      let settings: any = {};
      try {
        settings = JSON.parse(tenant?.settings || "{}");
      } catch {}

      const isDownload = req.query.download === "1";
      const filename = `${ri.number || `RF-${id}`}.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(filename)}"`
      );

      let logoBase64 = settings.logoBase64 || undefined;
      let logoHasBackground = Boolean(settings.logoHasBackground);
      let logoBgColor = settings.logoBgColor || "#0f172a";
      let themeColor = settings.themeColor || (settings.theme && THEME_MAP[settings.theme]) || "#2563eb";

      let riClientCountry: string | null = (ri as any).clientCountry || null;
      if (!riClientCountry && ri.clientId) {
        const { clients } = await import("../drizzle/schema");
        const [riClient] = await db
          .select({ country: clients.country })
          .from(clients)
          .where(and(eq(clients.id, ri.clientId), eq(clients.tenantId, ri.tenantId)));
        riClientCountry = riClient?.country || null;
      }
      const isForeign = isNonRomanianClient(riClientCountry, ri.clientCUI);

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
        tenantId: ri.tenantId,
        number: ri.number || `RF-${id}`,
        date: ri.issueDate || new Date().toISOString().split("T")[0],
        dueDate: ri.dueDate || "",
        clientName: ri.clientName || "",
        clientCUI: ri.clientCUI || "",
        clientAddress: ri.clientAddress || "",
        clientCity: ri.clientCity || "",
        clientCounty: "",
        clientCountry: (ri as any).clientCountry || "",
        clientEmail: ri.clientEmail || "",
        clientPhone: ri.clientPhone || "",
        companyName: tenant?.name || "",
        companyCUI: tenant?.cui || "",
        companyAddress: tenant?.address || "",
        companyCity: settings.city || "",
        companyCounty: settings.county || "",
        companyCountry: settings.country || "RO",
        companyEmail: tenant?.email || "",
        companyPhone: tenant?.phone || "",
        companyIBAN: settings.iban || "",
        companyBank: settings.bank || "",
        logoBase64: logoBase64 || undefined,
        logoHasBackground,
        logoBgColor,
        logoSubtitle:
          Number(ri.tenantId) === 1
            ? settings.logoSubtitle || "www.getapp.ro"
            : settings.logoSubtitle || undefined,
        themeColor,
        template: settings.invoiceTemplate === "modern" ? "classic" : (settings.invoiceTemplate || "classic"),
        lines: translatedLines,
        subtotal: parseFloat(ri.subtotal || "0"),
        totalVAT: parseFloat(ri.totalVAT || "0"),
        total: parseFloat(ri.total || "0"),
        currency: ri.currency || "RON",
        notes: ri.notes || undefined,
        spvIndex: ri.spvIndex || undefined,
      });

      pdfStream.on("error", (err: any) => {
        if (!res.headersSent) res.status(500).json({ error: err.message });
      });
      res.on("close", () => {
        try {
          pdfStream.destroy?.();
        } catch {}
      });
      pdfStream.pipe(res);
    } catch (e: any) {
      console.error("[PDF Route] Error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
    }
  });

  // GET /api/pdf/archive/:id — Convert stored XML to PDF on-the-fly via ANAF
  router.get("/archive/:id", async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ error: "ID invalid" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "DB unavailable" });
        return;
      }

      const { invoiceArchive, integrations } =
        await import("../drizzle/schema");
      const { and: andOp } = await import("drizzle-orm");
      const [inv] = await db
        .select()
        .from(invoiceArchive)
        .where(eq(invoiceArchive.id, id));
      if (!inv) {
        res.status(404).json({ error: "Factura nu a fost găsită" });
        return;
      }

      if (
        !inv.isRead &&
        inv.direction !== "out" &&
        req.query.bulk !== "1" &&
        (req as any).fileAuth?.role !== "accountant"
      ) {
        await db
          .update(invoiceArchive)
          .set({ isRead: true, viewedAt: new Date() })
          .where(
            andOp(
              eq(invoiceArchive.id, inv.id),
              eq(invoiceArchive.tenantId, inv.tenantId)
            )
          )
          .catch(() => {});
      }

      let xmlContent = inv.rawXml;

      // If rawXml missing, try to re-download from SPV
      if (!xmlContent && inv.source === "spv_anaf" && inv.fileName) {
        console.log(
          `[PDF Archive] rawXml missing for ${inv.invoiceNumber}, attempting re-download...`
        );

        // Extract download ID from fileName (format: SPV_<downloadId>.zip)
        const match = inv.fileName.match(/SPV_(\d+)\.zip/);
        if (match) {
          const downloadId = match[1];

          // Get SPV access token
          const { getValidSpvToken } = await import("./anafApi");
          const tokenData = await getValidSpvToken(inv.tenantId);

          if (tokenData?.token) {
            try {
              const AdmZip = (await import("adm-zip")).default;
              const zipRes = await fetch(
                `https://api.anaf.ro/prod/FCTEL/rest/descarcare?id=${downloadId}`,
                {
                  headers: { Authorization: `Bearer ${tokenData.token}` },
                  signal: AbortSignal.timeout(30000),
                }
              );

              if (zipRes.ok) {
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
                  xmlContent = xmlEntry.getData().toString("utf8");
                  // Store it for future use
                  await db
                    .update(invoiceArchive)
                    .set({ rawXml: xmlContent })
                    .where(eq(invoiceArchive.id, id));
                  console.log(
                    `[PDF Archive] Re-downloaded and stored XML for ${inv.invoiceNumber}`
                  );
                }
              }
            } catch (dlErr: any) {
              console.error(
                `[PDF Archive] Re-download failed: ${dlErr.message}`
              );
            }
          }
        }
      }

      if (!xmlContent && inv.fileUrl && inv.fileUrl !== "spv_import") {
        const rawFileUrl = String(inv.fileUrl).trim();
        if (!rawFileUrl.includes("..") && !rawFileUrl.includes("\0")) {
          const allowedInvoiceDirs = [
            path.resolve(process.cwd(), "dist", "public", "uploads", "invoices"),
            path.resolve(process.cwd(), "client", "public", "uploads", "invoices"),
            path.resolve(process.cwd(), "public", "uploads", "invoices"),
            path.resolve(process.cwd(), "uploads", "invoices"),
          ];
          const relativePath = rawFileUrl.replace(/^\//, "");
          const candidates = [
            path.resolve(process.cwd(), "dist", "public", relativePath),
            path.resolve(process.cwd(), "client", "public", relativePath),
            path.resolve(process.cwd(), "public", relativePath),
            path.resolve(process.cwd(), relativePath),
          ];
          for (const p of candidates) {
            const pBase = path.basename(p);
            const prefixOk =
              !inv.tenantId ||
              !/^t\d+-/.test(pBase) ||
              pBase.startsWith(`t${inv.tenantId}-`);
            if (
              prefixOk &&
              isPathWithinAllowedDirs(p, allowedInvoiceDirs) &&
              isExistingRegularFile(p)
            ) {
              const ext = path.extname(p).toLowerCase();
              const mimeMap: Record<string, string> = {
                ".pdf": "application/pdf",
                ".png": "image/png",
                ".jpg": "image/jpeg",
                ".jpeg": "image/jpeg",
                ".webp": "image/webp",
                ".xml": "application/xml",
              };
              const contentType = mimeMap[ext] || "application/octet-stream";
              const isDownload =
                req.query.download === "1" ||
                req.query.download === "true" ||
                contentType === "application/octet-stream";
              const dlName =
                inv.fileName ||
                `Factura_${(inv.invoiceNumber || String(inv.id)).replace(/[^a-zA-Z0-9._-]/g, "_")}${ext || ".pdf"}`;
              res.setHeader("Content-Type", contentType);
              res.setHeader(
                "Content-Disposition",
                `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(dlName)}"`
              );
              streamFileSafely(p, res);
              return;
            }
          }

          if (inv.tenantId) {
            const stored = await readStoredFileBuffer({
              tenantId: Number(inv.tenantId),
              fileUrl: rawFileUrl,
              cacheDirs: [allowedInvoiceDirs[0], allowedInvoiceDirs[1]],
            });
            if (stored) {
              const ext = path.extname(stored.fileName || rawFileUrl).toLowerCase();
              const contentType = stored.mimeType || guessMimeTypeFromName(stored.fileName || rawFileUrl);
              const isDownload =
                req.query.download === "1" ||
                req.query.download === "true" ||
                contentType === "application/octet-stream";
              const dlName =
                inv.fileName ||
                stored.fileName ||
                `Factura_${(inv.invoiceNumber || String(inv.id)).replace(/[^a-zA-Z0-9._-]/g, "_")}${ext || ".pdf"}`;
              res.setHeader("Content-Type", contentType);
              res.setHeader(
                "Content-Disposition",
                `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(dlName)}"`
              );
              res.send(stored.buffer);
              return;
            }
          }
        }
      }

      if (!xmlContent) {
        res.status(404).json({
          error:
            "XML-ul original nu este disponibil. Mergi la Integrări → SPV → Sincronizează pentru a re-descărca facturile.",
        });
        return;
      }

      // Parse XML internally instead of calling ANAF
      const { XMLParser } = await import("fast-xml-parser");
      const parser = new XMLParser({ numberParseOptions: { leadingZeros: false, hex: false, eNotation: false },
        ignoreAttributes: false,
        attributeNamePrefix: "@_",
      });
      const parsed = parser.parse(xmlContent);
      const invoiceObj = parsed.Invoice || parsed.CreditNote || parsed["ubl:Invoice"] || parsed["ubl:CreditNote"] || parsed[Object.keys(parsed)[0]];

      if (!invoiceObj) {
        res.status(500).json({
          error:
            "Invalid SPV XML format: neither Invoice nor CreditNote found.",
        });
        return;
      }

      const isCreditNote = !!(
        parsed.CreditNote ||
        parsed["ubl:CreditNote"] ||
        invoiceObj["cbc:CreditNoteTypeCode"] ||
        invoiceObj["CreditNoteTypeCode"] ||
        String(invoiceObj["cbc:InvoiceTypeCode"] || invoiceObj["InvoiceTypeCode"] || "").trim() === "381"
      );

      // Default logo string for the text-based layout
      let logoBase64 = "DEFAULT_TEXT_LOGO";
      let logoHasBackground = false;
      let logoBgColor = "#0f172a";
      let archiveLogoSubtitle: string | undefined = undefined;
      let themeColor = "#2563eb";
      try {
        const { tenants } = await import("../drizzle/schema");
        const [tenant] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, inv.tenantId));
        if (tenant?.settings) {
          const settings = JSON.parse(tenant.settings);
          if (settings.logoBase64) logoBase64 = settings.logoBase64;
          if (settings.logoHasBackground !== undefined) logoHasBackground = Boolean(settings.logoHasBackground);
          if (settings.logoBgColor) logoBgColor = settings.logoBgColor;
          archiveLogoSubtitle =
            Number(inv.tenantId) === 1
              ? settings.logoSubtitle || "www.getapp.ro"
              : settings.logoSubtitle || undefined;
          if (settings.themeColor) themeColor = settings.themeColor;
          else if (settings.theme && THEME_MAP[settings.theme]) themeColor = THEME_MAP[settings.theme];
        } else if (Number(inv.tenantId) === 1) {
          archiveLogoSubtitle = "www.getapp.ro";
        }
      } catch (_) {}



      const direction = inv.direction; // 'in' or 'out'
      const supplierParty =
        invoiceObj["cac:AccountingSupplierParty"]?.["cac:Party"] ||
        invoiceObj["AccountingSupplierParty"]?.["Party"];
      const customerParty =
        invoiceObj["cac:AccountingCustomerParty"]?.["cac:Party"] ||
        invoiceObj["AccountingCustomerParty"]?.["Party"];

      const firstXmlItem = (v: any) => (Array.isArray(v) ? v[0] : v);
      const extractPartyCuiSafe = (party: any): string => {
        if (!party || typeof party !== "object") return "";
        const taxSchemes = party["cac:PartyTaxScheme"] ?? party["PartyTaxScheme"];
        const taxArr = Array.isArray(taxSchemes) ? taxSchemes : taxSchemes ? [taxSchemes] : [];
        for (const ts of taxArr) {
          const cid = getXmlText(ts?.["cac:CompanyID"] ?? ts?.["cbc:CompanyID"] ?? ts?.["CompanyID"]);
          if (cid) return cid;
        }
        const legals = party["cac:PartyLegalEntity"] ?? party["PartyLegalEntity"];
        const legArr = Array.isArray(legals) ? legals : legals ? [legals] : [];
        for (const le of legArr) {
          const cid = getXmlText(le?.["cbc:CompanyID"] ?? le?.["CompanyID"]);
          if (cid) return cid;
        }
        return "";
      };

      const extractPartyDetails = (party: any) => ({
        name:
          getXmlText(firstXmlItem(party?.["cac:PartyName"])?.["cbc:Name"]) ||
          getXmlText(firstXmlItem(party?.["PartyName"])?.["Name"]) ||
          getXmlText(firstXmlItem(party?.["cac:PartyLegalEntity"])?.["cbc:RegistrationName"]) ||
          getXmlText(firstXmlItem(party?.["PartyLegalEntity"])?.["RegistrationName"]) ||
          "",
        cui: extractPartyCuiSafe(party),
        address:
          getXmlText(party?.["cac:PostalAddress"]?.["cbc:StreetName"]) ||
          getXmlText(party?.["PostalAddress"]?.["StreetName"]),
        city:
          getXmlText(party?.["cac:PostalAddress"]?.["cbc:CityName"]) ||
          getXmlText(party?.["PostalAddress"]?.["CityName"]),
        county:
          getXmlText(party?.["cac:PostalAddress"]?.["cbc:CountrySubentity"]) ||
          getXmlText(party?.["PostalAddress"]?.["CountrySubentity"]),
        country:
          getXmlText(party?.["cac:PostalAddress"]?.["cac:Country"]?.["cbc:IdentificationCode"]) ||
          getXmlText(party?.["PostalAddress"]?.["Country"]?.["IdentificationCode"]) ||
          getXmlText(party?.["cac:PostalAddress"]?.["cac:Country"]?.["cbc:Name"]) ||
          getXmlText(party?.["PostalAddress"]?.["Country"]?.["Name"]) ||
          "",
        email:
          getXmlText(party?.["cac:Contact"]?.["cbc:ElectronicMail"]) ||
          getXmlText(party?.["Contact"]?.["ElectronicMail"]),
        phone:
          getXmlText(party?.["cac:Contact"]?.["cbc:Telephone"]) ||
          getXmlText(party?.["Contact"]?.["Telephone"]),
        iban: "",
      });

      const supplierDetails = extractPartyDetails(supplierParty);
      const customerDetails = extractPartyDetails(customerParty);

      // Extract real IBAN and Bank from PaymentMeans
      let supplierIban = "";
      let supplierBank = "";
      const rawPm = invoiceObj["cac:PaymentMeans"] || invoiceObj["PaymentMeans"];
      const pmList = Array.isArray(rawPm) ? rawPm : (rawPm ? [rawPm] : []);
      for (const pm of pmList) {
        const acc = pm?.["cac:PayeeFinancialAccount"] || pm?.["PayeeFinancialAccount"];
        if (acc) {
          const accId = getXmlText(acc["cbc:ID"] || acc["ID"]);
          if (accId && accId.length > 5 && !accId.toUpperCase().includes("VAT")) {
            supplierIban = accId;
            supplierBank =
              getXmlText(acc["cbc:Name"] || acc["Name"]) ||
              getXmlText(
                acc["cac:FinancialInstitutionBranch"]?.["cac:FinancialInstitution"]?.[
                  "cbc:Name"
                ] ||
                acc["FinancialInstitutionBranch"]?.["FinancialInstitution"]?.[
                  "Name"
                ]
              ) ||
              "";
            break;
          }
        }
      }

      // If no IBAN in XML and this is an outgoing invoice of our own tenant, fall back to our tenant's IBAN
      if (!supplierIban && inv.direction === "out") {
        const { tenants } = await import("../drizzle/schema");
        const [supTenant] = await db
          .select()
          .from(tenants)
          .where(eq(tenants.id, inv.tenantId));
        if (supTenant?.settings) {
          try {
            const parsedSettings = JSON.parse(supTenant.settings);
            if (parsedSettings.iban && String(parsedSettings.iban).length > 8) {
              supplierIban = String(parsedSettings.iban);
              supplierBank = String(parsedSettings.bank || "");
            }
          } catch {}
        }
      }

      const docCurrency = getXmlText(
        invoiceObj["cbc:DocumentCurrencyCode"] || invoiceObj["DocumentCurrencyCode"],
        inv.currency || "RON"
      ).toUpperCase();
      const legalTotal = invoiceObj["cac:LegalMonetaryTotal"] || invoiceObj["LegalMonetaryTotal"];
      const taxTotal = invoiceObj["cac:TaxTotal"] || invoiceObj["TaxTotal"];
      const taxTotalArr = Array.isArray(taxTotal) ? taxTotal : (taxTotal ? [taxTotal] : []);
      const taxTotalObj =
        taxTotalArr.find((tt: any) => {
          const ta = tt?.["cbc:TaxAmount"] ?? tt?.["TaxAmount"];
          const curAttr = String(ta?.["@_currencyID"] || "").trim().toUpperCase();
          return curAttr === docCurrency;
        }) || taxTotalArr[0];

      let subtotal = parseXmlNumber(
        legalTotal?.["cbc:TaxExclusiveAmount"] ??
          legalTotal?.["TaxExclusiveAmount"] ??
          legalTotal?.["cbc:LineExtensionAmount"] ??
          legalTotal?.["LineExtensionAmount"],
        0
      );
      let totalVAT = parseXmlNumber(
        taxTotalObj?.["cbc:TaxAmount"] ?? taxTotalObj?.["TaxAmount"],
        0
      );
      let total = parseXmlNumber(
        legalTotal?.["cbc:TaxInclusiveAmount"] ??
          legalTotal?.["TaxInclusiveAmount"] ??
          legalTotal?.["cbc:PayableAmount"] ??
          legalTotal?.["PayableAmount"],
        0
      );

      // If CreditNote, ensure negative totals
      if (isCreditNote) {
        if (subtotal > 0) subtotal = -subtotal;
        if (totalVAT > 0) totalVAT = -totalVAT;
        if (total > 0) total = -total;
      }

      // Reverse charge / Tax exemption detection
      const taxSubtotal = taxTotalObj?.["cac:TaxSubtotal"] || taxTotalObj?.["TaxSubtotal"];
      const taxSubtotalArr = Array.isArray(taxSubtotal) ? taxSubtotal : (taxSubtotal ? [taxSubtotal] : []);
      let isReverseCharge = false;
      let taxExemptionReason = "";
      for (const st of taxSubtotalArr) {
        const cat = st?.["cac:TaxCategory"] || st?.["TaxCategory"];
        const catId = String(cat?.["cbc:ID"] ?? cat?.["ID"] ?? "").trim().toUpperCase();
        const reason = String(cat?.["cbc:TaxExemptionReason"] ?? cat?.["TaxExemptionReason"] ?? "").trim();
        const reasonCode = String(cat?.["cbc:TaxExemptionReasonCode"] ?? cat?.["TaxExemptionReasonCode"] ?? "").trim().toUpperCase();
        if (catId === "AE" || reasonCode === "VATEX-EU-AE" || /taxare\s*invers/i.test(reason)) {
          isReverseCharge = true;
          taxExemptionReason = reason || "Taxare inversă conform art. 331 Codul Fiscal";
          break;
        }
      }

      let xmlLines =
        invoiceObj["cac:InvoiceLine"] ||
        invoiceObj["cac:CreditNoteLine"] ||
        invoiceObj["InvoiceLine"] ||
        invoiceObj["CreditNoteLine"] ||
        [];
      if (!Array.isArray(xmlLines)) xmlLines = [xmlLines];

      if (!isReverseCharge) {
        for (const line of xmlLines) {
          const item = line["cac:Item"] || line["Item"];
          const taxCat = item?.["cac:ClassifiedTaxCategory"] || item?.["ClassifiedTaxCategory"];
          const taxCatObj = Array.isArray(taxCat) ? taxCat[0] : taxCat;
          const catId = String(taxCatObj?.["cbc:ID"] ?? taxCatObj?.["ID"] ?? "").trim().toUpperCase();
          if (catId === "AE") {
            isReverseCharge = true;
            taxExemptionReason = "Taxare inversă conform art. 331 Codul Fiscal";
            break;
          }
        }
      }

      const isZeroVatInvoice =
        isReverseCharge ||
        totalVAT === 0 ||
        (subtotal !== 0 && Math.abs(subtotal - total) < 0.02);

      const lines = xmlLines.map((line: any) => {
        const item = line["cac:Item"] || line["Item"];
        const price = line["cac:Price"] || line["Price"];
        const taxCategory = item?.["cac:ClassifiedTaxCategory"] || item?.["ClassifiedTaxCategory"];
        const taxCategoryObj = Array.isArray(taxCategory) ? taxCategory[0] : taxCategory;

        const rawQty = parseXmlNumber(
          line["cbc:InvoicedQuantity"] ??
            line["InvoicedQuantity"] ??
            line["cbc:CreditedQuantity"] ??
            line["CreditedQuantity"],
          1
        );
        const rawUnitPrice = parseXmlNumber(
          price?.["cbc:PriceAmount"] ?? price?.["PriceAmount"],
          0
        );
        const rawTotal = parseXmlNumber(
          line["cbc:LineExtensionAmount"] ?? line["LineExtensionAmount"],
          rawQty * rawUnitPrice
        );

        const rawPercent =
          taxCategoryObj?.["cbc:Percent"] ?? taxCategoryObj?.["Percent"];
        const categoryId = String(
          taxCategoryObj?.["cbc:ID"] ?? taxCategoryObj?.["ID"] ?? ""
        ).trim().toUpperCase();
        const isZeroCategory = ["O", "E", "Z", "AE", "K", "G"].includes(categoryId);

        let vatRate = 0;
        if (isZeroVatInvoice || isZeroCategory) {
          vatRate = 0;
        } else if (rawPercent !== undefined && rawPercent !== null && rawPercent !== "") {
          vatRate = parseXmlNumber(rawPercent, 0);
        } else if (subtotal > 0 && totalVAT > 0) {
          vatRate = Math.round((totalVAT / subtotal) * 100);
        } else {
          vatRate = isZeroVatInvoice ? 0 : 21;
        }

        // If CreditNote, ensure negative values
        const quantity = isCreditNote && rawQty > 0 ? -rawQty : rawQty;
        const lineTotal = isCreditNote && rawTotal > 0 ? -rawTotal : rawTotal;

        const rawDesc = getXmlText(
          item?.["cbc:Name"] ||
            item?.["Name"] ||
            item?.["cbc:Description"] ||
            item?.["Description"],
          "Articol"
        );
        const cleanDesc = rawDesc
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'");

        return {
          description: cleanDesc,
          quantity,
          unitPrice: rawUnitPrice,
          unit: unitLabel(
            String(
              line["cbc:InvoicedQuantity"]?.["@_unitCode"] ||
                line["InvoicedQuantity"]?.["@_unitCode"] ||
                line["cbc:CreditedQuantity"]?.["@_unitCode"] ||
                line["CreditedQuantity"]?.["@_unitCode"] ||
                "buc"
            )
          ),
          vatRate,
          total: lineTotal,
        };
      });

      // Extragere deduceri și taxe suplimentare (cac:AllowanceCharge)
      let xmlAllowances =
        invoiceObj["cac:AllowanceCharge"] ||
        invoiceObj["AllowanceCharge"] ||
        [];
      if (!Array.isArray(xmlAllowances)) xmlAllowances = [xmlAllowances];

      const allowanceLines = xmlAllowances.map((ac: any) => {
        const isCharge = String(
          ac["cbc:ChargeIndicator"] ?? ac["ChargeIndicator"] ?? "false"
        ).toLowerCase() === "true";

        const rawReason = getXmlText(
          ac["cbc:AllowanceChargeReason"] || ac["AllowanceChargeReason"],
          isCharge ? "Taxă suplimentară" : "Deducere / Rabat"
        );
        const reasonCode = getXmlText(
          ac["cbc:AllowanceChargeReasonCode"] || ac["AllowanceChargeReasonCode"],
          ""
        );
        const percent = ac["cbc:MultiplierFactorNumeric"] ?? ac["MultiplierFactorNumeric"];
        const amount = parseXmlNumber(ac["cbc:Amount"] ?? ac["Amount"], 0);

        let desc = rawReason;
        if (!isCharge) {
          desc = percent ? `Deducere / Rabat (${percent}%): ${rawReason}` : `Deducere / Rabat: ${rawReason}`;
        } else {
          desc = reasonCode ? `Taxă suplimentară: ${rawReason} (${reasonCode})` : `Taxă suplimentară: ${rawReason}`;
        }

        const signedAmount = isCharge ? Math.abs(amount) : -Math.abs(amount);

        const acTaxCat = ac["cac:TaxCategory"] || ac["TaxCategory"];
        const acCatId = String(acTaxCat?.["cbc:ID"] ?? acTaxCat?.["ID"] ?? "").trim().toUpperCase();
        const acPercent = acTaxCat?.["cbc:Percent"] ?? acTaxCat?.["Percent"];
        const isAcZero = isZeroVatInvoice || ["O", "E", "Z", "AE", "K", "G"].includes(acCatId);
        const acVatRate = isAcZero ? 0 : (acPercent !== undefined ? parseXmlNumber(acPercent, 0) : 0);

        return {
          description: desc,
          quantity: 1,
          unitPrice: signedAmount,
          unit: isCharge ? "serv" : "buc",
          vatRate: acVatRate,
          total: signedAmount,
        };
      });

      const allLines = [...lines, ...allowanceLines];

      // Extragere număr index SPV
      let spvIndex: string | null = (inv as any).spvIndex || null;
      if (!spvIndex && inv.notes) {
        const m = inv.notes.match(/Index(?:\s*SPV|\s*încărcare)?\s*:?\s*(\d+)/i);
        if (m) spvIndex = m[1];
      }
      if (!spvIndex && inv.invoiceNumber) {
        const { emittedInvoices } = await import("../drizzle/schema");
        const cleanInvNum = String(inv.invoiceNumber).replace(/[^a-zA-Z0-9]/g, "");
        const [emitted] = await db
          .select({ spvIndex: emittedInvoices.spvIndex })
          .from(emittedInvoices)
          .where(
            and(
              eq(emittedInvoices.tenantId, inv.tenantId),
              sql`REPLACE(REPLACE(${emittedInvoices.number}, '-', ''), ' ', '') = ${cleanInvNum}`,
              sql`${emittedInvoices.spvIndex} IS NOT NULL`
            )
          );
        if (emitted?.spvIndex) spvIndex = emitted.spvIndex;
      }
      if (!spvIndex && inv.fileName && inv.direction !== "in") {
        const m = inv.fileName.match(/SPV_(\d+)/i);
        if (m) spvIndex = m[1];
      }

      const pdfData = {
        tenantId: inv.tenantId,
        number: getXmlText(invoiceObj["cbc:ID"] || invoiceObj["ID"], inv.invoiceNumber || ""),
        date: getXmlText(invoiceObj["cbc:IssueDate"] || invoiceObj["IssueDate"], inv.issueDate || ""),
        dueDate: getXmlText(
          invoiceObj["cbc:DueDate"] || invoiceObj["DueDate"],
          getXmlText(invoiceObj["cbc:IssueDate"] || invoiceObj["IssueDate"], inv.dueDate || inv.issueDate || "")
        ),

        companyName: supplierDetails.name,
        companyCUI: supplierDetails.cui,
        companyAddress: supplierDetails.address,
        companyCity: supplierDetails.city,
        companyCounty: supplierDetails.county,
        companyCountry: supplierDetails.country || "RO",
        companyEmail: supplierDetails.email,
        companyPhone: supplierDetails.phone,
        companyIBAN: supplierIban,
        companyBank: supplierBank,
        spvIndex: spvIndex || undefined,

        clientName: customerDetails.name,
        clientCUI: customerDetails.cui,
        clientAddress: customerDetails.address,
        clientCity: customerDetails.city,
        clientCounty: customerDetails.county,
        clientCountry: customerDetails.country || "RO",
        clientEmail: customerDetails.email,
        clientPhone: customerDetails.phone,

        logoBase64,
        logoHasBackground,
        logoBgColor,
        logoSubtitle: archiveLogoSubtitle,
        themeColor,
        template: "classic" as any,
        isCreditNote,
        documentTitle: isCreditNote ? "FACTURĂ STORNO" : undefined,
        isReverseCharge,
        taxExemptionReason,
        notes: inv.notes || (taxExemptionReason ? `Taxare inversă: ${taxExemptionReason}` : undefined),
        lines: allLines,

        subtotal,
        totalVAT,
        total,
        currency: getXmlText(
          invoiceObj["cbc:DocumentCurrencyCode"] || invoiceObj["DocumentCurrencyCode"],
          "RON"
        ),
      };

      const isDownload = req.query.download === "1";
      const filename = `SPV_${pdfData.number}.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(filename)}"`
      );

      const pdfStream = generateReInvoicePDF(pdfData);
      pdfStream.on("error", (err: any) => {
        if (!res.headersSent) res.status(500).json({ error: err.message });
      });
      res.on("close", () => {
        try {
          pdfStream.destroy?.();
        } catch {}
      });
      pdfStream.pipe(res);
    } catch (e: any) {
      console.error("[PDF Archive Route] Error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
    }
  });

  // GET /api/pdf/emitted/:id
  router.get("/emitted/:id", async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ error: "ID invalid" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "DB unavailable" });
        return;
      }

      const { emittedInvoices, emittedInvoiceLines, tenants, clients } =
        await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");

      const [inv] = await db
        .select()
        .from(emittedInvoices)
        .where(eq(emittedInvoices.id, id));
      if (!inv) {
        res.status(404).json({ error: "Factura nu a fost găsită" });
        return;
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
        .where(eq(emittedInvoiceLines.emittedInvoiceId, id));

      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, inv.tenantId));
      let settings: any = {};
      try {
        settings = JSON.parse(tenant?.settings || "{}");
      } catch {}

      const rawNum = (inv.number || `FACT-${id}`).trim();
      const rawSer = (inv.series || "").trim();
      const cleanDisplayNum = rawNum.toUpperCase().startsWith(rawSer.toUpperCase())
        ? rawNum
        : `${rawSer} ${rawNum}`.trim();
      const filename = `${rawNum.toUpperCase().startsWith(rawSer.toUpperCase()) ? rawNum : (rawSer ? `${rawSer}-${rawNum}` : rawNum)}.pdf`;
      const isDownload = req.query.download === "1";

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(filename)}"`
      );

      let logoBase64 = settings.logoBase64 || undefined;
      let logoHasBackground = Boolean(settings.logoHasBackground);
      let logoBgColor = settings.logoBgColor || "#0f172a";
      let themeColor = settings.themeColor || (settings.theme && THEME_MAP[settings.theme]) || "#2563eb";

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

      const isForeign = isNonRomanianClient(
        inv.clientCountry || clientRecord?.country,
        inv.clientCUI || clientRecord?.cui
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
        subtotal: (() => {
          const linesSum = translatedLines.reduce(
            (s, l) => s + (Math.round(l.quantity * l.unitPrice * 100) / 100),
            0
          );
          const rawSub = parseFloat(inv.subtotal || "0");
          return (translatedLines.length > 0 && Math.abs(linesSum - rawSub) > 0.01) ? linesSum : (rawSub || linesSum);
        })(),
        totalVAT: (() => {
          const linesVat = translatedLines.reduce(
            (s, l) => s + (Math.round((Math.round(l.quantity * l.unitPrice * 100) / 100) * (l.vatRate / 100) * 100) / 100),
            0
          );
          const rawVat = parseFloat(inv.totalVAT || "0");
          return (translatedLines.length > 0 && Math.abs(linesVat - rawVat) > 0.01) ? linesVat : (rawVat || linesVat);
        })(),
        total: (() => {
          const linesSum = translatedLines.reduce(
            (s, l) => s + (Math.round(l.quantity * l.unitPrice * 100) / 100),
            0
          );
          const linesVat = translatedLines.reduce(
            (s, l) => s + (Math.round((Math.round(l.quantity * l.unitPrice * 100) / 100) * (l.vatRate / 100) * 100) / 100),
            0
          );
          const rawTot = parseFloat(inv.total || "0");
          const calcTot = Math.round((linesSum + linesVat) * 100) / 100;
          return (translatedLines.length > 0 && Math.abs(calcTot - rawTot) > 0.01) ? calcTot : (rawTot || calcTot);
        })(),
        currency: inv.currency || "RON",
        notes: inv.notes || undefined,
        spvIndex: inv.spvIndex || undefined,
      });

      pdfStream.on("error", (err: any) => {
        if (!res.headersSent) res.status(500).json({ error: err.message });
      });
      res.on("close", () => {
        try {
          pdfStream.destroy?.();
        } catch {}
      });
      pdfStream.pipe(res);
    } catch (e: any) {
      console.error("[PDF Emitted Route] Error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
    }
  });

  // POST /api/pdf/emitted-preview — Stateless live PDF preview (0 DB writes, 0 emails, 0 SPV)
  router.post("/emitted-preview", async (req: Request, res: Response) => {
    try {
      const tenantId = resolveRequestTenant(req);
      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "DB unavailable" });
        return;
      }

      const { tenants, clients } = await import("../drizzle/schema");
      const body = req.body || {};

      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, tenantId));

      let settings: any = {};
      try {
        settings = JSON.parse(tenant?.settings || "{}");
      } catch {}

      let clientRecord: any = null;
      const parsedClientId = Number(body.clientId);
      if (Number.isInteger(parsedClientId) && parsedClientId > 0) {
        const [c] = await db
          .select()
          .from(clients)
          .where(and(eq(clients.id, parsedClientId), eq(clients.tenantId, tenantId)));
        clientRecord = c || null;
      }

      const rawNum = String(body.number || "CIORNA").trim();
      const rawSer = String(body.series || "").trim();
      const cleanDisplayNum = rawNum.toUpperCase().startsWith(rawSer.toUpperCase())
        ? rawNum
        : `${rawSer} ${rawNum}`.trim();
      const filename = `Previzualizare_${cleanDisplayNum.replace(/[^A-Za-z0-9._-]/g, "_")}.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `inline; filename="${safeHeaderFilename(filename)}"`
      );

      const logoBase64 = settings.logoBase64 || undefined;
      const logoHasBackground = Boolean(settings.logoHasBackground);
      const logoBgColor = settings.logoBgColor || "#0f172a";
      const themeColor =
        settings.themeColor ||
        (settings.theme && THEME_MAP[settings.theme]) ||
        "#2563eb";

      const invCurrency = String(body.currency || "RON").toUpperCase();
      let targetIBAN = String(body.companyIBAN || "").trim();
      let targetBank = String(body.companyBank || "").trim();

      if (!targetIBAN) {
        if (settings.bankAccounts && Array.isArray(settings.bankAccounts)) {
          const matchingAcc = settings.bankAccounts.find(
            (a: any) => String(a.currency || "RON").toUpperCase() === invCurrency
          );
          if (matchingAcc && matchingAcc.iban) {
            targetIBAN = matchingAcc.iban;
            targetBank = matchingAcc.bank || "";
          }
        }
        if (!targetIBAN && invCurrency === "EUR" && settings.ibanEur) {
          targetIBAN = settings.ibanEur;
          targetBank = settings.bankEur || "";
        }
        if (!targetIBAN) {
          targetIBAN = settings.iban || "";
          targetBank = settings.bank || "";
        }
      }

      const effectiveClientCountry =
        String(body.clientCountry || clientRecord?.country || "RO").trim();
      const effectiveClientCui =
        String(body.clientCUI || clientRecord?.cui || "").trim();
      const isForeign = isNonRomanianClient(effectiveClientCountry, effectiveClientCui);

      const inputLines: any[] = Array.isArray(body.lines) ? body.lines : [];
      const translatedLines = await Promise.all(
        inputLines.map(async (l: any) => {
          const qty = parseFloat(String(l.quantity ?? "1")) || 0;
          const uPrice = parseFloat(String(l.unitPrice ?? "0")) || 0;
          const vatR =
            l.vatRate !== undefined && l.vatRate !== null && String(l.vatRate).trim() !== ""
              ? parseFloat(String(l.vatRate))
              : 21;
          const lineNet = Math.round(qty * uPrice * 100) / 100;
          const desc = String(l.description || "");
          return {
            description: desc,
            translatedDescription:
              isForeign && desc.trim()
                ? await translateProductDescription(desc)
                : undefined,
            quantity: qty,
            unitPrice: uPrice,
            unit: String(l.unit || "buc"),
            vatRate: vatR,
            total: lineNet,
          };
        })
      );

      const linesSum = translatedLines.reduce(
        (s, l) => s + Math.round(l.quantity * l.unitPrice * 100) / 100,
        0
      );
      const linesVat = translatedLines.reduce(
        (s, l) =>
          s +
          Math.round(
            Math.round(l.quantity * l.unitPrice * 100) / 100 * (l.vatRate / 100) * 100
          ) /
            100,
        0
      );
      const calcTotal = Math.round((linesSum + linesVat) * 100) / 100;

      const pdfStream = generateReInvoicePDF({
        tenantId,
        number: cleanDisplayNum,
        date: String(body.issueDate || body.date || new Date().toISOString().split("T")[0]),
        dueDate: String(body.dueDate || ""),
        clientName: String(body.clientName || clientRecord?.name || "Client"),
        clientCUI: effectiveClientCui,
        clientAddress: String(body.clientAddress || clientRecord?.address || ""),
        clientCity: String(body.clientCity || clientRecord?.city || ""),
        clientCounty: String(clientRecord?.county || ""),
        clientCountry: effectiveClientCountry,
        clientTva: clientRecord?.tva,
        clientEmail: String(body.clientEmail || clientRecord?.email || ""),
        clientPhone: String(body.clientPhone || clientRecord?.phone || ""),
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
          Number(tenantId) === 1
            ? settings.logoSubtitle || "www.getapp.ro"
            : settings.logoSubtitle || undefined,
        themeColor,
        template:
          settings.invoiceTemplate === "modern"
            ? "classic"
            : settings.invoiceTemplate || "classic",
        lines: translatedLines,
        subtotal: Math.round(linesSum * 100) / 100,
        totalVAT: Math.round(linesVat * 100) / 100,
        total: calcTotal,
        currency: invCurrency,
        notes: body.notes ? String(body.notes) : undefined,
      });

      pdfStream.on("error", (err: any) => {
        if (!res.headersSent) res.status(500).json({ error: err.message });
      });
      res.on("close", () => {
        try {
          pdfStream.destroy?.();
        } catch {}
      });
      pdfStream.pipe(res);
    } catch (e: any) {
      console.error("[PDF Emitted Preview Route] Error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
    }
  });

  // ─── Randare PDF NIR (folosit de GET /nir/:id și POST /nir-preview) ─────────
  const renderNirPdf = async (req: Request, res: Response, d: any) => {
    let doc: any = null;
    const { id, nirRow, tenant, spvIndex, linkedInvoice, isCreditNote } = d;
    const lines: any[] = d.lines;
    try {
      let settings: any = {};
      try {
        settings = JSON.parse(tenant?.settings || "{}");
      } catch {}

      const logoBase64: string | undefined = settings.logoBase64 || undefined;
      const logoHasBackground: boolean = Boolean(settings.logoHasBackground);
      const logoBgColor: string = settings.logoBgColor || "#0f172a";
      const isDownload = req.query.download === "1";
      const showAccounting = req.query.showAccounting !== "false";
      const rawNum = String(nirRow.nirNumber || id).trim();
      const filename = `${/^nir/i.test(rawNum) ? rawNum : `NIR-${rawNum}`}.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(filename)}"`
      );

      // ── Generate NIR PDF with PDFKit ──
      const PDFDocument = (await import("pdfkit")).default;
      doc = new PDFDocument({
        size: "A4",
        margin: 40,
        bufferPages: true,
      });
      // Inregistrare fonturi cu diacritice (Roboto cu fallback sigur Helvetica)
      attachSafeRobotoFonts(doc);

      // Pipe to response
      doc.pipe(res);

      const W = doc.page.width - 80; // usable width
      const BLUE = "#1e6fbf";
      const TEAL = "#0d9488";
      const GRAY = "#64748b";
      const LIGHT = "#f8fafc";
      const BORDER = "#e2e8f0";
      const fmt2 = (n: number) => n.toLocaleString("ro-RO", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

      // ── HEADER ──────────────────────────────────────────────────────────────
      // Logo stânga
      const activeLogo = (logoBase64 && logoBase64 !== "DEFAULT_TEXT_LOGO") ? logoBase64 : "DEFAULT_TEXT_LOGO";
      const cardX = 40;
      const cardY = 20;
      const cardW = 128;
      const cardH = 38;
      const cardR = 7;

      if (logoHasBackground) {
        doc.save();
        doc.fillColor(logoBgColor);
        doc.roundedRect(cardX, cardY, cardW, cardH, cardR).fill();
        doc.restore();
      }

      const padX = logoHasBackground ? 6 : 0;
      const padY = logoHasBackground ? 4 : 0;
      const imgW = cardW - padX * 2;
      const imgH = cardH - padY * 2;

      if (activeLogo === "DEFAULT_TEXT_LOGO") {
        let foundPath = null;
        try {
          const logoPaths = [
            path.resolve(process.cwd(), "client/public/logo_spv2.png"),
            path.resolve(process.cwd(), "../client/public/logo_spv2.png"),
            path.resolve(process.cwd(), "dist/public/logo_spv2.png"),
            path.resolve(process.cwd(), "server/assets/logo_spv2.png"),
          ];
          for (const p of logoPaths) {
            if (fs.existsSync(p)) {
              foundPath = p;
              break;
            }
          }

          if (foundPath) {
            const imgBuffer = fs.readFileSync(foundPath);
            doc.image(imgBuffer, cardX + padX, cardY + padY, {
              fit: [imgW, imgH],
              align: "center",
              valign: "center",
            });
            doc.link(cardX, cardY, cardW, cardH, "https://facturaspv.ro/");
          } else {
            doc
              .fontSize(14)
              .font("Roboto-Bold")
              .fillColor(BLUE)
              .text(tenant?.name || "Firma", 40, 40);
          }
        } catch {
          doc
            .fontSize(14)
            .font("Roboto-Bold")
            .fillColor(BLUE)
            .text(tenant?.name || "Firma", 40, 40);
        }
      } else {
        try {
          const imgBuf = Buffer.from(
            logoBase64!.replace(/^data:image\/\w+;base64,/, ""),
            "base64"
          );
          doc.image(imgBuf, cardX + padX, cardY + padY, {
            fit: [imgW, imgH],
            align: "center",
            valign: "center",
          });
          const nirLogoSubtitle =
            Number(tenant?.id) === 1
              ? settings.logoSubtitle || "www.getapp.ro"
              : settings.logoSubtitle || "";
          if (nirLogoSubtitle) {
            const subHref = /^https?:\/\//i.test(nirLogoSubtitle)
              ? nirLogoSubtitle
              : `https://${nirLogoSubtitle}`;
            doc
              .fontSize(8)
              .font("Roboto-Bold")
              .fillColor(logoBgColor || "#1e3a5f")
              .text(nirLogoSubtitle, cardX, cardY + cardH + 3, {
                width: cardW,
                align: "center",
                lineBreak: false,
              });
            try {
              doc.link(cardX, cardY, cardW, cardH + 14, subHref);
            } catch {}
          }
        } catch {
          doc
            .fontSize(14)
            .font("Roboto-Bold")
            .fillColor(BLUE)
            .text(tenant?.name || "Firma", 40, 40);
        }
      }

      // Titlu NIR dreapta
      const nirTitle = isCreditNote ? "NOTĂ DE INTRARE-RECEPȚIE (STORNO)" : "NOTĂ DE INTRARE-RECEPȚIE";
      doc
        .fontSize(isCreditNote ? 14 : 16)
        .font("Roboto-Bold")
        .fillColor(TEAL)
        .text(nirTitle, 0, 30, { align: "right" });
      doc
        .fontSize(8)
        .font("Roboto")
        .fillColor(GRAY)
        .text("(Cod formular 14-3-1/aA — OMFP 2634/2015)", 0, 48, {
          align: "right",
        });
      if (spvIndex) {
        doc
          .fontSize(7.5)
          .font("Roboto-Bold")
          .fillColor(TEAL)
          .text(`ID Încărcare SPV: ${spvIndex}`, 0, 60, { align: "right" });
      }

      doc
        .moveTo(40, 75)
        .lineTo(doc.page.width - 40, 75)
        .strokeColor(TEAL)
        .lineWidth(1.5)
        .stroke();

      // ── DATE NIR ─────────────────────────────────────────────────────────────
      let y = 82;
      doc.rect(40, y, W, 54).fillColor(LIGHT).fill();
      doc.rect(40, y, W, 54).strokeColor(BORDER).lineWidth(0.5).stroke();

      doc
        .fontSize(6.5)
        .font("Roboto-Bold")
        .fillColor(GRAY)
        .text("DATE NIR", 50, y + 4);
      y += 14;

      const col = W / 4;
      const effectiveNirDate = String(
        linkedInvoice?.issueDate || nirRow.receiptDate || ""
      ).split("T")[0];
      const fields: [string, string][] = [
        ["Nr. NIR:", nirRow.nirNumber],
        ["Data recepție:", effectiveNirDate],
        ["Nr. factură:", nirRow.invoiceNumber || "—"],
      ];
      fields.forEach(([label, val], i) => {
        const x = 50 + i * (W / 3);
        doc.fontSize(6.5).font("Roboto").fillColor(GRAY).text(label, x, y);
        doc
          .fontSize(7.5)
          .font("Roboto-Bold")
          .fillColor("#1e293b")
          .text(val, x, y + 8);
      });

      y += 20;
      const fields2: [string, string][] = [
        ["Gestiunea:", nirRow.gestiune || "—"],
      ];
      if (showAccounting) {
        fields2.push(["Tip SAGA (Gen):", nirRow.accountingType || "Marfuri"]);
        fields2.push(["Cont (Gen):", nirRow.accountingAccount || "371"]);
      }
      fields2.push(["ID Încărcare SPV:", spvIndex || "—"]);
      fields2.forEach(([label, val], i) => {
        const x = 50 + i * col;
        doc.fontSize(6.5).font("Roboto").fillColor(GRAY).text(label, x, y);
        const isSpv = label.includes("SPV") && val !== "—";
        doc
          .fontSize(7.5)
          .font("Roboto-Bold")
          .fillColor(isSpv ? TEAL : "#1e293b")
          .text(val, x, y + 8);
      });

      // ── FURNIZOR + FIRMA ──────────────────────────────────────────────────────
      y = 142;
      const halfW = (W - 10) / 2;

      // Furnizor box
      doc.rect(40, y, halfW, 58).fillColor(LIGHT).fill();
      doc.rect(40, y, halfW, 58).strokeColor(BORDER).lineWidth(0.5).stroke();
      doc
        .fontSize(6.5)
        .font("Roboto-Bold")
        .fillColor(GRAY)
        .text("FURNIZOR", 50, y + 4);
      doc
        .fontSize(8)
        .font("Roboto-Bold")
        .fillColor("#1e293b")
        .text(nirRow.supplierName || "—", 50, y + 15, { width: halfW - 20 });
      doc
        .fontSize(6.5)
        .font("Roboto")
        .fillColor(GRAY)
        .text(`CUI: ${nirRow.supplierCUI || "—"}`, 50, y + 26)
        .text(nirRow.supplierAddress || "", 50, y + 36, { width: halfW - 20 });

      // Firma box
      const x2 = 40 + halfW + 10;
      doc.rect(x2, y, halfW, 58).fillColor(LIGHT).fill();
      doc.rect(x2, y, halfW, 58).strokeColor(BORDER).lineWidth(0.5).stroke();
      doc
        .fontSize(6.5)
        .font("Roboto-Bold")
        .fillColor(GRAY)
        .text("UNITATEA", x2 + 10, y + 4);
      doc
        .fontSize(8)
        .font("Roboto-Bold")
        .fillColor("#1e293b")
        .text(tenant?.name || "—", x2 + 10, y + 15, { width: halfW - 20 });
      doc
        .fontSize(6.5)
        .font("Roboto")
        .fillColor(GRAY)
        .text(`CUI: ${tenant?.cui || "—"}`, x2 + 10, y + 26)
        .text(tenant?.address || "", x2 + 10, y + 36, { width: halfW - 20 });

      // ── TABEL PRODUSE ─────────────────────────────────────────────────────────
      y = 208;
      doc
        .fontSize(6.5)
        .font("Roboto-Bold")
        .fillColor(GRAY)
        .text("PRODUSE / SERVICII RECEPȚIONATE", 40, y);
      y += 10;

      // Header tabel
      const cols = showAccounting 
        ? [20, 45, 75, 55, 40, 25, 45, 45, 60, 35, 70] 
        : [20, 45, 170, 25, 45, 45, 60, 35, 70];
      const headers = showAccounting
        ? [
            "Nr.",
            "Cod",
            "Denumire produs",
            "Tip",
            "Cont",
            "U/M",
            "Cant. doc",
            "Cant. rec",
            "Preț un.",
            "TVA%",
            "Valoare",
          ]
        : [
            "Nr.",
            "Cod",
            "Denumire produs",
            "U/M",
            "Cant. doc",
            "Cant. rec",
            "Preț un.",
            "TVA%",
            "Valoare",
          ];
      let xOff = 40;
      doc.rect(40, y, W, 14).fillColor(TEAL).fill();
      headers.forEach((h, i) => {
        doc
          .fontSize(6)
          .font("Roboto-Bold")
          .fillColor("white")
          .text(h, xOff + 2, y + 4, {
            width: cols[i] - 4,
            align: (showAccounting ? (i > 4) : (i > 2)) ? "right" : "left",
          });
        xOff += cols[i];
      });
      y += 14;

      // Rows
      lines.forEach((line, idx) => {
        const rowH = 14;
        let cantRec = parseXmlNumber(line.cantitateReceptionata, 0);
        let cantDoc = parseXmlNumber(line.cantitateComanda, 0);
        let lineUnitPrice = parseXmlNumber(line.unitPrice, 0);
        let lineTotalVal = parseXmlNumber(line.total, cantRec * lineUnitPrice);
        const lineVatRate = parseXmlNumber(line.vatRate, 21);

        // If the source document is a CreditNote (Storno), ensure quantities and values are displayed as negative
        if (isCreditNote) {
          if (cantRec > 0) cantRec = -cantRec;
          if (cantDoc > 0) cantDoc = -cantDoc;
          if (lineTotalVal > 0) lineTotalVal = -lineTotalVal;
        }

        const hasDiff = cantRec !== cantDoc;
        doc
          .rect(40, y, W, rowH)
          .fillColor(idx % 2 === 0 ? LIGHT : "white")
          .fill();
        if (hasDiff) {
          doc.rect(40, y, W, rowH).fillColor("#fef3c7").fill();
        }
        doc.rect(40, y, W, rowH).strokeColor(BORDER).lineWidth(0.3).stroke();

        let xc = 40;

        const cells: Array<{ val: string; align: "left" | "center" | "right" }> = [
          { val: String(idx + 1), align: "left" },
          { val: (line as any).articleCode || "—", align: "left" },
          { val: String(line.description || ""), align: "left" },
        ];
        
        if (showAccounting) {
          cells.push({ val: line.accountingType || nirRow.accountingType || "Marfuri", align: "left" as const });
          cells.push({ val: line.accountingAccount || nirRow.accountingAccount || "371", align: "center" as const });
        }

        cells.push(
          { val: line.unit || "buc", align: "left" as const },
          {
            val: cantDoc.toLocaleString("ro-RO"),
            align: "right" as const,
          },
          {
            val: cantRec.toLocaleString("ro-RO"),
            align: "right" as const,
          },
          {
            val: fmt2(lineUnitPrice),
            align: "right" as const,
          },
          {
            val: String(lineVatRate),
            align: "center" as const,
          },
          {
            val: fmt2(lineTotalVal),
            align: "right" as const,
          }
        );
        cells.forEach((cell, ci) => {
          const isQtyIdx = showAccounting ? 7 : 5;
          const color = ci === isQtyIdx && hasDiff ? "#b45309" : "#1e293b";
          doc
            .fontSize(6.5)
            .font(ci === isQtyIdx && hasDiff ? "Roboto-Bold" : "Roboto")
            .fillColor(color)
            .text(cell.val, xc + 2, y + 3.5, {
              width: cols[ci] - 4,
              align: cell.align,
              ellipsis: true,
            });
          xc += cols[ci];
        });
        y += rowH;

        // New page if needed
        if (y > doc.page.height - 140) {
          doc.addPage();
          y = 40;
        }
      });

      // Calculate totals
      let totalFaraTva = lines.reduce((s, l) => {
        let lineTot = parseXmlNumber(l.total) || (parseXmlNumber(l.cantitateReceptionata) * parseXmlNumber(l.unitPrice));
        if (isCreditNote && lineTot > 0) lineTot = -lineTot;
        return s + lineTot;
      }, 0);
      let totalTva = lines.reduce((s, l) => {
        let lineTot = parseXmlNumber(l.total) || (parseXmlNumber(l.cantitateReceptionata) * parseXmlNumber(l.unitPrice));
        if (isCreditNote && lineTot > 0) lineTot = -lineTot;
        const rate = parseXmlNumber(l.vatRate, 21);
        return s + Math.round(((lineTot * rate) / 100) * 100) / 100;
      }, 0);
      let totalCuTva = totalFaraTva + totalTva;

      // Diferente alert
      const hasDifferences = lines.some(
        l =>
          parseXmlNumber(l.cantitateReceptionata) !==
          parseXmlNumber(l.cantitateComanda)
      );

      // Daca NIR-ul provine dintr-o factura si nu sunt diferente cantitative,
      // aliniem totalurile cu valorile oficiale din factura (elimina diferentele de rotunjire de 1-3 bani)
      if (linkedInvoice && !hasDifferences) {
        const invTotal = parseXmlNumber(linkedInvoice.total, 0);
        const invVat = parseXmlNumber(linkedInvoice.totalVAT, 0);
        if (invTotal !== 0) {
          const calcAbs = Math.abs(totalCuTva);
          const invAbs = Math.abs(invTotal);
          if (Math.abs(calcAbs - invAbs) <= 0.15) {
            totalCuTva = isCreditNote && invTotal > 0 ? -invTotal : invTotal;
            totalTva = isCreditNote && invVat > 0 ? -invVat : invVat;
            totalFaraTva = totalCuTva - totalTva;
          }
        }
      }
      // Valută: moneda facturii + curs BNR (NIR-urile vechi pot avea RON în câmp, deși factura e în valută)
      const rawNirCur = String(nirRow.currency || "RON").trim().toUpperCase();
      const invCur = String(linkedInvoice?.currency || "").trim().toUpperCase();
      const nirCur = rawNirCur !== "RON" && rawNirCur !== "LEI" ? rawNirCur : (invCur || "RON");
      const isForeignNir = nirCur !== "RON" && nirCur !== "LEI";
      let nirRate = parseXmlNumber(nirRow.exchangeRate, 1);
      if (isForeignNir && nirRate <= 1) {
        try {
          const { getBnrRateForDate } = await import("./bnrService");
          const r = await getBnrRateForDate(String(linkedInvoice?.issueDate || nirRow.receiptDate || ""), nirCur);
          if (r?.rate > 0) nirRate = r.rate;
        } catch {}
      }
      const curSuffix = isForeignNir ? ` (${nirCur})` : "";

      // 1. TOTAL FARA TVA
      doc.rect(40, y, W, 14).fillColor(LIGHT).strokeColor(BORDER).lineWidth(0.5).fillAndStroke();
      doc.fontSize(6.5).font("Roboto-Bold").fillColor(GRAY).text(`TOTAL FĂRĂ TVA${curSuffix}:`, 40 + 3, y + 4, { width: W - 75, align: "right" });
      doc.fillColor("#334155").text(`${fmt2(totalFaraTva)}`, 40 + W - 70, y + 4, { width: 68, align: "right" });
      y += 14;
      
      // 2. TOTAL TVA
      doc.rect(40, y, W, 14).fillColor(LIGHT).strokeColor(BORDER).lineWidth(0.5).fillAndStroke();
      doc.fontSize(6.5).font("Roboto-Bold").fillColor(GRAY).text(`TOTAL TVA${curSuffix}:`, 40 + 3, y + 4, { width: W - 75, align: "right" });
      doc.fillColor("#334155").text(`${fmt2(totalTva)}`, 40 + W - 70, y + 4, { width: 68, align: "right" });
      y += 14;
      
      // 3. TOTAL CU TVA
      doc.rect(40, y, W, 16).fillColor(TEAL).fill();
      doc.fontSize(7.5).font("Roboto-Bold").fillColor("white").text(`${isCreditNote ? "TOTAL CU TVA (STORNO)" : "TOTAL CU TVA"}${curSuffix}:`, 40 + 3, y + 4.5, { width: W - 75, align: "right" });
      doc.fontSize(8.5).text(`${fmt2(totalCuTva)}`, 40 + W - 70, y + 4, { width: 68, align: "right" });
      y += 22;

      // 4. Echivalent RON la cursul BNR (doar facturi în valută)
      if (isForeignNir && nirRate > 0) {
        const ronTotal = Math.round(totalCuTva * nirRate * 100) / 100;
        doc.rect(40, y - 4, W, 14).fillColor("#f8fafc").strokeColor(BORDER).lineWidth(0.5).fillAndStroke();
        doc.fontSize(6.5).font("Roboto-Bold").fillColor("#334155").text(
          `Factură în valută: ${nirCur} · Curs BNR: ${nirRate.toLocaleString("ro-RO", { minimumFractionDigits: 4, maximumFractionDigits: 4 })} · Echivalent total: ${fmt2(ronTotal)} RON`,
          40 + 3, y - 4 + 4, { width: W - 6, align: "right" }
        );
        y += 16;
      }

      if (hasDifferences) {
        doc.rect(40, y, W, 20).fillColor("#fef3c7").fill();
        doc.rect(40, y, W, 20).strokeColor("#f59e0b").lineWidth(0.5).stroke();
        doc
          .fontSize(7)
          .font("Roboto-Bold")
          .fillColor("#92400e")
          .text(
            "ATENȚIE: Există diferențe cantitative — NIR se întocmește în 3 exemplare (conf. OMFP 2634/2015)",
            50,
            y + 6
          );
        y += 24;
        if (nirRow.differenceNotes) {
          doc
            .fontSize(6.5)
            .font("Roboto")
            .fillColor(GRAY)
            .text(`Constatări: ${nirRow.differenceNotes}`, 50, y);
          y += 12;
        }
      }

      // ── COMISIA DE RECEPȚIE ───────────────────────────────────────────────────
      y += 6;
      if (y > doc.page.height - 90) {
        doc.addPage();
        y = 40;
      }

      doc
        .fontSize(7)
        .font("Roboto-Bold")
        .fillColor(GRAY)
        .text("COMISIA DE RECEPȚIE", 40, y);
      y += 10;

      const members = [
        { name: nirRow.member1Name, func: nirRow.member1Function },
        { name: nirRow.member2Name, func: nirRow.member2Function },
        { name: nirRow.member3Name, func: nirRow.member3Function },
      ].filter(m => m.name);

      const mW = W / 3;
      const signatureList = members.length > 0
        ? members
        : [
            { name: "", func: "Gestionar" },
            { name: "", func: "Contabil" },
            { name: "", func: "Șef depozit" },
          ];

      signatureList.forEach((m, i) => {
        const mx = 40 + i * mW;
        doc
          .rect(mx, y, mW - 8, 42)
          .strokeColor(BORDER)
          .lineWidth(0.5)
          .stroke();
        doc
          .fontSize(6.5)
          .font("Roboto-Bold")
          .fillColor(GRAY)
          .text(m.func || "Membru", mx + 5, y + 4);
        if (m.name) {
          doc
            .fontSize(7.5)
            .font("Roboto")
            .fillColor("#1e293b")
            .text(m.name, mx + 5, y + 14);
        }
        // Signature line
        doc
          .moveTo(mx + 5, y + 34)
          .lineTo(mx + mW - 15, y + 34)
          .strokeColor("#94a3b8")
          .lineWidth(0.5)
          .stroke();
        doc
          .fontSize(5.5)
          .font("Roboto")
          .fillColor(GRAY)
          .text("Semnătura", mx + 5, y + 35);
      });
      y += 50;

      // Observatii
      if (nirRow.notes) {
        doc
          .fontSize(6.5)
          .font("Roboto-Bold")
          .fillColor(GRAY)
          .text("OBSERVAȚII:", 40, y);
        doc
          .fontSize(6.5)
          .font("Roboto")
          .fillColor("#1e293b")
          .text(nirRow.notes, 100, y, { width: W - 60 });
        y += 12;
      }

      // Footer - Switch through all buffered pages and draw footer without creating extra page
      const footerY = doc.page.height - 25;
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        const oldBottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc
          .moveTo(40, footerY - 5)
          .lineTo(doc.page.width - 40, footerY - 5)
          .strokeColor(BORDER)
          .lineWidth(0.5)
          .stroke();
        doc
          .fontSize(6.5)
          .font("Roboto")
          .fillColor(GRAY)
          .text(
            `NIR ${nirRow.nirNumber} • Generat: ${new Date().toLocaleDateString("ro-RO")} • ${tenant?.name || ""} • Pagina ${i + 1} din ${range.count}`,
            40,
            footerY,
            { align: "center", width: W, lineBreak: false }
          );
        doc.page.margins.bottom = oldBottom;
      }

      doc.end();
    } catch (e: any) {
      console.error("[PDF NIR Route] Error:", e.message);
      try {
        if (doc) doc.end();
      } catch {}
      if (!res.headersSent) {
        res.status(500).json({ error: e.message });
      } else {
        res.end();
      }
    }
  };

  // ─── GET /api/pdf/nir/:id — PDF Nota de Intrare-Recepție ─────────────────────
  router.get("/nir/:id", async (req: Request, res: Response) => {
    let doc: any = null;
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ error: "ID invalid" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "DB unavailable" });
        return;
      }

      const { nir, nirLines } = await import("../drizzle/schema");
      const { eq: eqOp } = await import("drizzle-orm");
      const tenantId = resolveRequestTenant(req, req.query.tenantId);

      let [nirRow] = await db
        .select()
        .from(nir)
        .where(and(eqOp(nir.id, id), eqOp(nir.tenantId, tenantId)));
      if (!nirRow) {
        // Fallback: căutare după invoiceArchiveId dacă clientul a trimis ID-ul arhivei
        const [byArchive] = await db
          .select()
          .from(nir)
          .where(and(eqOp(nir.invoiceArchiveId, id), eqOp(nir.tenantId, tenantId)));
        if (byArchive) {
          nirRow = byArchive;
        } else {
          // Fallback 2: căutare prin invoiceArchive pe (invoiceNumber + normalized supplierCUI)
          const { invoiceArchive } = await import("../drizzle/schema");
          const [invArchive] = await db
            .select({
              invoiceNumber: invoiceArchive.invoiceNumber,
              supplierCUI: invoiceArchive.supplierCUI,
              tenantId: invoiceArchive.tenantId,
            })
            .from(invoiceArchive)
            .where(
              and(
                eqOp(invoiceArchive.id, id),
                eqOp(invoiceArchive.tenantId, tenantId),
                eqOp(invoiceArchive.direction, "in")
              )
            );
          if (invArchive && invArchive.invoiceNumber) {
            const candidates = await db
              .select()
              .from(nir)
              .where(
                and(
                  eqOp(nir.tenantId, invArchive.tenantId),
                  eqOp(nir.invoiceNumber, invArchive.invoiceNumber)
                )
              );
            const targetSupCui = normalizeSupplierCui(invArchive.supplierCUI);
            const matchedNir = targetSupCui
              ? candidates.find(c => normalizeSupplierCui(c.supplierCUI) === targetSupCui)
              : candidates.length === 1
                ? candidates[0]
                : undefined;
            if (matchedNir) nirRow = matchedNir;
          }
        }
      }
      if (!nirRow) {
        res.status(404).json({ error: "NIR nu a fost găsit" });
        return;
      }

      const linesRaw = await db
        .select()
        .from(nirLines)
        .where(eqOp(nirLines.nirId, nirRow.id))
        .orderBy(nirLines.lineOrder);

      const { sagaArticles } = await import("../modules/saga/schema");
      const { normalizeSagaUm } = await import("./sagaXmlGenerator");
      const articles = await db.select().from(sagaArticles).where(eqOp(sagaArticles.tenantId, nirRow.tenantId));
      
      const lines = linesRaw.map(l => {
        const article = l.sagaArticleId ? articles.find(a => a.id === l.sagaArticleId) : null;
        return {
          ...l,
          unit: normalizeSagaUm(l.unit),
          articleCode: article ? article.code : "",
        };
      });

      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, nirRow.tenantId));

      // ── Resolve SPV Index / ID Încărcare SPV ──
      const { invoiceArchive } = await import("../drizzle/schema");
      const { and: andOp } = await import("drizzle-orm");
      let spvIndex: string | null = null;
      let linkedInvoice: any = null;
      if (nirRow.invoiceArchiveId) {
        const [inv] = await db
          .select()
          .from(invoiceArchive)
          .where(
            andOp(
              eqOp(invoiceArchive.id, nirRow.invoiceArchiveId),
              eqOp(invoiceArchive.tenantId, nirRow.tenantId)
            )
          );
        if (inv) {
          linkedInvoice = inv;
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
      }
      const normNirSupCui = normalizeSupplierCui(nirRow.supplierCUI);
      if (!spvIndex && nirRow.invoiceNumber) {
        const invs = await db
          .select()
          .from(invoiceArchive)
          .where(
            andOp(
              eqOp(invoiceArchive.tenantId, nirRow.tenantId),
              eqOp(invoiceArchive.direction, "in"),
              eqOp(invoiceArchive.invoiceNumber, nirRow.invoiceNumber)
            )
          );
        const matchingInvs = normNirSupCui
          ? invs.filter(inv => normalizeSupplierCui(inv.supplierCUI) === normNirSupCui)
          : invs.length === 1
            ? invs
            : [];
        for (const inv of matchingInvs) {
          if (!linkedInvoice) linkedInvoice = inv;
          if (inv.spvIndex) { spvIndex = inv.spvIndex; break; }
          if (inv.notes) {
            const m = inv.notes.match(/index\s*(?:incarcare|spv)?[:\s]+(\d+)/i);
            if (m) { spvIndex = m[1]; break; }
          }
        }
      }
      if (!spvIndex) {
        const { sagaIntrari } = await import("../modules/saga/schema");
        const siCandidates = await db
          .select()
          .from(sagaIntrari)
          .where(
            andOp(
              eqOp(sagaIntrari.tenantId, nirRow.tenantId),
              nirRow.id ? eqOp(sagaIntrari.nirId, nirRow.id) : eqOp(sagaIntrari.nrDoc, nirRow.invoiceNumber || "")
            )
          );
        let si = siCandidates[0];
        if (!si && nirRow.invoiceNumber) {
          const byDoc = await db
            .select()
            .from(sagaIntrari)
            .where(
              andOp(
                eqOp(sagaIntrari.tenantId, nirRow.tenantId),
                eqOp(sagaIntrari.nrDoc, nirRow.invoiceNumber)
              )
            );
          si = normNirSupCui
            ? byDoc.find(r => normalizeSupplierCui(r.cuiFurnizor) === normNirSupCui)!
            : byDoc.length === 1
              ? byDoc[0]
              : (undefined as any);
        }
        if (si?.idSPV) spvIndex = si.idSPV;
      }
      if (!spvIndex && nirRow.notes) {
        const m = nirRow.notes.match(/index\s*(?:incarcare|spv)?[:\s]+(\d+)/i);
        if (m) spvIndex = m[1];
      }

      const netLinesTotal = linesRaw.reduce((sum, l) => {
        const q = parseFloat(String(l.cantitateReceptionata || "0"));
        const p = parseFloat(String(l.unitPrice || "0"));
        const t = parseFloat(String(l.total || "0"));
        return sum + (!isNaN(t) && t !== 0 ? t : (!isNaN(q) && !isNaN(p) ? q * p : 0));
      }, 0);

      const invTotalNum = linkedInvoice?.total != null ? parseFloat(String(linkedInvoice.total)) : null;

      const isCreditNote = invTotalNum !== null && !isNaN(invTotalNum)
        ? (invTotalNum < 0 || !!(
            (linkedInvoice?.rawXml && (
              linkedInvoice.rawXml.includes("<CreditNote") ||
              linkedInvoice.rawXml.includes(":CreditNote") ||
              linkedInvoice.rawXml.includes("CreditNoteLine") ||
              linkedInvoice.rawXml.includes("<cbc:InvoiceTypeCode>381</cbc:InvoiceTypeCode>") ||
              linkedInvoice.rawXml.includes("<InvoiceTypeCode>381</InvoiceTypeCode>")
            )) ||
            (linkedInvoice?.notes && /storno|credit\s*note/i.test(linkedInvoice.notes)) ||
            (nirRow.notes && /storno|credit\s*note/i.test(nirRow.notes))
          )) && invTotalNum <= 0
        : !!(
            (linkedInvoice?.rawXml && (
              linkedInvoice.rawXml.includes("<CreditNote") ||
              linkedInvoice.rawXml.includes(":CreditNote") ||
              linkedInvoice.rawXml.includes("CreditNoteLine") ||
              linkedInvoice.rawXml.includes("<cbc:InvoiceTypeCode>381</cbc:InvoiceTypeCode>") ||
              linkedInvoice.rawXml.includes("<InvoiceTypeCode>381</InvoiceTypeCode>")
            )) ||
            (linkedInvoice?.notes && /storno|credit\s*note/i.test(linkedInvoice.notes)) ||
            (nirRow.notes && /storno|credit\s*note/i.test(nirRow.notes)) ||
            netLinesTotal < 0
          );
      await renderNirPdf(req, res, { id, nirRow, lines, tenant, spvIndex, linkedInvoice, isCreditNote });
      return;
    } catch (e: any) {
      console.error("[PDF NIR Route] Error:", e.message);
      try {
        if (doc) doc.end();
      } catch {}
      if (!res.headersSent) {
        res.status(500).json({ error: e.message });
      } else {
        res.end();
      }
    }
  });

  // ─── POST /api/pdf/nir-preview — previzualizare NIR nesalvat (din formular) ──
  router.post("/nir-preview", async (req: Request, res: Response) => {
    try {
      const auth = (req as any).fileAuth;
      const b = req.body || {};
      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "DB unavailable" });
        return;
      }
      const [tenant] = await db.select().from(tenants).where(eq(tenants.id, auth.tenantId));
      const { normalizeSagaUm } = await import("./sagaXmlGenerator");

      const rawLines: any[] = Array.isArray(b.lines) ? b.lines : [];
      const lines = rawLines.map((l: any, idx: number) => ({
        description: String(l.description || ""),
        unit: normalizeSagaUm(l.unit),
        cantitateComanda: String(l.cantitateComanda ?? "0"),
        cantitateReceptionata: String(l.cantitateReceptionata ?? "0"),
        unitPrice: String(l.unitPrice ?? "0"),
        vatRate: l.vatRate === undefined || l.vatRate === null || l.vatRate === "" ? "21" : String(l.vatRate),
        total: String(l.total ?? "0"),
        observations: l.observations || "",
        accountingType: l.accountingType || "Marfuri",
        accountingAccount: l.accountingAccount || "371",
        lineOrder: idx,
        articleCode: l.articleCode || "",
      }));

      const nirRow: any = {
        id: 0,
        tenantId: auth.tenantId,
        nirNumber: b.nirNumber || "NIR (previzualizare)",
        invoiceNumber: b.invoiceNumber || "",
        avizNumber: b.avizNumber || "",
        supplierName: b.supplierName || "",
        supplierCUI: b.supplierCUI || "",
        supplierAddress: b.supplierAddress || "",
        gestiune: b.gestiune || "",
        receiptDate: b.receiptDate || new Date().toISOString().split("T")[0],
        currency: b.currency || "RON",
        exchangeRate: b.exchangeRate || "1.0000",
        accountingType: b.accountingType || "",
        accountingAccount: b.accountingAccount || "",
        member1Name: b.member1Name || "",
        member1Function: b.member1Function || "",
        member2Name: b.member2Name || "",
        member2Function: b.member2Function || "",
        member3Name: b.member3Name || "",
        member3Function: b.member3Function || "",
        differenceNotes: b.differenceNotes || "",
        notes: b.notes || "",
        status: "draft",
      };

      let linkedInvoice: any = null;
      const archId = parseInt(String(b.invoiceArchiveId || ""), 10);
      if (Number.isFinite(archId) && archId > 0) {
        const { invoiceArchive } = await import("../drizzle/schema");
        const [inv] = await db
          .select()
          .from(invoiceArchive)
          .where(and(eq(invoiceArchive.id, archId), eq(invoiceArchive.tenantId, auth.tenantId)));
        if (inv) linkedInvoice = inv;
      }

      const netTotal = lines.reduce((sum, l) => sum + (parseFloat(l.total) || 0), 0);
      const isCreditNote =
        netTotal < 0 || /storno|credit\s*note/i.test(String(b.notes || ""));
      const spvIndex: string | null = b.spvIndex ? String(b.spvIndex) : linkedInvoice?.spvIndex || null;

      await renderNirPdf(req, res, {
        id: 0,
        nirRow,
        lines,
        tenant,
        spvIndex,
        linkedInvoice,
        isCreditNote,
      });
    } catch (e: any) {
      console.error("[PDF NIR Preview] Error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
      else res.end();
    }
  });

  // ─── GET /api/pdf/deviz/:id — PDF Deviz ─────────────────────────────────────
  router.get("/deviz/:id", async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ error: "ID invalid" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "DB unavailable" });
        return;
      }

      const {
        devize,
        devizeLines,
        emittedInvoices,
        emittedInvoiceLines,
        reInvoices,
        reInvoiceLines,
      } = await import("../drizzle/schema");

      const [deviz] = await db.select().from(devize).where(eq(devize.id, id));
      if (!deviz) {
        res.status(404).json({ error: "Devizul nu a fost găsit" });
        return;
      }

      const extractNoteField = (notesStr: string | null | undefined, pattern: RegExp): string => {
        if (!notesStr) return "";
        const m = String(notesStr).match(pattern);
        return m?.[1]?.trim() || "";
      };

      let invoice: any = null;
      let linkedInvVatRates: number[] = [];
      if (deviz.invoiceId) {
        const isRfDeviz = String(deviz.number || "").startsWith("DEV-RF-");
        const loadEmitted = async () => {
          const [emitted] = await db
            .select()
            .from(emittedInvoices)
            .where(and(eq(emittedInvoices.id, deviz.invoiceId!), eq(emittedInvoices.tenantId, deviz.tenantId)));
          if (!emitted) return null;
          const eLines = await db
            .select({ vatRate: emittedInvoiceLines.vatRate })
            .from(emittedInvoiceLines)
            .where(eq(emittedInvoiceLines.emittedInvoiceId, emitted.id));
          linkedInvVatRates = eLines
            .map(l => parseFloat(String(l.vatRate ?? "")))
            .filter(n => Number.isFinite(n));
          return {
            id: emitted.id,
            number: emitted.number,
            series: emitted.series,
            clientName: emitted.clientName,
            clientCUI: emitted.clientCUI,
            clientAddress: emitted.clientAddress,
            clientCity: emitted.clientCity,
            clientRegCom: emitted.clientRegCom || "",
            companyIBAN: emitted.companyIBAN || "",
            companyBank: emitted.companyBank || "",
            intocmitDe: extractNoteField(emitted.notes, /(?:întocmit\s*de|intocmit\s*de|reprezentant)\s*[:\-]\s*([^\n|]+)/i),
            delegat: extractNoteField(emitted.notes, /delegat\s*[:\-]\s*([^\n|]+)/i),
            subtotal: emitted.subtotal,
            totalVAT: emitted.totalVAT,
            total: emitted.total,
            currency: emitted.currency,
          };
        };
        const loadReInv = async () => {
          const [re] = await db
            .select()
            .from(reInvoices)
            .where(and(eq(reInvoices.id, deviz.invoiceId!), eq(reInvoices.tenantId, deviz.tenantId)));
          if (!re) return null;
          const rLines = await db
            .select({ vatRate: reInvoiceLines.vatRate })
            .from(reInvoiceLines)
            .where(eq(reInvoiceLines.reInvoiceId, re.id));
          linkedInvVatRates = rLines
            .map(l => parseFloat(String(l.vatRate ?? "")))
            .filter(n => Number.isFinite(n));
          return {
            id: re.id,
            number: re.number,
            clientName: re.clientName,
            clientCUI: re.clientCUI,
            clientAddress: re.clientAddress,
            clientCity: re.clientCity,
            intocmitDe: extractNoteField(re.notes, /(?:întocmit\s*de|intocmit\s*de|reprezentant)\s*[:\-]\s*([^\n|]+)/i),
            delegat: extractNoteField(re.notes, /delegat\s*[:\-]\s*([^\n|]+)/i),
            subtotal: re.subtotal,
            totalVAT: re.totalVAT,
            total: re.total,
            currency: re.currency,
          };
        };

        invoice = isRfDeviz
          ? (await loadReInv()) || (await loadEmitted())
          : (await loadEmitted()) || (await loadReInv());
      }

      const lines = await db
        .select()
        .from(devizeLines)
        .where(eq(devizeLines.devizId, id))
        .orderBy(devizeLines.lineOrder);

      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, deviz.tenantId));
      let settings: any = {};
      try {
        settings = JSON.parse(tenant?.settings || "{}");
      } catch {}

      const isDownload = req.query.download === "1";
      const showCodes = req.query.showCodes === "1";
      const filename = `Deviz-${deviz.number || id}.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(filename)}"`
      );

      const PDFDocument = (await import("pdfkit")).default;
      const doc = new PDFDocument({
        size: "A4",
        margin: 40,
        bufferPages: true,
      });
      doc.pipe(res);

      // ESM-safe imports + safe Helvetica fallback
      const { default: fsModule } = await import("fs");
      const { default: pathModule } = await import("path");
      attachSafeRobotoFonts(doc);

      const W = doc.page.width - 80;
      const BLUE = "#1e6fbf";
      const TEAL = "#0ea5e9";
      const GRAY = "#64748b";
      const LIGHT = "#f8fafc";
      const BORDER = "#e2e8f0";

      // Logo
      const logoBase64: string | undefined = settings.logoBase64 || undefined;
      const logoHasBackground: boolean = Boolean(settings.logoHasBackground);
      const logoBgColor: string = settings.logoBgColor || "#0f172a";
      const activeLogo = (logoBase64 && logoBase64 !== "DEFAULT_TEXT_LOGO") ? logoBase64 : "DEFAULT_TEXT_LOGO";
      const cardX = 40;
      const cardY = 20;
      const cardW = 128;
      const cardH = 38;
      const cardR = 7;

      if (logoHasBackground) {
        doc.save();
        doc.fillColor(logoBgColor);
        doc.roundedRect(cardX, cardY, cardW, cardH, cardR).fill();
        doc.restore();
      }

      const padX = logoHasBackground ? 6 : 0;
      const padY = logoHasBackground ? 4 : 0;
      const imgW = cardW - padX * 2;
      const imgH = cardH - padY * 2;

      if (activeLogo === "DEFAULT_TEXT_LOGO") {
        let foundPath = null;
        try {
          const possiblePaths = [
            pathModule.resolve(process.cwd(), "client/public/logo_spv2.png"),
            pathModule.resolve(process.cwd(), "../client/public/logo_spv2.png"),
            pathModule.resolve(process.cwd(), "dist/public/logo_spv2.png"),
            pathModule.resolve(process.cwd(), "server/assets/logo_spv2.png"),
          ];
          for (const p of possiblePaths) {
            if (fsModule.existsSync(p)) {
              foundPath = p;
              break;
            }
          }
          if (foundPath) {
            const imgBuffer = fsModule.readFileSync(foundPath);
            doc.image(imgBuffer, cardX + padX, cardY + padY, {
              fit: [imgW, imgH],
              align: "center",
              valign: "center",
            });
            doc.link(cardX, cardY, cardW, cardH, "https://facturaspv.ro/");
          } else {
            doc
              .fontSize(14)
              .font("Roboto-Bold")
              .fillColor(BLUE)
              .text(tenant?.name || "Firma", 40, 40);
          }
        } catch {
          doc
            .fontSize(14)
            .font("Roboto-Bold")
            .fillColor(BLUE)
            .text(tenant?.name || "Firma", 40, 40);
        }
      } else {
        try {
          const imgBuf = Buffer.from(
            activeLogo.replace(/^data:image\/\w+;base64,/, ""),
            "base64"
          );
          doc.image(imgBuf, cardX + padX, cardY + padY, {
            fit: [imgW, imgH],
            align: "center",
            valign: "center",
          });
          const nirLogoSubtitle =
            Number(tenant?.id) === 1
              ? settings.logoSubtitle || "www.getapp.ro"
              : settings.logoSubtitle || "";
          if (nirLogoSubtitle) {
            const subHref = /^https?:\/\//i.test(nirLogoSubtitle)
              ? nirLogoSubtitle
              : `https://${nirLogoSubtitle}`;
            doc
              .fontSize(8)
              .font("Roboto-Bold")
              .fillColor(logoBgColor || "#1e3a5f")
              .text(nirLogoSubtitle, cardX, cardY + cardH + 3, {
                width: cardW,
                align: "center",
                lineBreak: false,
              });
            try {
              doc.link(cardX, cardY, cardW, cardH + 14, subHref);
            } catch {}
          }
        } catch {
          doc
            .fontSize(14)
            .font("Roboto-Bold")
            .fillColor(BLUE)
            .text(tenant?.name || "Firma", 40, 40);
        }
      }

      // Titlu
      doc
        .fontSize(18)
        .font("Roboto-Bold")
        .fillColor(TEAL)
        .text("DEVIZ DE LUCRĂRI", 40, 32, { width: W, align: "right" });

      doc.moveDown(0.3);
      doc
        .moveTo(40, 80)
        .lineTo(doc.page.width - 40, 80)
        .strokeColor(TEAL)
        .lineWidth(2)
        .stroke();

      // Info 2 Cards: Prestator & Beneficiar
      let y = 88;
      const boxW = (W - 12) / 2;
      const boxH = 78;

      // Prestator Card
      doc.rect(40, y, boxW, boxH).fillColor(LIGHT).fill();
      doc.rect(40, y, boxW, boxH).strokeColor(BORDER).lineWidth(0.5).stroke();

      doc.fontSize(7.5).font("Roboto-Bold").fillColor(GRAY).text("PRESTATOR / EMITENT", 48, y + 6);
      doc.fontSize(8.5).font("Roboto-Bold").fillColor("#0f172a").text(tenant?.name || "Companie Emitentă", 48, y + 17, { width: boxW - 16 });
      doc.fontSize(7).font("Roboto").fillColor(GRAY);
      const issuerRegCom = settings.regCom || "";
      const issuerIban = invoice?.companyIBAN || settings.iban || "";
      const issuerBank = invoice?.companyBank || settings.bank || "";
      doc.text(`CUI/CIF: ${tenant?.cui || "—"}${issuerRegCom ? ` | Reg. Com: ${issuerRegCom}` : ""}`, 48, y + 29, { width: boxW - 16 });
      if (tenant?.address) {
        doc.text(`Adresă: ${tenant.address}`, 48, y + 39, { width: boxW - 16, lineBreak: false });
      }
      if (issuerIban) {
        doc.text(`IBAN: ${issuerIban}${issuerBank ? ` (${issuerBank})` : ""}`, 48, y + 49, { width: boxW - 16, lineBreak: false });
      }
      const intocmitNume =
        invoice?.intocmitDe ||
        extractNoteField(deviz.notes, /(?:întocmit\s*de|intocmit\s*de|reprezentant)\s*[:\-]\s*([^\n|]+)/i) ||
        settings.intocmitDe ||
        settings.representativeName ||
        "Administrator";
      doc.text(`Întocmit de: ${intocmitNume}`, 48, y + 59, { width: boxW - 16, lineBreak: false });

      // Beneficiar Card
      const box2X = 40 + boxW + 12;
      doc.rect(box2X, y, boxW, boxH).fillColor(LIGHT).fill();
      doc.rect(box2X, y, boxW, boxH).strokeColor(BORDER).lineWidth(0.5).stroke();

      doc.fontSize(7.5).font("Roboto-Bold").fillColor(GRAY).text("BENEFICIAR / CLIENT", box2X + 8, y + 6);
      const clientNume = invoice?.clientName || "—";
      const clientCuiVal = invoice?.clientCUI || "—";
      doc.fontSize(8.5).font("Roboto-Bold").fillColor("#0f172a").text(clientNume, box2X + 8, y + 17, { width: boxW - 16 });
      doc.fontSize(7).font("Roboto").fillColor(GRAY);
      doc.text(`CUI/CIF: ${clientCuiVal}${invoice?.clientRegCom ? ` | Reg. Com: ${invoice.clientRegCom}` : ""}`, box2X + 8, y + 29, { width: boxW - 16 });
      const clientAddr = [invoice?.clientAddress, invoice?.clientCity].filter(Boolean).join(", ") || "—";
      doc.text(`Adresă: ${clientAddr}`, box2X + 8, y + 39, { width: boxW - 16, lineBreak: false });
      doc.text(`Nr. Deviz: ${deviz.number}  |  Data: ${new Date(deviz.date).toLocaleDateString("ro-RO")}`, box2X + 8, y + 49, { width: boxW - 16, lineBreak: false });
      const invNumDisplay = invoice?.number || (deviz.invoiceId ? `#${deviz.invoiceId}` : "—");
      doc.text(`Factură asociată: ${invNumDisplay}`, box2X + 8, y + 59, { width: boxW - 16, lineBreak: false });

      y += boxH + 12;

      // Tabel Header & Columns
      const colNr = 26;
      const colCode = showCodes ? 60 : 0;
      const colQty = 60;
      const colPrice = 80;
      const colVal = 90;
      const colDesc = W - colNr - colCode - colQty - colPrice - colVal;

      const xNr = 40;
      const xDesc = xNr + colNr;
      const xCode = xDesc + colDesc;
      const xQty = xCode + colCode;
      const xPrice = xQty + colQty;
      const xVal = xPrice + colPrice;

      const isServicesDeviz =
        Number(deviz.totalMaterials || 0) === 0 ||
        Boolean(deviz.notes && (deviz.notes.includes("Smart QR") || deviz.notes.includes("SaaS")));

      const devizCurrency = String(invoice?.currency || "RON").trim().toUpperCase() || "RON";
      let vatRate = 21;
      if (invoice) {
        const invSub = Number(invoice.subtotal ?? 0);
        const invVat = Number(invoice.totalVAT ?? NaN);
        const invTot = Number(invoice.total ?? 0);
        if (Number.isFinite(invVat) && invVat === 0 && (invTot !== 0 || invSub !== 0)) {
          vatRate = 0;
        } else if (linkedInvVatRates.length > 0) {
          vatRate = linkedInvVatRates[0];
        } else if (Number.isFinite(invVat) && invSub > 0) {
          vatRate = Math.round((invVat / invSub) * 100);
        }
      }

      const headerH = 18;
      const drawHeader = (curY: number) => {
        doc.rect(40, curY, W, headerH).fillColor(TEAL).fill();
        doc.fontSize(7.5).font("Roboto-Bold").fillColor("white");
        doc.text("Nr.", xNr, curY + 5, { width: colNr, align: "center" });
        doc.text(isServicesDeviz ? "Denumire" : "Denumire / Tip", xDesc + 6, curY + 5, { width: colDesc - 12 });
        if (showCodes) {
          doc.text("Cod", xCode + 4, curY + 5, { width: colCode - 8 });
        }
        doc.text("Cantitate", xQty, curY + 5, { width: colQty - 6, align: "right" });
        doc.text("Preț unitar", xPrice, curY + 5, { width: colPrice - 6, align: "right" });
        doc.text(`Valoare ${devizCurrency}`, xVal, curY + 5, { width: colVal - 6, align: "right" });
      };

      drawHeader(y);
      y += headerH;

      // Linii
      lines.forEach((l, i) => {
        doc.fontSize(8).font("Roboto");
        const cleanDesc = (l.description || "").replace(/^\[MANOPERA\]\s*/i, "").trim();
        const descText = (!isServicesDeviz && l.type !== "MANOPERA") ? `[${l.type}] ${cleanDesc}` : cleanDesc;
        const descH = doc.heightOfString(descText, { width: colDesc - 12 });
        const codeH = showCodes && l.code ? doc.heightOfString(l.code, { width: colCode - 8 }) : 0;
        const textH = Math.max(descH, codeH);
        const rowH = Math.max(20, Math.ceil(textH + 10));

        if (y + rowH > doc.page.height - 110) {
          doc.addPage();
          y = 40;
          drawHeader(y);
          y += headerH;
        }

        doc
          .rect(40, y, W, rowH)
          .fillColor(i % 2 === 0 ? "white" : "#f8fafc")
          .fill();
        doc.rect(40, y, W, rowH).strokeColor(BORDER).lineWidth(0.5).stroke();

        doc.fontSize(8).font("Roboto").fillColor("#1e293b");
        const cellY = y + 5;
        doc.text(`${i + 1}`, xNr, cellY, { width: colNr, align: "center" });
        doc.text(descText, xDesc + 6, cellY, { width: colDesc - 12 });
        if (showCodes) {
          doc.text(l.code || "—", xCode + 4, cellY, { width: colCode - 8 });
        }
        doc.text(Number(l.quantity).toFixed(2), xQty, cellY, {
          width: colQty - 6,
          align: "right",
        });
        doc.text(Number(l.unitPrice).toFixed(2), xPrice, cellY, {
          width: colPrice - 6,
          align: "right",
        });
        doc.text(Number(l.total).toFixed(2), xVal, cellY, {
          width: colVal - 6,
          align: "right",
        });
        y += rowH;
      });

      // ── Totaluri cu TVA ──────────────────────────────────────────
      const totalFaraTVA = Number(deviz.total) || 0;
      const totalTVA = Math.round(totalFaraTVA * (vatRate / 100) * 100) / 100;
      const totalCuTVA = Math.round((totalFaraTVA + totalTVA) * 100) / 100;

      if (y + 110 > doc.page.height - 40) {
        doc.addPage();
        y = 40;
      }

      y += 6;
      const totalsLabelW = W - 140;
      const totalsValX = 40 + W - 130;
      const totalsValW = 124;

      if (!isServicesDeviz) {
        // Total Materiale
        doc.rect(40, y, W, 16).fillColor(LIGHT).fill();
        doc.rect(40, y, W, 16).strokeColor(BORDER).lineWidth(0.3).stroke();
        doc.fontSize(7.5).font("Roboto-Bold").fillColor(GRAY);
        doc.text("TOTAL MATERIALE:", 45, y + 4.5, { width: totalsLabelW, align: "right" });
        doc.text(`${Number(deviz.totalMaterials).toFixed(2)} ${devizCurrency}`, totalsValX, y + 4.5, {
          width: totalsValW,
          align: "right",
        });
        y += 16;

        // Total Servicii
        doc.rect(40, y, W, 16).fillColor(LIGHT).fill();
        doc.rect(40, y, W, 16).strokeColor(BORDER).lineWidth(0.3).stroke();
        doc.fontSize(7.5).font("Roboto-Bold").fillColor(GRAY);
        doc.text("TOTAL SERVICII:", 45, y + 4.5, { width: totalsLabelW, align: "right" });
        doc.text(`${Number(deviz.totalLabor).toFixed(2)} ${devizCurrency}`, totalsValX, y + 4.5, {
          width: totalsValW,
          align: "right",
        });
        y += 16;
      }

      // Total fara TVA
      doc.rect(40, y, W, 16).fillColor("#e0f2fe").fill();
      doc.rect(40, y, W, 16).strokeColor(BORDER).lineWidth(0.3).stroke();
      doc.fontSize(8).font("Roboto-Bold").fillColor("#0369a1");
      doc.text("TOTAL FĂRĂ TVA:", 45, y + 4.5, { width: totalsLabelW, align: "right" });
      doc.text(`${totalFaraTVA.toFixed(2)} ${devizCurrency}`, totalsValX, y + 4.5, {
        width: totalsValW,
        align: "right",
      });
      y += 16;

      // TVA dinamic
      doc.rect(40, y, W, 16).fillColor("#e0f2fe").fill();
      doc.rect(40, y, W, 16).strokeColor(BORDER).lineWidth(0.3).stroke();
      doc.fontSize(8).font("Roboto-Bold").fillColor("#0369a1");
      doc.text(`TVA ${vatRate}%:`, 45, y + 4.5, { width: totalsLabelW, align: "right" });
      doc.text(`${totalTVA.toFixed(2)} ${devizCurrency}`, totalsValX, y + 4.5, {
        width: totalsValW,
        align: "right",
      });
      y += 16;

      // TOTAL CU TVA
      doc.rect(40, y, W, 22).fillColor("#0284c7").fill();
      doc.fontSize(9.5).font("Roboto-Bold").fillColor("white");
      doc.text("TOTAL DE PLATĂ (incl. TVA):", 45, y + 6, {
        width: totalsLabelW,
        align: "right",
      });
      doc.text(`${totalCuTVA.toFixed(2)} ${devizCurrency}`, totalsValX, y + 6, {
        width: totalsValW,
        align: "right",
      });

      // Semnături
      y += 34;
      if (y + 40 > doc.page.height - 40) {
        doc.addPage();
        y = 40;
      }
      doc.fontSize(7.5).font("Roboto-Bold").fillColor(GRAY);
      doc.text("Semnătură Prestator / Întocmit:", 45, y);
      doc.text("Semnătură Beneficiar de primire:", 40 + W - 180, y);
      doc.fontSize(7).font("Roboto").fillColor("#334155");
      doc.text(intocmitNume, 45, y + 12);
      if (invoice?.delegat) {
        doc.text(`Delegat: ${invoice.delegat}`, 40 + W - 180, y + 12);
      }

      doc.end();
    } catch (e: any) {
      console.error("[PDF Deviz Route] Error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
    }
  });

  // ─── GET /api/pdf/bon-consum/:id — PDF Bon de Consum ─────────────────────
  router.get("/bon-consum/:id", async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ error: "ID invalid" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "DB unavailable" });
        return;
      }

      const { bonuriConsum, bonuriConsumLines, tenants } =
        await import("../drizzle/schema");

      const [bon] = await db
        .select()
        .from(bonuriConsum)
        .where(eq(bonuriConsum.id, id));
      if (!bon) {
        res.status(404).json({ error: "Bonul nu a fost găsit" });
        return;
      }

      const lines = await db
        .select()
        .from(bonuriConsumLines)
        .where(eq(bonuriConsumLines.bonId, id))
        .orderBy(bonuriConsumLines.lineOrder);

      const [tenant] = await db
        .select()
        .from(tenants)
        .where(eq(tenants.id, bon.tenantId));
      let settings: any = {};
      try {
        settings = JSON.parse(tenant?.settings || "{}");
      } catch {}

      const isDownload = req.query.download === "1";
      const filename = `BonConsum-${bon.number || id}.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(filename)}"`
      );

      const PDFDocument = (await import("pdfkit")).default;
      const doc = new PDFDocument({
        size: "A4",
        margin: 40,
        bufferPages: true,
      });
      doc.pipe(res);

      attachSafeRobotoFonts(doc);

      const W = doc.page.width - 80;
      const BLUE = "#1e6fbf";
      const TEAL = "#f59e0b"; // Orange/Amber pt Bon
      const GRAY = "#64748b";
      const LIGHT = "#f8fafc";
      const BORDER = "#e2e8f0";

      // Logo
      const logoBase64: string | undefined = settings.logoBase64 || undefined;
      const logoHasBackground: boolean = Boolean(settings.logoHasBackground);
      const logoBgColor: string = settings.logoBgColor || "#0f172a";
      const activeLogo = (logoBase64 && logoBase64 !== "DEFAULT_TEXT_LOGO") ? logoBase64 : "DEFAULT_TEXT_LOGO";
      const cardX = 40;
      const cardY = 20;
      const cardW = 128;
      const cardH = 38;
      const cardR = 7;

      if (logoHasBackground) {
        doc.save();
        doc.fillColor(logoBgColor);
        doc.roundedRect(cardX, cardY, cardW, cardH, cardR).fill();
        doc.restore();
      }

      const padX = logoHasBackground ? 6 : 0;
      const padY = logoHasBackground ? 4 : 0;
      const imgW = cardW - padX * 2;
      const imgH = cardH - padY * 2;

      if (activeLogo === "DEFAULT_TEXT_LOGO") {
        let foundPath = null;
        try {
          const possiblePaths = [
            path.resolve(process.cwd(), "client/public/logo_spv2.png"),
            path.resolve(process.cwd(), "../client/public/logo_spv2.png"),
            path.resolve(process.cwd(), "dist/public/logo_spv2.png"),
            path.resolve(process.cwd(), "server/assets/logo_spv2.png"),
          ];
          for (const p of possiblePaths) {
            if (fs.existsSync(p)) {
              foundPath = p;
              break;
            }
          }
          if (foundPath) {
            const imgBuffer = fs.readFileSync(foundPath);
            doc.image(imgBuffer, cardX + padX, cardY + padY, {
              fit: [imgW, imgH],
              align: "center",
              valign: "center",
            });
            doc.link(cardX, cardY, cardW, cardH, "https://facturaspv.ro/");
          } else {
            doc
              .fontSize(14)
              .font("Roboto-Bold")
              .fillColor(BLUE)
              .text(tenant?.name || "Firma", 40, 40);
          }
        } catch {
          doc
            .fontSize(14)
            .font("Roboto-Bold")
            .fillColor(BLUE)
            .text(tenant?.name || "Firma", 40, 40);
        }
      } else {
        try {
          const imgBuf = Buffer.from(
            activeLogo.replace(/^data:image\/\w+;base64,/, ""),
            "base64"
          );
          doc.image(imgBuf, cardX + padX, cardY + padY, {
            fit: [imgW, imgH],
            align: "center",
            valign: "center",
          });
          const nirLogoSubtitle =
            Number(tenant?.id) === 1
              ? settings.logoSubtitle || "www.getapp.ro"
              : settings.logoSubtitle || "";
          if (nirLogoSubtitle) {
            const subHref = /^https?:\/\//i.test(nirLogoSubtitle)
              ? nirLogoSubtitle
              : `https://${nirLogoSubtitle}`;
            doc
              .fontSize(8)
              .font("Roboto-Bold")
              .fillColor(logoBgColor || "#1e3a5f")
              .text(nirLogoSubtitle, cardX, cardY + cardH + 3, {
                width: cardW,
                align: "center",
                lineBreak: false,
              });
            try {
              doc.link(cardX, cardY, cardW, cardH + 14, subHref);
            } catch {}
          }
        } catch {
          doc
            .fontSize(14)
            .font("Roboto-Bold")
            .fillColor(BLUE)
            .text(tenant?.name || "Firma", 40, 40);
        }
      }

      // Titlu
      doc
        .fontSize(18)
        .font("Roboto-Bold")
        .fillColor(TEAL)
        .text("BON DE CONSUM", 40, 32, { width: W, align: "right" });
      doc
        .fontSize(9)
        .font("Roboto")
        .fillColor(GRAY)
        .text("(Cod formular 14-3-4A)", 40, 54, { width: W, align: "right" });

      doc.moveDown(0.3);
      doc
        .moveTo(40, 90)
        .lineTo(doc.page.width - 40, 90)
        .strokeColor(TEAL)
        .lineWidth(2)
        .stroke();

      // Info
      let y = 100;
      doc.rect(40, y, W, 50).fillColor(LIGHT).fill();
      doc.rect(40, y, W, 50).strokeColor(BORDER).lineWidth(0.5).stroke();

      doc
        .fontSize(7)
        .font("Roboto-Bold")
        .fillColor(GRAY)
        .text("DATE BON DE CONSUM", 50, y + 6);
      doc
        .fontSize(7)
        .font("Roboto")
        .fillColor(GRAY)
        .text("Nr. Bon:", 50, y + 20);
      doc
        .fontSize(8)
        .font("Roboto-Bold")
        .fillColor("#1e293b")
        .text(bon.number, 50, y + 30);

      doc
        .fontSize(7)
        .font("Roboto")
        .fillColor(GRAY)
        .text("Data eliberării:", 150, y + 20);
      doc
        .fontSize(8)
        .font("Roboto-Bold")
        .fillColor("#1e293b")
        .text(new Date(bon.date).toLocaleDateString("ro-RO"), 150, y + 30);

      doc
        .fontSize(7)
        .font("Roboto")
        .fillColor(GRAY)
        .text("Gestiunea:", 250, y + 20);
      doc
        .fontSize(8)
        .font("Roboto-Bold")
        .fillColor("#1e293b")
        .text(bon.gestiune || "—", 250, y + 30);

      doc
        .fontSize(7)
        .font("Roboto")
        .fillColor(GRAY)
        .text("Deviz:", 350, y + 20);
      doc
        .fontSize(8)
        .font("Roboto-Bold")
        .fillColor("#1e293b")
        .text(bon.devizId ? `#${bon.devizId}` : "—", 350, y + 30);

      y += 65;

      // Tabel Header & Columns
      const colNr = 26;
      const colQty = 60;
      const colPrice = 80;
      const colVal = 90;
      const colDesc = W - colNr - colQty - colPrice - colVal;

      const xNr = 40;
      const xDesc = xNr + colNr;
      const xQty = xDesc + colDesc;
      const xPrice = xQty + colQty;
      const xVal = xPrice + colPrice;

      const headerH = 18;
      const drawHeader = (curY: number) => {
        doc.rect(40, curY, W, headerH).fillColor(TEAL).fill();
        doc.fontSize(7.5).font("Roboto-Bold").fillColor("white");
        doc.text("Nr.", xNr, curY + 5, { width: colNr, align: "center" });
        doc.text("Denumire material", xDesc + 6, curY + 5, { width: colDesc - 12, align: "left" });
        doc.text("Cantitate", xQty, curY + 5, { width: colQty - 6, align: "right" });
        doc.text("Preț unitar", xPrice, curY + 5, { width: colPrice - 6, align: "right" });
        doc.text("Valoare RON", xVal, curY + 5, { width: colVal - 6, align: "right" });
      };

      drawHeader(y);
      y += headerH;

      // Linii
      let totalBon = 0;
      lines.forEach((l, i) => {
        const descText = String(l.description || "");
        doc.fontSize(8).font("Roboto");
        const descH = doc.heightOfString(descText, { width: colDesc - 12 });
        const rowH = Math.max(20, Math.ceil(descH + 10));

        if (y + rowH > doc.page.height - 110) {
          doc.addPage();
          y = 40;
          drawHeader(y);
          y += headerH;
        }

        doc
          .rect(40, y, W, rowH)
          .fillColor(i % 2 === 0 ? "white" : "#f8fafc")
          .fill();
        doc.rect(40, y, W, rowH).strokeColor(BORDER).lineWidth(0.5).stroke();

        doc.fontSize(8).font("Roboto").fillColor("#1e293b");
        const cellY = y + 5;
        doc.text(`${i + 1}`, xNr, cellY, { width: colNr, align: "center" });
        doc.text(descText, xDesc + 6, cellY, { width: colDesc - 12 });
        doc.text(Number(l.quantity).toFixed(2), xQty, cellY, {
          width: colQty - 6,
          align: "right",
        });
        doc.text(Number(l.unitPrice).toFixed(2), xPrice, cellY, {
          width: colPrice - 6,
          align: "right",
        });
        doc.text(Number(l.total).toFixed(2), xVal, cellY, {
          width: colVal - 6,
          align: "right",
        });
        totalBon += Number(l.total);
        y += rowH;
      });

      // Totals
      if (y + 50 > doc.page.height - 100) {
        doc.addPage();
        y = 40;
      }
      y += 6;
      const totalsLabelW = W - 140;
      const totalsValX = 40 + W - 130;
      const totalsValW = 124;

      doc.rect(40, y, W, 22).fillColor("#d97706").fill();
      doc.fontSize(9.5).font("Roboto-Bold").fillColor("white");
      doc.text("TOTAL BON:", 45, y + 6, { width: totalsLabelW, align: "right" });
      doc.text(totalBon.toFixed(2) + " RON", totalsValX, y + 6, {
        width: totalsValW,
        align: "right",
      });
      y += 30;

      // Semnaturi
      if (y > doc.page.height - 100) {
        doc.addPage();
        y = 40;
      }
      const mW = W / 3;
      ["Eliberator (Gestiune)", "Primit", "Aprobat"].forEach((label, i) => {
        const mx = 40 + i * mW;
        doc
          .rect(mx, y, mW - 8, 55)
          .strokeColor(BORDER)
          .lineWidth(0.5)
          .stroke();
        doc
          .fontSize(7)
          .font("Roboto-Bold")
          .fillColor(GRAY)
          .text(label, mx + 6, y + 5);
        doc
          .moveTo(mx + 6, y + 46)
          .lineTo(mx + mW - 20, y + 46)
          .strokeColor("#94a3b8")
          .lineWidth(0.5)
          .stroke();
        doc
          .fontSize(6)
          .font("Roboto")
          .fillColor(GRAY)
          .text("Semnătura", mx + 6, y + 48);
      });

      doc.end();
    } catch (e: any) {
      console.error("[PDF Bon Consum Route] Error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
    }
  });

  // GET /api/pdf/contract/:id?download=1
  router.get("/contract/:id", async (req: Request, res: Response) => {
    try {
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ error: "ID invalid" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "DB unavailable" });
        return;
      }

      const { contracts, clients, tenants } = await import("../drizzle/schema");
      const [contract] = await db
        .select({
          id: contracts.id,
          tenantId: contracts.tenantId,
          partnerId: contracts.partnerId,
          parentContractId: contracts.parentContractId,
          type: contracts.type,
          title: contracts.title,
          number: contracts.number,
          date: contracts.date,
          validFrom: contracts.validFrom,
          validUntil: contracts.validUntil,
          value: contracts.value,
          currency: contracts.currency,
          status: contracts.status,
          contentHtml: contracts.contentHtml,
          fileUrl: contracts.fileUrl,
          fileName: contracts.fileName,
          notes: contracts.notes,
          supplierSignature: contracts.supplierSignature,
          clientSignature: contracts.clientSignature,
          signatureType: contracts.signatureType,
          digitalSignatureMetadata: contracts.digitalSignatureMetadata,
          signedAt: contracts.signedAt,
          partnerName: clients.name,
          partnerCui: clients.cui,
          partnerRegCom: clients.regCom,
          partnerAddress: clients.address,
          partnerCity: clients.city,
          partnerCountry: clients.country,
          partnerPhone: clients.phone,
          partnerEmail: clients.email,
        })
        .from(contracts)
        .leftJoin(
          clients,
          and(
            eq(contracts.partnerId, clients.id),
            eq(clients.tenantId, contracts.tenantId)
          )
        )
        .where(eq(contracts.id, id));

      if (!contract) {
        res.status(404).json({ error: "Contractul nu a fost găsit" });
        return;
      }

      const isDownload = req.query.download === "1";
      const isWord = req.query.format === "word" || req.query.docx === "1";
      const safeFilename = `${contract.type.toUpperCase()}_${contract.number.replace(/[^a-zA-Z0-9_-]/g, "_")}.pdf`;
      const isLegacyTradeInvest = Number(contract.tenantId) === 1;
      const legacyContracteDir = path.resolve(process.cwd(), "contracte");
      const allowedContractDirs = [
        path.resolve(process.cwd(), "dist", "public", "uploads", "contracts"),
        path.resolve(process.cwd(), "client", "public", "uploads", "contracts"),
        path.resolve(process.cwd(), "public", "uploads", "contracts"),
        path.resolve(process.cwd(), "uploads", "contracts"),
        ...(isLegacyTradeInvest ? [legacyContracteDir] : []),
      ];

      const isCandidateOwnedByContractTenant = async (candidatePath: string): Promise<boolean> => {
        if (!isPathWithinAllowedDirs(candidatePath, allowedContractDirs)) return false;
        if (!isExistingRegularFile(candidatePath)) return false;
        const resolved = path.resolve(candidatePath);
        if (resolved.startsWith(legacyContracteDir + path.sep)) {
          return isLegacyTradeInvest;
        }
        const candBase = path.basename(resolved);
        const tenantPrefix = `t${contract.tenantId}-`;
        if (candBase.startsWith(tenantPrefix)) {
          return true;
        }
        if (/^t\d+-/.test(candBase)) {
          return false;
        }
        if (!isLegacyTradeInvest) {
          return false;
        }
        const pdfEquiv = candBase.replace(/\.docx$/i, ".pdf");
        const [foreignOwner] = await db
          .select({ id: contracts.id })
          .from(contracts)
          .where(
            and(
              sql`${contracts.tenantId} != ${contract.tenantId}`,
              sql`(${contracts.fileUrl} LIKE ${`%/${candBase}`} OR ${contracts.fileUrl} LIKE ${`%/${pdfEquiv}`})`
            )
          )
          .limit(1);
        return !foreignOwner;
      };

      // 0. Daca s-a cerut format Word (.docx)
      if (isWord) {
        const safeDocxFilename = `${contract.type.toUpperCase()}_${contract.number.replace(/[^a-zA-Z0-9_-]/g, "_")}.docx`;
        const docxPath = contract.fileUrl?.trim().replace(/\.pdf$/i, ".docx");
        const hasTraversal = Boolean(docxPath && (docxPath.includes("..") || docxPath.includes("\0")));
        const relativeDocx =
          docxPath && !hasTraversal
            ? docxPath.startsWith("/")
              ? docxPath.slice(1)
              : docxPath
            : null;

        const docxCandidates = [
          relativeDocx ? path.resolve(process.cwd(), relativeDocx) : null,
          relativeDocx ? path.resolve(process.cwd(), "dist", "public", relativeDocx) : null,
          relativeDocx ? path.resolve(process.cwd(), "client", "public", relativeDocx) : null,
          relativeDocx ? path.resolve(process.cwd(), "public", relativeDocx) : null,
        ].filter(Boolean) as string[];

        let foundDocx: string | null = null;
        for (const c of docxCandidates) {
          if (await isCandidateOwnedByContractTenant(c)) {
            foundDocx = c;
            break;
          }
        }

        if (foundDocx) {
          res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="${safeDocxFilename}"`
          );
          streamFileSafely(foundDocx, res);
          return;
        }
      }

      // 1. Daca exista fisier uploadat direct, il servim
      if (contract.fileUrl) {
        const cleanFileUrl = contract.fileUrl.trim();
        if (!cleanFileUrl.includes("..") && !cleanFileUrl.includes("\0")) {
          const relativePath = cleanFileUrl.startsWith("/") ? cleanFileUrl.slice(1) : cleanFileUrl;
          const baseName = path.basename(cleanFileUrl);
          const baseWithSpaces = baseName.replace(/_/g, " ");
          const baseWithUnderscores = baseName.replace(/\s+/g, "_");

          const candidates = [
            path.resolve(process.cwd(), "dist", "public", relativePath),
            path.resolve(process.cwd(), "client", "public", relativePath),
            path.resolve(process.cwd(), relativePath),
            path.resolve(process.cwd(), "public", relativePath),
            path.resolve(process.cwd(), "client", "public", "uploads", "contracts", baseName),
            path.resolve(process.cwd(), "client", "public", "uploads", "contracts", baseWithUnderscores),
            path.resolve(process.cwd(), "dist", "public", "uploads", "contracts", baseName),
            path.resolve(process.cwd(), "dist", "public", "uploads", "contracts", baseWithUnderscores),
            ...(isLegacyTradeInvest
              ? [
                  path.resolve(process.cwd(), "contracte", baseName),
                  path.resolve(process.cwd(), "contracte", baseWithSpaces),
                  path.resolve(process.cwd(), "contracte", baseWithUnderscores),
                ]
              : []),
          ];

          let foundPath: string | null = null;
          for (const p of candidates) {
            if (await isCandidateOwnedByContractTenant(p)) {
              foundPath = p;
              break;
            }
          }

          if (foundPath) {
            res.setHeader("Content-Type", "application/pdf");
            res.setHeader(
              "Content-Disposition",
              `${isDownload ? "attachment" : "inline"}; filename="${safeFilename}"`
            );
            streamFileSafely(foundPath, res);
            return;
          }

          if (contract.tenantId) {
            const storedContract = await readStoredFileBuffer({
              tenantId: Number(contract.tenantId),
              fileUrl: String(contract.fileUrl).trim(),
              cacheDirs: [
                path.resolve(process.cwd(), "dist", "public", "uploads", "contracts"),
                path.resolve(process.cwd(), "client", "public", "uploads", "contracts"),
              ],
            });
            if (storedContract) {
              res.setHeader("Content-Type", storedContract.mimeType || "application/pdf");
              res.setHeader(
                "Content-Disposition",
                `${isDownload ? "attachment" : "inline"}; filename="${safeFilename}"`
              );
              res.send(storedContract.buffer);
              return;
            }
          }
        }
      }

      // 2. Daca este contract generat din aplicatie sau nu are fisier fizic, generam PDF-ul dinamic
      const [tenant] = await db.select().from(tenants).where(eq(tenants.id, contract.tenantId));

      let tenantSettings: any = {};
      if (tenant?.settings) {
        try {
          tenantSettings = JSON.parse(tenant.settings);
        } catch {}
      }

      const PDFDocument = (await import("pdfkit")).default;
      const doc = new PDFDocument({
        size: "A4",
        margins: { top: 40, bottom: 45, left: 40, right: 40 },
        autoFirstPage: true,
        bufferPages: true,
      });

      // Register fonts with safe fallback
      const robotoReg = path.resolve(process.cwd(), "server/assets/fonts/Roboto-Regular.ttf");
      const robotoBold = path.resolve(process.cwd(), "server/assets/fonts/Roboto-Bold.ttf");
      const hasCustomFont = fs.existsSync(robotoReg) && fs.existsSync(robotoBold);
      if (hasCustomFont) {
        doc.registerFont("Roboto", robotoReg);
        doc.registerFont("Roboto-Bold", robotoBold);
      }
      const fontRegular = hasCustomFont ? "Roboto" : "Helvetica";
      const fontBold = hasCustomFont ? "Roboto-Bold" : "Helvetica-Bold";

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `${isDownload ? "attachment" : "inline"}; filename="${safeFilename}"`
      );
      doc.pipe(res);

      const PRIMARY = "#1e3a8a";
      const TEXT_MAIN = "#0f172a";
      const TEXT_MUTED = "#475569";
      const BORDER_COLOR = "#cbd5e1";
      const BG_CARD = "#f8fafc";

      // Antet Companie (Prestator)
      doc.rect(40, 40, 515, 80).fillColor(BG_CARD).fill();
      doc.rect(40, 40, 515, 80).strokeColor(BORDER_COLOR).lineWidth(0.5).stroke();

      doc.fillColor(PRIMARY).fontSize(14).font(fontBold).text(tenant?.name || "Furnizor / Prestator", 55, 52);
      doc.fillColor(TEXT_MUTED).fontSize(8).font(fontRegular);
      doc.text(`CUI: ${tenant?.cui || tenantSettings.cui || tenantSettings.fiscalCode || "-"} | Reg. Com: ${tenantSettings.regCom || "-"}`, 55, 72);
      doc.text(`Sediu: ${tenant?.address || tenantSettings.address || "-"}, ${tenantSettings.city || ""}, România`, 55, 84);
      doc.text(`IBAN: ${tenantSettings.iban || "-"} | Bancă: ${tenantSettings.bank || "-"}`, 55, 96);

      // Titlu Document
      let docTitle = "CONTRACT CADRU";
      if (contract.type === "act_aditional") docTitle = "ACT ADIȚIONAL";
      else if (contract.type === "pv_receptie") docTitle = "PROCES VERBAL DE RECEPȚIE";

      doc.fillColor(PRIMARY).fontSize(16).font(fontBold).text(`${docTitle} Nr. ${contract.number}`, 40, 140, { align: "center" });
      doc.fillColor(TEXT_MUTED).fontSize(9).font(fontRegular).text(`Data încheierii: ${contract.date}`, 40, 162, { align: "center" });

      // Casetă Partener (Beneficiar / Furnizor)
      const partY = 185;
      doc.rect(40, partY, 515, 65).fillColor(BG_CARD).fill();
      doc.rect(40, partY, 515, 65).strokeColor(BORDER_COLOR).lineWidth(0.5).stroke();

      doc.fillColor(PRIMARY).fontSize(9).font(fontBold).text("BENEFICIAR / PARTENER CONTRACTUAL", 55, partY + 10);
      doc.fillColor(TEXT_MAIN).fontSize(10).font(fontBold).text(contract.partnerName || "Nespecificat", 55, partY + 24);
      doc.fillColor(TEXT_MUTED).fontSize(8).font(fontRegular);
      doc.text(`CUI: ${contract.partnerCui || "-"} | Reg. Com: ${contract.partnerRegCom || "-"}`, 55, partY + 38);
      doc.text(`Sediu: ${contract.partnerAddress || "-"}, ${contract.partnerCity || "-"} | Telefon: ${contract.partnerPhone || "-"}`, 55, partY + 50);

      // Continut Contract / Clauze
      let curY = 270;
      doc.fillColor(PRIMARY).fontSize(11).font(fontBold).text("CLAUZE CONTRACTUALE & DISPOZIȚII", 40, curY);
      curY += 20;

      // Daca exista text HTML sau note, le curatam si afisam
      let bodyText = contract.contentHtml || contract.notes || "";
      bodyText = bodyText
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
        .replace(/<h2[^>]*>/gi, "\n\n")
        .replace(/<h3[^>]*>/gi, "\n\n")
        .replace(/<\/h[23]>/gi, "\n")
        .replace(/<p[^>]*>/gi, "\n")
        .replace(/<\/p>/gi, "")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<li[^>]*>/gi, "\n• ")
        .replace(/<\/?[^>]+(>|$)/g, "")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .trim();

      if (!bodyText) {
        bodyText = `Prezentul document atestă relațiile comerciale agreate între părți conform Comenzilor și Devizelor tehnice semnate.\nValabilitate: ${contract.validFrom || contract.date} - ${contract.validUntil || "nedeterminată"}.\nValoare: ${contract.value || "0.00"} ${contract.currency || "RON"}.`;
      }

      doc.fillColor(TEXT_MAIN).fontSize(9).font(fontRegular).text(bodyText, 40, curY, {
        width: 515,
        lineGap: 4,
      });

      // Casete Semnaturi la final
      const endY = 690;
      doc.rect(40, endY, 245, 95).strokeColor(BORDER_COLOR).lineWidth(0.5).stroke();
      doc.rect(310, endY, 245, 95).strokeColor(BORDER_COLOR).lineWidth(0.5).stroke();

      doc.fillColor(PRIMARY).fontSize(8).font(fontBold);
      doc.text("FURNIZOR / PRESTATOR", 50, endY + 8);
      doc.text("BENEFICIAR / CLIENT", 320, endY + 8);

      doc.fillColor(TEXT_MUTED).fontSize(7).font(fontRegular);
      doc.text(tenant?.name || "Furnizor / Prestator", 50, endY + 20);
      doc.text(contract.partnerName || "Reprezentant Legal", 320, endY + 20);

      // Helper pentru decodare imagine base64 semnatură
      const parseSignatureBuffer = (val?: string | null): Buffer | null => {
        if (!val) return null;
        try {
          const match = val.match(/^data:image\/\w+;base64,(.+)$/s);
          const raw = match ? match[1] : val;
          if (raw.length > 50) return Buffer.from(raw, "base64");
          return null;
        } catch {
          return null;
        }
      };

      // Semnătură Furnizor (Olografică sau Digitală)
      const suppBuf = parseSignatureBuffer(contract.supplierSignature);
      if (suppBuf) {
        try {
          doc.image(suppBuf, 50, endY + 34, { fit: [180, 42] });
          doc.fillColor("#059669").fontSize(6).font(fontBold).text("Semnat Olografic Digital", 50, endY + 80);
        } catch {
          doc.fillColor(TEXT_MUTED).fontSize(7).font(fontRegular).text("Semnătura & Ștampila", 50, endY + 75);
        }
      } else if (contract.signatureType === "digital" && contract.digitalSignatureMetadata) {
        doc.rect(50, endY + 34, 180, 42).fillColor("#f0fdf4").fill();
        doc.rect(50, endY + 34, 180, 42).strokeColor("#86efac").lineWidth(0.5).stroke();
        doc.fillColor("#15803d").fontSize(7).font(fontBold).text("CERTIFICAT DIGITAL eIDAS", 58, endY + 40);
        doc.fillColor("#166534").fontSize(6).font(fontRegular).text(`Semnat la: ${contract.signedAt || contract.date}`, 58, endY + 52);
        doc.text("Integritate garantată SHA-256", 58, endY + 62);
      } else {
        doc.fillColor(TEXT_MUTED).fontSize(7).font(fontRegular).text("Semnătura & Ștampila", 50, endY + 75);
      }

      // Semnătură Beneficiar (Olografică sau Digitală)
      const clientBuf = parseSignatureBuffer(contract.clientSignature);
      if (clientBuf) {
        try {
          doc.image(clientBuf, 320, endY + 34, { fit: [180, 42] });
          doc.fillColor("#059669").fontSize(6).font(fontBold).text("Semnat Olografic Digital", 320, endY + 80);
        } catch {
          doc.fillColor(TEXT_MUTED).fontSize(7).font(fontRegular).text("Semnătura & Ștampila", 320, endY + 75);
        }
      } else if (contract.signatureType === "digital" && contract.digitalSignatureMetadata) {
        doc.rect(320, endY + 34, 180, 42).fillColor("#f0fdf4").fill();
        doc.rect(320, endY + 34, 180, 42).strokeColor("#86efac").lineWidth(0.5).stroke();
        doc.fillColor("#15803d").fontSize(7).font(fontBold).text("CERTIFICAT DIGITAL eIDAS", 328, endY + 40);
        doc.fillColor("#166534").fontSize(6).font(fontRegular).text(`Semnat la: ${contract.signedAt || contract.date}`, 328, endY + 52);
        doc.text("Integritate garantată SHA-256", 328, endY + 62);
      } else {
        doc.fillColor(TEXT_MUTED).fontSize(7).font(fontRegular).text("Semnătura & Ștampila", 320, endY + 75);
      }

      // Numerotare pagini in footer
      const range = doc.bufferedPageRange();
      for (let i = range.start; i < range.start + range.count; i++) {
        doc.switchToPage(i);
        doc.fillColor(TEXT_MUTED).fontSize(7).font(fontRegular);
        doc.text(
          `Document emis prin Smart Invoice | ${contract.number} | Pagina ${i + 1} din ${range.count}`,
          40,
          800,
          { align: "center", width: 515 }
        );
      }

      doc.end();
    } catch (e: any) {
      console.error("[PDF Contract Route] Error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
    }
  });

  // ── SPV PORTAL DOCUMENT (RECIPISĂ / NOTIFICARE / DECIZIE ANAF) ─────────────────
  router.get("/spv-document/:id", async (req: Request, res: Response) => {
    try {
      const docId = parseInt(req.params.id, 10);
      if (isNaN(docId)) {
        res.status(400).json({ error: "ID document invalid" });
        return;
      }

      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "Baza de date indisponibilă" });
        return;
      }

      const [rows]: any = await (db as any).execute(
        sql`SELECT * FROM spv_portal_documents WHERE id = ${docId}`
      );
      const spvDoc = rows?.[0];
      if (!spvDoc) {
        res.status(404).json({ error: "Documentul SPV nu a fost găsit" });
        return;
      }

      const safeFilename = `${spvDoc.fileName || `Document_SPV_${spvDoc.id}.pdf`}`.replace(
        /[^a-zA-Z0-9._-]/g,
        "_"
      );
      const isDownload = req.query.download === "true";

      // Servire strictă a fișierului fizic real semnat de ANAF/MF aflat pe disc
      if (spvDoc.fileUrl) {
        const rawFileUrl = String(spvDoc.fileUrl).trim();
        if (!rawFileUrl.includes("..") && !rawFileUrl.includes("\0")) {
          const allowedSpvDirs = [
            path.resolve(process.cwd(), "dist", "public", "uploads", "spv_documents"),
            path.resolve(process.cwd(), "client", "public", "uploads", "spv_documents"),
            path.resolve(process.cwd(), "public", "uploads", "spv_documents"),
            path.resolve(process.cwd(), "uploads", "spv_documents"),
          ];
          const relativePath = rawFileUrl.replace(/^\//, "");
          const candidates = [
            path.resolve(process.cwd(), "dist", "public", relativePath),
            path.resolve(process.cwd(), "client", "public", relativePath),
            path.resolve(process.cwd(), relativePath),
            path.resolve(process.cwd(), "public", relativePath),
          ];
          for (const p of candidates) {
            const pBase = path.basename(p);
            const prefixOk =
              !spvDoc.tenantId ||
              !/^t\d+-/.test(pBase) ||
              pBase.startsWith(`t${spvDoc.tenantId}-`);
            if (
              prefixOk &&
              isPathWithinAllowedDirs(p, allowedSpvDirs) &&
              isExistingRegularFile(p)
            ) {
              const isZipFile = p.toLowerCase().endsWith(".zip");
              res.setHeader(
                "Content-Type",
                isZipFile ? "application/zip" : "application/pdf"
              );
              res.setHeader(
                "Content-Disposition",
                `${isZipFile || isDownload ? "attachment" : "inline"}; filename="${safeFilename}"`
              );
              streamFileSafely(p, res);
              return;
            }
          }

          if (spvDoc.tenantId) {
            const storedSpv = await readStoredFileBuffer({
              tenantId: Number(spvDoc.tenantId),
              fileUrl: rawFileUrl,
              cacheDirs: [allowedSpvDirs[0], allowedSpvDirs[1]],
            });
            if (storedSpv) {
              const isZipFile = rawFileUrl.toLowerCase().endsWith(".zip");
              res.setHeader(
                "Content-Type",
                isZipFile ? "application/zip" : "application/pdf"
              );
              res.setHeader(
                "Content-Disposition",
                `${isZipFile || isDownload ? "attachment" : "inline"}; filename="${safeFilename}"`
              );
              res.send(storedSpv.buffer);
              return;
            }
          }
        }
      }

      res.status(404).json({
        error: "Fișierul PDF original ANAF nu există pe disc pentru această înregistrare.",
      });
    } catch (e: any) {
      console.error("[PDF SPV Document Route] Error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
    }
  });

  // Helper: Renders each tenant's OWN configured brand header (logoBase64, logoBgColor, logoSubtitle, themeColor — identical to Invoice & NIR PDFs)
  const drawTenantStatementBrandHeader = (opts: {
    doc: any;
    fonts: { reg: string; bold: string };
    tenantId: number;
    companyName: string;
    tenantSettings: Record<string, any>;
    leftX: number;
    pageW: number;
    topY: number;
    docTitle: string;
    bankLabel: string;
    sourceSubtitle: string;
    dateLabelTitle: string;
    dateLabelValue: string;
    periodLabelValue: string;
  }): { nextY: number; accentColor: string } => {
    const {
      doc,
      fonts,
      tenantId,
      companyName,
      tenantSettings,
      leftX,
      pageW,
      topY,
      docTitle,
      bankLabel,
      sourceSubtitle,
      dateLabelTitle,
      dateLabelValue,
      periodLabelValue,
    } = opts;

    const rawLogo =
      typeof tenantSettings?.logoBase64 === "string"
        ? tenantSettings.logoBase64.trim()
        : "";
    const hasCustomLogo = Boolean(rawLogo && rawLogo !== "DEFAULT_TEXT_LOGO");
    const logoHasBackground = Boolean(tenantSettings?.logoHasBackground);
    const logoBgColor = String(tenantSettings?.logoBgColor || "#0f172a");
    const logoSubtitle =
      Number(tenantId) === 1
        ? String(tenantSettings?.logoSubtitle || "www.getapp.ro").trim()
        : String(tenantSettings?.logoSubtitle || "").trim();
    const accentColor = String(
      tenantSettings?.themeColor ||
        (tenantSettings?.theme && THEME_MAP[String(tenantSettings.theme)]) ||
        "#1e3a5f"
    );

    let leftBottomY = topY + 42;
    let titleX = leftX;

    if (hasCustomLogo) {
      const cardW = logoSubtitle ? 128 : 115;
      const cardH = logoSubtitle ? 38 : 34;
      const padX = logoHasBackground ? 6 : 0;
      const padY = logoHasBackground ? 4 : 0;

      if (logoHasBackground) {
        doc.save();
        doc.fillColor(logoBgColor);
        doc.roundedRect(leftX, topY, cardW, cardH, 7).fill();
        doc.restore();
      }

      try {
        const b64 = rawLogo.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
        const imgBuf = Buffer.from(b64, "base64");
        doc.image(imgBuf, leftX + padX, topY + padY, {
          fit: [cardW - padX * 2, cardH - padY * 2],
          align: "center",
          valign: "center",
        });
      } catch {}

      if (logoSubtitle) {
        const subHref = /^https?:\/\//i.test(logoSubtitle)
          ? logoSubtitle
          : `https://${logoSubtitle}`;
        doc.save();
        doc
          .font(fonts.bold)
          .fontSize(8.2)
          .fillColor(logoHasBackground ? logoBgColor : accentColor)
          .text(logoSubtitle, leftX, topY + cardH + 3, {
            width: cardW,
            align: "center",
            lineBreak: false,
          });
        try {
          doc.link(leftX, topY, cardW, cardH + 14, subHref);
        } catch {}
        doc.restore();
        leftBottomY = topY + cardH + 15;
      } else {
        leftBottomY = topY + cardH + 2;
      }

      titleX = leftX + cardW + 14;
    } else {
      // Tenant without an image logo: display their own company brand wordmark on top-left
      const wordmarkW = 140;
      doc
        .font(fonts.bold)
        .fontSize(11.5)
        .fillColor(accentColor)
        .text(companyName, leftX, topY + 4, { width: wordmarkW });
      const wmEnd = doc.y;
      if (logoSubtitle) {
        doc
          .font(fonts.bold)
          .fontSize(8)
          .fillColor("#525255")
          .text(logoSubtitle, leftX, wmEnd + 2, {
            width: wordmarkW,
            lineBreak: false,
          });
        leftBottomY = Math.max(leftBottomY, wmEnd + 13);
      } else {
        leftBottomY = Math.max(leftBottomY, wmEnd + 4);
      }
      titleX = leftX + wordmarkW + 12;
    }

    const rightColW = 180;
    const rightColX = leftX + pageW - rightColW;
    const centerMaxW = Math.max(110, rightColX - titleX - 10);

    let titleFontSize = 15.5;
    doc.font(fonts.bold);
    while (
      titleFontSize > 10.5 &&
      doc.fontSize(titleFontSize).widthOfString(docTitle) > centerMaxW
    ) {
      titleFontSize -= 0.5;
    }

    doc
      .font(fonts.bold)
      .fontSize(titleFontSize)
      .fillColor("#000000")
      .text(docTitle, titleX, topY + 2, {
        width: centerMaxW,
        lineBreak: false,
      });

    doc
      .font(fonts.bold)
      .fontSize(9)
      .fillColor("#1d1d1f")
      .text(bankLabel, titleX, topY + 2 + titleFontSize + 3, {
        width: centerMaxW,
        lineBreak: false,
      });

    doc
      .font(fonts.reg)
      .fontSize(7.6)
      .fillColor("#64748b")
      .text(sourceSubtitle, titleX, topY + 2 + titleFontSize + 15, {
        width: centerMaxW,
      });
    const centerBottomY = Math.max(doc.y, topY + 44);

    // Top-Right Metadata (Invoice classic style)
    doc
      .font(fonts.bold)
      .fontSize(8)
      .fillColor("#000000")
      .text(`${dateLabelTitle}: ${dateLabelValue}`, rightColX, topY + 5, {
        width: rightColW,
        align: "right",
        lineBreak: false,
      });
    doc
      .font(fonts.bold)
      .fontSize(8)
      .fillColor("#3a3a3c")
      .text(`PERIOADA: ${periodLabelValue}`, rightColX, topY + 19, {
        width: rightColW,
        align: "right",
        lineBreak: false,
      });

    const dividerY = Math.max(leftBottomY, centerBottomY) + 6;
    doc
      .moveTo(leftX, dividerY)
      .lineTo(leftX + pageW, dividerY)
      .lineWidth(1)
      .strokeColor(accentColor)
      .stroke();

    return { nextY: dividerY + 9, accentColor };
  };

  // GET /api/pdf/bank-statements-combined?ids=35,37,40 — Render all selected bank statements together onto one consolidated monochrome A4 document
  router.get("/bank-statements-combined", async (req: Request, res: Response) => {
    try {
      const rawIds = String(req.query.ids || "")
        .split(",")
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => Number.isFinite(n) && n > 0);
      const uniqueIds = Array.from(new Set(rawIds)).slice(0, 250);
      if (uniqueIds.length === 0) {
        res.status(400).json({ error: "Niciun extras selectat." });
        return;
      }

      const fileAuth = (req as any).fileAuth;
      const tenantId = Number(fileAuth?.tenantId || 0);
      if (!tenantId) {
        res.status(401).json({ error: "Neautentificat" });
        return;
      }

      const { getDb } = await import("./db");
      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "Baza de date indisponibilă" });
        return;
      }

      const { ensureBankStatementsTable } = await import("./bankStatementsRouter");
      await ensureBankStatementsTable(db);
      const {
        ensureBankStatementTransactionsTable,
        ensureTenantStatementsIndexed,
      } = await import("./bankStatementTransactions");
      const { getTenantBankReconciliationMaps } = await import(
        "./bankInvoiceReconciliation"
      );
      const { bankStatements, tenants } = await import("../drizzle/schema");
      const { and, eq, inArray, sql } = await import("drizzle-orm");

      await ensureBankStatementTransactionsTable(db);

      const stmts = await db
        .select()
        .from(bankStatements)
        .where(
          and(
            eq(bankStatements.tenantId, tenantId),
            inArray(bankStatements.id, uniqueIds)
          )
        );

      if (stmts.length === 0) {
        res.status(404).json({ error: "Extrasele nu au fost găsite." });
        return;
      }

      const hasNonPsd2 = stmts.some(
        (s) => String(s.fileType || "").toLowerCase() !== "psd2"
      );
      if (hasNonPsd2) {
        await ensureTenantStatementsIndexed(db, tenantId).catch(() => {});
      }

      const [tenantRow] = await db
        .select({
          name: tenants.name,
          cui: tenants.cui,
          address: tenants.address,
          settings: tenants.settings,
        })
        .from(tenants)
        .where(eq(tenants.id, tenantId))
        .limit(1);

      let tenantSettingsObj: Record<string, any> = {};
      if (tenantRow?.settings) {
        try {
          tenantSettingsObj = JSON.parse(String(tenantRow.settings)) || {};
        } catch {}
      }
      const normRoDiacritics = (s: string) =>
        s
          .replace(/\u015E/g, "Ș")
          .replace(/\u015F/g, "ș")
          .replace(/\u0162/g, "Ț")
          .replace(/\u0163/g, "ț");

      const companyName = normRoDiacritics(
        String(tenantRow?.name || tenantSettingsObj.companyName || "—").trim()
      );
      const rawCui = String(
        tenantRow?.cui || tenantSettingsObj.cui || ""
      ).trim();
      const companyCui = rawCui
        ? rawCui.toUpperCase().startsWith("RO")
          ? rawCui.toUpperCase()
          : rawCui
        : "";
      const companyAddress = normRoDiacritics(
        String(tenantRow?.address || tenantSettingsObj.address || "").trim()
      );

      // Fetch all transactions for the selected statements
      const idListSql = sql.join(
        stmts.map((s) => sql`${s.id}`),
        sql`, `
      );
      const [allTxRows]: any = await db.execute(sql`
        SELECT *
        FROM bankStatementTransactions
        WHERE tenantId = ${tenantId}
          AND statementId IN (${idListSql})
        ORDER BY COALESCE(txDate, '') ASC, statementId ASC, txIndex ASC, id ASC
      `);
      const txsByStmt = new Map<number, any[]>();
      for (const tx of allTxRows || []) {
        const sid = Number(tx.statementId);
        const list = txsByStmt.get(sid) || [];
        list.push(tx);
        txsByStmt.set(sid, list);
      }

      const recMaps = await getTenantBankReconciliationMaps(db, tenantId).catch(
        () => null
      );

      // Group selected statements by (currency, cleanIban || bankName) and sort chronologically inside each group
      const curRank = (c: string) =>
        c === "RON" ? 0 : c === "EUR" ? 1 : c === "USD" ? 2 : 3;
      const groupsMap = new Map<
        string,
        {
          currency: string;
          iban: string;
          bankName: string;
          statements: typeof stmts;
        }
      >();

      const sortedStmts = [...stmts].sort((a, b) => {
        const ca = String(a.currency || "RON").toUpperCase();
        const cb = String(b.currency || "RON").toUpperCase();
        if (curRank(ca) !== curRank(cb)) return curRank(ca) - curRank(cb);
        if (ca !== cb) return ca.localeCompare(cb);
        const ia = String(a.iban || a.bankName || "").replace(/\s+/g, "").toUpperCase();
        const ib = String(b.iban || b.bankName || "").replace(/\s+/g, "").toUpperCase();
        if (ia !== ib) return ia.localeCompare(ib);
        const da = String(a.periodStart || `${a.statementMonth}-01`);
        const dbStr = String(b.periodStart || `${b.statementMonth}-01`);
        if (da !== dbStr) return da.localeCompare(dbStr);
        return Number(a.id) - Number(b.id);
      });

      for (const st of sortedStmts) {
        const cur = String(st.currency || "RON").toUpperCase();
        const cleanIban = String(st.iban || "").replace(/\s+/g, "").toUpperCase();
        const bName = String(st.bankName || "Bancă").trim();
        const gKey = `${cur}|${cleanIban || bName}`;
        const existing = groupsMap.get(gKey);
        if (existing) {
          existing.statements.push(st);
        } else {
          groupsMap.set(gKey, {
            currency: cur,
            iban: cleanIban,
            bankName: bName,
            statements: [st],
          });
        }
      }

      const groups = Array.from(groupsMap.values());

      const PDFDocument = (await import("pdfkit")).default;
      const doc = new PDFDocument({
        size: "A4",
        margin: 34,
        bufferPages: true,
        info: {
          Title: `Extras de cont cumulat (${stmts.length} extrase)`,
          Author: "FacturaSPV",
        },
      });
      const fonts = attachSafeRobotoFonts(doc);

      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      const donePromise = new Promise<Buffer>((resolve, reject) => {
        doc.on("end", () => resolve(Buffer.concat(chunks)));
        doc.on("error", reject);
      });

      const fmtNum = (n: any): string => {
        if (n === null || n === undefined || n === "" || Number.isNaN(Number(n))) {
          return "—";
        }
        return Number(n).toLocaleString("ro-RO", {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
      };
      const fmtAmt = (n: any, cur: string): string => {
        const formatted = fmtNum(n);
        return formatted === "—" ? "—" : `${formatted} ${cur}`;
      };
      const fmtDate = (iso: any): string => {
        if (!iso) return "—";
        const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
        return m ? `${m[3]}.${m[2]}.${m[1]}` : String(iso);
      };

      const leftX = 34;
      const pageW = doc.page.width - 68;

      const allStarts = sortedStmts
        .map((s) => String(s.periodStart || ""))
        .filter(Boolean)
        .sort();
      const allEnds = sortedStmts
        .map((s) => String(s.periodEnd || s.periodStart || ""))
        .filter(Boolean)
        .sort();
      const globalPeriodLabel =
        allStarts.length > 0 && allEnds.length > 0
          ? `${fmtDate(allStarts[0])} - ${fmtDate(allEnds[allEnds.length - 1])}`
          : String(sortedStmts[0]?.statementMonth || "—");
      const todayLabel = fmtDate(new Date().toISOString().slice(0, 10));

      // Top Document Header (Tenant's own brand logo + subtitle + themeColor, identical to Invoices)
      const singleGroup = groups.length === 1 ? groups[0] : null;
      const { nextY: combinedAfterHeaderY } = drawTenantStatementBrandHeader({
        doc,
        fonts,
        tenantId,
        companyName,
        tenantSettings: tenantSettingsObj,
        leftX,
        pageW,
        topY: 26,
        docTitle: "EXTRAS DE CONT",
        bankLabel: singleGroup
          ? singleGroup.bankName
          : `${groups.length} conturi bancare`,
        sourceSubtitle: `Extras cumulat · ${stmts.length} extrase selectate`,
        dateLabelTitle: "DATA GENERĂRII",
        dateLabelValue: todayLabel,
        periodLabelValue: globalPeriodLabel,
      });

      let curY = combinedAfterHeaderY;

      const drawKeyValLine = (
        x: number,
        y: number,
        w: number,
        label: string,
        value: string
      ): number => {
        const lineText = `${label}: ${value}`;
        doc.font(fonts.reg).fontSize(7.8);
        const h = doc.heightOfString(lineText, { width: w });
        doc
          .font(fonts.bold)
          .fontSize(7.6)
          .fillColor("#525255")
          .text(`${label}: `, x, y, { width: w, continued: true })
          .font(fonts.reg)
          .fontSize(7.8)
          .fillColor("#1d1d1f")
          .text(value);
        return y + Math.max(11, Math.ceil(h) + 2);
      };

      const leftColW = 305;
      const rightColX = leftX + leftColW + 14;
      const rightColW = pageW - leftColW - 14;

      let leftMetaY = curY;
      leftMetaY = drawKeyValLine(leftX, leftMetaY, leftColW, "DENUMIRE COMPANIE", companyName);
      if (companyCui) {
        leftMetaY = drawKeyValLine(leftX, leftMetaY, leftColW, "CUI", companyCui);
      }
      if (companyAddress) {
        leftMetaY = drawKeyValLine(leftX, leftMetaY, leftColW, "ADRESA", companyAddress);
      }

      let rightMetaY = curY;
      if (singleGroup) {
        rightMetaY = drawKeyValLine(rightColX, rightMetaY, rightColW, "TIP CONT", "Cont Curent");
        rightMetaY = drawKeyValLine(
          rightColX,
          rightMetaY,
          rightColW,
          "IBAN",
          singleGroup.iban || "—"
        );
        rightMetaY = drawKeyValLine(rightColX, rightMetaY, rightColW, "MONEDA", singleGroup.currency);
      } else {
        rightMetaY = drawKeyValLine(
          rightColX,
          rightMetaY,
          rightColW,
          "CONTURI INCLUSE",
          `${groups.length} (${groups.map((g) => g.currency).join(", ")})`
        );
        rightMetaY = drawKeyValLine(
          rightColX,
          rightMetaY,
          rightColW,
          "EXTRASE CUMULATE",
          String(stmts.length)
        );
      }

      curY = Math.max(leftMetaY, rightMetaY) + 6;

      const opLabels: Record<string, string> = {
        incasare: "Încasare",
        plata: "Plată",
        card: "Card POS",
        comision: "Comision",
        schimb_valutar: "Schimb valutar",
      };

      const cols = {
        date: { x: leftX, w: 60 },
        descr: { x: leftX + 60, w: 255 },
        debit: { x: leftX + 315, w: 70 },
        credit: { x: leftX + 385, w: 70 },
        balance: { x: leftX + 455, w: 72 },
      };

      for (let gIdx = 0; gIdx < groups.length; gIdx++) {
        const grp = groups[gIdx];
        const cur = grp.currency;
        const grpTxs: any[] = [];
        for (const st of grp.statements) {
          const sTxs = txsByStmt.get(Number(st.id)) || [];
          grpTxs.push(...sTxs);
        }

        if (gIdx > 0) {
          curY += 10;
          if (curY + 110 > doc.page.height - 48) {
            doc.addPage();
            curY = 34;
          }
        }

        if (!singleGroup) {
          const grpStarts = grp.statements
            .map((s) => String(s.periodStart || ""))
            .filter(Boolean)
            .sort();
          const grpEnds = grp.statements
            .map((s) => String(s.periodEnd || s.periodStart || ""))
            .filter(Boolean)
            .sort();
          const grpPeriod =
            grpStarts.length > 0 && grpEnds.length > 0
              ? `${fmtDate(grpStarts[0])} - ${fmtDate(grpEnds[grpEnds.length - 1])}`
              : "";
          doc
            .font(fonts.bold)
            .fontSize(9.5)
            .fillColor("#1d1d1f")
            .text(
              `${grp.bankName} · ${cur}${grp.iban ? ` · IBAN: ${grp.iban}` : ""}${
                grpPeriod ? ` (${grpPeriod})` : ""
              }`,
              leftX,
              curY,
              { width: pageW }
            );
          curY = doc.y + 4;
        } else {
          doc
            .font(fonts.bold)
            .fontSize(8)
            .fillColor("#3a3a3c")
            .text("SUMAR CONT", leftX, curY, { width: pageW });
          curY = doc.y + 3;
        }

        const firstWithOpening = grp.statements.find(
          (s) => s.openingBalance !== null && s.openingBalance !== undefined
        );
        const lastWithClosing = [...grp.statements]
          .reverse()
          .find((s) => s.closingBalance !== null && s.closingBalance !== undefined);

        const sumDebit = grp.statements.reduce((acc, s) => {
          if (s.totalDebit !== null && s.totalDebit !== undefined) {
            return acc + Number(s.totalDebit);
          }
          const stTxs = txsByStmt.get(Number(s.id)) || [];
          return acc + stTxs.reduce((a, t) => a + Number(t.debit || 0), 0);
        }, 0);

        const sumCredit = grp.statements.reduce((acc, s) => {
          if (s.totalCredit !== null && s.totalCredit !== undefined) {
            return acc + Number(s.totalCredit);
          }
          const stTxs = txsByStmt.get(Number(s.id)) || [];
          return acc + stTxs.reduce((a, t) => a + Number(t.credit || 0), 0);
        }, 0);

        const summaryCards = [
          {
            label: "Sold inițial",
            value: fmtAmt(firstWithOpening?.openingBalance ?? null, cur),
          },
          { label: "Sume debitate", value: fmtAmt(sumDebit, cur) },
          { label: "Sume creditate", value: fmtAmt(sumCredit, cur) },
          {
            label: "Sold final",
            value: fmtAmt(lastWithClosing?.closingBalance ?? null, cur),
          },
        ];

        const cardGap = 8;
        const cardW = (pageW - cardGap * 3) / 4;
        const cardH = 34;
        summaryCards.forEach((c, idx) => {
          const cx = leftX + idx * (cardW + cardGap);
          doc
            .roundedRect(cx, curY, cardW, cardH, 5)
            .fillAndStroke("#f7f7f8", "#e5e5ea");
          doc
            .font(fonts.reg)
            .fontSize(7.2)
            .fillColor("#6e6e73")
            .text(c.label, cx + 8, curY + 5, { width: cardW - 16, lineBreak: false });
          doc
            .font(fonts.bold)
            .fontSize(9.5)
            .fillColor("#1d1d1f")
            .text(c.value, cx + 8, curY + 17, { width: cardW - 16, lineBreak: false });
        });

        curY += cardH + 8;

        const drawTableHeader = (yPos: number): number => {
          doc.rect(leftX, yPos, pageW, 17).fill("#f2f2f7");
          doc.font(fonts.bold).fontSize(7.3).fillColor("#3a3a3c");
          doc.text("Data", cols.date.x + 4, yPos + 4.5, { width: cols.date.w - 6 });
          doc.text("Descriere", cols.descr.x + 4, yPos + 4.5, {
            width: cols.descr.w - 8,
          });
          doc.text(`Debit (${cur})`, cols.debit.x, yPos + 4.5, {
            width: cols.debit.w - 4,
            align: "right",
          });
          doc.text(`Credit (${cur})`, cols.credit.x, yPos + 4.5, {
            width: cols.credit.w - 4,
            align: "right",
          });
          doc.text(`Sold (${cur})`, cols.balance.x, yPos + 4.5, {
            width: cols.balance.w - 4,
            align: "right",
          });
          doc
            .moveTo(leftX, yPos + 17)
            .lineTo(leftX + pageW, yPos + 17)
            .lineWidth(0.6)
            .strokeColor("#d1d1d6")
            .stroke();
          return yPos + 20;
        };

        curY = drawTableHeader(curY);

        if (grpTxs.length === 0) {
          doc
            .font(fonts.reg)
            .fontSize(8.5)
            .fillColor("#6e6e73")
            .text("Nicio tranzacție indexată pe extrasele selectate.", leftX, curY + 4, {
              width: pageW,
              align: "center",
            });
          curY += 20;
        } else {
          for (let i = 0; i < grpTxs.length; i++) {
            const tx = grpTxs[i];
            const matchedInv = recMaps?.byTransactionId?.get(Number(tx.id));
            const partnerTitle =
              tx.counterparty ||
              opLabels[String(tx.operationType || "")] ||
              (tx.direction === "credit" ? "Încasare" : "Plată");
            const rawDescr = normRoDiacritics(
              String(tx.rawDescription || tx.reference || "—")
                .replace(/[ \t]{2,}/g, " ")
                .trim()
            );
            const detailLines: string[] = [rawDescr];
            if (matchedInv) {
              detailLines.push(
                `${
                  matchedInv.direction === "in"
                    ? "Factură achitată"
                    : "Factură încasată"
                }: ${matchedInv.invoiceNumber}`
              );
            }
            const descrBody = detailLines.join("\n");

            doc.font(fonts.bold).fontSize(7.5);
            const hTitle = doc.heightOfString(partnerTitle, {
              width: cols.descr.w - 8,
            });
            doc.font(fonts.reg).fontSize(7.1);
            const hBody = doc.heightOfString(descrBody, {
              width: cols.descr.w - 8,
            });
            const rowH = Math.max(18, Math.ceil(hTitle + hBody) + 8);

            if (curY + rowH > doc.page.height - 48) {
              doc.addPage();
              curY = drawTableHeader(34);
            }

            if (i % 2 === 1) {
              doc.rect(leftX, curY - 2, pageW, rowH).fill("#fafafa");
            }

            doc
              .font(fonts.bold)
              .fontSize(7.4)
              .fillColor("#1d1d1f")
              .text(fmtDate(tx.txDate), cols.date.x + 4, curY + 1.5, {
                width: cols.date.w - 6,
              });

            doc
              .font(fonts.bold)
              .fontSize(7.5)
              .fillColor("#1d1d1f")
              .text(partnerTitle, cols.descr.x + 4, curY + 1.5, {
                width: cols.descr.w - 8,
              });
            const afterTitleY = doc.y + 0.5;
            doc
              .font(fonts.reg)
              .fontSize(7.1)
              .fillColor("#3a3a3c")
              .text(descrBody, cols.descr.x + 4, afterTitleY, {
                width: cols.descr.w - 8,
              });

            const hasDebit =
              tx.debit !== null && tx.debit !== undefined && Number(tx.debit) > 0;
            const hasCredit =
              tx.credit !== null && tx.credit !== undefined && Number(tx.credit) > 0;
            const hasRunBal =
              tx.runningBalance !== null &&
              tx.runningBalance !== undefined &&
              !Number.isNaN(Number(tx.runningBalance));

            doc
              .font(hasDebit ? fonts.bold : fonts.reg)
              .fontSize(7.5)
              .fillColor(hasDebit ? "#1d1d1f" : "#8e8e93")
              .text(hasDebit ? fmtNum(tx.debit) : "—", cols.debit.x, curY + 1.5, {
                width: cols.debit.w - 4,
                align: "right",
              });

            doc
              .font(hasCredit ? fonts.bold : fonts.reg)
              .fontSize(7.5)
              .fillColor(hasCredit ? "#1d1d1f" : "#8e8e93")
              .text(hasCredit ? fmtNum(tx.credit) : "—", cols.credit.x, curY + 1.5, {
                width: cols.credit.w - 4,
                align: "right",
              });

            doc
              .font(hasRunBal ? fonts.bold : fonts.reg)
              .fontSize(7.5)
              .fillColor(hasRunBal ? "#1d1d1f" : "#8e8e93")
              .text(
                hasRunBal ? fmtNum(tx.runningBalance) : "—",
                cols.balance.x,
                curY + 1.5,
                {
                  width: cols.balance.w - 4,
                  align: "right",
                }
              );

            doc
              .moveTo(leftX, curY + rowH - 2)
              .lineTo(leftX + pageW, curY + rowH - 2)
              .lineWidth(0.35)
              .strokeColor("#e5e5ea")
              .stroke();

            curY += rowH;
          }
        }
      }

      // Page footers (zero bottom margin temporarily so PDFKit never creates an extra blank page)
      const pageRange = doc.bufferedPageRange();
      for (let p = 0; p < pageRange.count; p++) {
        doc.switchToPage(pageRange.start + p);
        const prevBottom = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc
          .font(fonts.reg)
          .fontSize(7)
          .fillColor("#8e8e93")
          .text(
            `Extras de cont cumulat (${stmts.length} extrase selectate) — FacturaSPV  ·  Pagina ${p + 1} din ${pageRange.count}`,
            leftX,
            doc.page.height - 26,
            { width: pageW, align: "center", lineBreak: false }
          );
        doc.page.margins.bottom = prevBottom;
      }

      doc.end();
      const pdfBuffer = await donePromise;

      const isDownload =
        req.query.download === "1" || req.query.download === "true";
      const pdfFileName = `Extras_Cumulat_${stmts.length}_extrase.pdf`;

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(pdfFileName)}"`
      );
      res.send(pdfBuffer);
    } catch (e: any) {
      console.error("[PDF Combined Bank Statements Route] Error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
    }
  });

  // GET /api/pdf/bank-statement/:id — Stream original uploaded bank statement file (or generate clean monochrome transaction sheet PDF for PSD2 / non-PDF print)
  router.get("/bank-statement/:id", async (req: Request, res: Response) => {
    try {
      const stmtId = parseInt(req.params.id, 10);
      if (isNaN(stmtId)) {
        res.status(400).json({ error: "ID invalid" });
        return;
      }
      const { getDb } = await import("./db");
      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "Baza de date indisponibilă" });
        return;
      }
      const { ensureBankStatementsTable } = await import("./bankStatementsRouter");
      await ensureBankStatementsTable(db);
      const { bankStatements, tenants } = await import("../drizzle/schema");
      const { eq, sql } = await import("drizzle-orm");

      const [stmt] = await db
        .select()
        .from(bankStatements)
        .where(eq(bankStatements.id, stmtId))
        .limit(1);

      if (!stmt) {
        res.status(404).json({ error: "Extrasul de cont nu a fost găsit" });
        return;
      }

      const fileTypeLower = String(stmt.fileType || "").toLowerCase();
      const forcePdfForPrint =
        req.query.print === "1" ||
        req.query.print === "true" ||
        req.query.format === "pdf";
      const isPsd2Stmt = fileTypeLower === "psd2";

      const rawFileUrl = String(stmt.fileUrl || "").trim();
      const canTryOriginalFile =
        !isPsd2Stmt &&
        Boolean(rawFileUrl) &&
        !rawFileUrl.includes("..") &&
        !rawFileUrl.includes("\0") &&
        (!forcePdfForPrint || fileTypeLower === "pdf");

      if (canTryOriginalFile) {
        const allowedDirs = [
          path.resolve(process.cwd(), "dist", "public", "uploads", "bank_statements"),
          path.resolve(process.cwd(), "client", "public", "uploads", "bank_statements"),
          path.resolve(process.cwd(), "public", "uploads", "bank_statements"),
          path.resolve(process.cwd(), "uploads", "bank_statements"),
        ];
        const relativePath = rawFileUrl.replace(/^\//, "");
        const candidates = [
          path.resolve(process.cwd(), "dist", "public", relativePath),
          path.resolve(process.cwd(), "client", "public", relativePath),
          path.resolve(process.cwd(), "public", relativePath),
          path.resolve(process.cwd(), relativePath),
        ];

        for (const p of candidates) {
          const pBase = path.basename(p);
          const prefixOk =
            !stmt.tenantId ||
            !/^t\d+-/.test(pBase) ||
            pBase.startsWith(`t${stmt.tenantId}-`);
          if (
            prefixOk &&
            isPathWithinAllowedDirs(p, allowedDirs) &&
            isExistingRegularFile(p)
          ) {
            const ext = path.extname(p).toLowerCase();
            const mimeMap: Record<string, string> = {
              ".pdf": "application/pdf",
              ".csv": "text/csv; charset=utf-8",
              ".txt": "text/plain; charset=utf-8",
              ".sta": "text/plain; charset=utf-8",
              ".mt940": "text/plain; charset=utf-8",
              ".940": "text/plain; charset=utf-8",
              ".xml": "application/xml",
              ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              ".xls": "application/vnd.ms-excel",
              ".zip": "application/zip",
            };
            const contentType = mimeMap[ext] || "application/octet-stream";
            const isDownload =
              req.query.download === "1" ||
              req.query.download === "true" ||
              ext !== ".pdf";
            const dlName =
              stmt.fileName ||
              `Extras_${stmt.bankName}_${stmt.statementMonth}${ext || ".pdf"}`;

            res.setHeader("Content-Type", contentType);
            res.setHeader(
              "Content-Disposition",
              `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(dlName)}"`
            );
            streamFileSafely(p, res);
            return;
          }
        }

        if (stmt.tenantId) {
          const storedStmt = await readStoredFileBuffer({
            tenantId: Number(stmt.tenantId),
            fileUrl: rawFileUrl,
            cacheDirs: [allowedDirs[0], allowedDirs[1]],
          });
          if (storedStmt) {
            const ext = path
              .extname(stmt.fileName || storedStmt.fileName || rawFileUrl)
              .toLowerCase();
            const contentType =
              storedStmt.mimeType ||
              guessMimeTypeFromName(stmt.fileName || storedStmt.fileName || rawFileUrl);
            const isDownload =
              req.query.download === "1" ||
              req.query.download === "true" ||
              ext !== ".pdf";
            const dlName =
              stmt.fileName ||
              storedStmt.fileName ||
              `Extras_${stmt.bankName}_${stmt.statementMonth}${ext || ".pdf"}`;

            res.setHeader("Content-Type", contentType);
            res.setHeader(
              "Content-Disposition",
              `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(dlName)}"`
            );
            res.send(storedStmt.buffer);
            return;
          }
        }
      }

      // For PSD2 statements (or non-PDF statements requested for PDF print/export), render clean monochrome A4 transaction sheet from real indexed transactions
      if (isPsd2Stmt || forcePdfForPrint) {
        const {
          ensureBankStatementTransactionsTable,
          ensureTenantStatementsIndexed,
        } = await import("./bankStatementTransactions");
        const { getTenantBankReconciliationMaps } = await import(
          "./bankInvoiceReconciliation"
        );
        await ensureBankStatementTransactionsTable(db);
        if (!isPsd2Stmt && stmt.tenantId) {
          await ensureTenantStatementsIndexed(db, Number(stmt.tenantId)).catch(() => {});
        }

        const [tenantRow] = stmt.tenantId
          ? await db
              .select({
                name: tenants.name,
                cui: tenants.cui,
                address: tenants.address,
                settings: tenants.settings,
              })
              .from(tenants)
              .where(eq(tenants.id, Number(stmt.tenantId)))
              .limit(1)
          : [];

        let tenantSettingsObj: Record<string, any> = {};
        if (tenantRow?.settings) {
          try {
            tenantSettingsObj = JSON.parse(String(tenantRow.settings)) || {};
          } catch {}
        }
        const companyName = String(
          tenantRow?.name || tenantSettingsObj.companyName || "—"
        ).trim();
        const rawCui = String(
          tenantRow?.cui || tenantSettingsObj.cui || ""
        ).trim();
        const companyCui = rawCui
          ? rawCui.toUpperCase().startsWith("RO")
            ? rawCui.toUpperCase()
            : rawCui
          : "";
        const normRoDiacritics = (s: string) =>
          s
            .replace(/\u015E/g, "Ș")
            .replace(/\u015F/g, "ș")
            .replace(/\u0162/g, "Ț")
            .replace(/\u0163/g, "ț");
        const companyAddress = normRoDiacritics(
          String(tenantRow?.address || tenantSettingsObj.address || "").trim()
        );

        const [txRows]: any = await db.execute(sql`
          SELECT *
          FROM bankStatementTransactions
          WHERE statementId = ${stmt.id}
            AND tenantId = ${Number(stmt.tenantId || 0)}
          ORDER BY txIndex ASC, id ASC
        `);
        const txs: any[] = txRows || [];

        const recMaps = stmt.tenantId
          ? await getTenantBankReconciliationMaps(db, Number(stmt.tenantId)).catch(
              () => null
            )
          : null;

        const PDFDocument = (await import("pdfkit")).default;
        const doc = new PDFDocument({
          size: "A4",
          margin: 36,
          bufferPages: true,
          info: {
            Title: stmt.fileName || `Extras ${stmt.bankName} ${stmt.statementMonth}`,
            Author: "FacturaSPV",
          },
        });
        const fonts = attachSafeRobotoFonts(doc);

        const chunks: Buffer[] = [];
        doc.on("data", (c: Buffer) => chunks.push(c));
        const donePromise = new Promise<Buffer>((resolve, reject) => {
          doc.on("end", () => resolve(Buffer.concat(chunks)));
          doc.on("error", reject);
        });

        const cur = String(stmt.currency || "RON").toUpperCase();
        const fmtNum = (n: any): string => {
          if (n === null || n === undefined || n === "" || Number.isNaN(Number(n))) {
            return "—";
          }
          return Number(n).toLocaleString("ro-RO", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          });
        };
        const fmtAmt = (n: any): string => {
          const formatted = fmtNum(n);
          return formatted === "—" ? "—" : `${formatted} ${cur}`;
        };
        const fmtDate = (iso: any): string => {
          if (!iso) return "—";
          const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
          return m ? `${m[3]}.${m[2]}.${m[1]}` : String(iso);
        };

        const pStartStr = stmt.periodStart ? fmtDate(stmt.periodStart) : "";
        const pEndStr = stmt.periodEnd ? fmtDate(stmt.periodEnd) : pStartStr;
        const periodRangeLabel =
          pStartStr && pEndStr
            ? `${pStartStr} - ${pEndStr}`
            : String(stmt.statementMonth || "—");
        const statementDateLabel = pEndStr || pStartStr || fmtDate(new Date().toISOString().slice(0, 10));

        const pageW = doc.page.width - 72; // 523.28 pt
        const leftX = 36;

        // Top Brand Header (Tenant's own configured logo + subtitle + themeColor, identical to Invoices)
        const { nextY: afterBrandHeaderY } = drawTenantStatementBrandHeader({
          doc,
          fonts,
          tenantId: Number(stmt.tenantId || 0),
          companyName,
          tenantSettings: tenantSettingsObj,
          leftX,
          pageW,
          topY: 28,
          docTitle: "EXTRAS DE CONT",
          bankLabel: String(stmt.bankName || "Bancă"),
          sourceSubtitle: isPsd2Stmt
            ? "Sincronizare automată Open Banking PSD2"
            : `Extras generat din fișierul încărcat (${fileTypeLower.toUpperCase()})`,
          dateLabelTitle: "DATA EXTRAS CONT",
          dateLabelValue: statementDateLabel,
          periodLabelValue: periodRangeLabel,
        });

        let curY = afterBrandHeaderY;

        // 2-Column Company & Account Metadata Block
        const leftColW = 305;
        const rightColX = leftX + leftColW + 14;
        const rightColW = pageW - leftColW - 14;

        const drawKeyValLine = (
          x: number,
          y: number,
          w: number,
          label: string,
          value: string
        ): number => {
          const lineText = `${label}: ${value}`;
          doc.font(fonts.reg).fontSize(8);
          const h = doc.heightOfString(lineText, { width: w });
          doc
            .font(fonts.bold)
            .fontSize(7.8)
            .fillColor("#525255")
            .text(`${label}: `, x, y, { width: w, continued: true })
            .font(fonts.reg)
            .fontSize(8)
            .fillColor("#1d1d1f")
            .text(value);
          return y + Math.max(12, Math.ceil(h) + 2);
        };

        let leftMetaY = curY;
        leftMetaY = drawKeyValLine(leftX, leftMetaY, leftColW, "DENUMIRE COMPANIE", companyName);
        if (companyCui) {
          leftMetaY = drawKeyValLine(leftX, leftMetaY, leftColW, "CUI", companyCui);
        }
        if (companyAddress) {
          leftMetaY = drawKeyValLine(leftX, leftMetaY, leftColW, "ADRESA", companyAddress);
        }

        let rightMetaY = curY;
        rightMetaY = drawKeyValLine(rightColX, rightMetaY, rightColW, "TIP CONT", "Cont Curent");
        rightMetaY = drawKeyValLine(
          rightColX,
          rightMetaY,
          rightColW,
          "IBAN",
          stmt.iban ? String(stmt.iban) : "—"
        );
        rightMetaY = drawKeyValLine(rightColX, rightMetaY, rightColW, "MONEDA", cur);

        curY = Math.max(leftMetaY, rightMetaY) + 8;

        // SUMAR CONT section (matching exact accounting order: Sold inițial | Sume debitate | Sume creditate | Sold final)
        doc
          .font(fonts.bold)
          .fontSize(8.5)
          .fillColor("#3a3a3c")
          .text("SUMAR CONT", leftX, curY, { width: pageW });
        curY = doc.y + 4;

        const computedCredit = txs.reduce(
          (s, t) => s + (t.credit !== null && t.credit !== undefined ? Number(t.credit) : 0),
          0
        );
        const computedDebit = txs.reduce(
          (s, t) => s + (t.debit !== null && t.debit !== undefined ? Number(t.debit) : 0),
          0
        );
        const displayCredit =
          stmt.totalCredit !== null && stmt.totalCredit !== undefined
            ? Number(stmt.totalCredit)
            : computedCredit;
        const displayDebit =
          stmt.totalDebit !== null && stmt.totalDebit !== undefined
            ? Number(stmt.totalDebit)
            : computedDebit;

        const summaryCards = [
          { label: "Sold inițial", value: fmtAmt(stmt.openingBalance) },
          { label: "Sume debitate", value: fmtAmt(displayDebit) },
          { label: "Sume creditate", value: fmtAmt(displayCredit) },
          { label: "Sold final", value: fmtAmt(stmt.closingBalance) },
        ];

        const cardGap = 8;
        const cardW = (pageW - cardGap * 3) / 4;
        const cardH = 38;
        summaryCards.forEach((c, idx) => {
          const cx = leftX + idx * (cardW + cardGap);
          doc
            .roundedRect(cx, curY, cardW, cardH, 5)
            .fillAndStroke("#f7f7f8", "#e5e5ea");
          doc
            .font(fonts.reg)
            .fontSize(7.5)
            .fillColor("#6e6e73")
            .text(c.label, cx + 8, curY + 6, { width: cardW - 16, lineBreak: false });
          doc
            .font(fonts.bold)
            .fontSize(10)
            .fillColor("#1d1d1f")
            .text(c.value, cx + 8, curY + 19, { width: cardW - 16, lineBreak: false });
        });

        curY += cardH + 12;

        // TRANZACȚII section
        doc
          .font(fonts.bold)
          .fontSize(8.5)
          .fillColor("#3a3a3c")
          .text("TRANZACȚII", leftX, curY, { width: pageW });
        curY = doc.y + 4;

        // Table columns (total = 523 pt): Data | Descriere | Debit | Credit | Sold
        const cols = {
          date: { x: leftX, w: 62 },
          descr: { x: leftX + 62, w: 249 },
          debit: { x: leftX + 311, w: 70 },
          credit: { x: leftX + 381, w: 70 },
          balance: { x: leftX + 451, w: 72 },
        };

        const drawTableHeader = (yPos: number): number => {
          doc.rect(leftX, yPos, pageW, 18).fill("#f2f2f7");
          doc.font(fonts.bold).fontSize(7.5).fillColor("#3a3a3c");
          doc.text("Data", cols.date.x + 4, yPos + 5, { width: cols.date.w - 6 });
          doc.text("Descriere", cols.descr.x + 4, yPos + 5, {
            width: cols.descr.w - 8,
          });
          doc.text(`Debit (${cur})`, cols.debit.x, yPos + 5, {
            width: cols.debit.w - 4,
            align: "right",
          });
          doc.text(`Credit (${cur})`, cols.credit.x, yPos + 5, {
            width: cols.credit.w - 4,
            align: "right",
          });
          doc.text(`Sold (${cur})`, cols.balance.x, yPos + 5, {
            width: cols.balance.w - 4,
            align: "right",
          });
          doc
            .moveTo(leftX, yPos + 18)
            .lineTo(leftX + pageW, yPos + 18)
            .lineWidth(0.6)
            .strokeColor("#d1d1d6")
            .stroke();
          return yPos + 22;
        };

        curY = drawTableHeader(curY);

        const opLabels: Record<string, string> = {
          incasare: "Încasare",
          plata: "Plată",
          card: "Card POS",
          comision: "Comision",
          schimb_valutar: "Schimb valutar",
        };

        if (txs.length === 0) {
          doc
            .font(fonts.reg)
            .fontSize(9)
            .fillColor("#6e6e73")
            .text("Nicio tranzacție înregistrată în această perioadă.", leftX, curY + 10, {
              width: pageW,
              align: "center",
            });
        } else {
          for (let i = 0; i < txs.length; i++) {
            const tx = txs[i];
            const matchedInv = recMaps?.byTransactionId?.get(Number(tx.id));
            const partnerTitle =
              tx.counterparty ||
              opLabels[String(tx.operationType || "")] ||
              (tx.direction === "credit" ? "Încasare" : "Plată");
            const rawDescr = normRoDiacritics(
              String(tx.rawDescription || tx.reference || "—")
                .replace(/[ \t]{2,}/g, " ")
                .trim()
            );
            const detailLines: string[] = [rawDescr];
            if (matchedInv) {
              detailLines.push(
                `${matchedInv.direction === "in" ? "Factură achitată" : "Factură încasată"}: ${matchedInv.invoiceNumber}`
              );
            }
            const descrBody = detailLines.join("\n");

            doc.font(fonts.bold).fontSize(7.8);
            const hTitle = doc.heightOfString(partnerTitle, {
              width: cols.descr.w - 8,
            });
            doc.font(fonts.reg).fontSize(7.4);
            const hBody = doc.heightOfString(descrBody, {
              width: cols.descr.w - 8,
            });
            const rowH = Math.max(20, Math.ceil(hTitle + hBody) + 10);

            if (curY + rowH > doc.page.height - 52) {
              doc.addPage();
              curY = drawTableHeader(36);
            }

            if (i % 2 === 1) {
              doc.rect(leftX, curY - 2, pageW, rowH).fill("#fafafa");
            }

            doc
              .font(fonts.bold)
              .fontSize(7.6)
              .fillColor("#1d1d1f")
              .text(fmtDate(tx.txDate), cols.date.x + 4, curY + 2, {
                width: cols.date.w - 6,
              });

            doc
              .font(fonts.bold)
              .fontSize(7.8)
              .fillColor("#1d1d1f")
              .text(partnerTitle, cols.descr.x + 4, curY + 2, {
                width: cols.descr.w - 8,
              });
            const afterTitleY = doc.y + 1;
            doc
              .font(fonts.reg)
              .fontSize(7.4)
              .fillColor("#3a3a3c")
              .text(descrBody, cols.descr.x + 4, afterTitleY, {
                width: cols.descr.w - 8,
              });

            const hasDebit =
              tx.debit !== null && tx.debit !== undefined && Number(tx.debit) > 0;
            const hasCredit =
              tx.credit !== null && tx.credit !== undefined && Number(tx.credit) > 0;
            const hasRunBal =
              tx.runningBalance !== null &&
              tx.runningBalance !== undefined &&
              !Number.isNaN(Number(tx.runningBalance));

            const debitVal = hasDebit ? fmtNum(tx.debit) : "—";
            const creditVal = hasCredit ? fmtNum(tx.credit) : "—";
            const runBalVal = hasRunBal ? fmtNum(tx.runningBalance) : "—";

            doc
              .font(hasDebit ? fonts.bold : fonts.reg)
              .fontSize(7.8)
              .fillColor(hasDebit ? "#1d1d1f" : "#8e8e93")
              .text(debitVal, cols.debit.x, curY + 2, {
                width: cols.debit.w - 4,
                align: "right",
              });

            doc
              .font(hasCredit ? fonts.bold : fonts.reg)
              .fontSize(7.8)
              .fillColor(hasCredit ? "#1d1d1f" : "#8e8e93")
              .text(creditVal, cols.credit.x, curY + 2, {
                width: cols.credit.w - 4,
                align: "right",
              });

            doc
              .font(hasRunBal ? fonts.bold : fonts.reg)
              .fontSize(7.8)
              .fillColor(hasRunBal ? "#1d1d1f" : "#8e8e93")
              .text(runBalVal, cols.balance.x, curY + 2, {
                width: cols.balance.w - 4,
                align: "right",
              });

            doc
              .moveTo(leftX, curY + rowH - 2)
              .lineTo(leftX + pageW, curY + rowH - 2)
              .lineWidth(0.35)
              .strokeColor("#e5e5ea")
              .stroke();

            curY += rowH;
          }
        }

        // Page footers (temporarily zero bottom margin so PDFKit never spawns a blank trailing page)
        const pageRange = doc.bufferedPageRange();
        for (let p = 0; p < pageRange.count; p++) {
          doc.switchToPage(pageRange.start + p);
          const prevBottom = doc.page.margins.bottom;
          doc.page.margins.bottom = 0;
          doc
            .font(fonts.reg)
            .fontSize(7)
            .fillColor("#8e8e93")
            .text(
              `Extras de cont electronic generat din tranzacțiile sincronizate în FacturaSPV${
                isPsd2Stmt ? " (Open Banking PSD2)" : ""
              }  ·  Pagina ${p + 1} din ${pageRange.count}`,
              leftX,
              doc.page.height - 28,
              { width: pageW, align: "center", lineBreak: false }
            );
          doc.page.margins.bottom = prevBottom;
        }

        doc.end();
        const pdfBuffer = await donePromise;

        const isDownload =
          req.query.download === "1" || req.query.download === "true";
        const baseFileName = String(
          stmt.fileName || `Extras_${stmt.bankName}_${stmt.statementMonth}`
        ).replace(/\.[a-z0-9]{2,5}$/i, "");
        const pdfFileName = `${baseFileName}.pdf`;

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `${isDownload ? "attachment" : "inline"}; filename="${safeHeaderFilename(pdfFileName)}"`
        );
        res.send(pdfBuffer);
        return;
      }

      res.status(404).json({
        error: "Fișierul extrasului de cont nu a fost găsit pe disc.",
      });
    } catch (e: any) {
      console.error("[PDF Bank Statement Route] Error:", e.message);
      if (!res.headersSent) res.status(500).json({ error: e.message });
    }
  });

  app.use("/api/pdf", router);
}

