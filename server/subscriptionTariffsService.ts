import { TRPCError } from "@trpc/server";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  clients,
  emittedInvoiceLines,
  emittedInvoices,
} from "../drizzle/schema";
import {
  adaptRecurringDescriptionPeriod,
  extractHistoricalBnrRateFromNotes,
  inferCleanForeignBasePrice,
  type RecurringBillingFrequency,
} from "../shared/clientRecurringProducts";
import { unwrapSqlInsertId, unwrapSqlRows } from "./billingAutomationService";

export type TariffPeriodStyle = "dash_period" | "dash_abonament_period" | "none";

export interface ClientSubscriptionTariffRow {
  id: number;
  tenantId: number;
  clientId: number | null;
  clientName: string;
  clientCUI: string | null;
  serviceName: string;
  contractRef: string | null;
  quantity: number;
  unit: string;
  unitPrice: number;
  tariffCurrency: "EUR" | "RON" | "USD" | "GBP";
  billingCurrency: "RON" | "EUR" | "USD" | "GBP";
  vatRate: number;
  frequency: RecurringBillingFrequency;
  billingDay: number;
  autoAppendPeriod: boolean;
  periodStyle: TariffPeriodStyle;
  periodLanguage: "ro" | "en";
  isActive: boolean;
  sourceInvoiceNumber: string | null;
  notes: string | null;
  sortOrder: number;
}

const MONTH_WORDS_RO =
  "ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie";
const MONTH_WORDS_EN =
  "january|february|march|april|may|june|july|august|september|octom?ber|november|december";
const ALL_MONTH_WORDS = `${MONTH_WORDS_RO}|${MONTH_WORDS_EN}`;

let ensuredTablesPromise: Promise<void> | null = null;

export async function ensureSubscriptionTariffsTables(db: any): Promise<void> {
  if (!db) return;
  if (!ensuredTablesPromise) {
    ensuredTablesPromise = (async () => {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS clientSubscriptionTariffs (
          id INT AUTO_INCREMENT PRIMARY KEY,
          tenantId INT NOT NULL,
          clientId INT NULL,
          clientName VARCHAR(255) NOT NULL,
          clientCUI VARCHAR(64) NULL,
          serviceName VARCHAR(500) NOT NULL,
          contractRef VARCHAR(255) NULL,
          quantity DECIMAL(12,2) NOT NULL DEFAULT 1.00,
          unit VARCHAR(32) NOT NULL DEFAULT 'buc',
          unitPrice DECIMAL(14,4) NOT NULL DEFAULT 0.0000,
          tariffCurrency VARCHAR(10) NOT NULL DEFAULT 'EUR',
          billingCurrency VARCHAR(10) NOT NULL DEFAULT 'RON',
          vatRate DECIMAL(5,2) NOT NULL DEFAULT 21.00,
          frequency VARCHAR(20) NOT NULL DEFAULT 'monthly',
          billingDay INT NOT NULL DEFAULT 1,
          autoAppendPeriod TINYINT(1) NOT NULL DEFAULT 1,
          periodStyle VARCHAR(32) NOT NULL DEFAULT 'dash_period',
          periodLanguage VARCHAR(5) NOT NULL DEFAULT 'ro',
          isActive TINYINT(1) NOT NULL DEFAULT 1,
          sourceInvoiceNumber VARCHAR(100) NULL,
          notes VARCHAR(500) NULL,
          sortOrder INT NOT NULL DEFAULT 0,
          createdAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_sub_tariffs_tenant_client (tenantId, isActive, clientId)
        )
      `);

      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS tenantSubscriptionTariffMeta (
          tenantId INT PRIMARY KEY,
          initialSeedDone TINYINT(1) NOT NULL DEFAULT 0,
          seededAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
      `);
    })().catch((err) => {
      ensuredTablesPromise = null;
      throw err;
    });
  }
  await ensuredTablesPromise;
}

export function normalizeClientMatchKey(params: {
  clientId?: number | null;
  clientCUI?: string | null;
  clientName?: string | null;
}): { cuiKey: string; nameKey: string } {
  const cuiKey = String(params.clientCUI || "")
    .trim()
    .toUpperCase()
    .replace(/^RO/i, "")
    .replace(/[^A-Z0-9]/g, "");
  const nameKey = String(params.clientName || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/^s\.?c\.?\s+/i, "")
    .replace(/\s+s\.?(?:r\.?l\.?|a\.?)$/i, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return { cuiKey, nameKey };
}

export function doesTariffMatchClient(
  tariff: Pick<ClientSubscriptionTariffRow, "clientId" | "clientCUI" | "clientName">,
  filter: {
    clientId?: number | null;
    clientCUI?: string | null;
    clientName?: string | null;
  }
): boolean {
  if (
    filter.clientId &&
    tariff.clientId &&
    Number(filter.clientId) === Number(tariff.clientId)
  ) {
    return true;
  }
  const tKeys = normalizeClientMatchKey(tariff);
  const fKeys = normalizeClientMatchKey(filter);
  if (fKeys.cuiKey && tKeys.cuiKey && fKeys.cuiKey === tKeys.cuiKey) {
    return true;
  }
  if (fKeys.nameKey && tKeys.nameKey && fKeys.nameKey === tKeys.nameKey) {
    return true;
  }
  return false;
}

/**
 * Extracts clean base `serviceName`, optional `contractRef`, `periodStyle`, and `periodLanguage`
 * from a historical emitted invoice line description.
 */
export function decomposeInvoiceDescriptionToTariff(rawDescription: string): {
  serviceName: string;
  contractRef: string | null;
  autoAppendPeriod: boolean;
  periodStyle: TariffPeriodStyle;
  periodLanguage: "ro" | "en";
  normalizedServiceKey: string;
} {
  let working = String(rawDescription || "").trim();

  // Extract trailing "- Contract Nr. ..."
  let contractRef: string | null = null;
  const contractRe = /\s*[-–—]\s*(Contract\b.+)$/i;
  const cMatch = working.match(contractRe);
  if (cMatch) {
    contractRef = cMatch[1].trim();
    working = working.slice(0, cMatch.index).trim();
  }

  const hasEnMonth = new RegExp(`\\b(${MONTH_WORDS_EN})\\b`, "i").test(working);
  const hasRoMonth = new RegExp(`\\b(${MONTH_WORDS_RO})\\b`, "i").test(working);
  const hasEnSubWord = /\bsubscription\b/i.test(working);
  const periodLanguage: "ro" | "en" =
    (hasEnMonth || hasEnSubWord) && !hasRoMonth ? "en" : "ro";

  let autoAppendPeriod = false;
  let periodStyle: TariffPeriodStyle = "dash_period";

  // Check "- abonament <Month> [YYYY]" at the end
  const dashAbonamentRe = new RegExp(
    `\\s*[-–—]\\s*(abonament\\s+)(?:${ALL_MONTH_WORDS})(?:\\s+20\\d{2})?\\s*$`,
    "i"
  );
  // Check "- <Month> [YYYY]" or "- DD.MM.YYYY – DD.MM.YYYY" at the end
  const dashMonthRe = new RegExp(
    `\\s*[-–—]\\s*(?:(?:luna\\s+)?(?:${ALL_MONTH_WORDS})(?:\\s+20\\d{2})?(?:\\s*[–—-]\\s*(?:${ALL_MONTH_WORDS})\\s+20\\d{2})?|\\d{2}\\.\\d{2}\\.20\\d{2}(?:\\s*[–—-]\\s*\\d{2}\\.\\d{2}\\.20\\d{2})?)\\s*$`,
    "i"
  );

  if (dashAbonamentRe.test(working)) {
    autoAppendPeriod = true;
    periodStyle = "dash_abonament_period";
    working = working.replace(dashAbonamentRe, "").trim();
  } else if (dashMonthRe.test(working)) {
    autoAppendPeriod = true;
    periodStyle = "dash_period";
    working = working.replace(dashMonthRe, "").trim();
  } else if (
    new RegExp(`\\b(${ALL_MONTH_WORDS})\\s+20\\d{2}\\b`, "i").test(working)
  ) {
    autoAppendPeriod = true;
    periodStyle = "dash_period";
  }

  // Strip accidental leading digit before English/Romanian subscription title (e.g. "2 Whatsapp module subscription")
  working = working.replace(/^\d+\s+(?=[A-Za-z].*\b(?:subscription|abonament|servicii)\b)/i, "").trim();

  const serviceName = working || String(rawDescription || "").trim();

  const normalizedServiceKey = serviceName
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

  return {
    serviceName,
    contractRef,
    autoAppendPeriod,
    periodStyle: autoAppendPeriod ? periodStyle : "none",
    periodLanguage,
    normalizedServiceKey,
  };
}

/**
 * Formats a `ClientSubscriptionTariffRow` into the exact invoice line description
 * for a given `issueDateIso` and optional `overrideFrequency`.
 */
export function formatTariffInvoiceDescription(
  tariff: Pick<
    ClientSubscriptionTariffRow,
    | "serviceName"
    | "contractRef"
    | "frequency"
    | "autoAppendPeriod"
    | "periodStyle"
    | "periodLanguage"
  >,
  issueDateIso?: string | null,
  overrideFrequency?: RecurringBillingFrequency | null
): string {
  const freq = (overrideFrequency || tariff.frequency || "monthly") as RecurringBillingFrequency;
  let base = String(tariff.serviceName || "").trim();
  if (!base) return "";

  const seedMonth = tariff.periodLanguage === "en" ? "December 2026" : "Decembrie 2026";

  // 1. Explicit {PERIOADA} or {LUNA} placeholder inside serviceName
  if (/\{(?:PERIOAD[AĂ]|LUN[AĂ]|MONTH|PERIOD)\}/i.test(base)) {
    const sample = adaptRecurringDescriptionPeriod(
      `__TOKEN__ - ${seedMonth}`,
      issueDateIso,
      freq
    ).updatedDescription.replace(/^__TOKEN__\s*-\s*/, "");
    base = adaptRecurringDescriptionPeriod(base, issueDateIso, freq).updatedDescription;
    base = base.replace(/\{(?:PERIOAD[AĂ]|LUN[AĂ]|MONTH|PERIOD)\}/gi, sample);
  } else if (tariff.autoAppendPeriod && tariff.periodStyle !== "none") {
    // Check if base itself already contains a month or date-range token
    const probe = adaptRecurringDescriptionPeriod(base, issueDateIso, freq);
    const hasEmbeddedMonthOrRange =
      new RegExp(`\\b(${ALL_MONTH_WORDS})\\b`, "i").test(base) ||
      /\b\d{2}\.\d{2}\.20\d{2}\s*[–—-]\s*\d{2}\.\d{2}\.20\d{2}\b/.test(base);

    if (hasEmbeddedMonthOrRange) {
      base = probe.updatedDescription;
    } else {
      const connector =
        tariff.periodStyle === "dash_abonament_period" &&
        !/\babonament\b/i.test(base)
          ? " - abonament "
          : " - ";
      const combined = `${base}${connector}${seedMonth}`;
      base = adaptRecurringDescriptionPeriod(combined, issueDateIso, freq)
        .updatedDescription;
    }
  } else {
    // Even if autoAppendPeriod is off, still adapt any explicit "Abonament lunar" qualifier if frequency changed
    base = adaptRecurringDescriptionPeriod(base, issueDateIso, freq).updatedDescription;
  }

  const cleanContract = String(tariff.contractRef || "").trim();
  if (
    cleanContract &&
    !base.toLowerCase().includes(cleanContract.toLowerCase())
  ) {
    base = `${base} - ${cleanContract}`;
  }

  return base;
}

export function mapRawTariffRow(row: any): ClientSubscriptionTariffRow {
  const rawTariffCur = String(row.tariffCurrency || "EUR")
    .trim()
    .toUpperCase();
  const tariffCurrency: "EUR" | "RON" | "USD" | "GBP" =
    rawTariffCur === "RON" ||
    rawTariffCur === "EUR" ||
    rawTariffCur === "USD" ||
    rawTariffCur === "GBP"
      ? rawTariffCur
      : "EUR";

  const rawBillCur = String(row.billingCurrency || "RON")
    .trim()
    .toUpperCase();
  const billingCurrency: "RON" | "EUR" | "USD" | "GBP" =
    rawBillCur === "RON" ||
    rawBillCur === "EUR" ||
    rawBillCur === "USD" ||
    rawBillCur === "GBP"
      ? rawBillCur
      : "RON";

  const rawStyle = String(row.periodStyle || "dash_period").trim();
  const periodStyle: TariffPeriodStyle =
    rawStyle === "dash_abonament_period" || rawStyle === "none"
      ? rawStyle
      : "dash_period";

  return {
    id: Number(row.id),
    tenantId: Number(row.tenantId),
    clientId: row.clientId ? Number(row.clientId) : null,
    clientName: String(row.clientName || ""),
    clientCUI: row.clientCUI ? String(row.clientCUI) : null,
    serviceName: String(row.serviceName || ""),
    contractRef: row.contractRef ? String(row.contractRef) : null,
    quantity: Number(row.quantity ?? 1) || 1,
    unit: String(row.unit || "buc").trim() || "buc",
    unitPrice: Number(row.unitPrice ?? 0) || 0,
    tariffCurrency,
    billingCurrency,
    vatRate:
      row.vatRate !== undefined && row.vatRate !== null
        ? Number(row.vatRate)
        : 21,
    frequency: (String(row.frequency || "monthly")
      .trim()
      .toLowerCase() || "monthly") as RecurringBillingFrequency,
    billingDay: Math.min(31, Math.max(1, Number(row.billingDay || 1))),
    autoAppendPeriod: Number(row.autoAppendPeriod ?? 1) === 1,
    periodStyle,
    periodLanguage: String(row.periodLanguage || "ro") === "en" ? "en" : "ro",
    isActive: Number(row.isActive ?? 1) === 1,
    sourceInvoiceNumber: row.sourceInvoiceNumber
      ? String(row.sourceInvoiceNumber)
      : null,
    notes: row.notes ? String(row.notes) : null,
    sortOrder: Number(row.sortOrder || 0),
  };
}

function diffDaysSimple(dateA: string, dateB: string): number {
  const a = new Date(`${String(dateA).slice(0, 10)}T00:00:00Z`).getTime();
  const b = new Date(`${String(dateB).slice(0, 10)}T00:00:00Z`).getTime();
  if (isNaN(a) || isNaN(b)) return 0;
  return Math.round(Math.abs(a - b) / 86_400_000);
}

/**
 * Imports real active client subscription tariffs from `emittedInvoices` + `emittedInvoiceLines`
 * for `tenantId`. Never invents fake data; skips cancelled or storno-netted invoices and
 * obsolete older descriptions superseded by newer invoices of the same client (>45 days older than client's latest invoice).
 */
export async function syncTariffsFromRealEmittedInvoices(
  db: any,
  tenantId: number,
  options?: { onlyIfInitialNotSeeded?: boolean }
): Promise<{ insertedCount: number }> {
  await ensureSubscriptionTariffsTables(db);

  if (options?.onlyIfInitialNotSeeded) {
    const metaRes = await db.execute(sql`
      SELECT initialSeedDone
      FROM tenantSubscriptionTariffMeta
      WHERE tenantId = ${tenantId}
      LIMIT 1
    `);
    const metaRow = unwrapSqlRows<any>(metaRes)[0];
    if (metaRow && Number(metaRow.initialSeedDone) === 1) {
      return { insertedCount: 0 };
    }
  }

  const existingRes = await db.execute(sql`
    SELECT * FROM clientSubscriptionTariffs WHERE tenantId = ${tenantId}
  `);
  const existingTariffs = unwrapSqlRows<any>(existingRes).map(mapRawTariffRow);

  const allInvoices = await db
    .select()
    .from(emittedInvoices)
    .where(eq(emittedInvoices.tenantId, tenantId))
    .orderBy(desc(emittedInvoices.issueDate), desc(emittedInvoices.id));

  const nonCancelled = allInvoices.filter(
    (inv: any) => inv.status !== "cancelled"
  );

  if (nonCancelled.length === 0) {
    await db.execute(sql`
      INSERT INTO tenantSubscriptionTariffMeta (tenantId, initialSeedDone)
      VALUES (${tenantId}, 1)
      ON DUPLICATE KEY UPDATE initialSeedDone = 1
    `);
    return { insertedCount: 0 };
  }

  // Identify storno-cancelled totals per client so stornoed one-offs (e.g. +500 and -500) are excluded
  const netTotalByClient = new Map<string, number>();
  const latestDateByClient = new Map<string, string>();
  const negativeAmountsByClient = new Map<string, number[]>();

  for (const inv of nonCancelled) {
    const keys = normalizeClientMatchKey({
      clientId: inv.clientId,
      clientCUI: inv.clientCUI,
      clientName: inv.clientName,
    });
    const cKey = keys.cuiKey || keys.nameKey || `ID:${inv.clientId || inv.id}`;
    const totalNum = parseFloat(String(inv.total || "0")) || 0;
    netTotalByClient.set(cKey, (netTotalByClient.get(cKey) || 0) + totalNum);
    if (totalNum < 0) {
      const arr = negativeAmountsByClient.get(cKey) || [];
      arr.push(Math.abs(totalNum));
      negativeAmountsByClient.set(cKey, arr);
    } else if (inv.issueDate) {
      const prevLatest = latestDateByClient.get(cKey);
      if (!prevLatest || String(inv.issueDate) > prevLatest) {
        latestDateByClient.set(cKey, String(inv.issueDate));
      }
    }
  }

  const positiveValidInvs = nonCancelled.filter((inv: any) => {
    const totalNum = parseFloat(String(inv.total || "0")) || 0;
    if (totalNum <= 0) return false;
    const keys = normalizeClientMatchKey({
      clientId: inv.clientId,
      clientCUI: inv.clientCUI,
      clientName: inv.clientName,
    });
    const cKey = keys.cuiKey || keys.nameKey || `ID:${inv.clientId || inv.id}`;
    if ((netTotalByClient.get(cKey) || 0) <= 0.05) return false;

    const negs = negativeAmountsByClient.get(cKey);
    if (negs && negs.length > 0) {
      const idx = negs.findIndex((n) => Math.abs(n - totalNum) <= 0.05);
      if (idx !== -1) {
        negs.splice(idx, 1);
        return false;
      }
    }

    const latestForClient = latestDateByClient.get(cKey);
    if (
      latestForClient &&
      inv.issueDate &&
      diffDaysSimple(latestForClient, String(inv.issueDate)) > 45
    ) {
      return false;
    }
    return true;
  });

  if (positiveValidInvs.length === 0) {
    await db.execute(sql`
      INSERT INTO tenantSubscriptionTariffMeta (tenantId, initialSeedDone)
      VALUES (${tenantId}, 1)
      ON DUPLICATE KEY UPDATE initialSeedDone = 1
    `);
    return { insertedCount: 0 };
  }

  const invIds = positiveValidInvs.map((i: any) => i.id);
  const allLines = await db
    .select()
    .from(emittedInvoiceLines)
    .where(inArray(emittedInvoiceLines.emittedInvoiceId, invIds));

  const linesByInv = new Map<number, any[]>();
  for (const l of allLines) {
    const arr = linesByInv.get(l.emittedInvoiceId) || [];
    arr.push(l);
    linesByInv.set(l.emittedInvoiceId, arr);
  }
  for (const arr of Array.from(linesByInv.values())) {
    arr.sort((a, b) => (a.lineOrder ?? 0) - (b.lineOrder ?? 0));
  }

  // Also load tenant clients to bind accurate clientId & canonical name/CUI
  const tenantClients = await db
    .select()
    .from(clients)
    .where(eq(clients.tenantId, tenantId));

  const seenClientService = new Set<string>();
  for (const ex of existingTariffs) {
    const cKeys = normalizeClientMatchKey(ex);
    const cKey = cKeys.cuiKey || cKeys.nameKey || `ID:${ex.clientId || 0}`;
    const sKey = decomposeInvoiceDescriptionToTariff(ex.serviceName).normalizedServiceKey;
    if (cKey && sKey) {
      seenClientService.add(`${cKey}::${sKey}`);
    }
  }

  let insertedCount = 0;
  let sortIdx = existingTariffs.length;

  for (const inv of positiveValidInvs) {
    const invLines = linesByInv.get(inv.id) || [];
    if (invLines.length === 0) continue;

    const bnrInfo = extractHistoricalBnrRateFromNotes(inv.notes);
    const invCur = (String(inv.currency || "RON")
      .trim()
      .toUpperCase() || "RON") as "RON" | "EUR" | "USD" | "GBP";

    const invKeys = normalizeClientMatchKey({
      clientId: inv.clientId,
      clientCUI: inv.clientCUI,
      clientName: inv.clientName,
    });
    const matchedClient = tenantClients.find((c: any) =>
      doesTariffMatchClient(
        {
          clientId: c.id,
          clientCUI: c.cui || null,
          clientName: c.name || "",
        },
        {
          clientId: inv.clientId,
          clientCUI: inv.clientCUI,
          clientName: inv.clientName,
        }
      )
    );

    const resolvedClientId = matchedClient?.id ?? (inv.clientId || null);
    const resolvedClientName = String(
      matchedClient?.name || inv.clientName || "Client"
    ).trim();
    const resolvedClientCui =
      String(matchedClient?.cui || inv.clientCUI || "").trim() || null;

    const cKey =
      invKeys.cuiKey ||
      invKeys.nameKey ||
      `ID:${resolvedClientId || inv.id}`;

    const dayMatch = String(inv.issueDate || "").match(/^\d{4}-\d{2}-(\d{2})/);
    const billingDay = dayMatch
      ? Math.min(28, Math.max(1, parseInt(dayMatch[1], 10)))
      : 7;

    for (const line of invLines) {
      const rawDesc = String(line.description || "").trim();
      if (!rawDesc || /^\s*avans\b/i.test(rawDesc)) continue;
      const qty = parseFloat(String(line.quantity || "1")) || 1;
      if (qty <= 0) continue;
      const rawUnitPrice = parseFloat(String(line.unitPrice || "0")) || 0;
      if (rawUnitPrice <= 0) continue;

      const decomp = decomposeInvoiceDescriptionToTariff(rawDesc);
      if (!decomp.normalizedServiceKey) continue;

      const dedupeKey = `${cKey}::${decomp.normalizedServiceKey}`;
      if (seenClientService.has(dedupeKey)) continue;
      seenClientService.add(dedupeKey);

      let tariffPrice = rawUnitPrice;
      let tariffCurrency: "EUR" | "RON" | "USD" | "GBP" = invCur;
      const billingCurrency: "RON" | "EUR" | "USD" | "GBP" = invCur;

      if (invCur === "RON" && bnrInfo) {
        const inferred = inferCleanForeignBasePrice(rawUnitPrice, bnrInfo.rate);
        if (inferred && inferred > 0) {
          tariffPrice = inferred;
          tariffCurrency = bnrInfo.foreignCurrency;
        }
      }

      const vatRate =
        line.vatRate !== undefined &&
        line.vatRate !== null &&
        String(line.vatRate).trim() !== ""
          ? parseFloat(String(line.vatRate))
          : 21;

      sortIdx += 1;
      await db.execute(sql`
        INSERT INTO clientSubscriptionTariffs (
          tenantId, clientId, clientName, clientCUI,
          serviceName, contractRef, quantity, unit,
          unitPrice, tariffCurrency, billingCurrency, vatRate,
          frequency, billingDay, autoAppendPeriod, periodStyle,
          periodLanguage, isActive, sourceInvoiceNumber, sortOrder
        ) VALUES (
          ${tenantId},
          ${resolvedClientId},
          ${resolvedClientName},
          ${resolvedClientCui},
          ${decomp.serviceName},
          ${decomp.contractRef},
          ${qty.toFixed(2)},
          ${String(line.unit || "buc").trim() || "buc"},
          ${tariffPrice.toFixed(4)},
          ${tariffCurrency},
          ${billingCurrency},
          ${vatRate.toFixed(2)},
          ${"monthly"},
          ${billingDay},
          ${decomp.autoAppendPeriod ? 1 : 0},
          ${decomp.periodStyle},
          ${decomp.periodLanguage},
          ${1},
          ${inv.number || null},
          ${sortIdx}
        )
      `);
      insertedCount += 1;
    }
  }

  await db.execute(sql`
    INSERT INTO tenantSubscriptionTariffMeta (tenantId, initialSeedDone)
    VALUES (${tenantId}, 1)
    ON DUPLICATE KEY UPDATE initialSeedDone = 1
  `);

  return { insertedCount };
}

export async function listTenantSubscriptionTariffs(
  db: any,
  tenantId: number
): Promise<ClientSubscriptionTariffRow[]> {
  await ensureSubscriptionTariffsTables(db);
  await syncTariffsFromRealEmittedInvoices(db, tenantId, {
    onlyIfInitialNotSeeded: true,
  });

  const res = await db.execute(sql`
    SELECT *
    FROM clientSubscriptionTariffs
    WHERE tenantId = ${tenantId}
    ORDER BY isActive DESC, clientName ASC, sortOrder ASC, id ASC
  `);
  return unwrapSqlRows<any>(res).map(mapRawTariffRow);
}

/**
 * Converts a `ClientSubscriptionTariffRow` into the exact `RecurringLineCandidate` shape
 * consumed by `EmitInvoice.tsx`, `FacturiRecurentePlatiPage.tsx`, and `ProformeAvizePage.tsx`.
 */
export function mapTariffToClientProductCandidate(
  tariff: ClientSubscriptionTariffRow,
  referenceDateIso?: string | null,
  fallbackEurRate = 5.3494
) {
  const dateIso =
    referenceDateIso || new Date().toISOString().split("T")[0];
  const formattedDesc = formatTariffInvoiceDescription(tariff, dateIso);
  const isForeignTariff =
    tariff.tariffCurrency === "EUR" ||
    tariff.tariffCurrency === "USD" ||
    tariff.tariffCurrency === "GBP";

  const baseForeignCurrency: "EUR" | "USD" | "GBP" | null = isForeignTariff
    ? (tariff.tariffCurrency as "EUR" | "USD" | "GBP")
    : null;
  const baseForeignPrice: number | null = isForeignTariff
    ? tariff.unitPrice
    : null;

  const lastUnitPrice =
    isForeignTariff && tariff.billingCurrency === "RON"
      ? Math.round(tariff.unitPrice * fallbackEurRate * 100) / 100
      : tariff.unitPrice;

  return {
    key: `tariff-${tariff.id}`,
    tariffId: tariff.id,
    isConfiguredTariff: true,
    serviceName: tariff.serviceName,
    contractRef: tariff.contractRef,
    rawDescription: formattedDesc,
    unit: tariff.unit || "buc",
    defaultQuantity: tariff.quantity || 1,
    vatRate: tariff.vatRate,
    devizCode: null,
    devizType: null,
    lastUnitPrice,
    lastInvoiceCurrency: tariff.billingCurrency,
    lastIssueDate: dateIso,
    lastInvoiceNumber: `Tarif abonament`,
    baseForeignCurrency,
    baseForeignPrice,
    historicalRate: isForeignTariff ? fallbackEurRate : null,
    frequency: tariff.frequency,
    billingDay: tariff.billingDay,
    tariffCurrency: tariff.tariffCurrency,
    billingCurrency: tariff.billingCurrency,
  };
}

export async function getConfiguredClientTariffsAsProducts(
  db: any,
  tenantId: number,
  filter: {
    clientId?: number;
    clientCUI?: string;
    clientName?: string;
  }
) {
  const all = await listTenantSubscriptionTariffs(db, tenantId);
  const activeMatching = all.filter(
    (t) => t.isActive && doesTariffMatchClient(t, filter)
  );
  if (activeMatching.length === 0) {
    return null;
  }

  const today = new Date().toISOString().split("T")[0];
  const candidates = activeMatching.map((t) =>
    mapTariffToClientProductCandidate(t, today)
  );

  // Determine client's preferred billing currency from their active tariffs
  const primaryBillingCur = activeMatching[0].billingCurrency || "RON";
  const firstForeign = activeMatching.find(
    (t) =>
      t.tariffCurrency === "EUR" ||
      t.tariffCurrency === "USD" ||
      t.tariffCurrency === "GBP"
  );

  return {
    products: candidates,
    latestInvoice: {
      invoiceNumber: "Tarife Abonament",
      issueDate: today,
      currency: primaryBillingCur,
      bnrForeignCurrency: firstForeign
        ? (firstForeign.tariffCurrency as "EUR" | "USD" | "GBP")
        : null,
      lines: candidates,
    },
  };
}

export async function getTariffByIdForTenant(
  db: any,
  tenantId: number,
  tariffId: number
): Promise<ClientSubscriptionTariffRow | null> {
  await ensureSubscriptionTariffsTables(db);
  const res = await db.execute(sql`
    SELECT *
    FROM clientSubscriptionTariffs
    WHERE id = ${tariffId} AND tenantId = ${tenantId}
    LIMIT 1
  `);
  const row = unwrapSqlRows<any>(res)[0];
  return row ? mapRawTariffRow(row) : null;
}

export async function assertTariffClientBelongsToTenant(
  db: any,
  tenantId: number,
  clientId?: number | null
) {
  if (!clientId) return;
  const [owned] = await db
    .select({ id: clients.id })
    .from(clients)
    .where(and(eq(clients.id, clientId), eq(clients.tenantId, tenantId)))
    .limit(1);
  if (!owned) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Clientul selectat nu aparține firmei curente.",
    });
  }
}

export { unwrapSqlInsertId };
