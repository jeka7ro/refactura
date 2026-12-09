import PDFDocument from "pdfkit";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { clients, contractLogs, contracts, tenants } from "../drizzle/schema";
import {
  normalizeIsoDate,
  todayIsoBucharest,
  unwrapSqlRows,
} from "./billingAutomationService";
import { attachSafeRobotoFonts } from "./pdf";
import {
  ensureSubscriptionTariffsTables,
  normalizeClientMatchKey,
} from "./subscriptionTariffsService";
import { parseSettingsJson } from "./tenant";

export type SupportedTariffCurrency = "EUR" | "RON" | "USD" | "GBP";

export interface ClientContractForTariffOption {
  id: number;
  partnerId: number | null;
  partnerName: string | null;
  partnerCui: string | null;
  number: string;
  title: string;
  date: string;
  validFrom: string | null;
  validUntil: string | null;
  value: number;
  currency: string;
  status: string;
  language: string;
  addendumCount: number;
  nextAddendumNumber: string;
}

export interface SuggestedTariffContractMatch {
  contractId: number;
  contractNumber: string;
  contractDate: string;
  contractTitle: string;
  addendumCount: number;
  nextAddendumNumber: string;
  isExplicitlyLinked: boolean;
}

export interface CreateTariffAddendumInput {
  tariffId: number;
  parentContractId?: number | null;
  baseContractNumber?: string;
  baseContractDate?: string;
  addendumNumber?: string;
  addendumDate: string;
  effectiveDate: string;
  previousServiceName?: string;
  newServiceName: string;
  previousQuantity: number;
  newQuantity: number;
  unit: string;
  previousUnitPrice: number;
  newUnitPrice: number;
  tariffCurrency: SupportedTariffCurrency;
  billingCurrency: SupportedTariffCurrency;
  vatRate: number;
  reason?: string;
  language?: "ro" | "en";
  applyToTariff?: boolean;
}

const _ensuredAddendumSchemaDbs = new WeakSet<object>();

export async function ensureTariffContractAddendumSchema(
  db: any
): Promise<void> {
  if (!db) return;
  await ensureSubscriptionTariffsTables(db);
  if (typeof db === "object" && _ensuredAddendumSchemaDbs.has(db)) return;

  const colRes = await db.execute(sql`
    SHOW COLUMNS FROM clientSubscriptionTariffs LIKE 'contractId'
  `);
  const cols = unwrapSqlRows<any>(colRes);
  if (cols.length === 0) {
    try {
      await db.execute(sql`
        ALTER TABLE clientSubscriptionTariffs
        ADD COLUMN contractId INT NULL
      `);
    } catch (err: any) {
      const msg = String(err?.message || "");
      if (
        !msg.includes("Duplicate column") &&
        err?.code !== "ER_DUP_FIELDNAME"
      ) {
        throw err;
      }
    }
  }

  if (typeof db === "object") {
    _ensuredAddendumSchemaDbs.add(db);
  }
}

export function computeNextAddendumNumber(existingNumbers: string[]): string {
  let maxSeq = 0;
  for (const raw of existingNumbers) {
    const val = String(raw || "").trim();
    if (!val) continue;
    const match = val.match(/(?:AA[-/\s_]*|^)0*(\d+)$/i);
    if (match) {
      const num = parseInt(match[1], 10);
      if (Number.isFinite(num) && num > maxSeq) {
        maxSeq = num;
      }
    }
  }
  return `AA-${maxSeq + 1}`;
}

export function parseContractRefNumberAndDate(contractRef?: string | null): {
  number: string | null;
  dateIso: string | null;
} {
  const text = String(contractRef || "").trim();
  if (!text) return { number: null, dateIso: null };

  const numMatch = text.match(
    /\b(?:contract(?:ul)?\s*(?:nr\.?|no\.?|#)?\s*|nr\.?\s*)([A-Za-z0-9/_-]+)\b/i
  );
  const dateMatch = text.match(
    /\b(\d{4}-\d{2}-\d{2}|\d{1,2}[./-]\d{1,2}[./-]\d{4})\b/
  );

  return {
    number: numMatch ? numMatch[1].trim() : null,
    dateIso: dateMatch ? normalizeIsoDate(dateMatch[1], "") || null : null,
  };
}

export function formatDisplayDate(
  dateStr?: string | null,
  lang: "ro" | "en" = "ro"
): string {
  const raw = String(dateStr || "").trim();
  if (!raw) return "—";
  const iso = normalizeIsoDate(raw, "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [y, m, d] = iso.split("-");
    return lang === "en" ? `${y}-${m}-${d}` : `${d}.${m}.${y}`;
  }
  return raw;
}

function formatMoney(amount: number, lang: "ro" | "en" = "ro"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return safe.toLocaleString(lang === "en" ? "en-US" : "ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "–")
    .replace(/&bull;/gi, "•")
    .replace(/&euro;/gi, "EUR");
}

function resolveTenantBankMeta(
  settings: Record<string, any>,
  preferredCurrency: string
): { iban: string; bank: string } {
  const cur = String(preferredCurrency || "RON")
    .trim()
    .toUpperCase();
  if (Array.isArray(settings.bankAccounts) && settings.bankAccounts.length > 0) {
    const exact = settings.bankAccounts.find(
      (a: any) =>
        String(a?.currency || "RON")
          .trim()
          .toUpperCase() === cur && a?.iban
    );
    if (exact) {
      return {
        iban: String(exact.iban).trim(),
        bank: String(exact.bank || settings.bank || "").trim(),
      };
    }
    const first = settings.bankAccounts.find((a: any) => a?.iban);
    if (first) {
      return {
        iban: String(first.iban).trim(),
        bank: String(first.bank || settings.bank || "").trim(),
      };
    }
  }
  if (cur === "EUR" && settings.ibanEur) {
    return {
      iban: String(settings.ibanEur).trim(),
      bank: String(settings.bankEur || settings.bank || "").trim(),
    };
  }
  return {
    iban: String(settings.iban || "").trim(),
    bank: String(settings.bank || "").trim(),
  };
}

function doesContractMatchClientFilter(
  contract: Pick<
    ClientContractForTariffOption,
    "partnerId" | "partnerCui" | "partnerName" | "number" | "title"
  >,
  filter: {
    clientId?: number | null;
    clientCUI?: string | null;
    clientName?: string | null;
    contractRef?: string | null;
  }
): { matched: boolean; score: number } {
  let score = 0;

  if (
    filter.clientId &&
    contract.partnerId &&
    Number(filter.clientId) === Number(contract.partnerId)
  ) {
    score += 100;
  }

  const cKeys = normalizeClientMatchKey({
    clientId: contract.partnerId,
    clientCUI: contract.partnerCui,
    clientName: contract.partnerName || contract.title,
  });
  const fKeys = normalizeClientMatchKey({
    clientId: filter.clientId,
    clientCUI: filter.clientCUI,
    clientName: filter.clientName,
  });

  if (cKeys.cuiKey && fKeys.cuiKey && cKeys.cuiKey === fKeys.cuiKey) {
    score += 90;
  }
  if (
    cKeys.nameKey &&
    fKeys.nameKey &&
    (cKeys.nameKey === fKeys.nameKey ||
      cKeys.nameKey.includes(fKeys.nameKey) ||
      fKeys.nameKey.includes(cKeys.nameKey))
  ) {
    score += 60;
  }

  const parsedRef = parseContractRefNumberAndDate(filter.contractRef);
  if (
    parsedRef.number &&
    String(contract.number || "")
      .trim()
      .toLowerCase() === parsedRef.number.toLowerCase()
  ) {
    score += 50;
  }

  return { matched: score >= 60, score };
}

/**
 * Returns all tenant base `contracts` (`type = 'contract'`) with child `act_aditional` counts,
 * plus auto-suggested matching `contract` per tariff and optional filtered client contracts.
 */
export async function listClientContractsForTariffs(
  db: any,
  tenantId: number,
  filter?: {
    clientId?: number | null;
    clientCUI?: string | null;
    clientName?: string | null;
    tariffId?: number | null;
  }
): Promise<{
  contracts: ClientContractForTariffOption[];
  clientContracts: ClientContractForTariffOption[];
  totalAddendums: number;
  suggestedContract: SuggestedTariffContractMatch | null;
  suggestedContractByTariffId: Record<number, SuggestedTariffContractMatch>;
}> {
  await ensureTariffContractAddendumSchema(db);

  const allContractRows = await db
    .select({
      id: contracts.id,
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
      language: contracts.language,
      partnerName: clients.name,
      partnerCui: clients.cui,
    })
    .from(contracts)
    .leftJoin(
      clients,
      and(eq(contracts.partnerId, clients.id), eq(clients.tenantId, tenantId))
    )
    .where(eq(contracts.tenantId, tenantId))
    .orderBy(desc(contracts.date), desc(contracts.id));

  const addendumNumbersByParent = new Map<number, string[]>();
  let totalAddendums = 0;

  for (const r of allContractRows) {
    if (r.type === "act_aditional") {
      totalAddendums += 1;
      if (r.parentContractId) {
        const list = addendumNumbersByParent.get(r.parentContractId) || [];
        list.push(String(r.number || ""));
        addendumNumbersByParent.set(r.parentContractId, list);
      }
    }
  }

  const baseContracts: ClientContractForTariffOption[] = allContractRows
    .filter((r: any) => r.type === "contract")
    .map((r: any) => {
      const childNums = addendumNumbersByParent.get(Number(r.id)) || [];
      return {
        id: Number(r.id),
        partnerId: r.partnerId ? Number(r.partnerId) : null,
        partnerName: r.partnerName ? String(r.partnerName) : null,
        partnerCui: r.partnerCui ? String(r.partnerCui) : null,
        number: String(r.number || ""),
        title: String(r.title || ""),
        date: String(r.date || ""),
        validFrom: r.validFrom ? String(r.validFrom) : null,
        validUntil: r.validUntil ? String(r.validUntil) : null,
        value: Number(r.value ?? 0) || 0,
        currency: String(r.currency || "EUR"),
        status: String(r.status || "activ"),
        language: String(r.language || "ro"),
        addendumCount: childNums.length,
        nextAddendumNumber: computeNextAddendumNumber(childNums),
      };
    });

  const baseById = new Map<number, ClientContractForTariffOption>();
  for (const c of baseContracts) baseById.set(c.id, c);

  const tariffsRes = await db.execute(sql`
    SELECT id, clientId, clientName, clientCUI, contractId, contractRef
    FROM clientSubscriptionTariffs
    WHERE tenantId = ${tenantId}
  `);
  const tariffRows = unwrapSqlRows<any>(tariffsRes);

  const suggestedContractByTariffId: Record<
    number,
    SuggestedTariffContractMatch
  > = {};

  for (const t of tariffRows) {
    const tid = Number(t.id);
    const explicitId = t.contractId ? Number(t.contractId) : null;
    if (explicitId && baseById.has(explicitId)) {
      const linked = baseById.get(explicitId)!;
      suggestedContractByTariffId[tid] = {
        contractId: linked.id,
        contractNumber: linked.number,
        contractDate: linked.date,
        contractTitle: linked.title,
        addendumCount: linked.addendumCount,
        nextAddendumNumber: linked.nextAddendumNumber,
        isExplicitlyLinked: true,
      };
      continue;
    }

    let best: ClientContractForTariffOption | null = null;
    let bestScore = 0;
    for (const ctr of baseContracts) {
      const m = doesContractMatchClientFilter(ctr, {
        clientId: t.clientId ? Number(t.clientId) : null,
        clientCUI: t.clientCUI ? String(t.clientCUI) : null,
        clientName: t.clientName ? String(t.clientName) : null,
        contractRef: t.contractRef ? String(t.contractRef) : null,
      });
      if (m.matched && m.score > bestScore) {
        best = ctr;
        bestScore = m.score;
      }
    }

    if (best) {
      suggestedContractByTariffId[tid] = {
        contractId: best.id,
        contractNumber: best.number,
        contractDate: best.date,
        contractTitle: best.title,
        addendumCount: best.addendumCount,
        nextAddendumNumber: best.nextAddendumNumber,
        isExplicitlyLinked: false,
      };
    }
  }

  let clientContracts = baseContracts;
  let suggestedContract: SuggestedTariffContractMatch | null = null;

  if (filter?.tariffId && suggestedContractByTariffId[filter.tariffId]) {
    suggestedContract = suggestedContractByTariffId[filter.tariffId];
  }

  if (filter?.clientId || filter?.clientCUI || filter?.clientName) {
    const scored = baseContracts
      .map((c) => ({
        contract: c,
        ...doesContractMatchClientFilter(c, {
          clientId: filter.clientId,
          clientCUI: filter.clientCUI,
          clientName: filter.clientName,
        }),
      }))
      .filter((x) => x.matched)
      .sort((a, b) => b.score - a.score);

    clientContracts = scored.map((x) => x.contract);

    if (!suggestedContract && scored.length > 0) {
      const top = scored[0].contract;
      suggestedContract = {
        contractId: top.id,
        contractNumber: top.number,
        contractDate: top.date,
        contractTitle: top.title,
        addendumCount: top.addendumCount,
        nextAddendumNumber: top.nextAddendumNumber,
        isExplicitlyLinked: false,
      };
    }
  }

  return {
    contracts: baseContracts,
    clientContracts,
    totalAddendums,
    suggestedContract,
    suggestedContractByTariffId,
  };
}

export async function linkTariffToContract(
  db: any,
  tenantId: number,
  tariffId: number,
  contractId: number | null,
  options?: { updateContractRef?: boolean }
): Promise<{
  success: true;
  tariffId: number;
  contractId: number | null;
  contractRef: string | null;
}> {
  await ensureTariffContractAddendumSchema(db);

  const tRes = await db.execute(sql`
    SELECT id, contractRef, periodLanguage
    FROM clientSubscriptionTariffs
    WHERE id = ${tariffId}
      AND tenantId = ${tenantId}
    LIMIT 1
  `);
  const tariff = unwrapSqlRows<any>(tRes)[0];
  if (!tariff) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Tariful de abonament nu a fost găsit.",
    });
  }

  let nextContractRef: string | null = tariff.contractRef
    ? String(tariff.contractRef)
    : null;

  if (contractId !== null) {
    const [ownContract] = await db
      .select({
        id: contracts.id,
        number: contracts.number,
        date: contracts.date,
      })
      .from(contracts)
      .where(
        and(eq(contracts.id, contractId), eq(contracts.tenantId, tenantId))
      )
      .limit(1);

    if (!ownContract) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Contractul selectat nu aparține firmei curente.",
      });
    }

    const lang = String(tariff.periodLanguage || "ro") === "en" ? "en" : "ro";
    const formattedRef =
      lang === "en"
        ? `Contract No. ${ownContract.number} dated ${formatDisplayDate(ownContract.date, "en")}`
        : `Contract Nr. ${ownContract.number} din data de ${formatDisplayDate(ownContract.date, "ro")}`;

    if (options?.updateContractRef === true || !nextContractRef) {
      nextContractRef = formattedRef;
    }
  } else if (options?.updateContractRef === true) {
    nextContractRef = null;
  }

  await db.execute(sql`
    UPDATE clientSubscriptionTariffs
    SET contractId = ${contractId},
        contractRef = ${nextContractRef}
    WHERE id = ${tariffId}
      AND tenantId = ${tenantId}
  `);

  return {
    success: true,
    tariffId,
    contractId,
    contractRef: nextContractRef,
  };
}

export function buildTariffAddendumHtml(params: {
  language: "ro" | "en";
  addendumNumber: string;
  addendumDate: string;
  effectiveDate: string;
  baseContractNumber: string;
  baseContractDate: string;
  supplier: {
    name: string;
    cui: string;
    regCom: string;
    address: string;
    iban: string;
    bank: string;
    legalRep: string;
  };
  beneficiary: {
    name: string;
    cui: string;
    regCom: string;
    address: string;
  };
  previousServiceName: string;
  newServiceName: string;
  previousQuantity: number;
  newQuantity: number;
  unit: string;
  previousUnitPrice: number;
  newUnitPrice: number;
  tariffCurrency: SupportedTariffCurrency;
  billingCurrency: SupportedTariffCurrency;
  vatRate: number;
  reason?: string | null;
}): string {
  const isEn = params.language === "en";
  const prevTotal =
    Math.round(params.previousQuantity * params.previousUnitPrice * 100) / 100;
  const newTotal =
    Math.round(params.newQuantity * params.newUnitPrice * 100) / 100;

  const billingRegimeText =
    params.tariffCurrency !== params.billingCurrency &&
    params.billingCurrency === "RON"
      ? isEn
        ? `Invoiced in RON at the official NBR (${params.tariffCurrency}/RON) exchange rate on the invoice date`
        : `Facturare în RON la cursul oficial BNR (${params.tariffCurrency}/RON) din ziua emiterii facturii`
      : isEn
        ? `Direct invoicing in ${params.billingCurrency}`
        : `Facturare directă în ${params.billingCurrency}`;

  const addDateFmt = formatDisplayDate(params.addendumDate, params.language);
  const effDateFmt = formatDisplayDate(params.effectiveDate, params.language);
  const baseDateFmt = formatDisplayDate(
    params.baseContractDate,
    params.language
  );

  if (isEn) {
    return `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; line-height: 1.55; font-size: 13px;">
  <div data-pdf-skip-header="1" style="text-align: center; border-bottom: 2px solid #1e3a8a; padding-bottom: 12px; margin-bottom: 18px;">
    <h2 style="margin: 0; font-size: 17px; color: #1e3a8a; text-transform: uppercase;">
      ADDENDUM NO. ${escapeHtml(params.addendumNumber)}
    </h2>
    <p style="margin: 4px 0 0 0; font-weight: 600; color: #334155;">
      to Master Service Agreement No. ${escapeHtml(params.baseContractNumber)} dated ${escapeHtml(baseDateFmt)}
    </p>
    <p style="margin: 2px 0 0 0; font-size: 12px; color: #64748b;">
      Executed on ${escapeHtml(addDateFmt)} • Effective Date: ${escapeHtml(effDateFmt)}
    </p>
  </div>

  <h3 style="font-size: 13.5px; color: #1e3a8a; margin: 14px 0 6px 0; text-transform: uppercase;">
    1. Contracting Parties
  </h3>
  <p style="margin: 0 0 8px 0;">
    <strong>1.1. SERVICE PROVIDER:</strong> <strong>${escapeHtml(params.supplier.name)}</strong>, Tax ID / VAT Code <strong>${escapeHtml(params.supplier.cui)}</strong>, Trade Registry No. <strong>${escapeHtml(params.supplier.regCom)}</strong>, registered office at ${escapeHtml(params.supplier.address)}${params.supplier.iban ? `, IBAN <strong>${escapeHtml(params.supplier.iban)}</strong>${params.supplier.bank ? ` (${escapeHtml(params.supplier.bank)})` : ""}` : ""}, legally represented by <strong>${escapeHtml(params.supplier.legalRep)}</strong>,
  </p>
  <p style="margin: 0 0 12px 0;">
    <strong>1.2. CLIENT (BENEFICIARY):</strong> <strong>${escapeHtml(params.beneficiary.name)}</strong>, Tax ID / VAT Code <strong>${escapeHtml(params.beneficiary.cui)}</strong>${params.beneficiary.regCom && params.beneficiary.regCom !== "—" ? `, Trade Registry No. <strong>${escapeHtml(params.beneficiary.regCom)}</strong>` : ""}, registered office at ${escapeHtml(params.beneficiary.address)}.
  </p>
  <p style="margin: 0 0 14px 0;">
    The Parties have mutually agreed to amend Master Agreement No. <strong>${escapeHtml(params.baseContractNumber)}</strong> dated <strong>${escapeHtml(baseDateFmt)}</strong> under the terms set forth below:
  </p>

  <h3 style="font-size: 13.5px; color: #1e3a8a; margin: 16px 0 8px 0; text-transform: uppercase;">
    Art. 1 — Amendment of Subscription Scope &amp; Commercial Tariff
  </h3>
  <p style="margin: 0 0 10px 0;">
    Starting on <strong>${escapeHtml(effDateFmt)}</strong>, the subscription scope, quantity, and commercial tariff agreed under Agreement No. <strong>${escapeHtml(params.baseContractNumber)}</strong> are amended as follows:
  </p>

  <table data-addendum-comparison="1" style="width: 100%; border-collapse: collapse; margin: 10px 0 14px 0; font-size: 12.5px;">
    <thead>
      <tr style="background-color: #f1f5f9;">
        <th style="border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left;">Commercial Parameter</th>
        <th style="border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left;">Previous Value</th>
        <th style="border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left;">New Amended Value</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">Subscription / Service</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(params.previousServiceName)}</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">${escapeHtml(params.newServiceName)}</td>
      </tr>
      <tr>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">Quantity &amp; Unit</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(params.previousQuantity)} ${escapeHtml(params.unit)}</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">${escapeHtml(params.newQuantity)} ${escapeHtml(params.unit)}</td>
      </tr>
      <tr>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">Unit Price (excl. VAT)</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(formatMoney(params.previousUnitPrice, "en"))} ${escapeHtml(params.tariffCurrency)} / ${escapeHtml(params.unit)}</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">${escapeHtml(formatMoney(params.newUnitPrice, "en"))} ${escapeHtml(params.tariffCurrency)} / ${escapeHtml(params.unit)}</td>
      </tr>
      <tr style="background-color: #f8fafc;">
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 700;">Total Net Value (excl. VAT)</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(formatMoney(prevTotal, "en"))} ${escapeHtml(params.tariffCurrency)}</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 700; color: #1e3a8a;">${escapeHtml(formatMoney(newTotal, "en"))} ${escapeHtml(params.tariffCurrency)}</td>
      </tr>
      <tr>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">Invoicing Currency &amp; FX Regime</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(billingRegimeText)}</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(billingRegimeText)}</td>
      </tr>
      <tr>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">Applicable VAT Rate</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(params.vatRate)}%</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(params.vatRate)}%</td>
      </tr>
    </tbody>
  </table>
  ${
    params.reason
      ? `<p style="margin: 6px 0 12px 0;"><strong>Commercial Note / Justification:</strong> ${escapeHtml(params.reason)}</p>`
      : ""
  }

  <h3 style="font-size: 13.5px; color: #1e3a8a; margin: 16px 0 8px 0; text-transform: uppercase;">
    Art. 2 — Final Provisions
  </h3>
  <p style="margin: 0 0 8px 0;">
    2.1. All other terms, conditions, and obligations of Master Agreement No. <strong>${escapeHtml(params.baseContractNumber)}</strong> dated <strong>${escapeHtml(baseDateFmt)}</strong> remain unchanged and in full force and effect.
  </p>
  <p style="margin: 0;">
    2.2. Executed on <strong>${escapeHtml(addDateFmt)}</strong> in two (2) original counterparts of equal legal force, one for each Contracting Party.
  </p>
</div>`.trim();
  }

  return `
<div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #0f172a; line-height: 1.55; font-size: 13px;">
  <div data-pdf-skip-header="1" style="text-align: center; border-bottom: 2px solid #1e3a8a; padding-bottom: 12px; margin-bottom: 18px;">
    <h2 style="margin: 0; font-size: 17px; color: #1e3a8a; text-transform: uppercase;">
      ACT ADIȚIONAL NR. ${escapeHtml(params.addendumNumber)}
    </h2>
    <p style="margin: 4px 0 0 0; font-weight: 600; color: #334155;">
      la Contractul nr. ${escapeHtml(params.baseContractNumber)} din data de ${escapeHtml(baseDateFmt)}
    </p>
    <p style="margin: 2px 0 0 0; font-size: 12px; color: #64748b;">
      Încheiat la data de ${escapeHtml(addDateFmt)} • În vigoare începând cu ${escapeHtml(effDateFmt)}
    </p>
  </div>

  <h3 style="font-size: 13.5px; color: #1e3a8a; margin: 14px 0 6px 0; text-transform: uppercase;">
    1. Părțile Contractante
  </h3>
  <p style="margin: 0 0 8px 0;">
    <strong>1.1. PRESTATOR:</strong> <strong>${escapeHtml(params.supplier.name)}</strong>, având CUI / CIF <strong>${escapeHtml(params.supplier.cui)}</strong>, înregistrată la Registrul Comerțului sub nr. <strong>${escapeHtml(params.supplier.regCom)}</strong>, cu sediul social în ${escapeHtml(params.supplier.address)}${params.supplier.iban ? `, cont IBAN <strong>${escapeHtml(params.supplier.iban)}</strong>${params.supplier.bank ? ` deschis la ${escapeHtml(params.supplier.bank)}` : ""}` : ""}, reprezentată legal prin <strong>${escapeHtml(params.supplier.legalRep)}</strong>,
  </p>
  <p style="margin: 0 0 12px 0;">
    <strong>1.2. BENEFICIAR:</strong> <strong>${escapeHtml(params.beneficiary.name)}</strong>, având CUI / CIF <strong>${escapeHtml(params.beneficiary.cui)}</strong>${params.beneficiary.regCom && params.beneficiary.regCom !== "—" ? `, înregistrată la Registrul Comerțului sub nr. <strong>${escapeHtml(params.beneficiary.regCom)}</strong>` : ""}, cu sediul în ${escapeHtml(params.beneficiary.address)}.
  </p>
  <p style="margin: 0 0 14px 0;">
    Părțile au convenit de comun acord modificarea și completarea Contractului nr. <strong>${escapeHtml(params.baseContractNumber)}</strong> din data de <strong>${escapeHtml(baseDateFmt)}</strong>, după cum urmează:
  </p>

  <h3 style="font-size: 13.5px; color: #1e3a8a; margin: 16px 0 8px 0; text-transform: uppercase;">
    Art. 1 — Modificarea obiectului și tarifului abonamentului
  </h3>
  <p style="margin: 0 0 10px 0;">
    Începând cu data de <strong>${escapeHtml(effDateFmt)}</strong>, parametrii comerciali ai abonamentului prestat în baza Contractului nr. <strong>${escapeHtml(params.baseContractNumber)}</strong> se modifică conform tabelului comparativ de mai jos:
  </p>

  <table data-addendum-comparison="1" style="width: 100%; border-collapse: collapse; margin: 10px 0 14px 0; font-size: 12.5px;">
    <thead>
      <tr style="background-color: #f1f5f9;">
        <th style="border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left;">Element comercial</th>
        <th style="border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left;">Valoare anterioară</th>
        <th style="border: 1px solid #cbd5e1; padding: 8px 10px; text-align: left;">Valoare nouă agreată</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">Serviciu / Abonament</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(params.previousServiceName)}</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">${escapeHtml(params.newServiceName)}</td>
      </tr>
      <tr>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">Cantitate &amp; U.M.</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(params.previousQuantity)} ${escapeHtml(params.unit)}</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">${escapeHtml(params.newQuantity)} ${escapeHtml(params.unit)}</td>
      </tr>
      <tr>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">Tarif unitar (fără TVA)</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(formatMoney(params.previousUnitPrice, "ro"))} ${escapeHtml(params.tariffCurrency)} / ${escapeHtml(params.unit)}</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">${escapeHtml(formatMoney(params.newUnitPrice, "ro"))} ${escapeHtml(params.tariffCurrency)} / ${escapeHtml(params.unit)}</td>
      </tr>
      <tr style="background-color: #f8fafc;">
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 700;">Valoare totală fără TVA</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(formatMoney(prevTotal, "ro"))} ${escapeHtml(params.tariffCurrency)}</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 700; color: #1e3a8a;">${escapeHtml(formatMoney(newTotal, "ro"))} ${escapeHtml(params.tariffCurrency)}</td>
      </tr>
      <tr>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">Regim facturare &amp; curs valutar</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(billingRegimeText)}</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(billingRegimeText)}</td>
      </tr>
      <tr>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px; font-weight: 600;">Cotă TVA aplicabilă</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(params.vatRate)}%</td>
        <td style="border: 1px solid #cbd5e1; padding: 7px 10px;">${escapeHtml(params.vatRate)}%</td>
      </tr>
    </tbody>
  </table>
  ${
    params.reason
      ? `<p style="margin: 6px 0 12px 0;"><strong>Motiv / Notă justificare:</strong> ${escapeHtml(params.reason)}</p>`
      : ""
  }

  <h3 style="font-size: 13.5px; color: #1e3a8a; margin: 16px 0 8px 0; text-transform: uppercase;">
    Art. 2 — Dispoziții finale
  </h3>
  <p style="margin: 0 0 8px 0;">
    2.1. Toate celelalte clauze, drepturi și obligații prevăzute în Contractul de bază nr. <strong>${escapeHtml(params.baseContractNumber)}</strong> din data de <strong>${escapeHtml(baseDateFmt)}</strong> rămân neschimbate și pe deplin aplicabile între părți.
  </p>
  <p style="margin: 0;">
    2.2. Prezentul Act Adițional a fost încheiat la data de <strong>${escapeHtml(addDateFmt)}</strong>, în 2 (două) exemplare originale cu putere juridică egală, câte unul pentru fiecare parte contractantă.
  </p>
</div>`.trim();
}

/**
 * Creates a commercial `Act Adițional` in `contracts`, records audit logs in `contractLogs`,
 * links/updates `clientSubscriptionTariffs`, and returns `{ addendumId, parentContractId, addendumNumber, pdfUrl }`.
 */
export async function createTariffAddendumAndUpdateTariff(
  db: any,
  tenantId: number,
  userInfo: { id?: number | null; name?: string | null; email?: string | null } | null,
  input: CreateTariffAddendumInput
): Promise<{
  addendumId: number;
  parentContractId: number;
  addendumNumber: string;
  baseContractNumber: string;
  pdfUrl: string;
}> {
  await ensureTariffContractAddendumSchema(db);

  const tariffRes = await db.execute(sql`
    SELECT *
    FROM clientSubscriptionTariffs
    WHERE id = ${input.tariffId}
      AND tenantId = ${tenantId}
    LIMIT 1
  `);
  const tariff = unwrapSqlRows<any>(tariffRes)[0];
  if (!tariff) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Tariful de abonament nu a fost găsit.",
    });
  }

  const lang: "ro" | "en" = input.language === "en" ? "en" : "ro";
  const addendumDateIso = normalizeIsoDate(
    input.addendumDate,
    todayIsoBucharest()
  );
  const effectiveDateIso = normalizeIsoDate(
    input.effectiveDate,
    addendumDateIso
  );

  // 1. Resolve or create partner record in `clients`
  let partnerRow: any = null;
  if (tariff.clientId) {
    const [found] = await db
      .select()
      .from(clients)
      .where(
        and(eq(clients.id, Number(tariff.clientId)), eq(clients.tenantId, tenantId))
      )
      .limit(1);
    partnerRow = found || null;
  }

  if (!partnerRow) {
    const allPartners = await db
      .select()
      .from(clients)
      .where(eq(clients.tenantId, tenantId));
    const tKey = normalizeClientMatchKey({
      clientId: tariff.clientId,
      clientCUI: tariff.clientCUI,
      clientName: tariff.clientName,
    });
    partnerRow =
      allPartners.find((p: any) => {
        const pKey = normalizeClientMatchKey({
          clientId: p.id,
          clientCUI: p.cui,
          clientName: p.name,
        });
        return (
          (tKey.cuiKey && pKey.cuiKey && tKey.cuiKey === pKey.cuiKey) ||
          (tKey.nameKey && pKey.nameKey && tKey.nameKey === pKey.nameKey)
        );
      }) || null;
  }

  if (!partnerRow && tariff.clientName) {
    const rawCui = String(tariff.clientCUI || "").trim();
    const isForeign =
      /^[A-Z]{2}/i.test(rawCui) && !/^RO/i.test(rawCui);
    const [insClient] = await db.insert(clients).values({
      tenantId,
      name: String(tariff.clientName).trim(),
      cui: rawCui || null,
      country: isForeign ? rawCui.slice(0, 2).toUpperCase() : "RO",
      currency: input.tariffCurrency,
      isSupplier: 0,
      isActive: 1,
    });
    const insertedClientId = Number((insClient as any)?.insertId || 0);
    if (insertedClientId > 0) {
      const [created] = await db
        .select()
        .from(clients)
        .where(
          and(eq(clients.id, insertedClientId), eq(clients.tenantId, tenantId))
        )
        .limit(1);
      partnerRow = created || null;
    }
  }

  const resolvedPartnerId: number | null = partnerRow?.id
    ? Number(partnerRow.id)
    : null;

  // 2. Resolve or create parent base contract
  let parentContract: any = null;
  const requestedParentId =
    input.parentContractId ??
    (tariff.contractId ? Number(tariff.contractId) : null);

  if (requestedParentId) {
    const [foundParent] = await db
      .select()
      .from(contracts)
      .where(
        and(
          eq(contracts.id, Number(requestedParentId)),
          eq(contracts.tenantId, tenantId)
        )
      )
      .limit(1);
    if (!foundParent) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Contractul de bază selectat nu aparține firmei curente.",
      });
    }
    parentContract = foundParent;
  }

  const parsedFromRef = parseContractRefNumberAndDate(tariff.contractRef);
  const rawBaseNum = String(
    input.baseContractNumber ||
      parentContract?.number ||
      parsedFromRef.number ||
      ""
  ).trim();
  const rawBaseDate = normalizeIsoDate(
    input.baseContractDate ||
      parentContract?.date ||
      parsedFromRef.dateIso ||
      addendumDateIso,
    addendumDateIso
  );

  if (!parentContract) {
    if (!rawBaseNum) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Selectează un contract existent sau introdu numărul contractului de bază.",
      });
    }

    // Check if base contract with same number already exists for this tenant & partner
    const candidateContracts = await db
      .select()
      .from(contracts)
      .where(
        and(
          eq(contracts.tenantId, tenantId),
          eq(contracts.type, "contract"),
          eq(contracts.number, rawBaseNum)
        )
      );

    parentContract =
      candidateContracts.find(
        (c: any) =>
          !resolvedPartnerId ||
          !c.partnerId ||
          Number(c.partnerId) === resolvedPartnerId
      ) || null;

    if (!parentContract) {
      const prevTotalVal = (
        Math.round(input.previousQuantity * input.previousUnitPrice * 100) / 100
      ).toFixed(2);
      const baseTitle =
        lang === "en"
          ? `Service Agreement No. ${rawBaseNum} — ${tariff.clientName}`
          : `Contract Prestări Servicii Nr. ${rawBaseNum} — ${tariff.clientName}`;

      const [insParent] = await db.insert(contracts).values({
        tenantId,
        partnerId: resolvedPartnerId,
        parentContractId: null,
        type: "contract",
        title: baseTitle.slice(0, 255),
        number: rawBaseNum.slice(0, 100),
        date: rawBaseDate,
        validFrom: rawBaseDate,
        value: prevTotalVal,
        currency: input.tariffCurrency,
        status: "activ",
        language: lang,
        notes:
          lang === "en"
            ? "Base agreement registered automatically when issuing subscription addendum."
            : "Contract de bază înregistrat automat la emiterea Actului Adițional de tarif.",
      });
      const newParentId = Number((insParent as any)?.insertId || 0);

      await db.insert(contractLogs).values({
        tenantId,
        contractId: newParentId,
        userId: userInfo?.id || null,
        userName: userInfo?.name || userInfo?.email || "Utilizator",
        actionType: "creare",
        explanation:
          "Contract de bază înregistrat în Bibliotecă la emiterea Actului Adițional de abonament",
        details: JSON.stringify({
          number: rawBaseNum,
          date: rawBaseDate,
          partnerId: resolvedPartnerId,
          tariffId: input.tariffId,
        }),
      });

      parentContract = {
        id: newParentId,
        number: rawBaseNum,
        date: rawBaseDate,
        partnerId: resolvedPartnerId,
      };
    }
  }

  const resolvedParentId = Number(parentContract.id);
  const resolvedBaseNumber = String(parentContract.number || rawBaseNum);
  const resolvedBaseDate = String(parentContract.date || rawBaseDate);

  // 3. Resolve addendum number (AA-1, AA-2, ...)
  let resolvedAddendumNumber = String(input.addendumNumber || "").trim();
  if (!resolvedAddendumNumber) {
    const existingAddendums = await db
      .select({ number: contracts.number })
      .from(contracts)
      .where(
        and(
          eq(contracts.tenantId, tenantId),
          eq(contracts.parentContractId, resolvedParentId),
          eq(contracts.type, "act_aditional")
        )
      );
    resolvedAddendumNumber = computeNextAddendumNumber(
      existingAddendums.map((r: any) => String(r.number || ""))
    );
  }

  // 4. Load Prestator (`tenants`) details
  const [tenantRow] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const settings = parseSettingsJson(tenantRow?.settings);
  const rawTenantCui = String(
    tenantRow?.cui || settings.cui || settings.fiscalCode || ""
  ).trim();
  const formattedTenantCui =
    rawTenantCui &&
    /^\d{2,10}$/.test(rawTenantCui) &&
    (settings.isVatPayer === true || settings.tva === true)
      ? `RO${rawTenantCui}`
      : rawTenantCui || "—";
  const bankMeta = resolveTenantBankMeta(settings, input.billingCurrency);
  const supplierAddress =
    [
      tenantRow?.address || settings.address,
      settings.city,
      settings.county,
    ]
      .filter(Boolean)
      .join(", ") || "România";
  const legalRep =
    String(
      settings.legalRepresentative ||
        settings.administrator ||
        settings.representativeName ||
        userInfo?.name ||
        "Administrator"
    ).trim() || "Administrator";

  const beneficiaryName = String(
    partnerRow?.name || tariff.clientName || "Beneficiar"
  ).trim();
  const beneficiaryCui = String(
    partnerRow?.cui || tariff.clientCUI || "—"
  ).trim();
  const beneficiaryRegCom = String(partnerRow?.regCom || "—").trim();
  const beneficiaryAddress =
    [partnerRow?.address, partnerRow?.city, partnerRow?.country]
      .filter(Boolean)
      .join(", ") || "România";

  const prevServiceName =
    String(input.previousServiceName || tariff.serviceName || "").trim() ||
    input.newServiceName.trim();

  const contentHtml = buildTariffAddendumHtml({
    language: lang,
    addendumNumber: resolvedAddendumNumber,
    addendumDate: addendumDateIso,
    effectiveDate: effectiveDateIso,
    baseContractNumber: resolvedBaseNumber,
    baseContractDate: resolvedBaseDate,
    supplier: {
      name: String(
        tenantRow?.name || settings.companyName || "Prestator"
      ).trim(),
      cui: formattedTenantCui,
      regCom: String(settings.regCom || settings.nrRegCom || "—").trim(),
      address: supplierAddress,
      iban: bankMeta.iban,
      bank: bankMeta.bank,
      legalRep,
    },
    beneficiary: {
      name: beneficiaryName,
      cui: beneficiaryCui,
      regCom: beneficiaryRegCom,
      address: beneficiaryAddress,
    },
    previousServiceName: prevServiceName,
    newServiceName: input.newServiceName.trim(),
    previousQuantity: Number(input.previousQuantity) || 1,
    newQuantity: Number(input.newQuantity) || 1,
    unit: input.unit.trim() || "buc",
    previousUnitPrice: Number(input.previousUnitPrice) || 0,
    newUnitPrice: Number(input.newUnitPrice) || 0,
    tariffCurrency: input.tariffCurrency,
    billingCurrency: input.billingCurrency,
    vatRate: Number(input.vatRate ?? 21),
    reason: input.reason ? input.reason.trim() : null,
  });

  const prevTotal =
    Math.round(
      (Number(input.previousQuantity) || 0) *
        (Number(input.previousUnitPrice) || 0) *
        100
    ) / 100;
  const newTotal =
    Math.round(
      (Number(input.newQuantity) || 0) *
        (Number(input.newUnitPrice) || 0) *
        100
    ) / 100;

  const addendumTitle =
    lang === "en"
      ? `Addendum No. ${resolvedAddendumNumber} to Contract No. ${resolvedBaseNumber} — ${beneficiaryName}`
      : `Act Adițional Nr. ${resolvedAddendumNumber} la Contractul Nr. ${resolvedBaseNumber} — ${beneficiaryName}`;

  const [insAddendum] = await db.insert(contracts).values({
    tenantId,
    partnerId: resolvedPartnerId,
    parentContractId: resolvedParentId,
    type: "act_aditional",
    title: addendumTitle.slice(0, 255),
    number: resolvedAddendumNumber.slice(0, 100),
    date: addendumDateIso,
    validFrom: effectiveDateIso,
    validUntil: null,
    value: newTotal.toFixed(2),
    currency: input.tariffCurrency,
    status: "activ",
    language: lang,
    contentHtml,
    notes: input.reason ? input.reason.trim() : null,
  });

  const addendumId = Number((insAddendum as any)?.insertId || 0);

  const auditExplanation =
    input.reason?.trim() ||
    `Act Adițional Nr. ${resolvedAddendumNumber} emis din Tarife Abonamente (${input.previousQuantity} × ${formatMoney(input.previousUnitPrice)} ${input.tariffCurrency} → ${input.newQuantity} × ${formatMoney(input.newUnitPrice)} ${input.tariffCurrency}, în vigoare de la ${formatDisplayDate(effectiveDateIso, "ro")})`;

  const auditDetailsJson = JSON.stringify({
    addendumId,
    addendumNumber: resolvedAddendumNumber,
    parentContractId: resolvedParentId,
    baseContractNumber: resolvedBaseNumber,
    effectiveDate: effectiveDateIso,
    tariffId: input.tariffId,
    before: {
      serviceName: prevServiceName,
      quantity: input.previousQuantity,
      unit: input.unit,
      unitPrice: input.previousUnitPrice,
      totalNet: prevTotal,
      currency: input.tariffCurrency,
    },
    after: {
      serviceName: input.newServiceName.trim(),
      quantity: input.newQuantity,
      unit: input.unit.trim(),
      unitPrice: input.newUnitPrice,
      totalNet: newTotal,
      currency: input.tariffCurrency,
      billingCurrency: input.billingCurrency,
      vatRate: input.vatRate,
    },
    reason: input.reason?.trim() || null,
  });

  await db.insert(contractLogs).values({
    tenantId,
    contractId: addendumId,
    userId: userInfo?.id || null,
    userName: userInfo?.name || userInfo?.email || "Utilizator",
    actionType: "act_aditional",
    explanation: auditExplanation,
    details: auditDetailsJson,
  });

  await db.insert(contractLogs).values({
    tenantId,
    contractId: resolvedParentId,
    userId: userInfo?.id || null,
    userName: userInfo?.name || userInfo?.email || "Utilizator",
    actionType: "act_aditional",
    explanation: auditExplanation,
    details: auditDetailsJson,
  });

  // 5. Update `clientSubscriptionTariffs` when `applyToTariff !== false`
  if (input.applyToTariff !== false) {
    const updatedContractRef =
      lang === "en"
        ? `Contract No. ${resolvedBaseNumber} dated ${formatDisplayDate(resolvedBaseDate, "en")}`
        : `Contract Nr. ${resolvedBaseNumber} din data de ${formatDisplayDate(resolvedBaseDate, "ro")}`;

    await db.execute(sql`
      UPDATE clientSubscriptionTariffs
      SET clientId = ${resolvedPartnerId ?? tariff.clientId ?? null},
          serviceName = ${input.newServiceName.trim()},
          quantity = ${input.newQuantity},
          unit = ${input.unit.trim() || "buc"},
          unitPrice = ${input.newUnitPrice},
          tariffCurrency = ${input.tariffCurrency},
          billingCurrency = ${input.billingCurrency},
          vatRate = ${input.vatRate},
          contractId = ${resolvedParentId},
          contractRef = ${tariff.contractRef ? String(tariff.contractRef) : updatedContractRef}
      WHERE id = ${input.tariffId}
        AND tenantId = ${tenantId}
    `);
  } else {
    await db.execute(sql`
      UPDATE clientSubscriptionTariffs
      SET contractId = ${resolvedParentId}
      WHERE id = ${input.tariffId}
        AND tenantId = ${tenantId}
    `);
  }

  return {
    addendumId,
    parentContractId: resolvedParentId,
    addendumNumber: resolvedAddendumNumber,
    baseContractNumber: resolvedBaseNumber,
    pdfUrl: `/api/pdf/contract/${addendumId}`,
  };
}

// ─── Structured HTML -> PDFKit Block Parser ──────────────────────────────────

type ParsedPdfBlock =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "bullet"; text: string }
  | { kind: "table"; rows: Array<{ isHeader: boolean; cells: string[] }> };

function stripInlineTagsToPlainText(htmlFragment: string): string {
  const withBreaks = htmlFragment
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(withBreaks)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function parseContractHtmlToPdfBlocks(rawHtml: string): ParsedPdfBlock[] {
  if (!rawHtml) return [];
  let cleaned = String(rawHtml)
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(
      /<div[^>]*data-pdf-skip-header=["']1["'][^>]*>[\s\S]*?<\/div>/gi,
      ""
    );

  const blocks: ParsedPdfBlock[] = [];
  const tokenRegex =
    /(<table[\s\S]*?<\/table>|<h[1-4][^>]*>[\s\S]*?<\/h[1-4]>|<li[^>]*>[\s\S]*?<\/li>|<p[^>]*>[\s\S]*?<\/p>)/gi;

  let lastIdx = 0;
  let match: RegExpExecArray | null;

  const pushFallbackText = (chunk: string) => {
    const txt = stripInlineTagsToPlainText(chunk);
    if (!txt) return;
    for (const line of txt.split(/\n{2,}/)) {
      const trimmed = line.trim();
      if (trimmed) blocks.push({ kind: "paragraph", text: trimmed });
    }
  };

  while ((match = tokenRegex.exec(cleaned)) !== null) {
    if (match.index > lastIdx) {
      pushFallbackText(cleaned.slice(lastIdx, match.index));
    }
    const token = match[0];
    lastIdx = match.index + token.length;

    if (/^<table/i.test(token)) {
      const rows: Array<{ isHeader: boolean; cells: string[] }> = [];
      const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
      let trMatch: RegExpExecArray | null;
      while ((trMatch = trRe.exec(token)) !== null) {
        const trInner = trMatch[1];
        const cells: string[] = [];
        let hasTh = false;
        const cellRe = /<(th|td)[^>]*>([\s\S]*?)<\/\1>/gi;
        let cellMatch: RegExpExecArray | null;
        while ((cellMatch = cellRe.exec(trInner)) !== null) {
          if (cellMatch[1].toLowerCase() === "th") hasTh = true;
          cells.push(stripInlineTagsToPlainText(cellMatch[2]));
        }
        if (cells.length > 0) {
          rows.push({ isHeader: hasTh, cells });
        }
      }
      if (rows.length > 0) {
        blocks.push({ kind: "table", rows });
      }
    } else if (/^<h[1-4]/i.test(token)) {
      const txt = stripInlineTagsToPlainText(token);
      if (txt) blocks.push({ kind: "heading", text: txt });
    } else if (/^<li/i.test(token)) {
      const txt = stripInlineTagsToPlainText(token);
      if (txt) blocks.push({ kind: "bullet", text: txt });
    } else {
      const txt = stripInlineTagsToPlainText(token);
      if (txt) blocks.push({ kind: "paragraph", text: txt });
    }
  }

  if (lastIdx < cleaned.length) {
    pushFallbackText(cleaned.slice(lastIdx));
  }

  return blocks;
}

function parseSignatureDataUrl(val?: string | null): Buffer | null {
  if (!val) return null;
  try {
    const trimmed = String(val).trim();
    const m = trimmed.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/s);
    const b64 = m ? m[1] : trimmed;
    if (b64.length > 60) {
      return Buffer.from(b64, "base64");
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Generates an executive A4 PDF buffer for any tenant `contracts` record (`contract` or `act_aditional`),
 * supporting Romanian diacritics (`Roboto-Regular` / `Roboto-Bold`), comparative tariff tables, and dual signatures.
 */
export async function generateContractOrAddendumPdfBuffer(
  db: any,
  tenantId: number,
  contractId: number
): Promise<{ buffer: Buffer; filename: string }> {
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
      language: contracts.language,
      contentHtml: contracts.contentHtml,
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
    })
    .from(contracts)
    .leftJoin(
      clients,
      and(eq(contracts.partnerId, clients.id), eq(clients.tenantId, tenantId))
    )
    .where(and(eq(contracts.id, contractId), eq(contracts.tenantId, tenantId)))
    .limit(1);

  if (!contract) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Documentul contractual nu a fost găsit.",
    });
  }

  let parentContract: { number: string; date: string; title: string } | null =
    null;
  if (contract.parentContractId) {
    const [pRow] = await db
      .select({
        number: contracts.number,
        date: contracts.date,
        title: contracts.title,
      })
      .from(contracts)
      .where(
        and(
          eq(contracts.id, Number(contract.parentContractId)),
          eq(contracts.tenantId, tenantId)
        )
      )
      .limit(1);
    parentContract = pRow || null;
  }

  const [tenantRow] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  const settings = parseSettingsJson(tenantRow?.settings);
  const isEn = String(contract.language || "ro") === "en";
  const lang: "ro" | "en" = isEn ? "en" : "ro";

  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 42, bottom: 48, left: 44, right: 44 },
    autoFirstPage: true,
    bufferPages: true,
  });

  const fonts = attachSafeRobotoFonts(doc);
  const chunks: Buffer[] = [];
  const bufferPromise = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const leftX = 44;
  const pageW = doc.page.width - 88;
  const pageBottom = doc.page.height - 54;

  const NAVY = "#1e3a8a";
  const TEXT_DARK = "#0f172a";
  const TEXT_MUTED = "#475569";
  const BORDER = "#cbd5e1";
  const SURFACE = "#f8fafc";

  // 1. Corporate Prestator Header Card
  const supplierName = String(
    tenantRow?.name || settings.companyName || "Prestator"
  ).trim();
  const rawSupCui = String(
    tenantRow?.cui || settings.cui || settings.fiscalCode || "—"
  ).trim();
  const supRegCom = String(settings.regCom || settings.nrRegCom || "—").trim();
  const supAddr =
    [tenantRow?.address || settings.address, settings.city, settings.county]
      .filter(Boolean)
      .join(", ") || "România";
  const bankMeta = resolveTenantBankMeta(settings, contract.currency || "RON");

  doc.rect(leftX, 38, pageW, 68).fill(SURFACE);
  doc.rect(leftX, 38, 4, 68).fill(NAVY);
  doc
    .rect(leftX, 38, pageW, 68)
    .lineWidth(0.5)
    .strokeColor(BORDER)
    .stroke();

  doc
    .font(fonts.bold)
    .fontSize(12.5)
    .fillColor(NAVY)
    .text(supplierName, leftX + 14, 46, { width: pageW - 24 });

  doc
    .font(fonts.reg)
    .fontSize(8)
    .fillColor(TEXT_MUTED)
    .text(
      `CUI / CIF: ${rawSupCui}  •  Reg. Com.: ${supRegCom}`,
      leftX + 14,
      64,
      { width: pageW - 24 }
    )
    .text(`Sediu: ${supAddr}`, leftX + 14, 76, { width: pageW - 24 });

  if (bankMeta.iban) {
    doc.text(
      `IBAN: ${bankMeta.iban}${bankMeta.bank ? ` (${bankMeta.bank})` : ""}`,
      leftX + 14,
      88,
      { width: pageW - 24 }
    );
  }

  // 2. Document Title Block
  let curY = 120;
  const isAddendum = contract.type === "act_aditional";

  let mainHeading: string;
  if (isAddendum) {
    mainHeading = isEn
      ? `ADDENDUM NO. ${contract.number}`
      : `ACT ADIȚIONAL NR. ${contract.number}`;
    if (parentContract?.number) {
      mainHeading += isEn
        ? ` TO CONTRACT NO. ${parentContract.number}`
        : ` LA CONTRACTUL NR. ${parentContract.number}`;
    }
  } else if (contract.type === "pv_receptie") {
    mainHeading = `PROCES VERBAL DE RECEPȚIE NR. ${contract.number}`;
  } else {
    mainHeading = isEn
      ? `CONTRACT NO. ${contract.number}`
      : `CONTRACT NR. ${contract.number}`;
  }

  doc
    .font(fonts.bold)
    .fontSize(14)
    .fillColor(NAVY)
    .text(mainHeading, leftX, curY, { width: pageW, align: "center" });
  curY = doc.y + 4;

  const subMetaParts: string[] = [];
  if (isAddendum && parentContract?.date) {
    subMetaParts.push(
      isEn
        ? `Base Contract Date: ${formatDisplayDate(parentContract.date, lang)}`
        : `Data contractului de bază: ${formatDisplayDate(parentContract.date, lang)}`
    );
  }
  subMetaParts.push(
    isEn
      ? `Date: ${formatDisplayDate(contract.date, lang)}`
      : `Data încheierii: ${formatDisplayDate(contract.date, lang)}`
  );
  if (contract.validFrom) {
    subMetaParts.push(
      isEn
        ? `Effective from: ${formatDisplayDate(contract.validFrom, lang)}`
        : `În vigoare de la: ${formatDisplayDate(contract.validFrom, lang)}`
    );
  }

  doc
    .font(fonts.reg)
    .fontSize(8.8)
    .fillColor(TEXT_MUTED)
    .text(subMetaParts.join("   •   "), leftX, curY, {
      width: pageW,
      align: "center",
    });
  curY = doc.y + 12;

  doc
    .moveTo(leftX, curY)
    .lineTo(leftX + pageW, curY)
    .lineWidth(0.8)
    .strokeColor(NAVY)
    .stroke();
  curY += 14;

  // 3. Parse & Render Body Sections + Comparative Tariff Table
  const rawHtml =
    (contract.contentHtml || "")
      .replace(/\{\{contract\.number\}\}/g, String(contract.number || ""))
      .replace(
        /\{\{contract\.date\}\}/g,
        formatDisplayDate(contract.date, lang)
      )
      .replace(/\{\{supplier\.name\}\}/g, supplierName)
      .replace(
        /\{\{client\.name\}\}/g,
        String(contract.partnerName || "Beneficiar")
      ) || "";

  const blocks = parseContractHtmlToPdfBlocks(rawHtml);

  if (blocks.length === 0) {
    const fallbackParagraph =
      contract.notes ||
      (isEn
        ? `Commercial document between ${supplierName} and ${contract.partnerName || "Client"}. Value: ${contract.value || "0.00"} ${contract.currency || "EUR"}.`
        : `Document comercial încheiat între ${supplierName} și ${contract.partnerName || "Beneficiar"}. Valoare: ${contract.value || "0.00"} ${contract.currency || "EUR"}.`);
    blocks.push({ kind: "paragraph", text: fallbackParagraph });
  }

  for (const blk of blocks) {
    if (blk.kind === "heading") {
      const h = doc
        .font(fonts.bold)
        .fontSize(10.5)
        .heightOfString(blk.text, { width: pageW });
      if (curY + h + 24 > pageBottom) {
        doc.addPage();
        curY = 44;
      }
      curY += 4;
      doc
        .font(fonts.bold)
        .fontSize(10.5)
        .fillColor(NAVY)
        .text(blk.text, leftX, curY, { width: pageW });
      curY = doc.y + 6;
    } else if (blk.kind === "paragraph") {
      const h = doc
        .font(fonts.reg)
        .fontSize(9.2)
        .heightOfString(blk.text, { width: pageW, lineGap: 2.5 });
      if (curY + h > pageBottom) {
        doc.addPage();
        curY = 44;
      }
      doc
        .font(fonts.reg)
        .fontSize(9.2)
        .fillColor(TEXT_DARK)
        .text(blk.text, leftX, curY, {
          width: pageW,
          lineGap: 2.5,
          align: "justify",
        });
      curY = doc.y + 7;
    } else if (blk.kind === "bullet") {
      const bulletText = `•  ${blk.text}`;
      const h = doc
        .font(fonts.reg)
        .fontSize(9)
        .heightOfString(bulletText, { width: pageW - 12, lineGap: 2 });
      if (curY + h > pageBottom) {
        doc.addPage();
        curY = 44;
      }
      doc
        .font(fonts.reg)
        .fontSize(9)
        .fillColor(TEXT_DARK)
        .text(bulletText, leftX + 8, curY, {
          width: pageW - 12,
          lineGap: 2,
        });
      curY = doc.y + 5;
    } else if (blk.kind === "table") {
      const maxCols = Math.max(
        1,
        ...blk.rows.map((r) => Math.max(1, r.cells.length))
      );
      const ratios =
        maxCols === 3
          ? [0.3, 0.35, 0.35]
          : Array.from({ length: maxCols }, () => 1 / maxCols);
      const colWidths = ratios.map((r) => Math.floor(r * pageW));
      colWidths[colWidths.length - 1] =
        pageW - colWidths.slice(0, -1).reduce((a, b) => a + b, 0);

      curY += 3;
      for (let rIdx = 0; rIdx < blk.rows.length; rIdx++) {
        const row = blk.rows[rIdx];
        const isHeader = row.isHeader || rIdx === 0;
        let maxCellH = 14;

        for (let cIdx = 0; cIdx < maxCols; cIdx++) {
          const cellText = row.cells[cIdx] || "";
          const useBold = isHeader || (maxCols === 3 && cIdx === 2);
          doc.font(useBold ? fonts.bold : fonts.reg).fontSize(8.6);
          const ch = doc.heightOfString(cellText, {
            width: Math.max(30, colWidths[cIdx] - 12),
            lineGap: 1.5,
          });
          if (ch > maxCellH) maxCellH = ch;
        }

        const rowH = Math.ceil(maxCellH) + 12;
        if (curY + rowH > pageBottom) {
          doc.addPage();
          curY = 44;
        }

        if (isHeader) {
          doc.rect(leftX, curY, pageW, rowH).fill("#eff6ff");
        } else if (rIdx % 2 === 0) {
          doc.rect(leftX, curY, pageW, rowH).fill("#f8fafc");
        }

        let cellX = leftX;
        for (let cIdx = 0; cIdx < maxCols; cIdx++) {
          const cw = colWidths[cIdx];
          const cellText = row.cells[cIdx] || "";
          const useBold =
            isHeader || cIdx === 0 || (maxCols === 3 && cIdx === 2);
          const color = isHeader
            ? NAVY
            : maxCols === 3 && cIdx === 2
              ? "#0f172a"
              : TEXT_DARK;

          doc
            .rect(cellX, curY, cw, rowH)
            .lineWidth(0.5)
            .strokeColor(BORDER)
            .stroke();

          doc
            .font(useBold ? fonts.bold : fonts.reg)
            .fontSize(8.6)
            .fillColor(color)
            .text(cellText, cellX + 6, curY + 6, {
              width: Math.max(24, cw - 12),
              lineGap: 1.5,
            });

          cellX += cw;
        }

        curY += rowH;
      }
      curY += 10;
    }
  }

  // 4. Dual Signature Block at Bottom (`PRESTATOR` / `BENEFICIAR`)
  const sigBoxH = 98;
  curY += 12;
  if (curY + sigBoxH > pageBottom) {
    doc.addPage();
    curY = 52;
  }

  const boxW = Math.floor((pageW - 20) / 2);
  const rightBoxX = leftX + boxW + 20;

  doc.rect(leftX, curY, boxW, sigBoxH).fill(SURFACE);
  doc
    .rect(leftX, curY, boxW, sigBoxH)
    .lineWidth(0.5)
    .strokeColor(BORDER)
    .stroke();

  doc.rect(rightBoxX, curY, boxW, sigBoxH).fill(SURFACE);
  doc
    .rect(rightBoxX, curY, boxW, sigBoxH)
    .lineWidth(0.5)
    .strokeColor(BORDER)
    .stroke();

  doc
    .font(fonts.bold)
    .fontSize(8.5)
    .fillColor(NAVY)
    .text(isEn ? "SERVICE PROVIDER" : "PRESTATOR", leftX + 12, curY + 10, {
      width: boxW - 24,
    })
    .text(
      isEn ? "CLIENT / BENEFICIARY" : "BENEFICIAR",
      rightBoxX + 12,
      curY + 10,
      { width: boxW - 24 }
    );

  doc
    .font(fonts.bold)
    .fontSize(8.5)
    .fillColor(TEXT_DARK)
    .text(supplierName, leftX + 12, curY + 23, {
      width: boxW - 24,
      ellipsis: true,
    })
    .text(
      String(contract.partnerName || (isEn ? "Client" : "Beneficiar")),
      rightBoxX + 12,
      curY + 23,
      { width: boxW - 24, ellipsis: true }
    );

  const suppSigBuf = parseSignatureDataUrl(contract.supplierSignature);
  if (suppSigBuf) {
    try {
      doc.image(suppSigBuf, leftX + 12, curY + 38, { fit: [175, 42] });
      doc
        .font(fonts.bold)
        .fontSize(6.5)
        .fillColor("#059669")
        .text(
          isEn ? "Digitally Signed" : "Semnat electronic / olograf",
          leftX + 12,
          curY + 83
        );
    } catch {
      doc
        .font(fonts.reg)
        .fontSize(7.5)
        .fillColor(TEXT_MUTED)
        .text(
          isEn ? "Authorized Signature" : "Semnătura reprezentantului legal",
          leftX + 12,
          curY + 78
        );
    }
  } else if (
    contract.signatureType === "digital" &&
    contract.digitalSignatureMetadata
  ) {
    doc.rect(leftX + 12, curY + 40, boxW - 24, 42).fill("#f0fdf4");
    doc
      .rect(leftX + 12, curY + 40, boxW - 24, 42)
      .lineWidth(0.5)
      .strokeColor("#86efac")
      .stroke();
    doc
      .font(fonts.bold)
      .fontSize(7)
      .fillColor("#15803d")
      .text("SEMNĂTURĂ ELECTRONICĂ eIDAS", leftX + 18, curY + 47);
    doc
      .font(fonts.reg)
      .fontSize(6.5)
      .fillColor("#166534")
      .text(
        `Data: ${contract.signedAt || contract.date}`,
        leftX + 18,
        curY + 59
      );
  } else {
    doc
      .moveTo(leftX + 12, curY + 74)
      .lineTo(leftX + boxW - 24, curY + 74)
      .lineWidth(0.4)
      .strokeColor("#94a3b8")
      .stroke();
    doc
      .font(fonts.reg)
      .fontSize(7.2)
      .fillColor(TEXT_MUTED)
      .text(
        isEn ? "Authorized Signature" : "Semnătura reprezentantului legal",
        leftX + 12,
        curY + 78
      );
  }

  const clientSigBuf = parseSignatureDataUrl(contract.clientSignature);
  if (clientSigBuf) {
    try {
      doc.image(clientSigBuf, rightBoxX + 12, curY + 38, { fit: [175, 42] });
      doc
        .font(fonts.bold)
        .fontSize(6.5)
        .fillColor("#059669")
        .text(
          isEn ? "Digitally Signed" : "Semnat electronic / olograf",
          rightBoxX + 12,
          curY + 83
        );
    } catch {
      doc
        .font(fonts.reg)
        .fontSize(7.5)
        .fillColor(TEXT_MUTED)
        .text(
          isEn ? "Authorized Signature" : "Semnătura reprezentantului legal",
          rightBoxX + 12,
          curY + 78
        );
    }
  } else {
    doc
      .moveTo(rightBoxX + 12, curY + 74)
      .lineTo(rightBoxX + boxW - 24, curY + 74)
      .lineWidth(0.4)
      .strokeColor("#94a3b8")
      .stroke();
    doc
      .font(fonts.reg)
      .fontSize(7.2)
      .fillColor(TEXT_MUTED)
      .text(
        isEn ? "Authorized Signature" : "Semnătura reprezentantului legal",
        rightBoxX + 12,
        curY + 78
      );
  }

  // 5. Page Footers (zero bottom margin temporarily so PDFKit never spawns an extra blank page)
  const pageRange = doc.bufferedPageRange();
  for (let p = 0; p < pageRange.count; p++) {
    doc.switchToPage(pageRange.start + p);
    const prevBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc
      .font(fonts.reg)
      .fontSize(7.2)
      .fillColor("#94a3b8")
      .text(
        `${supplierName}  •  ${isAddendum ? (isEn ? "Addendum" : "Act Adițional") : "Contract"} ${contract.number}  •  ${isEn ? "Page" : "Pagina"} ${p + 1} / ${pageRange.count}`,
        leftX,
        doc.page.height - 28,
        { width: pageW, align: "center", lineBreak: false }
      );
    doc.page.margins.bottom = prevBottom;
  }

  doc.end();
  const buffer = await bufferPromise;

  const cleanNumber = String(contract.number || contract.id).replace(
    /[^a-zA-Z0-9_-]+/g,
    "_"
  );
  const prefix = isAddendum ? "Act_Aditional" : "Contract";
  const parentSuffix =
    isAddendum && parentContract?.number
      ? `_Contract_${String(parentContract.number).replace(/[^a-zA-Z0-9_-]+/g, "_")}`
      : "";
  const filename = `${prefix}_${cleanNumber}${parentSuffix}.pdf`;

  return { buffer, filename };
}
