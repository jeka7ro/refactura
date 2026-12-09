import crypto from "crypto";
import PDFDocument from "pdfkit";
import * as XLSX from "xlsx";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  clients,
  emittedInvoiceLines,
  emittedInvoices,
  integrations,
  inventoryItems,
  tenants,
} from "../drizzle/schema";
import { getValidSpvToken } from "./anafApi";
import { getBnrRateForDate } from "./bnrService";
import {
  extractRepresentativeName,
  generateEmittedInvoicePdfBuffer,
  sendInvoiceEmail,
} from "./emailService";
import { attachSafeRobotoFonts } from "./pdf";
import { parseSettingsJson } from "./tenant";

// ============================================================================
// 1. SCHEMA INITIALIZATION (MULTI-TENANT ISOLATED TABLES)
// ============================================================================

const ensuredDbs = new WeakSet<object>();

export async function ensureFiscalAndTransportTables(db: any): Promise<void> {
  if (!db) return;
  if (typeof db === "object" && ensuredDbs.has(db)) return;

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS fiscalReceipts (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      supplierName VARCHAR(255) NOT NULL,
      supplierCui VARCHAR(32) NULL,
      receiptNumber VARCHAR(80) NULL,
      receiptDate VARCHAR(20) NOT NULL,
      receiptMonth VARCHAR(7) NOT NULL,
      total DECIMAL(12,2) NOT NULL,
      vatAmount DECIMAL(12,2) NOT NULL DEFAULT 0,
      vatRate DECIMAL(5,2) DEFAULT 21.00,
      currency VARCHAR(10) DEFAULT 'RON',
      hasBuyerCui TINYINT(1) NOT NULL DEFAULT 1,
      paymentMethod VARCHAR(24) NOT NULL DEFAULT 'card',
      employeeName VARCHAR(160) NULL,
      category VARCHAR(60) NOT NULL DEFAULT 'combustibil',
      fileUrl VARCHAR(512) NULL,
      fileName VARCHAR(255) NULL,
      fileType VARCHAR(40) NULL,
      notes VARCHAR(500) NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_fiscal_receipts_tenant_month (tenantId, receiptMonth)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS eTransportDeclarations (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      operationType VARCHAR(10) NOT NULL DEFAULT 'TTN',
      sourceDocType VARCHAR(24) NULL,
      sourceDocId INT NULL,
      docNumber VARCHAR(100) NOT NULL,
      docDate VARCHAR(20) NOT NULL,
      partnerName VARCHAR(255) NOT NULL,
      partnerCui VARCHAR(40) NULL,
      partnerCountry VARCHAR(10) DEFAULT 'RO',
      carrierName VARCHAR(255) NOT NULL,
      carrierCui VARCHAR(40) NULL,
      carrierCountry VARCHAR(10) DEFAULT 'RO',
      vehicleNumber VARCHAR(30) NOT NULL,
      trailerNumber VARCHAR(30) NULL,
      transportDate VARCHAR(20) NOT NULL,
      startCounty VARCHAR(60) NULL,
      startCity VARCHAR(100) NOT NULL,
      startAddress VARCHAR(255) NULL,
      borderPoint VARCHAR(80) NULL,
      endCounty VARCHAR(60) NULL,
      endCity VARCHAR(100) NOT NULL,
      endAddress VARCHAR(255) NULL,
      itemsJson LONGTEXT NOT NULL,
      totalNetWeightKg DECIMAL(12,2) NOT NULL DEFAULT 0,
      totalGrossWeightKg DECIMAL(12,2) NOT NULL DEFAULT 0,
      totalValue DECIMAL(12,2) NOT NULL DEFAULT 0,
      currency VARCHAR(10) DEFAULT 'RON',
      uitCode VARCHAR(64) NULL,
      anafUploadIndex VARCHAR(80) NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'draft',
      confirmationState VARCHAR(24) NULL,
      anafError TEXT NULL,
      rawXml LONGTEXT NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_etransport_tenant_date (tenantId, transportDate)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS warehouses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      name VARCHAR(160) NOT NULL,
      code VARCHAR(32) NOT NULL,
      warehouseType VARCHAR(30) NOT NULL DEFAULT 'cantitativ_valoric',
      address VARCHAR(255) NULL,
      managerName VARCHAR(120) NULL,
      isDefault TINYINT(1) NOT NULL DEFAULT 0,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_warehouses_tenant (tenantId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS stockTransfers (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      transferNumber VARCHAR(80) NOT NULL,
      transferDate VARCHAR(20) NOT NULL,
      fromWarehouseId INT NOT NULL,
      fromWarehouseName VARCHAR(160) NOT NULL,
      toWarehouseId INT NOT NULL,
      toWarehouseName VARCHAR(160) NOT NULL,
      totalValue DECIMAL(12,2) NOT NULL DEFAULT 0,
      status VARCHAR(20) NOT NULL DEFAULT 'finalized',
      notes VARCHAR(500) NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_stock_transfers_tenant (tenantId, transferDate)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS stockTransferLines (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      transferId INT NOT NULL,
      inventoryItemId INT NULL,
      productName VARCHAR(255) NOT NULL,
      sku VARCHAR(80) NULL,
      unit VARCHAR(20) NOT NULL DEFAULT 'buc',
      quantity DECIMAL(10,2) NOT NULL DEFAULT 1,
      unitCost DECIMAL(12,2) NOT NULL DEFAULT 0,
      lineValue DECIMAL(12,2) NOT NULL DEFAULT 0,
      INDEX idx_stock_transfer_lines_tenant_transfer (tenantId, transferId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS inventorySessions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      sessionNumber VARCHAR(80) NOT NULL,
      sessionDate VARCHAR(20) NOT NULL,
      warehouseId INT NULL,
      warehouseName VARCHAR(160) NOT NULL DEFAULT 'Gestiune Principală',
      commissionMembers VARCHAR(400) NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'open',
      totalScripticValue DECIMAL(12,2) DEFAULT 0,
      totalFapticValue DECIMAL(12,2) DEFAULT 0,
      totalDiffValue DECIMAL(12,2) DEFAULT 0,
      notes TEXT NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_inventory_sessions_tenant (tenantId, sessionDate)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS inventorySessionLines (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      sessionId INT NOT NULL,
      inventoryItemId INT NULL,
      productName VARCHAR(255) NOT NULL,
      unit VARCHAR(20) NOT NULL DEFAULT 'buc',
      unitPrice DECIMAL(12,2) NOT NULL DEFAULT 0,
      scripticQty DECIMAL(10,2) NOT NULL DEFAULT 0,
      fapticQty DECIMAL(10,2) NOT NULL DEFAULT 0,
      diffQty DECIMAL(10,2) NOT NULL DEFAULT 0,
      diffValue DECIMAL(12,2) NOT NULL DEFAULT 0,
      INDEX idx_inventory_session_lines_tenant_session (tenantId, sessionId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ecommerceConnectors (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      platform VARCHAR(24) NOT NULL,
      storeName VARCHAR(160) NOT NULL,
      storeUrl VARCHAR(300) NULL,
      webhookToken VARCHAR(80) NOT NULL UNIQUE,
      webhookSecret VARCHAR(200) NOT NULL,
      invoiceSeries VARCHAR(20) NOT NULL DEFAULT 'FACT',
      defaultVatRate DECIMAL(5,2) DEFAULT 21.00,
      autoSendEmail TINYINT(1) NOT NULL DEFAULT 1,
      deductStock TINYINT(1) NOT NULL DEFAULT 1,
      isActive TINYINT(1) NOT NULL DEFAULT 1,
      ordersCount INT NOT NULL DEFAULT 0,
      lastOrderAt TIMESTAMP NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ecommerce_connectors_tenant_platform (tenantId, platform)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS ecommerceWebhookLogs (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenantId INT NOT NULL,
      connectorId INT NOT NULL,
      platform VARCHAR(24) NOT NULL,
      externalOrderId VARCHAR(100) NOT NULL,
      customerName VARCHAR(255) NOT NULL,
      total DECIMAL(12,2) NOT NULL DEFAULT 0,
      currency VARCHAR(10) NOT NULL DEFAULT 'RON',
      emittedInvoiceId INT NULL,
      invoiceNumber VARCHAR(100) NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'emitted',
      errorMessage VARCHAR(400) NULL,
      createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_ecommerce_logs_tenant (tenantId, createdAt),
      UNIQUE KEY uniq_conn_order (connectorId, externalOrderId)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);

  if (typeof db === "object") {
    ensuredDbs.add(db);
  }
}

// ============================================================================
// 2. HELPERS & PURE DOMAIN FUNCTIONS (EXPORTED FOR VITEST)
// ============================================================================

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function escapeXml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function cleanCifDigits(raw?: string | null): string {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/^RO/i, "")
    .replace(/[^0-9]/g, "");
}

function normalizeDateToIso(raw?: string | null): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    const [, y, m, d] = isoMatch;
    if (+m >= 1 && +m <= 12 && +d >= 1 && +d <= 31) return `${y}-${m}-${d}`;
  }
  const dmyMatch = s.match(/^(\d{2})[./-](\d{2})[./-](\d{4})$/);
  if (dmyMatch) {
    const [, d, m, y] = dmyMatch;
    if (+m >= 1 && +m <= 12 && +d >= 1 && +d <= 31) return `${y}-${m}-${d}`;
  }
  return null;
}

function formatDateSagaRo(raw?: string | null): string {
  const iso = normalizeDateToIso(raw);
  if (!iso) return String(raw || "");
  const [y, m, d] = iso.split("-");
  return `${d}.${m}.${y}`;
}

export interface ExtractedReceiptMetadata {
  supplierName: string | null;
  supplierCui: string | null;
  buyerCui: string | null;
  hasBuyerCui: boolean;
  receiptNumber: string | null;
  receiptDate: string | null;
  receiptMonth: string | null;
  total: number | null;
  vatAmount: number | null;
  vatRate: number | null;
  currency: string;
  paymentMethod: "card" | "cash" | null;
  category:
    | "combustibil"
    | "protocol"
    | "deplasare"
    | "consumabile"
    | "auto"
    | "altele"
    | null;
}

const KNOWN_MERCHANT_RULES: Array<{
  pattern: RegExp;
  canonicalName: string;
  category: ExtractedReceiptMetadata["category"];
}> = [
  { pattern: /\bOMV\s+PETROM\b/i, canonicalName: "OMV Petrom Marketing SRL", category: "combustibil" },
  { pattern: /\bPETROM\b/i, canonicalName: "OMV Petrom Marketing SRL", category: "combustibil" },
  { pattern: /\bOMV\b/i, canonicalName: "OMV Petrom Marketing SRL", category: "combustibil" },
  { pattern: /\bROMPETROL\b/i, canonicalName: "Rompetrol Downstream SRL", category: "combustibil" },
  { pattern: /\bMOL\s+ROMANIA\b|\bMOL\s+PETROLEUM\b|\bSTATIA\s+MOL\b|\bMOL\b/i, canonicalName: "MOL Romania Petroleum Products SRL", category: "combustibil" },
  { pattern: /\bSOCAR\b/i, canonicalName: "SOCAR Petroleum SA", category: "combustibil" },
  { pattern: /\bLUKOIL\b/i, canonicalName: "Lukoil Romania SRL", category: "combustibil" },
  { pattern: /\bGAZPROM\b/i, canonicalName: "NIS Petrol SRL (Gazprom)", category: "combustibil" },
  { pattern: /\bDEDEMAN\b/i, canonicalName: "Dedeman SRL", category: "consumabile" },
  { pattern: /\bLEROY\s+MERLIN\b/i, canonicalName: "Leroy Merlin Romania SRL", category: "consumabile" },
  { pattern: /\bHORNBACH\b/i, canonicalName: "Hornbach Centrala SRL", category: "consumabile" },
  { pattern: /\bBRICO\s*DEPOT\b/i, canonicalName: "Brico Depot Romania SA", category: "consumabile" },
  { pattern: /\bKAUFLAND\b/i, canonicalName: "Kaufland Romania SCS", category: "consumabile" },
  { pattern: /\bLIDL\b/i, canonicalName: "Lidl Discount SRL", category: "consumabile" },
  { pattern: /\bCARREFOUR\b/i, canonicalName: "Carrefour Romania SA", category: "consumabile" },
  { pattern: /\bMEGA\s+IMAGE\b/i, canonicalName: "Mega Image SRL", category: "protocol" },
  { pattern: /\bAUCHAN\b/i, canonicalName: "Auchan Romania SA", category: "consumabile" },
  { pattern: /\bMETRO\s+CASH\b|\bMETRO\b/i, canonicalName: "Metro Cash & Carry Romania SRL", category: "consumabile" },
  { pattern: /\bSELGROS\b/i, canonicalName: "Selgros Cash & Carry SRL", category: "consumabile" },
  { pattern: /\bPENNY\b/i, canonicalName: "Rewe (Penny Market) SRL", category: "consumabile" },
];

/**
 * Extracts text from an uploaded PDF receipt buffer using pdfjs-dist.
 */
export async function extractPdfTextFromReceiptBuffer(buf: Buffer): Promise<string> {
  if (!buf || buf.length === 0) return "";
  try {
    const pdfjs: any = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buf),
      disableFontFace: true,
      isEvalSupported: false,
      verbosity: 0,
    });
    const doc = await loadingTask.promise;
    const pagesOut: string[] = [];
    const maxPages = Math.min(doc.numPages || 0, 5);

    for (let p = 1; p <= maxPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const rawItems: any[] = Array.isArray(tc?.items) ? tc.items : [];
      const lines: string[] = [];
      let curLine = "";
      let prevY: number | null = null;

      for (const it of rawItems) {
        if (!it || typeof it.str !== "string") continue;
        const tr = Array.isArray(it.transform) ? it.transform : null;
        const y = tr ? Number(tr[5]) : null;
        const tok = it.str.replace(/\u0000+/g, " ");
        if (!tok.trim()) {
          if (it.hasEOL && curLine.trim()) {
            lines.push(curLine.trim());
            curLine = "";
            prevY = y;
          }
          continue;
        }
        if (prevY !== null && y !== null && Math.abs(y - prevY) > 2.8 && curLine.trim()) {
          lines.push(curLine.trim());
          curLine = tok;
        } else {
          curLine = curLine ? `${curLine} ${tok}` : tok;
        }
        prevY = y;
        if (it.hasEOL && curLine.trim()) {
          lines.push(curLine.trim());
          curLine = "";
        }
      }
      if (curLine.trim()) lines.push(curLine.trim());
      pagesOut.push(lines.join("\n"));
    }
    try {
      await doc.destroy?.();
    } catch {}
    return pagesOut.join("\n").trim();
  } catch {
    return "";
  }
}

/**
 * Pure parser for Romanian/EU fiscal receipts (`BON FISCAL`).
 * Never invents fallback totals or dates; missing values return `null`.
 */
export function extractReceiptMetadataFromText(
  text: string,
  tenantCui?: string | null
): ExtractedReceiptMetadata {
  const raw = String(text || "").trim();
  if (!raw) {
    return {
      supplierName: null,
      supplierCui: null,
      buyerCui: null,
      hasBuyerCui: false,
      receiptNumber: null,
      receiptDate: null,
      receiptMonth: null,
      total: null,
      vatAmount: null,
      vatRate: null,
      currency: "RON",
      paymentMethod: null,
      category: null,
    };
  }

  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean);

  const cleanTenantDigits = cleanCifDigits(tenantCui);

  // 1. Buyer CUI vs Seller CUI
  let buyerCui: string | null = null;
  let supplierCui: string | null = null;

  const buyerRegex =
    /(?:C\.?I\.?F\.?|C\.?U\.?I\.?|COD\s*FISCAL|VAT\s*ID)\s*(?:BENEFICIAR|CLIENT|CUMPARATOR|CUMPĂRĂTOR|CUMPAR\.?)\s*[:.#-]?\s*(RO\s*)?(\d{2,10})\b/gi;
  let bMatch: RegExpExecArray | null;
  while ((bMatch = buyerRegex.exec(raw)) !== null) {
    const prefix = bMatch[1] ? "RO" : "";
    const digits = bMatch[2];
    if (!buyerCui) {
      buyerCui = `${prefix}${digits}`;
    }
  }

  const generalCuiRegex =
    /(?:C\.?I\.?F\.?|C\.?U\.?I\.?|COD\s*FISCAL)\s*(?:[A-ZĂÂÎȘȚ.]+\s*)?[:.#-]?\s*(RO\s*)?(\d{2,10})\b/gi;
  let gMatch: RegExpExecArray | null;
  while ((gMatch = generalCuiRegex.exec(raw)) !== null) {
    const fullSnippet = gMatch[0].toUpperCase();
    const prefix = gMatch[1] ? "RO" : "";
    const digits = gMatch[2];
    const formatted = `${prefix}${digits}`;
    const isBuyerLine = /BENEFICIAR|CLIENT|CUMPARATOR|CUMPĂRĂTOR|CUMPAR/.test(fullSnippet);

    if (isBuyerLine || (cleanTenantDigits && digits === cleanTenantDigits)) {
      if (!buyerCui) buyerCui = formatted;
      continue;
    }
    if (!supplierCui) {
      supplierCui = formatted;
    }
  }

  // Check if tenant's CUI appears anywhere as RO<digits> even without CIF label
  if (!buyerCui && cleanTenantDigits && cleanTenantDigits.length >= 4) {
    const bareTenantRegex = new RegExp(`\\b(RO\\s*)?${cleanTenantDigits}\\b`, "i");
    const m = raw.match(bareTenantRegex);
    if (m) {
      buyerCui = `${m[1] ? "RO" : ""}${cleanTenantDigits}`;
    }
  }

  const hasBuyerCui = Boolean(buyerCui);

  // 2. Supplier Name & Category
  let supplierName: string | null = null;
  let category: ExtractedReceiptMetadata["category"] = null;

  const legalLine = lines.find(
    (l) =>
      /\b(S\.?R\.?L\.?|S\.?A\.?|S\.?C\.?S\.?|P\.?F\.?A\.?|I\.?I\.?|GMBH|LTD)\b/i.test(l) &&
      !/BENEFICIAR|CUMPARATOR|CUMPĂRĂTOR|CLIENT/i.test(l)
  );
  if (legalLine) {
    supplierName = legalLine
      .replace(/^(?:S\.?C\.?\s+)/i, "")
      .replace(/\s*[,;-]?\s*(?:C\.?I\.?F\.?|C\.?U\.?I\.?).*$/i, "")
      .trim();
  }

  for (const rule of KNOWN_MERCHANT_RULES) {
    if (rule.pattern.test(raw)) {
      if (!supplierName) supplierName = rule.canonicalName;
      if (!category) category = rule.category;
      break;
    }
  }

  if (!category) {
    if (/\b(MOTORINA|MOTORINĂ|BENZINA|BENZINĂ|DIESEL|MAXXMOTION|ECTO|GPL|ADBLUE|LITRI|POMPA)\b/i.test(raw)) {
      category = "combustibil";
    } else if (/\b(RESTAURANT|CAFEA|COFFEE|BISTRO|PIZZA|MENIU|PROTOCOL)\b/i.test(raw)) {
      category = "protocol";
    } else if (/\b(HOTEL|CAZARE|PARCARE|ROVINIETA|PEAJ|TAXI|UBER|BOLT)\b/i.test(raw)) {
      category = "deplasare";
    } else if (/\b(SPALATORIE|SPĂLĂTORIE|VULCANIZARE|ANVELOPE|SERVICE\s+AUTO|PIESE\s+AUTO)\b/i.test(raw)) {
      category = "auto";
    }
  }

  if (!supplierName && lines.length > 0) {
    const firstHeader = lines.find(
      (l) =>
        l.length >= 3 &&
        !/^BON\s+FISCAL$/i.test(l) &&
        !/^(?:C\.?I\.?F\.?|C\.?U\.?I\.?|DATA|TOTAL|TVA|NR\.?\s*BON)/i.test(l) &&
        /[A-Za-zĂÂÎȘȚăâîșț]{3,}/.test(l)
    );
    if (firstHeader) {
      supplierName = firstHeader.slice(0, 120);
    }
  }

  // 3. Receipt Date & Month
  let receiptDate: string | null = null;
  const datePatterns = [
    /\b(\d{2})[./-](\d{2})[./-](20\d{2})\b/,
    /\b(20\d{2})-(\d{2})-(\d{2})\b/,
  ];
  for (const pat of datePatterns) {
    const dm = raw.match(pat);
    if (dm) {
      const iso =
        dm[1].length === 4
          ? `${dm[1]}-${dm[2]}-${dm[3]}`
          : `${dm[3]}-${dm[2]}-${dm[1]}`;
      const normalized = normalizeDateToIso(iso);
      if (normalized) {
        receiptDate = normalized;
        break;
      }
    }
  }
  const receiptMonth = receiptDate ? receiptDate.slice(0, 7) : null;

  // 4. Receipt / Z Number
  let receiptNumber: string | null = null;
  const receiptNumPatterns = [
    /\bBON\s*(?:FISCAL)?\s*(?:NR\.?|#|:)\s*([0-9A-Z/-]{1,30})/i,
    /\bNR\.?\s*BON\s*[:.#-]?\s*([0-9A-Z/-]{1,30})/i,
    /\bBON\s*#\s*([0-9]{1,20})/i,
    /\bRAPORT\s*Z\s*[:.#-]?\s*([0-9]{1,12})/i,
  ];
  for (const pat of receiptNumPatterns) {
    const nm = raw.match(pat);
    if (nm && nm[1]) {
      receiptNumber = nm[1].trim();
      break;
    }
  }

  // 5. Currency, Total, VAT & VAT Rate
  let currency = "RON";
  if (/\bEUR\b|€/i.test(raw) && !/\b(?:LEI|RON)\b/i.test(raw)) {
    currency = "EUR";
  }

  let total: number | null = null;
  for (const line of lines) {
    if (/SUBTOTAL|TOTAL\s+TVA/i.test(line)) continue;
    const tm = line.match(
      /\bTOTAL(?:\s+DE\s+PLATA|\s+DE\s+PLATĂ|\s+GENERAL|\s+BON|\s+LEI|\s+RON|\s+EUR)?\s*[:=]?\s*([0-9]{1,7}(?:[.,][0-9]{1,2}))\b/i
    );
    if (tm) {
      const parsed = parseFloat(tm[1].replace(",", "."));
      if (Number.isFinite(parsed) && parsed > 0) {
        total = round2(parsed);
      }
    }
  }

  let vatAmount: number | null = null;
  let vatRate: number | null = null;
  for (const line of lines) {
    const rateMatch = line.match(/\bTVA(?:\s+[A-Z])?\s+(\d{1,2})(?:[.,]0+)?\s*%/i);
    if (rateMatch && vatRate === null) {
      const r = parseInt(rateMatch[1], 10);
      if ([0, 5, 9, 11, 19, 20, 21].includes(r)) {
        vatRate = r;
      }
    }
    const vm =
      line.match(
        /\b(?:TOTAL\s+TVA|TVA(?:\s+TOTAL)?(?:\s+[A-Z])?(?:\s+\d{1,2}(?:[.,]0+)?\s*%)?)\s*[:=]?\s*([0-9]{1,7}(?:[.,][0-9]{1,2}))\b/i
      );
    if (vm) {
      const parsedVat = parseFloat(vm[1].replace(",", "."));
      if (
        Number.isFinite(parsedVat) &&
        parsedVat >= 0 &&
        (total === null || parsedVat < total)
      ) {
        vatAmount = round2(parsedVat);
      }
    }
  }

  // 6. Payment Method
  let paymentMethod: ExtractedReceiptMetadata["paymentMethod"] = null;
  if (/\b(CARD\s+BANCAR|PLATA\s+CARD|CARD|POS|VISA|MASTERCARD)\b/i.test(raw)) {
    paymentMethod = "card";
  } else if (/\b(NUMERAR|CASH|CONTANT)\b/i.test(raw)) {
    paymentMethod = "cash";
  }

  return {
    supplierName,
    supplierCui,
    buyerCui,
    hasBuyerCui,
    receiptNumber,
    receiptDate,
    receiptMonth,
    total,
    vatAmount,
    vatRate,
    currency,
    paymentMethod,
    category,
  };
}

// ============================================================================
// 3. RO E-TRANSPORT ANAF v2 XML GENERATOR
// ============================================================================

export const ETRANSPORT_OP_CODE_MAP: Record<string, string> = {
  AIC: "10", // Achiziție intracomunitară
  LIC: "20", // Livrare intracomunitară
  TTN: "30", // Transport pe teritoriul național
  IMP: "40", // Import
  EXP: "50", // Export
};

export const RO_COUNTY_CODE_MAP: Record<string, string> = {
  ALBA: "1",
  ARAD: "2",
  ARGES: "3",
  BACAU: "4",
  BIHOR: "5",
  "BISTRITA-NASAUD": "6",
  BOTOSANI: "7",
  BRASOV: "8",
  BRAILA: "9",
  BUZAU: "10",
  "CARAS-SEVERIN": "11",
  CALARASI: "51",
  CLUJ: "12",
  CONSTANTA: "13",
  COVASNA: "14",
  DAMBOVITA: "15",
  DOLJ: "16",
  GALATI: "17",
  GIURGIU: "52",
  GORJ: "18",
  HARGHITA: "19",
  HUNEDOARA: "20",
  IALOMITA: "21",
  IASI: "22",
  ILFOV: "23",
  MARAMURES: "24",
  MEHEDINTI: "25",
  MURES: "26",
  NEAMT: "27",
  OLT: "28",
  PRAHOVA: "29",
  "SATU MARE": "30",
  SALAJ: "31",
  SIBIU: "32",
  SUCEAVA: "33",
  TELEORMAN: "34",
  TIMIS: "35",
  TULCEA: "36",
  VASLUI: "37",
  VALCEA: "38",
  VRANCEA: "39",
  BUCURESTI: "40",
};

function resolveCountyCode(rawCounty?: string | null): string {
  if (!rawCounty) return "40";
  const trimmed = String(rawCounty).trim();
  if (/^\d{1,2}$/.test(trimmed)) return trimmed;
  const upper = trimmed
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase();
  return RO_COUNTY_CODE_MAP[upper] || "40";
}

function resolveUncefactUnit(unit?: string | null): string {
  const u = String(unit || "buc").trim().toUpperCase();
  const map: Record<string, string> = {
    BUC: "H87",
    "BUC.": "H87",
    H87: "H87",
    C62: "C62",
    KG: "KGM",
    KGM: "KGM",
    T: "TNE",
    TONA: "TNE",
    TNE: "TNE",
    L: "LTR",
    LITRU: "LTR",
    LTR: "LTR",
    M: "MTR",
    MTR: "MTR",
    MP: "MTK",
    MTK: "MTK",
    MC: "MTQ",
    MTQ: "MTQ",
    SET: "SET",
    CUTIE: "BX",
    BX: "BX",
    PALET: "XPX",
  };
  return map[u] || "H87";
}

export interface ETransportItemInput {
  ncCode: string;
  name: string;
  quantity: number;
  unit: string;
  netWeightKg: number;
  grossWeightKg: number;
  valueWithoutVat: number;
}

/**
 * Generates compliant ANAF RO e-Transport v2 XML (`mfp:anaf:dgti:eTransport:declaratie:v2`).
 */
export function generateRoETransportXml(decl: any, tenantCui: string): string {
  const cleanDeclarant = cleanCifDigits(tenantCui);
  const rawOp = String(decl?.operationType || "TTN").trim().toUpperCase();
  const codTipOperatiune = ETRANSPORT_OP_CODE_MAP[rawOp] || (/^\d+$/.test(rawOp) ? rawOp : "30");

  let parsedItems: ETransportItemInput[] = [];
  if (Array.isArray(decl?.items)) {
    parsedItems = decl.items;
  } else if (typeof decl?.itemsJson === "string" && decl.itemsJson.trim()) {
    try {
      const arr = JSON.parse(decl.itemsJson);
      if (Array.isArray(arr)) parsedItems = arr;
    } catch {}
  }

  const partnerCountry = String(decl?.partnerCountry || "RO").trim().toUpperCase() || "RO";
  const partnerCode =
    partnerCountry === "RO"
      ? cleanCifDigits(decl?.partnerCui)
      : String(decl?.partnerCui || "").trim().toUpperCase().replace(/\s+/g, "");

  const carrierCountry = String(decl?.carrierCountry || "RO").trim().toUpperCase() || "RO";
  const carrierCode =
    carrierCountry === "RO"
      ? cleanCifDigits(decl?.carrierCui)
      : String(decl?.carrierCui || "").trim().toUpperCase().replace(/\s+/g, "");

  const cleanVeh = String(decl?.vehicleNumber || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  const cleanTrailer = String(decl?.trailerNumber || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");

  const transportDate = normalizeDateToIso(decl?.transportDate) || String(decl?.transportDate || "").trim();
  const docDate = normalizeDateToIso(decl?.docDate) || transportDate;
  const docNumber = String(decl?.docNumber || "").trim();

  // Scop operatiune standard ANAF (100101 Comercializare / 200101 Livrare)
  const codScop = rawOp === "LIC" || rawOp === "EXP" ? "200101" : "100101";
  // Tip document transport (10 = CMR, 20 = Aviz, 30 = Factură)
  const tipDocument = decl?.sourceDocType === "aviz" ? "20" : "30";

  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  xml += `<eTransport xmlns="mfp:anaf:dgti:eTransport:declaratie:v2" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" codDeclarant="${escapeXml(cleanDeclarant)}">\n`;
  xml += `  <notificare codTipOperatiune="${escapeXml(codTipOperatiune)}">\n`;

  parsedItems.forEach((item, idx) => {
    const cleanNc = String(item.ncCode || "")
      .replace(/[^0-9]/g, "")
      .slice(0, 8)
      .padEnd(8, "0");
    const qty = round2(Number(item.quantity) || 1);
    const netKg = round2(Number(item.netWeightKg) || 0);
    const grossKg = round2(Math.max(netKg, Number(item.grossWeightKg) || netKg));
    const val = round2(Number(item.valueWithoutVat) || 0);
    const um = resolveUncefactUnit(item.unit);

    xml += `    <bunuriTransportate nrCrt="${idx + 1}" codTarifar="${escapeXml(cleanNc)}" denumireMarfa="${escapeXml(item.name || "Marfă")}" codScopOperatiune="${codScop}" cantitate="${qty.toFixed(2)}" codUnitateMasura="${escapeXml(um)}" greutateNeta="${netKg.toFixed(2)}" greutateBruta="${grossKg.toFixed(2)}" valoareLeiFaraTva="${val.toFixed(2)}"/>\n`;
  });

  xml += `    <partenerComercial codTara="${escapeXml(partnerCountry)}"${partnerCode ? ` cod="${escapeXml(partnerCode)}"` : ""} denumire="${escapeXml(decl?.partnerName || "")}"/>\n`;

  xml += `    <dateTransport nrVehicul="${escapeXml(cleanVeh)}"${cleanTrailer ? ` nrRemorca1="${escapeXml(cleanTrailer)}"` : ""} codTaraOrgTransport="${escapeXml(carrierCountry)}"${carrierCode ? ` codOrgTransport="${escapeXml(carrierCode)}"` : ""} denumireOrgTransport="${escapeXml(decl?.carrierName || "")}" dataTransport="${escapeXml(transportDate)}"/>\n`;

  const startCountyCode = resolveCountyCode(decl?.startCounty);
  const endCountyCode = resolveCountyCode(decl?.endCounty);
  const borderAttr = decl?.borderPoint
    ? ` punctTrecereFrontiera="${escapeXml(String(decl.borderPoint).trim())}"`
    : "";

  xml += `    <locIncarcare codJudet="${escapeXml(startCountyCode)}" denumireLocalitate="${escapeXml(decl?.startCity || "")}"${decl?.startAddress ? ` denumireStrada="${escapeXml(decl.startAddress)}"` : ""}${rawOp === "AIC" || rawOp === "IMP" ? borderAttr : ""}/>\n`;

  xml += `    <locDescarcare codJudet="${escapeXml(endCountyCode)}" denumireLocalitate="${escapeXml(decl?.endCity || "")}"${decl?.endAddress ? ` denumireStrada="${escapeXml(decl.endAddress)}"` : ""}${rawOp === "LIC" || rawOp === "EXP" ? borderAttr : ""}/>\n`;

  xml += `    <documenteTransport tipDocument="${tipDocument}" numarDocument="${escapeXml(docNumber)}" dataDocument="${escapeXml(docDate)}"/>\n`;

  xml += `  </notificare>\n`;
  xml += `</eTransport>`;

  return xml;
}

// ============================================================================
// 4. INVENTORY DIFFERENCES, HMAC VERIFIERS & SAGA FISCAL RECEIPTS XML
// ============================================================================

export interface InventoryDiffInputLine {
  scripticQty: number;
  fapticQty: number;
  unitPrice: number;
  [key: string]: any;
}

export function computeInventoryDifferences<T extends InventoryDiffInputLine>(
  lines: T[]
): {
  enrichedLines: Array<
    T & {
      scripticValue: number;
      fapticValue: number;
      diffQty: number;
      diffValue: number;
    }
  >;
  totalScripticValue: number;
  totalFapticValue: number;
  totalPlusValue: number;
  totalMinusValue: number;
  netDiffValue: number;
} {
  let totalScripticValue = 0;
  let totalFapticValue = 0;
  let totalPlusValue = 0;
  let totalMinusValue = 0;

  const enrichedLines = (lines || []).map((line) => {
    const sQty = round2(Number(line.scripticQty) || 0);
    const fQty = round2(Number(line.fapticQty) || 0);
    const price = round2(Number(line.unitPrice) || 0);

    const scripticValue = round2(sQty * price);
    const fapticValue = round2(fQty * price);
    const diffQty = round2(fQty - sQty);
    const diffValue = round2(diffQty * price);

    totalScripticValue = round2(totalScripticValue + scripticValue);
    totalFapticValue = round2(totalFapticValue + fapticValue);

    if (diffValue > 0) {
      totalPlusValue = round2(totalPlusValue + diffValue);
    } else if (diffValue < 0) {
      totalMinusValue = round2(totalMinusValue + Math.abs(diffValue));
    }

    return {
      ...line,
      scripticQty: sQty,
      fapticQty: fQty,
      unitPrice: price,
      scripticValue,
      fapticValue,
      diffQty,
      diffValue,
    };
  });

  const netDiffValue = round2(totalFapticValue - totalScripticValue);

  return {
    enrichedLines,
    totalScripticValue,
    totalFapticValue,
    totalPlusValue,
    totalMinusValue,
    netDiffValue,
  };
}

function verifyHmacSha256Base64(
  rawBody: Buffer | string,
  signatureBase64: string,
  secret: string
): boolean {
  if (!secret || !signatureBase64) return false;
  try {
    const payload = Buffer.isBuffer(rawBody)
      ? rawBody
      : Buffer.from(String(rawBody ?? ""), "utf8");
    const expectedBase64 = crypto
      .createHmac("sha256", String(secret))
      .update(payload)
      .digest("base64");
    const a = Buffer.from(expectedBase64, "utf8");
    const b = Buffer.from(String(signatureBase64).trim(), "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function verifyWooCommerceHmac(
  rawBody: Buffer | string,
  signatureBase64: string,
  secret: string
): boolean {
  return verifyHmacSha256Base64(rawBody, signatureBase64, secret);
}

export function verifyShopifyHmac(
  rawBody: Buffer | string,
  signatureBase64: string,
  secret: string
): boolean {
  return verifyHmacSha256Base64(rawBody, signatureBase64, secret);
}

const SAGA_EXPENSE_ACCOUNT_BY_CATEGORY: Record<string, string> = {
  combustibil: "6022",
  protocol: "6231",
  deplasare: "625",
  auto: "611",
  consumabile: "6028",
  altele: "628",
};

/**
 * Generates SAGA-compatible `<Facturi>` Intrări XML strictly for fiscal receipts with `hasBuyerCui = 1` (`Tip="BF"` / `Explicatie="Bon fiscal cu CUI"`).
 */
export function generateSagaFiscalReceiptsXml(
  receipts: any[],
  tenantCui: string
): string {
  const cleanClientCui = cleanCifDigits(tenantCui);
  const deductibleReceipts = (receipts || []).filter(
    (r) => Number(r?.hasBuyerCui ?? 0) === 1 || r?.hasBuyerCui === true
  );

  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<Facturi>\n`;

  deductibleReceipts.forEach((r, idx) => {
    const total = round2(Number(r.total) || 0);
    const vat = round2(Number(r.vatAmount) || 0);
    const baseVal = round2(total - vat);
    const vatRate = round2(Number(r.vatRate ?? 21));
    const docNum = String(r.receiptNumber || `BF-${r.id || idx + 1}`).trim();
    const docDate = formatDateSagaRo(r.receiptDate);
    const supCui = String(r.supplierCui || "").trim().toUpperCase();
    const categoryKey = String(r.category || "altele").toLowerCase();
    const cont = SAGA_EXPENSE_ACCOUNT_BY_CATEGORY[categoryKey] || "628";
    const currency = String(r.currency || "RON").trim().toUpperCase() || "RON";

    xml += `  <Factura Tip="BF" Explicatie="Bon fiscal cu CUI">\n`;
    xml += `    <Antet>\n`;
    xml += `      <FurnizorNume>${escapeXml(r.supplierName || "Comerciant")}</FurnizorNume>\n`;
    xml += `      <FurnizorCIF>${escapeXml(supCui)}</FurnizorCIF>\n`;
    xml += `      <FurnizorTara>RO</FurnizorTara>\n`;
    xml += `      <ClientCIF>${escapeXml(cleanClientCui)}</ClientCIF>\n`;
    xml += `      <FacturaNumar>${escapeXml(docNum)}</FacturaNumar>\n`;
    xml += `      <FacturaData>${escapeXml(docDate)}</FacturaData>\n`;
    xml += `      <FacturaScadenta>${escapeXml(docDate)}</FacturaScadenta>\n`;
    xml += `      <FacturaTaxareInversa>Nu</FacturaTaxareInversa>\n`;
    xml += `      <FacturaTVAIncasare>Nu</FacturaTVAIncasare>\n`;
    xml += `      <FacturaTip>BF</FacturaTip>\n`;
    xml += `      <Explicatie>Bon fiscal cu CUI</Explicatie>\n`;
    xml += `      <FacturaMoneda>${escapeXml(currency)}</FacturaMoneda>\n`;
    xml += `      <FacturaTotalValoare>${baseVal.toFixed(2)}</FacturaTotalValoare>\n`;
    xml += `      <FacturaTotalTVA>${vat.toFixed(2)}</FacturaTotalTVA>\n`;
    xml += `      <FacturaTotal>${total.toFixed(2)}</FacturaTotal>\n`;
    xml += `    </Antet>\n`;
    xml += `    <Detalii>\n`;
    xml += `      <Continut>\n`;
    xml += `        <Linie>\n`;
    xml += `          <LinieNrCrt>1</LinieNrCrt>\n`;
    xml += `          <Tip>BF</Tip>\n`;
    xml += `          <Explicatie>Bon fiscal cu CUI</Explicatie>\n`;
    xml += `          <Descriere>${escapeXml(`Bon fiscal cu CUI - ${r.supplierName || "Comerciant"} (${categoryKey})`)}</Descriere>\n`;
    xml += `          <UM>buc</UM>\n`;
    xml += `          <Cantitate>1</Cantitate>\n`;
    xml += `          <Pret>${baseVal.toFixed(4)}</Pret>\n`;
    xml += `          <Valoare>${baseVal.toFixed(2)}</Valoare>\n`;
    xml += `          <ProcTVA>${vatRate}</ProcTVA>\n`;
    xml += `          <TVA>${vat.toFixed(2)}</TVA>\n`;
    xml += `          <Cont>${escapeXml(cont)}</Cont>\n`;
    xml += `        </Linie>\n`;
    xml += `      </Continut>\n`;
    xml += `    </Detalii>\n`;
    xml += `  </Factura>\n`;
  });

  xml += `</Facturi>`;
  return xml;
}

// ============================================================================
// 5. PDF & XLSX GENERATORS (MULTI-TENANT ISOLATED)
// ============================================================================

function collectPdfBuffer(build: (doc: PDFKit.PDFDocument, fonts: { reg: string; bold: string }) => void): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 36, bufferPages: true });
    const fonts = attachSafeRobotoFonts(doc);
    const chunks: Buffer[] = [];
    doc.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", (err) => reject(err));
    try {
      build(doc, fonts);
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function fmtNumRo(n: number): string {
  return (Number(n) || 0).toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

const CATEGORY_LABELS: Record<string, string> = {
  combustibil: "Combustibil",
  protocol: "Protocol",
  deplasare: "Deplasare",
  consumabile: "Consumabile",
  auto: "Auto & Service",
  altele: "Altele",
};

const PAYMENT_LABELS: Record<string, string> = {
  card: "Card firmă",
  cash: "Numerar",
  decont: "Decont angajat",
};

export async function generateExpenseReportPdfBuffer(
  db: any,
  tenantId: number,
  month: string
): Promise<Buffer> {
  await ensureFiscalAndTransportTables(db);
  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const [rowsResult]: any = await db.execute(
    sql`SELECT * FROM fiscalReceipts
        WHERE tenantId = ${tenantId}
          AND (${month === "all" || !month ? sql`1=1` : sql`receiptMonth = ${month}`})
        ORDER BY receiptDate ASC, id ASC`
  );
  const rows: any[] = Array.isArray(rowsResult) ? rowsResult : [];

  const enriched = await Promise.all(
    rows.map(async (r) => {
      const cur = String(r.currency || "RON").toUpperCase();
      let rate = 1;
      if (cur !== "RON" && cur !== "LEI") {
        try {
          const bnr = await getBnrRateForDate(cur, String(r.receiptDate || ""));
          if (bnr?.rate && bnr.rate > 0) rate = bnr.rate;
        } catch {}
      }
      const totalOrig = round2(Number(r.total) || 0);
      const vatOrig = round2(Number(r.vatAmount) || 0);
      return {
        ...r,
        currency: cur,
        fxRate: rate,
        totalOrig,
        vatOrig,
        totalRon: round2(totalOrig * rate),
        vatRon: round2(vatOrig * rate),
      };
    })
  );

  const totalRonAll = round2(enriched.reduce((s, r) => s + r.totalRon, 0));
  const deductibleVatRon = round2(
    enriched
      .filter((r) => Number(r.hasBuyerCui) === 1)
      .reduce((s, r) => s + r.vatRon, 0)
  );
  const employeeDecontRon = round2(
    enriched
      .filter((r) => r.paymentMethod === "decont")
      .reduce((s, r) => s + r.totalRon, 0)
  );

  return collectPdfBuffer((doc, fonts) => {
    const pageW = doc.page.width - 72;
    doc.font(fonts.bold).fontSize(15).fillColor("#111827").text("DECONT LUNAR — BONURI FISCALE ȘI CHELTUIELI", 36, 36);
    doc
      .font(fonts.reg)
      .fontSize(9.5)
      .fillColor("#4b5563")
      .text(
        `Societatea: ${tenant?.name || "—"}  ·  CUI: ${tenant?.cui || "—"}  ·  Perioada: ${month && month !== "all" ? month : "Toate lunile"}`,
        36,
        56
      );

    // KPI Summary Strip
    const boxY = 78;
    const boxW = (pageW - 18) / 4;
    const kpis = [
      { label: "Total bonuri", value: `${enriched.length} doc.` },
      { label: "Valoare totală (RON)", value: `${fmtNumRo(totalRonAll)} RON` },
      { label: "TVA deductibil (cu CUI)", value: `${fmtNumRo(deductibleVatRon)} RON` },
      { label: "Deconturi angajați", value: `${fmtNumRo(employeeDecontRon)} RON` },
    ];
    kpis.forEach((k, idx) => {
      const x = 36 + idx * (boxW + 6);
      doc.roundedRect(x, boxY, boxW, 42, 6).fillAndStroke("#f8fafc", "#e2e8f0");
      doc.font(fonts.reg).fontSize(7.5).fillColor("#64748b").text(k.label, x + 8, boxY + 8, { width: boxW - 16 });
      doc.font(fonts.bold).fontSize(10.5).fillColor("#0f172a").text(k.value, x + 8, boxY + 22, { width: boxW - 16 });
    });

    // Table Header
    let y = 136;
    const cols = [
      { label: "Nr.", w: 24, align: "left" as const },
      { label: "Data", w: 56, align: "left" as const },
      { label: "Furnizor / CUI", w: 138, align: "left" as const },
      { label: "Nr. Bon", w: 54, align: "left" as const },
      { label: "Categorie", w: 66, align: "left" as const },
      { label: "Plată / Angajat", w: 80, align: "left" as const },
      { label: "CUI", w: 26, align: "center" as const },
      { label: "TVA (RON)", w: 46, align: "right" as const },
      { label: "Total (RON)", w: 55, align: "right" as const },
    ];

    const drawHeader = (topY: number) => {
      doc.rect(36, topY, pageW, 20).fill("#0f172a");
      let cx = 36;
      cols.forEach((c) => {
        doc
          .font(fonts.bold)
          .fontSize(7.5)
          .fillColor("#ffffff")
          .text(c.label, cx + 3, topY + 6, { width: c.w - 6, align: c.align });
        cx += c.w;
      });
      return topY + 20;
    };

    y = drawHeader(y);

    if (enriched.length === 0) {
      doc
        .font(fonts.reg)
        .fontSize(9.5)
        .fillColor("#64748b")
        .text("Nu există bonuri fiscale înregistrate pentru perioada selectată.", 36, y + 16);
      y += 44;
    } else {
      enriched.forEach((r, i) => {
        if (y > doc.page.height - 90) {
          doc.addPage();
          y = drawHeader(36);
        }
        if (i % 2 === 1) {
          doc.rect(36, y, pageW, 22).fill("#f8fafc");
        }
        const supText = `${r.supplierName || "—"}${r.supplierCui ? ` (${r.supplierCui})` : ""}`;
        const payText =
          r.paymentMethod === "decont" && r.employeeName
            ? `Decont: ${r.employeeName}`
            : PAYMENT_LABELS[r.paymentMethod] || r.paymentMethod || "Card";
        const vals = [
          String(i + 1),
          formatDateSagaRo(r.receiptDate),
          supText,
          String(r.receiptNumber || "—"),
          CATEGORY_LABELS[r.category] || r.category || "—",
          payText,
          Number(r.hasBuyerCui) === 1 ? "DA" : "NU",
          fmtNumRo(r.vatRon),
          fmtNumRo(r.totalRon),
        ];
        let cx = 36;
        cols.forEach((c, ci) => {
          doc
            .font(ci >= 7 ? fonts.bold : fonts.reg)
            .fontSize(7.5)
            .fillColor("#1e293b")
            .text(vals[ci], cx + 3, y + 6, {
              width: c.w - 6,
              align: c.align,
              lineBreak: false,
              ellipsis: true,
            });
          cx += c.w;
        });
        doc
          .moveTo(36, y + 22)
          .lineTo(36 + pageW, y + 22)
          .strokeColor("#e2e8f0")
          .lineWidth(0.5)
          .stroke();
        y += 22;
      });
    }

    // Footer Totals & Signatures
    if (y > doc.page.height - 110) {
      doc.addPage();
      y = 40;
    }
    y += 10;
    doc.roundedRect(36, y, pageW, 26, 4).fill("#f1f5f9");
    doc
      .font(fonts.bold)
      .fontSize(9)
      .fillColor("#0f172a")
      .text(
        `TOTAL GENERAL: ${fmtNumRo(totalRonAll)} RON   |   TVA DEDUCTIBIL (BONURI CU CUI): ${fmtNumRo(deductibleVatRon)} RON`,
        46,
        y + 8,
        { width: pageW - 20, align: "right" }
      );

    y += 46;
    doc.font(fonts.reg).fontSize(8.5).fillColor("#475569");
    doc.text("Întocmit / Titular avans,", 46, y);
    doc.text("Verificat / Compartiment Financiar-Contabil,", 220, y);
    doc.text("Aprobat / Administrator,", 430, y);
  });
}

export async function generateExpenseReportXlsxBuffer(
  db: any,
  tenantId: number,
  month: string
): Promise<Buffer> {
  await ensureFiscalAndTransportTables(db);
  const [rowsResult]: any = await db.execute(
    sql`SELECT * FROM fiscalReceipts
        WHERE tenantId = ${tenantId}
          AND (${month === "all" || !month ? sql`1=1` : sql`receiptMonth = ${month}`})
        ORDER BY receiptDate ASC, id ASC`
  );
  const rows: any[] = Array.isArray(rowsResult) ? rowsResult : [];

  const header = [
    "Nr. Crt.",
    "Data Bon",
    "Luna",
    "Furnizor",
    "CUI Furnizor",
    "Nr. Bon Fiscal",
    "Categorie",
    "Metodă Plată",
    "Angajat (Decont)",
    "Bon cu CUI Firmă",
    "Monedă",
    "Total Valută",
    "TVA Valută",
    "Curs BNR",
    "Total RON",
    "TVA Deductibil RON",
    "Observații",
  ];

  const aoa: any[][] = [header];
  let sumTotalRon = 0;
  let sumDedVatRon = 0;

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const cur = String(r.currency || "RON").toUpperCase();
    let fx = 1;
    if (cur !== "RON" && cur !== "LEI") {
      try {
        const bnr = await getBnrRateForDate(cur, String(r.receiptDate || ""));
        if (bnr?.rate && bnr.rate > 0) fx = bnr.rate;
      } catch {}
    }
    const totalOrig = round2(Number(r.total) || 0);
    const vatOrig = round2(Number(r.vatAmount) || 0);
    const hasCui = Number(r.hasBuyerCui) === 1;
    const totalRon = round2(totalOrig * fx);
    const dedVatRon = hasCui ? round2(vatOrig * fx) : 0;
    sumTotalRon = round2(sumTotalRon + totalRon);
    sumDedVatRon = round2(sumDedVatRon + dedVatRon);

    aoa.push([
      i + 1,
      String(r.receiptDate || ""),
      String(r.receiptMonth || ""),
      String(r.supplierName || ""),
      String(r.supplierCui || ""),
      String(r.receiptNumber || ""),
      CATEGORY_LABELS[r.category] || String(r.category || ""),
      PAYMENT_LABELS[r.paymentMethod] || String(r.paymentMethod || ""),
      String(r.employeeName || ""),
      hasCui ? "DA" : "NU",
      cur,
      totalOrig,
      vatOrig,
      fx,
      totalRon,
      dedVatRon,
      String(r.notes || ""),
    ]);
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  const lastDataRow = rows.length + 1;
  const totalRowIdx = lastDataRow + 1;

  XLSX.utils.sheet_add_aoa(
    ws,
    [
      [
        "",
        "",
        "",
        "TOTAL DECONT",
        "",
        "",
        "",
        "",
        "",
        "",
        "RON",
        "",
        "",
        "",
        sumTotalRon,
        sumDedVatRon,
        "",
      ],
    ],
    { origin: `A${totalRowIdx}` }
  );

  if (rows.length > 0) {
    ws[`O${totalRowIdx}`] = {
      t: "n",
      f: `SUM(O2:O${lastDataRow})`,
      v: sumTotalRon,
      z: "#,##0.00",
    };
    ws[`P${totalRowIdx}`] = {
      t: "n",
      f: `SUM(P2:P${lastDataRow})`,
      v: sumDedVatRon,
      z: "#,##0.00",
    };
  }

  ws["!cols"] = [
    { wch: 8 },
    { wch: 13 },
    { wch: 10 },
    { wch: 28 },
    { wch: 15 },
    { wch: 16 },
    { wch: 16 },
    { wch: 16 },
    { wch: 20 },
    { wch: 16 },
    { wch: 9 },
    { wch: 14 },
    { wch: 13 },
    { wch: 11 },
    { wch: 15 },
    { wch: 18 },
    { wch: 28 },
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Decont Bonuri");
  return Buffer.from(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
}

export async function generateStockTransferPdfBuffer(
  db: any,
  tenantId: number,
  transferId: number
): Promise<Buffer> {
  await ensureFiscalAndTransportTables(db);
  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const [trRows]: any = await db.execute(
    sql`SELECT * FROM stockTransfers WHERE id = ${transferId} AND tenantId = ${tenantId} LIMIT 1`
  );
  const transfer = Array.isArray(trRows) ? trRows[0] : null;
  if (!transfer) {
    throw new Error("Nota de transfer nu a fost găsită.");
  }

  const [lineRows]: any = await db.execute(
    sql`SELECT * FROM stockTransferLines WHERE transferId = ${transferId} AND tenantId = ${tenantId} ORDER BY id ASC`
  );
  const lines: any[] = Array.isArray(lineRows) ? lineRows : [];

  return collectPdfBuffer((doc, fonts) => {
    const pageW = doc.page.width - 72;
    doc.font(fonts.bold).fontSize(15).fillColor("#0f172a").text("NOTĂ DE TRANSFER ÎNTRE GESTIUNI", 36, 36);
    doc
      .font(fonts.reg)
      .fontSize(9.5)
      .fillColor("#475569")
      .text(
        `Unitatea: ${tenant?.name || "—"}  ·  CUI: ${tenant?.cui || "—"}  ·  Nr. doc.: ${transfer.transferNumber}  ·  Data: ${formatDateSagaRo(transfer.transferDate)}`,
        36,
        56
      );

    // Predător -> Primitor cards
    const cardY = 80;
    const halfW = (pageW - 12) / 2;
    doc.roundedRect(36, cardY, halfW, 48, 6).fillAndStroke("#f8fafc", "#cbd5e1");
    doc.font(fonts.reg).fontSize(8).fillColor("#64748b").text("GESTIUNEA PREDĂTOARE (SURSĂ)", 46, cardY + 8);
    doc.font(fonts.bold).fontSize(11).fillColor("#0f172a").text(transfer.fromWarehouseName || "—", 46, cardY + 22);

    doc.roundedRect(36 + halfW + 12, cardY, halfW, 48, 6).fillAndStroke("#f8fafc", "#cbd5e1");
    doc.font(fonts.reg).fontSize(8).fillColor("#64748b").text("GESTIUNEA PRIMITOARE (DESTINAȚIE)", 46 + halfW + 12, cardY + 8);
    doc.font(fonts.bold).fontSize(11).fillColor("#0f172a").text(transfer.toWarehouseName || "—", 46 + halfW + 12, cardY + 22);

    let y = 144;
    const cols = [
      { label: "Nr.", w: 30, align: "left" as const },
      { label: "Cod / SKU", w: 80, align: "left" as const },
      { label: "Denumire produs / articol", w: 215, align: "left" as const },
      { label: "U.M.", w: 45, align: "center" as const },
      { label: "Cantitate", w: 55, align: "right" as const },
      { label: "Cost unitar", w: 48, align: "right" as const },
      { label: "Valoare (RON)", w: 50, align: "right" as const },
    ];

    doc.rect(36, y, pageW, 20).fill("#0f172a");
    let cx = 36;
    cols.forEach((c) => {
      doc.font(fonts.bold).fontSize(8).fillColor("#ffffff").text(c.label, cx + 4, y + 6, { width: c.w - 8, align: c.align });
      cx += c.w;
    });
    y += 20;

    lines.forEach((ln, idx) => {
      if (y > doc.page.height - 90) {
        doc.addPage();
        y = 40;
      }
      if (idx % 2 === 1) doc.rect(36, y, pageW, 20).fill("#f8fafc");
      const vals = [
        String(idx + 1),
        String(ln.sku || "—"),
        String(ln.productName || "—"),
        String(ln.unit || "buc"),
        fmtNumRo(Number(ln.quantity) || 0),
        fmtNumRo(Number(ln.unitCost) || 0),
        fmtNumRo(Number(ln.lineValue) || 0),
      ];
      let rx = 36;
      cols.forEach((c, ci) => {
        doc
          .font(ci === 6 ? fonts.bold : fonts.reg)
          .fontSize(8)
          .fillColor("#1e293b")
          .text(vals[ci], rx + 4, y + 6, { width: c.w - 8, align: c.align, lineBreak: false, ellipsis: true });
        rx += c.w;
      });
      doc.moveTo(36, y + 20).lineTo(36 + pageW, y + 20).strokeColor("#e2e8f0").lineWidth(0.5).stroke();
      y += 20;
    });

    y += 12;
    doc.roundedRect(36, y, pageW, 26, 4).fill("#f1f5f9");
    doc
      .font(fonts.bold)
      .fontSize(9.5)
      .fillColor("#0f172a")
      .text(`VALOARE TOTALĂ TRANSFER: ${fmtNumRo(Number(transfer.totalValue) || 0)} RON`, 46, y + 8, {
        width: pageW - 20,
        align: "right",
      });

    if (transfer.notes) {
      y += 36;
      doc.font(fonts.reg).fontSize(8.5).fillColor("#475569").text(`Mențiuni: ${transfer.notes}`, 36, y);
    }

    y += 44;
    doc.font(fonts.bold).fontSize(8.5).fillColor("#334155");
    doc.text(" Semnătură Gestionar Predător,", 46, y);
    doc.text("Semnătură Gestionar Primitor,", 340, y);
  });
}

export async function generateInventorySessionPdfBuffer(
  db: any,
  tenantId: number,
  sessionId: number
): Promise<Buffer> {
  await ensureFiscalAndTransportTables(db);
  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const [sessRows]: any = await db.execute(
    sql`SELECT * FROM inventorySessions WHERE id = ${sessionId} AND tenantId = ${tenantId} LIMIT 1`
  );
  const session = Array.isArray(sessRows) ? sessRows[0] : null;
  if (!session) {
    throw new Error("Sesiunea de inventariere nu a fost găsită.");
  }

  const [lineRows]: any = await db.execute(
    sql`SELECT * FROM inventorySessionLines WHERE sessionId = ${sessionId} AND tenantId = ${tenantId} ORDER BY id ASC`
  );
  const rawLines: any[] = Array.isArray(lineRows) ? lineRows : [];
  const summary = computeInventoryDifferences(
    rawLines.map((l) => ({
      ...l,
      scripticQty: Number(l.scripticQty) || 0,
      fapticQty: Number(l.fapticQty) || 0,
      unitPrice: Number(l.unitPrice) || 0,
    }))
  );

  return collectPdfBuffer((doc, fonts) => {
    const pageW = doc.page.width - 72;
    doc
      .font(fonts.bold)
      .fontSize(15)
      .fillColor("#0f172a")
      .text("PROCES-VERBAL DE INVENTARIERE ȘI DIFERENȚE", 36, 36);
    doc
      .font(fonts.reg)
      .fontSize(9)
      .fillColor("#475569")
      .text(
        `Societatea: ${tenant?.name || "—"}  ·  CUI: ${tenant?.cui || "—"}  ·  Nr. PV: ${session.sessionNumber}  ·  Data: ${formatDateSagaRo(session.sessionDate)}`,
        36,
        55
      );
    doc
      .font(fonts.reg)
      .fontSize(8.5)
      .fillColor("#475569")
      .text(
        `Gestiune: ${session.warehouseName || "Principală"}  ·  Status: ${session.status === "finalized" ? "FINALIZAT" : "ÎN LUCRU"}  ·  Comisie: ${session.commissionMembers || "—"}`,
        36,
        69
      );

    // KPI boxes
    const boxY = 88;
    const boxW = (pageW - 18) / 4;
    const boxes = [
      { label: "Valoare Scriptică", value: `${fmtNumRo(summary.totalScripticValue)} RON` },
      { label: "Valoare Faptică", value: `${fmtNumRo(summary.totalFapticValue)} RON` },
      { label: "Plusuri / Minusuri", value: `+${fmtNumRo(summary.totalPlusValue)} / -${fmtNumRo(summary.totalMinusValue)}` },
      { label: "Diferență Netă", value: `${summary.netDiffValue >= 0 ? "+" : ""}${fmtNumRo(summary.netDiffValue)} RON` },
    ];
    boxes.forEach((b, idx) => {
      const x = 36 + idx * (boxW + 6);
      doc.roundedRect(x, boxY, boxW, 40, 5).fillAndStroke("#f8fafc", "#cbd5e1");
      doc.font(fonts.reg).fontSize(7.5).fillColor("#64748b").text(b.label, x + 8, boxY + 7, { width: boxW - 16 });
      doc.font(fonts.bold).fontSize(9.5).fillColor("#0f172a").text(b.value, x + 8, boxY + 21, { width: boxW - 16 });
    });

    let y = 142;
    const cols = [
      { label: "Nr.", w: 26, align: "left" as const },
      { label: "Denumire produs / articol", w: 185, align: "left" as const },
      { label: "U.M.", w: 36, align: "center" as const },
      { label: "Preț unit.", w: 54, align: "right" as const },
      { label: "Scriptic", w: 52, align: "right" as const },
      { label: "Faptic", w: 52, align: "right" as const },
      { label: "Dif. Cant.", w: 54, align: "right" as const },
      { label: "Dif. Valoare", w: 64, align: "right" as const },
    ];

    doc.rect(36, y, pageW, 20).fill("#0f172a");
    let cx = 36;
    cols.forEach((c) => {
      doc.font(fonts.bold).fontSize(7.5).fillColor("#ffffff").text(c.label, cx + 3, y + 6, { width: c.w - 6, align: c.align });
      cx += c.w;
    });
    y += 20;

    summary.enrichedLines.forEach((ln, idx) => {
      if (y > doc.page.height - 90) {
        doc.addPage();
        y = 40;
      }
      if (idx % 2 === 1) doc.rect(36, y, pageW, 20).fill("#f8fafc");
      const vals = [
        String(idx + 1),
        String(ln.productName || "—"),
        String(ln.unit || "buc"),
        fmtNumRo(ln.unitPrice),
        fmtNumRo(ln.scripticQty),
        fmtNumRo(ln.fapticQty),
        `${ln.diffQty > 0 ? "+" : ""}${fmtNumRo(ln.diffQty)}`,
        `${ln.diffValue > 0 ? "+" : ""}${fmtNumRo(ln.diffValue)}`,
      ];
      let rx = 36;
      cols.forEach((c, ci) => {
        const color =
          ci >= 6
            ? ln.diffQty > 0
              ? "#047857"
              : ln.diffQty < 0
                ? "#b91c1c"
                : "#1e293b"
            : "#1e293b";
        doc
          .font(ci >= 6 ? fonts.bold : fonts.reg)
          .fontSize(7.5)
          .fillColor(color)
          .text(vals[ci], rx + 3, y + 6, { width: c.w - 6, align: c.align, lineBreak: false, ellipsis: true });
        rx += c.w;
      });
      doc.moveTo(36, y + 20).lineTo(36 + pageW, y + 20).strokeColor("#e2e8f0").lineWidth(0.5).stroke();
      y += 20;
    });

    y += 38;
    if (y > doc.page.height - 80) {
      doc.addPage();
      y = 48;
    }
    doc.font(fonts.bold).fontSize(8.5).fillColor("#334155");
    doc.text("Comisia de inventariere,", 46, y);
    doc.text("Gestionar,", 260, y);
    doc.text("Aprobat Administrator,", 420, y);
  });
}

export async function generateInventorySessionXlsxBuffer(
  db: any,
  tenantId: number,
  sessionId: number
): Promise<Buffer> {
  await ensureFiscalAndTransportTables(db);
  const [sessRows]: any = await db.execute(
    sql`SELECT * FROM inventorySessions WHERE id = ${sessionId} AND tenantId = ${tenantId} LIMIT 1`
  );
  const session = Array.isArray(sessRows) ? sessRows[0] : null;
  if (!session) {
    throw new Error("Sesiunea de inventariere nu a fost găsită.");
  }

  const [lineRows]: any = await db.execute(
    sql`SELECT * FROM inventorySessionLines WHERE sessionId = ${sessionId} AND tenantId = ${tenantId} ORDER BY id ASC`
  );
  const rawLines: any[] = Array.isArray(lineRows) ? lineRows : [];
  const summary = computeInventoryDifferences(
    rawLines.map((l) => ({
      ...l,
      scripticQty: Number(l.scripticQty) || 0,
      fapticQty: Number(l.fapticQty) || 0,
      unitPrice: Number(l.unitPrice) || 0,
    }))
  );

  const header = [
    "Nr. Crt.",
    "Denumire Produs",
    "U.M.",
    "Preț Unitar (RON)",
    "Stoc Scriptic",
    "Stoc Faptic",
    "Diferență Cantitate",
    "Valoare Scriptică (RON)",
    "Valoare Faptică (RON)",
    "Valoare Diferență (RON)",
  ];

  const aoa: any[][] = [header];
  summary.enrichedLines.forEach((ln, idx) => {
    aoa.push([
      idx + 1,
      String(ln.productName || ""),
      String(ln.unit || "buc"),
      ln.unitPrice,
      ln.scripticQty,
      ln.fapticQty,
      ln.diffQty,
      ln.scripticValue,
      ln.fapticValue,
      ln.diffValue,
    ]);
  });

  const ws = XLSX.utils.aoa_to_sheet(aoa);

  summary.enrichedLines.forEach((ln, idx) => {
    const r = idx + 2;
    ws[`G${r}`] = { t: "n", f: `F${r}-E${r}`, v: ln.diffQty, z: "#,##0.00" };
    ws[`H${r}`] = { t: "n", f: `E${r}*D${r}`, v: ln.scripticValue, z: "#,##0.00" };
    ws[`I${r}`] = { t: "n", f: `F${r}*D${r}`, v: ln.fapticValue, z: "#,##0.00" };
    ws[`J${r}`] = { t: "n", f: `G${r}*D${r}`, v: ln.diffValue, z: "#,##0.00" };
  });

  const lastRow = summary.enrichedLines.length + 1;
  const totalRow = lastRow + 1;
  XLSX.utils.sheet_add_aoa(
    ws,
    [
      [
        "",
        `TOTAL INVENTAR (${session.sessionNumber})`,
        "",
        "",
        "",
        "",
        "",
        summary.totalScripticValue,
        summary.totalFapticValue,
        summary.netDiffValue,
      ],
    ],
    { origin: `A${totalRow}` }
  );

  if (summary.enrichedLines.length > 0) {
    ws[`H${totalRow}`] = {
      t: "n",
      f: `SUM(H2:H${lastRow})`,
      v: summary.totalScripticValue,
      z: "#,##0.00",
    };
    ws[`I${totalRow}`] = {
      t: "n",
      f: `SUM(I2:I${lastRow})`,
      v: summary.totalFapticValue,
      z: "#,##0.00",
    };
    ws[`J${totalRow}`] = {
      t: "n",
      f: `SUM(J2:J${lastRow})`,
      v: summary.netDiffValue,
      z: "#,##0.00",
    };
  }

  ws["!cols"] = [
    { wch: 9 },
    { wch: 34 },
    { wch: 9 },
    { wch: 18 },
    { wch: 15 },
    { wch: 15 },
    { wch: 18 },
    { wch: 22 },
    { wch: 22 },
    { wch: 22 },
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Inventar Diferente");
  return Buffer.from(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
}

// ============================================================================
// 6. REAL ANAF SPV RO E-TRANSPORT INTEGRATION (ZERO FAKE UIT CODES)
// ============================================================================

function parseAnafETransportResponse(rawText: string): {
  uitCode: string | null;
  uploadIndex: string | null;
  errors: string[];
} {
  const errors: string[] = [];
  let uitCode: string | null = null;
  let uploadIndex: string | null = null;

  const trimmed = String(rawText || "").trim();
  if (!trimmed) {
    return { uitCode: null, uploadIndex: null, errors: ["Răspuns gol de la serverul ANAF e-Transport."] };
  }

  // JSON format (ANAF REST v2 can return JSON or XML)
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed.UIT || parsed.uit) {
        uitCode = String(parsed.UIT || parsed.uit).trim();
      }
      if (parsed.index_incarcare || parsed.indexIncarcare) {
        uploadIndex = String(parsed.index_incarcare || parsed.indexIncarcare).trim();
      }
      if (Array.isArray(parsed.Errors)) {
        for (const e of parsed.Errors) {
          if (e?.errorMessage) errors.push(String(e.errorMessage));
          else if (typeof e === "string") errors.push(e);
        }
      }
      if (parsed.error || parsed.message) {
        const msg = String(parsed.error || parsed.message).trim();
        if (msg && !uitCode && !uploadIndex) errors.push(msg);
      }
      return { uitCode, uploadIndex, errors };
    } catch {}
  }

  // XML format (<header index_incarcare="..." UIT="..."><Errors errorMessage="..."/></header>)
  const uitAttr = trimmed.match(/\bUIT\s*=\s*"([^"]+)"/i);
  if (uitAttr?.[1]) uitCode = uitAttr[1].trim();

  const idxAttr = trimmed.match(/\bindex_incarcare\s*=\s*"([^"]+)"/i);
  if (idxAttr?.[1]) uploadIndex = idxAttr[1].trim();

  const errMatches = trimmed.matchAll(/\berrorMessage\s*=\s*"([^"]+)"/gi);
  for (const m of errMatches) {
    if (m[1]) errors.push(m[1].trim());
  }
  const titleErr = trimmed.match(/<title>([^<]+)<\/title>/i);
  if (titleErr?.[1] && !uitCode && !uploadIndex && errors.length === 0) {
    errors.push(titleErr[1].trim());
  }

  return { uitCode, uploadIndex, errors };
}

export async function submitETransportToAnaf(
  db: any,
  tenantId: number,
  declarationId: number
): Promise<{
  success: boolean;
  uitCode?: string | null;
  anafUploadIndex?: string | null;
  status: string;
  error?: string;
}> {
  await ensureFiscalAndTransportTables(db);

  const [declRows]: any = await db.execute(
    sql`SELECT * FROM eTransportDeclarations WHERE id = ${declarationId} AND tenantId = ${tenantId} LIMIT 1`
  );
  const decl = Array.isArray(declRows) ? declRows[0] : null;
  if (!decl) {
    throw new Error("Notificarea RO e-Transport nu a fost găsită.");
  }

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);

  const cleanCif = cleanCifDigits(tenant?.cui);
  if (!cleanCif) {
    const errMsg = "CUI-ul firmei nu este configurat în Setări Companie. Completează CUI-ul pentru generarea și transmiterea în SPV.";
    await db.execute(
      sql`UPDATE eTransportDeclarations SET anafError = ${errMsg} WHERE id = ${declarationId} AND tenantId = ${tenantId}`
    );
    return { success: false, status: decl.status || "draft", error: errMsg };
  }

  const xmlContent = generateRoETransportXml(decl, cleanCif);

  // Check active SPV OAuth integration strictly for tenant
  const [spvIntg] = await db
    .select()
    .from(integrations)
    .where(and(eq(integrations.tenantId, tenantId), eq(integrations.provider, "spv")))
    .limit(1);

  const spvAuth = await getValidSpvToken(tenantId);
  if (!spvAuth?.token) {
    const noTokenMsg =
      "Nu există un token OAuth SPV ANAF activ pentru această firmă. Conectează certificatul digital în Integrări SPV sau descarcă fișierul XML v2 generat pentru încărcare directă în portalul ANAF.";
    await db.execute(
      sql`UPDATE eTransportDeclarations
          SET rawXml = ${xmlContent}, anafError = ${noTokenMsg}
          WHERE id = ${declarationId} AND tenantId = ${tenantId}`
    );
    return {
      success: false,
      status: decl.status || "draft",
      error: noTokenMsg,
    };
  }

  let isSandbox = false;
  try {
    const cfg = spvIntg?.config ? JSON.parse(spvIntg.config) : {};
    if (cfg?.environment === "test" || cfg?.sandbox === true || process.env.ANAF_ETRANSPORT_ENV === "test") {
      isSandbox = true;
    }
  } catch {}

  const envSegment = isSandbox ? "test" : "prod";
  const uploadUrl = `https://api.anaf.ro/${envSegment}/ETRANSPORT/upload/v2/ETRANSPORT/${cleanCif}`;

  try {
    const response = await fetch(uploadUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${spvAuth.token}`,
        "Content-Type": "application/xml; charset=utf-8",
        Accept: "application/json, application/xml, text/plain",
      },
      body: xmlContent,
    });

    const rawText = await response.text();
    const parsed = parseAnafETransportResponse(rawText);

    if (!response.ok || (parsed.errors.length > 0 && !parsed.uitCode && !parsed.uploadIndex)) {
      const errDetail =
        parsed.errors.length > 0
          ? parsed.errors.join("; ")
          : `ANAF HTTP ${response.status}: ${rawText.slice(0, 320)}`;
      await db.execute(
        sql`UPDATE eTransportDeclarations
            SET rawXml = ${xmlContent}, status = 'eroare', anafError = ${errDetail}
            WHERE id = ${declarationId} AND tenantId = ${tenantId}`
      );
      return {
        success: false,
        status: "eroare",
        error: errDetail,
      };
    }

    const nextStatus = parsed.uitCode ? "validat" : "in_procesare";
    await db.execute(
      sql`UPDATE eTransportDeclarations
          SET rawXml = ${xmlContent},
              uitCode = COALESCE(${parsed.uitCode}, uitCode),
              anafUploadIndex = COALESCE(${parsed.uploadIndex}, anafUploadIndex),
              status = ${nextStatus},
              anafError = NULL
          WHERE id = ${declarationId} AND tenantId = ${tenantId}`
    );

    return {
      success: true,
      uitCode: parsed.uitCode,
      anafUploadIndex: parsed.uploadIndex,
      status: nextStatus,
    };
  } catch (err: any) {
    const netErr = `Eroare comunicare ANAF RO e-Transport: ${err?.message || "Conexiune eșuată"}`;
    await db.execute(
      sql`UPDATE eTransportDeclarations
          SET rawXml = ${xmlContent}, status = 'eroare', anafError = ${netErr}
          WHERE id = ${declarationId} AND tenantId = ${tenantId}`
    );
    return {
      success: false,
      status: "eroare",
      error: netErr,
    };
  }
}

export async function confirmETransportInAnaf(
  db: any,
  tenantId: number,
  declarationId: number,
  confirmationState: "confirmat" | "confirmat_partial" | "infirmat"
): Promise<{
  success: boolean;
  status: string;
  confirmationState: string;
  error?: string;
}> {
  await ensureFiscalAndTransportTables(db);

  const [declRows]: any = await db.execute(
    sql`SELECT * FROM eTransportDeclarations WHERE id = ${declarationId} AND tenantId = ${tenantId} LIMIT 1`
  );
  const decl = Array.isArray(declRows) ? declRows[0] : null;
  if (!decl) {
    throw new Error("Notificarea RO e-Transport nu a fost găsită.");
  }

  if (!decl.uitCode) {
    return {
      success: false,
      status: decl.status || "draft",
      confirmationState,
      error: "Confirmarea în ANAF necesită un cod UIT real deja emis de ANAF SPV.",
    };
  }

  const [tenant] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const cleanCif = cleanCifDigits(tenant?.cui);

  const spvAuth = await getValidSpvToken(tenantId);
  if (!spvAuth?.token || !cleanCif) {
    const msg =
      "Nu există un token OAuth SPV ANAF activ pentru transmiterea confirmării UIT în ANAF.";
    await db.execute(
      sql`UPDATE eTransportDeclarations
          SET anafError = ${msg}
          WHERE id = ${declarationId} AND tenantId = ${tenantId}`
    );
    return {
      success: false,
      status: decl.status,
      confirmationState,
      error: msg,
    };
  }

  const tipConfirmareMap: Record<string, string> = {
    confirmat: "10",
    confirmat_partial: "20",
    infirmat: "30",
  };
  const tipConfirmare = tipConfirmareMap[confirmationState] || "10";
  const confirmXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<eTransport xmlns="mfp:anaf:dgti:eTransport:declaratie:v2" codDeclarant="${escapeXml(cleanCif)}">\n` +
    `  <confirmare uit="${escapeXml(decl.uitCode)}" tipConfirmare="${tipConfirmare}"/>\n` +
    `</eTransport>`;

  const envSegment = process.env.ANAF_ETRANSPORT_ENV === "test" ? "test" : "prod";
  const confirmUrl = `https://api.anaf.ro/${envSegment}/ETRANSPORT/upload/v2/CONF/${cleanCif}`;

  try {
    const response = await fetch(confirmUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${spvAuth.token}`,
        "Content-Type": "application/xml; charset=utf-8",
      },
      body: confirmXml,
    });
    const rawText = await response.text();
    const parsed = parseAnafETransportResponse(rawText);

    if (!response.ok || (parsed.errors.length > 0 && !parsed.uploadIndex)) {
      const errMsg =
        parsed.errors.length > 0
          ? parsed.errors.join("; ")
          : `ANAF HTTP ${response.status}: ${rawText.slice(0, 300)}`;
      await db.execute(
        sql`UPDATE eTransportDeclarations
            SET anafError = ${errMsg}
            WHERE id = ${declarationId} AND tenantId = ${tenantId}`
      );
      return {
        success: false,
        status: decl.status,
        confirmationState,
        error: errMsg,
      };
    }

    await db.execute(
      sql`UPDATE eTransportDeclarations
          SET status = 'confirmat',
              confirmationState = ${confirmationState},
              anafError = NULL
          WHERE id = ${declarationId} AND tenantId = ${tenantId}`
    );

    return {
      success: true,
      status: "confirmat",
      confirmationState,
    };
  } catch (err: any) {
    const netErr = `Eroare confirmare ANAF e-Transport: ${err?.message || "Conexiune eșuată"}`;
    await db.execute(
      sql`UPDATE eTransportDeclarations
          SET anafError = ${netErr}
          WHERE id = ${declarationId} AND tenantId = ${tenantId}`
    );
    return {
      success: false,
      status: decl.status,
      confirmationState,
      error: netErr,
    };
  }
}

// ============================================================================
// 7. E-COMMERCE ORDER PROCESSOR (WOOCOMMERCE & SHOPIFY PER TENANT)
// ============================================================================

interface NormalizedOrderLine {
  name: string;
  sku: string;
  quantity: number;
  unitPriceNet: number;
  vatRate: number;
  lineTotalGross: number;
}

function normalizeEcommercePayload(
  platform: "woocommerce" | "shopify",
  payload: any,
  defaultVatRate: number
): {
  externalOrderId: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  customerCui: string;
  customerAddress: string;
  customerCity: string;
  customerCountry: string;
  currency: string;
  isPaid: boolean;
  lines: NormalizedOrderLine[];
} {
  if (platform === "woocommerce") {
    const billing = payload?.billing || {};
    const externalOrderId = String(payload?.id || payload?.number || "").trim();
    const fullName =
      String(billing.company || "").trim() ||
      `${billing.first_name || ""} ${billing.last_name || ""}`.trim() ||
      "Client Magazin Online";
    const metaData: any[] = Array.isArray(payload?.meta_data) ? payload.meta_data : [];
    const cuiMeta = metaData.find((m) =>
      /cui|cif|vat|fiscal/i.test(String(m?.key || ""))
    );
    const currency = String(payload?.currency || "RON").trim().toUpperCase();
    const rawItems: any[] = Array.isArray(payload?.line_items) ? payload.line_items : [];

    const lines: NormalizedOrderLine[] = rawItems.map((it) => {
      const qty = Math.max(0.01, Number(it?.quantity) || 1);
      const netTotal = Number(it?.total) || 0;
      const taxTotal = Number(it?.total_tax) || 0;
      const inferredRate =
        netTotal > 0 && taxTotal > 0
          ? Math.round((taxTotal / netTotal) * 100)
          : defaultVatRate;
      const unitNet = round2(netTotal / qty);
      return {
        name: String(it?.name || "Produs comandă").slice(0, 480),
        sku: String(it?.sku || "").trim(),
        quantity: round2(qty),
        unitPriceNet: unitNet,
        vatRate: inferredRate,
        lineTotalGross: round2(netTotal + taxTotal),
      };
    });

    const shippingTotal = Number(payload?.shipping_total) || 0;
    const shippingTax = Number(payload?.shipping_tax) || 0;
    if (shippingTotal > 0) {
      const shipRate =
        shippingTax > 0 ? Math.round((shippingTax / shippingTotal) * 100) : defaultVatRate;
      lines.push({
        name: "Transport / Livrare comandă",
        sku: "",
        quantity: 1,
        unitPriceNet: round2(shippingTotal),
        vatRate: shipRate,
        lineTotalGross: round2(shippingTotal + shippingTax),
      });
    }

    return {
      externalOrderId,
      customerName: fullName,
      customerEmail: String(billing.email || "").trim(),
      customerPhone: String(billing.phone || "").trim(),
      customerCui: cuiMeta?.value ? String(cuiMeta.value).trim() : "",
      customerAddress: `${billing.address_1 || ""} ${billing.address_2 || ""}`.trim(),
      customerCity: String(billing.city || "").trim(),
      customerCountry: String(billing.country || "RO").trim().toUpperCase().slice(0, 2) || "RO",
      currency,
      isPaid: Boolean(payload?.date_paid) || ["processing", "completed"].includes(String(payload?.status || "")),
      lines,
    };
  }

  // Shopify payload
  const billing = payload?.billing_address || payload?.shipping_address || {};
  const customer = payload?.customer || {};
  const externalOrderId = String(payload?.id || payload?.order_number || payload?.name || "").trim();
  const fullName =
    String(billing.company || "").trim() ||
    String(billing.name || "").trim() ||
    `${customer.first_name || ""} ${customer.last_name || ""}`.trim() ||
    "Client Shopify";
  const currency = String(payload?.currency || "RON").trim().toUpperCase();
  const taxesIncluded = Boolean(payload?.taxes_included);
  const rawItems: any[] = Array.isArray(payload?.line_items) ? payload.line_items : [];

  const lines: NormalizedOrderLine[] = rawItems.map((it) => {
    const qty = Math.max(0.01, Number(it?.quantity) || 1);
    const price = Number(it?.price) || 0;
    const taxLines: any[] = Array.isArray(it?.tax_lines) ? it.tax_lines : [];
    const rate =
      taxLines.length > 0 && Number(taxLines[0]?.rate) > 0
        ? round2(Number(taxLines[0].rate) * 100)
        : defaultVatRate;
    const unitNet = taxesIncluded && rate > 0 ? round2(price / (1 + rate / 100)) : round2(price);
    const netTotal = round2(unitNet * qty);
    const vatVal = round2(netTotal * (rate / 100));
    return {
      name: String(it?.title || it?.name || "Produs Shopify").slice(0, 480),
      sku: String(it?.sku || "").trim(),
      quantity: round2(qty),
      unitPriceNet: unitNet,
      vatRate: rate,
      lineTotalGross: round2(netTotal + vatVal),
    };
  });

  return {
    externalOrderId,
    customerName: fullName,
    customerEmail: String(payload?.email || customer.email || "").trim(),
    customerPhone: String(billing.phone || payload?.phone || "").trim(),
    customerCui: "",
    customerAddress: `${billing.address1 || ""} ${billing.address2 || ""}`.trim(),
    customerCity: String(billing.city || "").trim(),
    customerCountry: String(billing.country_code || "RO").trim().toUpperCase().slice(0, 2) || "RO",
    currency,
    isPaid: String(payload?.financial_status || "").toLowerCase() === "paid",
    lines,
  };
}

export async function processIncomingEcommerceOrder(
  db: any,
  connector: any,
  payload: any
): Promise<{
  success: boolean;
  duplicate?: boolean;
  emittedInvoiceId?: number;
  invoiceNumber?: string;
  error?: string;
}> {
  await ensureFiscalAndTransportTables(db);
  const tenantId = Number(connector.tenantId);
  const connectorId = Number(connector.id);
  const platform = String(connector.platform) === "shopify" ? "shopify" : "woocommerce";
  const defaultVatRate = Number(connector.defaultVatRate ?? 21);

  const normalized = normalizeEcommercePayload(platform, payload, defaultVatRate);
  if (!normalized.externalOrderId) {
    return { success: false, error: "ID comandă externă lipsă în payload." };
  }

  // Idempotency check on (connectorId, externalOrderId)
  const [existingRows]: any = await db.execute(
    sql`SELECT id, emittedInvoiceId, invoiceNumber, status
        FROM ecommerceWebhookLogs
        WHERE connectorId = ${connectorId}
          AND tenantId = ${tenantId}
          AND externalOrderId = ${normalized.externalOrderId}
        LIMIT 1`
  );
  const existing = Array.isArray(existingRows) ? existingRows[0] : null;
  if (existing && existing.emittedInvoiceId) {
    return {
      success: true,
      duplicate: true,
      emittedInvoiceId: Number(existing.emittedInvoiceId),
      invoiceNumber: existing.invoiceNumber,
    };
  }

  if (normalized.lines.length === 0) {
    return { success: false, error: "Comanda nu conține linii facturabile." };
  }

  const series = String(connector.invoiceSeries || "FACT").trim().toUpperCase() || "FACT";

  // Determine next sequential invoice number in tenant's series
  const prevInvs = await db
    .select({ number: emittedInvoices.number })
    .from(emittedInvoices)
    .where(and(eq(emittedInvoices.tenantId, tenantId), eq(emittedInvoices.series, series)))
    .orderBy(desc(emittedInvoices.id))
    .limit(50);

  let maxNum = 0;
  for (const row of prevInvs) {
    const digits = String(row.number || "").match(/(\d+)\s*$/)?.[1];
    if (digits) {
      const n = parseInt(digits, 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  const nextNumber = `${series}-${String(maxNum + 1).padStart(4, "0")}`;
  const todayIso = new Date().toISOString().slice(0, 10);

  let subtotal = 0;
  let totalVAT = 0;
  for (const ln of normalized.lines) {
    const net = round2(ln.unitPriceNet * ln.quantity);
    const vat = round2(net * (ln.vatRate / 100));
    subtotal = round2(subtotal + net);
    totalVAT = round2(totalVAT + vat);
  }
  const grandTotal = round2(subtotal + totalVAT);

  // Match or link existing client strictly within tenantId
  let clientId: number | null = null;
  if (normalized.customerEmail) {
    const [existingClient] = await db
      .select({ id: clients.id })
      .from(clients)
      .where(and(eq(clients.tenantId, tenantId), eq(clients.email, normalized.customerEmail)))
      .limit(1);
    if (existingClient) clientId = existingClient.id;
  }

  const [insertHeader]: any = await db.insert(emittedInvoices).values({
    tenantId,
    number: nextNumber,
    series,
    clientId,
    clientName: normalized.customerName.slice(0, 250),
    clientCUI: normalized.customerCui ? normalized.customerCui.slice(0, 20) : null,
    clientAddress: normalized.customerAddress || null,
    clientCity: normalized.customerCity ? normalized.customerCity.slice(0, 100) : null,
    clientCountry: normalized.customerCountry || "RO",
    clientEmail: normalized.customerEmail || null,
    clientPhone: normalized.customerPhone ? normalized.customerPhone.slice(0, 20) : null,
    issueDate: todayIso,
    dueDate: todayIso,
    subtotal: subtotal.toFixed(2),
    totalVAT: totalVAT.toFixed(2),
    total: grandTotal.toFixed(2),
    currency: normalized.currency.slice(0, 3),
    status: normalized.isPaid ? "paid" : "sent",
    notes: `Comandă ${platform === "shopify" ? "Shopify" : "WooCommerce"} #${normalized.externalOrderId} (${connector.storeName})`,
  });

  const emittedInvoiceId = Number(insertHeader?.insertId || 0);

  let hasInventorySkuColumn = false;
  if (Number(connector.deductStock) === 1) {
    try {
      const [colRows]: any = await db.execute(
        sql`SHOW COLUMNS FROM inventoryItems LIKE 'sku'`
      );
      hasInventorySkuColumn = Array.isArray(colRows) && colRows.length > 0;
    } catch {}
  }

  for (let i = 0; i < normalized.lines.length; i++) {
    const ln = normalized.lines[i];
    const lineNet = round2(ln.unitPriceNet * ln.quantity);
    await db.insert(emittedInvoiceLines).values({
      emittedInvoiceId,
      description: ln.name,
      quantity: ln.quantity.toFixed(2),
      unitPrice: ln.unitPriceNet.toFixed(2),
      unit: "buc",
      vatRate: ln.vatRate.toFixed(2),
      total: lineNet.toFixed(2),
      lineOrder: i,
    });

    // Deduct inventory stock by matching SKU/serialNumber strictly for tenantId
    if (Number(connector.deductStock) === 1 && ln.sku) {
      const deductInt = Math.max(1, Math.round(ln.quantity));
      if (hasInventorySkuColumn) {
        await db.execute(
          sql`UPDATE inventoryItems
              SET quantity = GREATEST(0, quantity - ${deductInt}),
                  totalPrice = GREATEST(0, quantity - ${deductInt}) * unitPrice
              WHERE tenantId = ${tenantId}
                AND (sku = ${ln.sku} OR serialNumber = ${ln.sku})`
        );
      } else {
        await db.execute(
          sql`UPDATE inventoryItems
              SET quantity = GREATEST(0, quantity - ${deductInt}),
                  totalPrice = GREATEST(0, quantity - ${deductInt}) * unitPrice
              WHERE tenantId = ${tenantId}
                AND serialNumber = ${ln.sku}`
        );
      }
    }
  }

  await db.execute(
    sql`INSERT INTO ecommerceWebhookLogs
        (tenantId, connectorId, platform, externalOrderId, customerName, total, currency, emittedInvoiceId, invoiceNumber, status)
        VALUES (${tenantId}, ${connectorId}, ${platform}, ${normalized.externalOrderId}, ${normalized.customerName.slice(0, 250)}, ${grandTotal.toFixed(2)}, ${normalized.currency.slice(0, 10)}, ${emittedInvoiceId}, ${nextNumber}, 'emitted')
        ON DUPLICATE KEY UPDATE
          emittedInvoiceId = VALUES(emittedInvoiceId),
          invoiceNumber = VALUES(invoiceNumber),
          status = 'emitted',
          errorMessage = NULL`
  );

  await db.execute(
    sql`UPDATE ecommerceConnectors
        SET ordersCount = ordersCount + 1,
            lastOrderAt = CURRENT_TIMESTAMP
        WHERE id = ${connectorId} AND tenantId = ${tenantId}`
  );

  // Optional auto-email PDF to customer
  if (
    Number(connector.autoSendEmail) === 1 &&
    normalized.customerEmail &&
    normalized.customerEmail.includes("@") &&
    emittedInvoiceId > 0
  ) {
    try {
      const pdfBundle = await generateEmittedInvoicePdfBuffer(emittedInvoiceId, tenantId);
      const settings = parseSettingsJson(pdfBundle.tenant?.settings);
      await sendInvoiceEmail({
        toEmail: normalized.customerEmail,
        toName: normalized.customerName,
        invoiceNumber: nextNumber,
        invoiceDate: todayIso,
        dueDate: todayIso,
        total: grandTotal.toFixed(2),
        currency: normalized.currency,
        companyName: pdfBundle.tenant?.name || connector.storeName,
        companyEmail: pdfBundle.tenant?.email || undefined,
        pdfBuffer: pdfBundle.buffer,
        filename: pdfBundle.filename,
        apiKey: pdfBundle.tenantBrevoApiKey,
        senderEmail: settings?.brevoSenderEmail,
        tenantLogoBase64: pdfBundle.tenantLogoBase64,
        representativeName:
          pdfBundle.representativeName ||
          extractRepresentativeName(String(pdfBundle.tenant?.settings || "")),
        isForeign: pdfBundle.isForeign,
        clientCountry: pdfBundle.clientCountry,
        invoiceStatus: normalized.isPaid ? "paid" : "sent",
      });
    } catch (emailErr: any) {
      console.warn(
        `[eCommerce AutoEmail] Could not email invoice ${nextNumber}:`,
        emailErr?.message || emailErr
      );
    }
  }

  return {
    success: true,
    emittedInvoiceId,
    invoiceNumber: nextNumber,
  };
}
