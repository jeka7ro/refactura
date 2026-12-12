import { and, eq, inArray, sql } from "drizzle-orm";
import {
  bankStatements,
  emittedInvoices,
  invoiceArchive,
  reInvoices,
} from "../drizzle/schema";

export type ReconcilableInvoiceTable = "emitted" | "archive" | "reinvoice";

export interface ReconcilableBankTx {
  id: number;
  statementId: number;
  txDate: string;
  currency: string;
  bankName: string;
  direction: "credit" | "debit";
  operationType: string;
  amount: number;
  counterparty?: string | null;
  counterpartyCui?: string | null;
  counterpartyIban?: string | null;
  reference?: string | null;
  rawDescription?: string | null;
}

export interface ReconcilableInvoice {
  table: ReconcilableInvoiceTable;
  id: number;
  direction: "in" | "out";
  invoiceNumber: string;
  series?: string | null;
  partnerName?: string | null;
  partnerCui?: string | null;
  issueDate?: string | null;
  dueDate?: string | null;
  total: number;
  currency: string;
  status: string;
  spvIndex?: string | null;
  spvStatus?: string | null;
}

export interface BankInvoiceMatchCandidate {
  transactionId: number;
  statementId: number;
  txDate: string;
  bankName: string;
  amount: number;
  currency: string;
  invoiceTable: ReconcilableInvoiceTable;
  invoiceId: number;
  invoiceNumber: string;
  invoiceDirection: "in" | "out";
  matchReason: "invoice_number" | "cui_and_amount" | "partner_and_amount";
  confidence: number;
}

export interface InvoiceBankPaymentInfo {
  statementId: number;
  transactionId: number;
  txDate: string;
  bankName: string;
  amount: number;
  currency: string;
  matchReason: string;
  autoMarkedPaid: boolean;
  fxDiffRon?: number | null;
  fxSagaAccount?: "665" | "765" | null;
  groupMatchId?: string | null;
  groupInvoiceCount?: number;
}

export interface MatchedInvoiceSummaryItem {
  invoiceTable: ReconcilableInvoiceTable;
  invoiceId: number;
  invoiceNumber: string;
  amount: number;
  currency: string;
}

export interface TransactionMatchedInvoiceInfo {
  invoiceTable: ReconcilableInvoiceTable;
  invoiceId: number;
  invoiceNumber: string;
  direction: "in" | "out";
  autoMarkedPaid: boolean;
  invoiceCount?: number;
  matchedInvoices?: MatchedInvoiceSummaryItem[];
  fxDiffRon?: number | null;
  fxSagaAccount?: "665" | "765" | null;
}

const LEGAL_SUFFIX_WORDS = new Set([
  "SC",
  "SRL",
  "SA",
  "SRLD",
  "PFA",
  "II",
  "IF",
  "INTREPRINDERE",
  "INDIVIDUALA",
  "FAMILIALA",
  "SOCIETATEA",
  "COMERCIALA",
  "PERSOANA",
  "FIZICA",
  "AUTORIZATA",
  "COMPANY",
  "CORP",
  "INC",
  "LTD",
  "LIMITED",
  "GMBH",
  "AG",
  "BV",
  "NV",
  "SARL",
  "SAS",
  "SPA",
  "SRO",
  "KFT",
  "EOOD",
  "OOD",
  "AB",
  "OY",
  "PLC",
]);

const GENERIC_PARTNER_WORDS = new Set([
  "ROMANIA",
  "ROMANE",
  "ROMANA",
  "BUCURESTI",
  "CENTRAL",
  "NATIONALA",
  "COMPANIA",
  "GROUP",
  "GRUP",
  "HOLDING",
  "SERVICES",
  "SERVICII",
  "SOLUTIONS",
  "SOLUTION",
  "ONLINE",
  "STORE",
  "SHOP",
  "RETAIL",
  "BUSINESS",
  "MANAGEMENT",
  "DISTRIBUTION",
  "DISTRIBUTIE",
  "INTERNATIONAL",
  "LOGISTICS",
  "LOGISTIC",
  "TRANS",
  "TRANSPORT",
  "TRANSPORTURI",
  "TRADING",
  "TRADE",
  "INVEST",
  "CONSTRUCT",
  "DESIGN",
  "PRO",
  "PLUS",
  "EURO",
  "EU",
]);

const NON_INVOICE_TX_REGEX =
  /\b(?:restituire\s+imprumut|acordare\s+imprumut|conform\s+imprumut|imrumut|creditare\s+societate|creditare\s+firma|aport\s+capital|dividende|plata\s+dividende|salariu|salarii|lichidare\s+salariu|avans\s+salariu|alimentare\s+cont|depunere\s+numerar|retragere\s+numerar|constituire\s+depozit|lichidare\s+depozit)\b/i;

const EXPLICIT_INVOICE_HINT_REGEX =
  /\b(?:fact(?:ura|urii|uri)?|fcat|fct|inv(?:oice)?|ff)\b/i;

export function stripDiacritics(input?: string | null): string {
  return String(input || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[șş]/gi, "s")
    .replace(/[țţ]/gi, "t")
    .replace(/[ăâ]/gi, "a")
    .replace(/[î]/gi, "i");
}

export function normalizeReconciliationCurrency(cur?: string | null): string {
  const c = String(cur || "RON").trim().toUpperCase();
  if (!c || c === "LEI") return "RON";
  return c;
}

export function normalizeIsoDate(raw?: string | null): string | null {
  if (!raw) return null;
  const s = String(raw).trim();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = s.match(/^(\d{2})[./-](\d{2})[./-](\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  return null;
}

export function diffDaysBetweenIso(txIso: string | null, invIso: string | null): number | null {
  if (!txIso || !invIso) return null;
  const txMs = Date.parse(`${txIso}T00:00:00Z`);
  const invMs = Date.parse(`${invIso}T00:00:00Z`);
  if (!Number.isFinite(txMs) || !Number.isFinite(invMs)) return null;
  return Math.round((txMs - invMs) / 86_400_000);
}

export function normalizeFiscalCui(raw?: string | null): string {
  const clean = stripDiacritics(raw)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (!clean) return "";
  const withoutRo = clean.replace(/^RO(?=\d)/, "");
  if (/^0+$/.test(withoutRo)) return "";
  return withoutRo.length >= 4 ? withoutRo : "";
}

function extractPartnerTokens(name?: string | null): {
  allTokens: string[];
  distinctiveTokens: string[];
} {
  const raw = stripDiacritics(name)
    .toUpperCase()
    .replace(/\bS\s*\.\s*R\s*\.\s*L\s*\.?\b/g, " SRL ")
    .replace(/\bS\s*\.\s*A\s*\.?\b/g, " SA ")
    .replace(/\bS\s*\.\s*C\s*\.?\b/g, " SC ")
    .replace(/\bP\s*\.\s*F\s*\.\s*A\s*\.?\b/g, " PFA ")
    .replace(/\bI\s*\.\s*I\s*\.?\b/g, " II ");

  const parts = raw
    .split(/[^A-Z0-9]+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 2 && !LEGAL_SUFFIX_WORDS.has(p) && !/^\d+$/.test(p));

  const uniqueAll = Array.from(new Set(parts));
  const distinctive = uniqueAll.filter(
    (t) => t.length >= 3 && !GENERIC_PARTNER_WORDS.has(t)
  );
  return { allTokens: uniqueAll, distinctiveTokens: distinctive };
}

const GENERIC_POS_COUNTERPARTY_REGEX =
  /^(?:card\s*pos|pos|plata\s+card|cumparare\s+prin\s+pos|tranzactie\s+card|card\s+payment)$/i;

export function isPrepaidOrCardPaidReceivedXml(opts: {
  rawXml?: string | null;
  invoiceNumber?: string | null;
  supplierCui?: string | null;
  issueDate?: string | null;
  dueDate?: string | null;
}): boolean {
  const xml = String(opts.rawXml || "");
  if (!xml || xml.length < 40) return false;

  // Never auto-mark credit notes / stornos
  if (
    /<(?:cbc:)?CreditNote\b/i.test(xml) ||
    /<(?:cbc:)?InvoiceTypeCode[^>]*>\s*381\s*<\//i.test(xml)
  ) {
    return false;
  }

  // 1. UNCL4461 PaymentMeansCode: 48 (Bank card), 54 (Credit card), 55 (Debit card), 10 (Cash / Bon fiscal)
  const pmMatches = xml.match(/<(?:cbc:)?PaymentMeansCode[^>]*>([^<]+)<\/(?:cbc:)?PaymentMeansCode>/gi) || [];
  for (const rawPm of pmMatches) {
    const code = rawPm.replace(/<[^>]+>/g, "").trim();
    if (code === "48" || code === "54" || code === "55" || code === "10") {
      return true;
    }
  }

  // 2. LegalMonetaryTotal PrepaidAmount covering full TaxInclusiveAmount (PayableAmount == 0 while gross > 0)
  const taxIncMatch = xml.match(/<(?:cbc:)?TaxInclusiveAmount[^>]*>([^<]+)<\/(?:cbc:)?TaxInclusiveAmount>/i);
  const prepaidMatch = xml.match(/<(?:cbc:)?PrepaidAmount[^>]*>([^<]+)<\/(?:cbc:)?PrepaidAmount>/i);
  const payableMatch = xml.match(/<(?:cbc:)?PayableAmount[^>]*>([^<]+)<\/(?:cbc:)?PayableAmount>/i);
  if (taxIncMatch && prepaidMatch && payableMatch) {
    const gross = parseFloat(taxIncMatch[1].trim());
    const prepaid = parseFloat(prepaidMatch[1].trim());
    const payable = parseFloat(payableMatch[1].trim());
    if (
      Number.isFinite(gross) &&
      gross > 0.01 &&
      Number.isFinite(prepaid) &&
      prepaid >= gross - 0.02 &&
      Number.isFinite(payable) &&
      Math.abs(payable) <= 0.02
    ) {
      return true;
    }
  }

  // 3. Explicit card/online/receipt settlement confirmation in UBL Notes (excluding payment instructions "puteti plati / se va efectua")
  const noteBlocks = (
    xml.match(/<(?:cbc:)?Note[^>]*>([\s\S]*?)<\/(?:cbc:)?Note>/gi) || []
  )
    .map((n) => stripDiacritics(n.replace(/<[^>]+>/g, " ")).trim())
    .join(" ");
  if (
    noteBlocks &&
    !/\b(?:puteti\s+plati|se\s+va\s+efectua|termen\s+de\s+plata|virament\s+bancar)\b/i.test(noteBlocks) &&
    /\b(?:achitat[a]?\s+(?:cu\s+card|online|integral)|platit[a]?\s+(?:cu\s+card|online|integral)|plata\s+(?:cu\s+card|online)|card\s+online|bon\s+fiscal)\b/i.test(
      noteBlocks
    )
  ) {
    return true;
  }

  // 4. CNAIR (RO16054368 — erovinieta.ro / etarife.ro) WEB card-prepaid Rovinietă / Peaj invoices
  // CNAIR's online portal emits CC-WM* / CC-WEB* (ROV-WEB / TOLLRO-ROV-WEB / PEAJ-WEB) exclusively after confirmed online card authorization.
  const cleanSupCui = normalizeFiscalCui(opts.supplierCui);
  const invNum = String(opts.invoiceNumber || "").trim();
  const issueIso = normalizeIsoDate(opts.issueDate);
  const dueIso = normalizeIsoDate(opts.dueDate);
  const sameDayDue = !issueIso || !dueIso || issueIso === dueIso;
  if (
    cleanSupCui === "16054368" &&
    sameDayDue &&
    (/^CC-(?:WM|WEB)/i.test(invNum) ||
      /\b(?:TOLLRO-ROV-WEB|ROV-WEB|PEAJ-WEB|Rovinieta\s+conform\s+anexa)\b/i.test(xml))
  ) {
    return true;
  }

  return false;
}

export function doesPartnerNameMatch(
  txCounterparty?: string | null,
  txRawDesc?: string | null,
  invPartnerName?: string | null
): boolean {
  if (!invPartnerName) return false;
  const inv = extractPartnerTokens(invPartnerName);
  if (inv.distinctiveTokens.length === 0) return false;

  const cleanCp = String(txCounterparty || "").trim();
  const isGenericPosCp = !cleanCp || GENERIC_POS_COUNTERPARTY_REGEX.test(stripDiacritics(cleanCp));

  if (cleanCp && !isGenericPosCp) {
    const cp = extractPartnerTokens(cleanCp);
    if (cp.distinctiveTokens.length > 0) {
      const cpSet = new Set(cp.allTokens);
      const invSet = new Set(inv.allTokens);
      const sharedDistinctive = inv.distinctiveTokens.filter((t) => cpSet.has(t));
      if (sharedDistinctive.length > 0) {
        const shorterDistinctive = Math.min(
          cp.distinctiveTokens.length,
          inv.distinctiveTokens.length
        );
        if (sharedDistinctive.length === shorterDistinctive) {
          return true;
        }
        if (
          sharedDistinctive.length >= 2 &&
          sharedDistinctive.length / shorterDistinctive >= 0.66
        ) {
          return true;
        }
        if (
          cp.distinctiveTokens[0] === inv.distinctiveTokens[0] &&
          sharedDistinctive.length >= 1 &&
          (shorterDistinctive === 1 ||
            cp.allTokens.filter((t) => invSet.has(t)).length >= 2)
        ) {
          return true;
        }
      }
    }
  }

  // Fallback: check rawDescription (especially for Card POS merchants like "WWW.AMAZON.*", "Amazon.de*", "DIGI ROMANIA SA", "MOL 91410")
  if (txRawDesc) {
    const descUpper = stripDiacritics(txRawDesc).toUpperCase();
    const isCardPosDesc =
      isGenericPosCp || /\b(?:CUMPARARE\s+PRIN\s+POS|CARD\s+\d{4}|POS)\b/.test(descUpper);
    const descNorm = ` ${descUpper.replace(/[^A-Z0-9]+/g, " ")} `;
    const matchedInDesc = inv.distinctiveTokens.filter((t) => descNorm.includes(` ${t} `));
    if (inv.distinctiveTokens.length >= 2 && matchedInDesc.length === inv.distinctiveTokens.length) {
      return true;
    }
    if (
      inv.distinctiveTokens.length === 1 &&
      matchedInDesc.length === 1 &&
      inv.distinctiveTokens[0].length >= (isCardPosDesc ? 3 : 4)
    ) {
      return true;
    }
  }

  return false;
}

export function sanitizeBankTextForInvoiceLookup(
  reference?: string | null,
  rawDescription?: string | null
): string {
  const combined = stripDiacritics(`${reference || ""} ${rawDescription || ""}`);
  return combined
    .replace(/\b[A-Z]{2}\d{2}[A-Z0-9]{12,30}\b/gi, " ") // IBANs
    .replace(/\bCUI\s*:?\s*(?:RO)?\d{4,12}\b/gi, " ") // CUI mentions
    .replace(/\bCard\s+[\dX*-]{8,24}\b/gi, " ") // Masked card numbers
    .replace(/\bAuth(?:\s+code)?\s+[A-Z0-9]{4,12}\b/gi, " ") // POS auth codes
    .replace(/\b(?:CLT|SCT\s+REF\.?|REF\.?\s*client|E2E)\s*[-:.]?\s*[A-Z0-9]{4,35}\b/gi, " ")
    .replace(/\b\d{2}[./]\d{2}[./]\d{2,4}\b/g, " ") // Dates DD.MM.YYYY
    .replace(/\b20\d{2}[./-]\d{2}[./-]\d{2}\b/g, " "); // ISO dates
}

export function buildInvoiceCodeVariants(
  invoiceNumber?: string | null,
  series?: string | null
): {
  fullAlphaNumCodes: string[];
  pureNumericCode: string | null;
  trailingNumber: string | null;
} {
  const rawNum = stripDiacritics(invoiceNumber).toUpperCase().trim();
  const rawSer = stripDiacritics(series).toUpperCase().trim();
  if (!rawNum) {
    return { fullAlphaNumCodes: [], pureNumericCode: null, trailingNumber: null };
  }

  const cleanedWithoutNr = rawNum.replace(/\bNR\.?\s*/g, "");
  const compact = cleanedWithoutNr.replace(/[^A-Z0-9]/g, "");

  const fullCodes = new Set<string>();
  const registerAlphaNum = (code: string) => {
    if (!code || code.length < 4) return;
    if (!/[A-Z]/.test(code) || !/\d/.test(code)) return;
    fullCodes.add(code);
    // Variant without leading zeros in the numeric suffix (e.g. FACT0009 -> FACT9)
    const m = code.match(/^([A-Z]+[0-9]*?[A-Z])0+(\d+)$/) || code.match(/^([A-Z]+)0+(\d+)$/);
    if (m && `${m[1]}${m[2]}`.length >= 4) {
      fullCodes.add(`${m[1]}${m[2]}`);
    }
  };

  registerAlphaNum(compact);

  if (rawSer && rawSer !== "EXT") {
    const cleanSer = rawSer.replace(/[^A-Z0-9]/g, "");
    if (cleanSer && !compact.startsWith(cleanSer)) {
      registerAlphaNum(`${cleanSer}${compact}`);
    }
  }

  const pureNumericCode = /^\d{6,}$/.test(compact) ? compact.replace(/^0+/, "") || compact : null;
  const trailingMatch = compact.match(/(\d{1,12})$/);
  const trailingNumber = trailingMatch
    ? trailingMatch[1].replace(/^0+/, "") || "0"
    : null;

  return {
    fullAlphaNumCodes: Array.from(fullCodes),
    pureNumericCode,
    trailingNumber: trailingNumber && trailingNumber !== "0" ? trailingNumber : null,
  };
}

export function doesInvoiceNumberMatchInTx(opts: {
  invoiceNumber?: string | null;
  series?: string | null;
  txReference?: string | null;
  txRawDescription?: string | null;
  hasPartnerProof: boolean;
}): "full" | "numeric_with_partner" | null {
  const sanitized = sanitizeBankTextForInvoiceLookup(
    opts.txReference,
    opts.txRawDescription
  ).toUpperCase();
  if (!sanitized.trim()) return null;

  const { fullAlphaNumCodes, pureNumericCode, trailingNumber } = buildInvoiceCodeVariants(
    opts.invoiceNumber,
    opts.series
  );

  const tokens = sanitized.split(/[^A-Z0-9]+/).filter(Boolean);
  const tokenSet = new Set<string>(tokens);
  for (let i = 0; i < tokens.length - 1; i++) {
    tokenSet.add(`${tokens[i]}${tokens[i + 1]}`);
    if (i < tokens.length - 2) {
      tokenSet.add(`${tokens[i]}${tokens[i + 1]}${tokens[i + 2]}`);
    }
  }

  // Also normalize leading zeros inside candidate tokens (e.g. FACT0010 -> FACT10)
  for (const tok of Array.from(tokenSet)) {
    const m = tok.match(/^([A-Z]+)0+(\d+)$/);
    if (m) tokenSet.add(`${m[1]}${m[2]}`);
  }

  for (const code of fullAlphaNumCodes) {
    if (tokenSet.has(code)) {
      return "full";
    }
  }

  if (pureNumericCode && tokenSet.has(pureNumericCode)) {
    return "full";
  }

  // Human-shortened or slightly typo'd prefix (e.g. "plata factura 9" for FACT-0009, "Fcat-0012" for FACT-0012)
  // ONLY allowed when partner CUI or Partner Name ALSO matches!
  if (opts.hasPartnerProof && trailingNumber) {
    const keywordNumRegex =
      /\b(?:FACT(?:URA|URII|URI)?|FCAT|FCT|INV(?:OICE)?|FF)(?:\s+NR\.?|\s*[-:#./]|\s+)0*(\d{1,12})\b/gi;
    let m: RegExpExecArray | null;
    while ((m = keywordNumRegex.exec(sanitized)) !== null) {
      const captured = m[1].replace(/^0+/, "") || "0";
      if (captured === trailingNumber) {
        return "numeric_with_partner";
      }
    }
  }

  return null;
}

export function normalizeLogicalDocKey(
  invoiceNumber?: string | null,
  series?: string | null,
  partnerCui?: string | null,
  partnerName?: string | null
): string {
  const rawNum = stripDiacritics(invoiceNumber).toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^0+/, "");
  const rawSer = stripDiacritics(series).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const fullNum =
    rawSer && rawSer !== "EXT" && rawNum && !rawNum.startsWith(rawSer)
      ? `${rawSer}${rawNum}`
      : rawNum;
  const cui = normalizeFiscalCui(partnerCui);
  const pKey = cui
    ? `CUI:${cui}`
    : `NAME:${stripDiacritics(partnerName).toUpperCase().replace(/[^A-Z0-9]/g, "")}`;
  return `${fullNum}|${pKey}`;
}

export function matchBankTransactionsToInvoices(
  transactions: ReconcilableBankTx[],
  invoices: ReconcilableInvoice[],
  dismissedKeys: Set<string> = new Set()
): BankInvoiceMatchCandidate[] {
  if (transactions.length === 0 || invoices.length === 0) return [];

  // Separate archive mirrors of platform-emitted / reinvoiced outgoing invoices so a single
  // credit transaction matches 1 logical outgoing invoice while keeping any SPV archive mirror in sync.
  const platformOutBySpv = new Map<string, ReconcilableInvoice>();
  const platformOutByDocKey = new Map<string, ReconcilableInvoice>();

  for (const inv of invoices) {
    if (inv.table === "emitted" || inv.table === "reinvoice") {
      if (inv.spvIndex && String(inv.spvIndex).trim()) {
        platformOutBySpv.set(String(inv.spvIndex).trim(), inv);
      }
      const dk = normalizeLogicalDocKey(
        inv.invoiceNumber,
        inv.series,
        inv.partnerCui,
        inv.partnerName
      );
      if (dk && !dk.startsWith("|")) {
        platformOutByDocKey.set(dk, inv);
      }
    }
  }

  const mirrorArchivesByPrimaryKey = new Map<string, ReconcilableInvoice[]>();
  const primaryInvoices: ReconcilableInvoice[] = [];

  for (const inv of invoices) {
    if (dismissedKeys.has(`${inv.table}:${inv.id}`)) continue;
    if (!(inv.total > 0)) continue;
    const st = String(inv.status || "").toLowerCase();
    if (st === "cancelled" || st === "archived" || st === "storno") continue;

    if (
      (inv.table === "emitted" || inv.table === "reinvoice") &&
      st === "draft" &&
      !inv.spvIndex &&
      inv.spvStatus !== "validat" &&
      inv.spvStatus !== "in_procesare"
    ) {
      continue;
    }

    if (inv.table === "archive" && inv.direction === "out") {
      const spv = inv.spvIndex ? String(inv.spvIndex).trim() : "";
      const dk = normalizeLogicalDocKey(
        inv.invoiceNumber,
        inv.series,
        inv.partnerCui,
        inv.partnerName
      );
      const primary =
        (spv ? platformOutBySpv.get(spv) : undefined) ||
        (!dk.startsWith("|") ? platformOutByDocKey.get(dk) : undefined);

      if (primary) {
        const pKey = `${primary.table}:${primary.id}`;
        const arr = mirrorArchivesByPrimaryKey.get(pKey) || [];
        arr.push(inv);
        mirrorArchivesByPrimaryKey.set(pKey, arr);
        continue;
      }
    }

    primaryInvoices.push(inv);
  }

  interface ScoredPair {
    tx: ReconcilableBankTx;
    inv: ReconcilableInvoice;
    score: number;
    reason: "invoice_number" | "cui_and_amount" | "partner_and_amount";
  }

  const candidatePairs: ScoredPair[] = [];

  for (const tx of transactions) {
    if (!(tx.amount > 0)) continue;
    const opType = String(tx.operationType || "").toLowerCase();
    if (opType === "comision" || opType === "schimb_valutar") continue;

    const combinedText = `${tx.reference || ""} ${tx.rawDescription || ""} ${tx.counterparty || ""}`;
    if (
      NON_INVOICE_TX_REGEX.test(combinedText) &&
      !EXPLICIT_INVOICE_HINT_REGEX.test(combinedText)
    ) {
      continue;
    }

    const txCur = normalizeReconciliationCurrency(tx.currency);
    const txIso = normalizeIsoDate(tx.txDate);
    const txCuiFromField = normalizeFiscalCui(tx.counterpartyCui);
    const descCuiMatch = stripDiacritics(tx.rawDescription).match(
      /\bCUI\s*:?\s*(?:RO)?(\d{4,10})\b/i
    );
    const txCui = txCuiFromField || (descCuiMatch ? normalizeFiscalCui(descCuiMatch[1]) : "");

    for (const inv of primaryInvoices) {
      if (tx.direction === "credit" && inv.direction !== "out") continue;
      if (tx.direction === "debit" && inv.direction !== "in") continue;

      const invCur = normalizeReconciliationCurrency(inv.currency);
      if (txCur !== invCur) continue;

      if (Math.abs(tx.amount - inv.total) > 0.05) continue;

      const invIso = normalizeIsoDate(inv.issueDate);
      const diffDays = diffDaysBetweenIso(txIso, invIso);
      if (diffDays !== null && diffDays < -7) {
        continue;
      }

      const invCui = normalizeFiscalCui(inv.partnerCui);
      const hasCuiMatch = Boolean(txCui && invCui && txCui === invCui);
      const hasNameMatch = doesPartnerNameMatch(
        tx.counterparty,
        tx.rawDescription,
        inv.partnerName
      );
      const hasPartnerProof = hasCuiMatch || hasNameMatch;

      const invNumMatch = doesInvoiceNumberMatchInTx({
        invoiceNumber: inv.invoiceNumber,
        series: inv.series,
        txReference: tx.reference,
        txRawDescription: tx.rawDescription,
        hasPartnerProof,
      });

      if (!invNumMatch && !hasPartnerProof) {
        continue;
      }

      // Without an explicit invoice number, require the payment to be within 120 days of issueDate
      if (!invNumMatch && diffDays !== null && diffDays > 120) {
        continue;
      }

      let score = 0;
      let reason: "invoice_number" | "cui_and_amount" | "partner_and_amount";

      if (invNumMatch === "full") {
        score += 1000;
        if (hasCuiMatch) score += 200;
        if (hasNameMatch) score += 100;
        reason = "invoice_number";
      } else if (invNumMatch === "numeric_with_partner") {
        score += 900;
        if (hasCuiMatch) score += 150;
        if (hasNameMatch) score += 80;
        reason = "invoice_number";
      } else if (hasCuiMatch) {
        score += 450;
        if (hasNameMatch) score += 100;
        reason = "cui_and_amount";
      } else {
        score += 300;
        reason = "partner_and_amount";
      }

      if (diffDays !== null) {
        score -= Math.min(120, Math.abs(diffDays));
      }

      const isAlreadyPaid =
        inv.status === "paid" || inv.status === "processed";
      if (!invNumMatch && !isAlreadyPaid) {
        score += 25;
      }

      candidatePairs.push({ tx, inv, score, reason });
    }
  }

  candidatePairs.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const aTx = a.tx.txDate || "";
    const bTx = b.tx.txDate || "";
    if (aTx !== bTx) return aTx.localeCompare(bTx);
    return a.tx.id - b.tx.id;
  });

  const usedTxIds = new Set<number>();
  const usedInvKeys = new Set<string>();
  const results: BankInvoiceMatchCandidate[] = [];

  for (const pair of candidatePairs) {
    const invKey = `${pair.inv.table}:${pair.inv.id}`;
    if (usedTxIds.has(pair.tx.id) || usedInvKeys.has(invKey)) continue;

    usedTxIds.add(pair.tx.id);
    usedInvKeys.add(invKey);

    results.push({
      transactionId: pair.tx.id,
      statementId: pair.tx.statementId,
      txDate: pair.tx.txDate,
      bankName: pair.tx.bankName,
      amount: pair.tx.amount,
      currency: normalizeReconciliationCurrency(pair.tx.currency),
      invoiceTable: pair.inv.table,
      invoiceId: pair.inv.id,
      invoiceNumber: pair.inv.invoiceNumber,
      invoiceDirection: pair.inv.direction,
      matchReason: pair.reason,
      confidence: Math.min(100, Math.max(70, Math.round(pair.score / 10))),
    });

    // Also keep any SPV archive mirror of this outgoing invoice in sync
    const mirrors = mirrorArchivesByPrimaryKey.get(invKey);
    if (mirrors && mirrors.length > 0) {
      for (const mir of mirrors) {
        const mirKey = `${mir.table}:${mir.id}`;
        if (dismissedKeys.has(mirKey) || usedInvKeys.has(mirKey)) continue;
        usedInvKeys.add(mirKey);
        results.push({
          transactionId: pair.tx.id,
          statementId: pair.tx.statementId,
          txDate: pair.tx.txDate,
          bankName: pair.tx.bankName,
          amount: pair.tx.amount,
          currency: normalizeReconciliationCurrency(pair.tx.currency),
          invoiceTable: mir.table,
          invoiceId: mir.id,
          invoiceNumber: mir.invoiceNumber || pair.inv.invoiceNumber,
          invoiceDirection: mir.direction,
          matchReason: pair.reason,
          confidence: Math.min(100, Math.max(70, Math.round(pair.score / 10))),
        });
      }
    }
  }

  return results;
}

let _reconciliationsTableEnsured = false;

export async function ensureBankInvoiceReconciliationsTable(db: any): Promise<void> {
  if (_reconciliationsTableEnsured || !db) return;
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS bankInvoiceReconciliations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenantId INT NOT NULL,
        statementId INT NOT NULL,
        transactionId INT NOT NULL,
        invoiceTable VARCHAR(24) NOT NULL,
        invoiceId INT NOT NULL,
        invoiceNumber VARCHAR(100) NULL,
        invoiceDirection VARCHAR(8) NOT NULL DEFAULT 'out',
        matchedAmount DECIMAL(14, 2) NOT NULL DEFAULT 0,
        currency VARCHAR(10) NOT NULL DEFAULT 'RON',
        txDate VARCHAR(20) NOT NULL,
        bankName VARCHAR(150) NULL,
        matchReason VARCHAR(64) NOT NULL DEFAULT 'invoice_number',
        confidence INT NOT NULL DEFAULT 100,
        autoMarkedPaid TINYINT(1) NOT NULL DEFAULT 0,
        previousStatus VARCHAR(32) NULL,
        dismissed TINYINT(1) NOT NULL DEFAULT 0,
        fxDiffRon DECIMAL(12, 2) NULL DEFAULT NULL,
        fxSagaAccount VARCHAR(16) NULL DEFAULT NULL,
        fxInvoiceRate DECIMAL(12, 4) NULL DEFAULT NULL,
        fxSettlementRate DECIMAL(12, 4) NULL DEFAULT NULL,
        groupMatchId VARCHAR(64) NULL DEFAULT NULL,
        createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uk_bir_tenant_inv (tenantId, invoiceTable, invoiceId),
        INDEX idx_bir_tenant_tx_tbl (tenantId, transactionId, invoiceTable),
        INDEX idx_bir_tenant_stmt (tenantId, statementId)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // Idempotent migration 1: drop legacy UNIQUE KEY uk_bir_tenant_tx_tbl so 1 bank OP can reconcile 2..N invoices in the same table
    try {
      const [ukRows]: any = await db.execute(sql`
        SELECT COUNT(*) AS cnt
        FROM INFORMATION_SCHEMA.STATISTICS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'bankInvoiceReconciliations'
          AND INDEX_NAME = 'uk_bir_tenant_tx_tbl'
          AND NON_UNIQUE = 0
      `);
      if (Number(ukRows?.[0]?.cnt || 0) > 0) {
        const [idxRows]: any = await db.execute(sql`
          SELECT COUNT(*) AS cnt
          FROM INFORMATION_SCHEMA.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'bankInvoiceReconciliations'
            AND INDEX_NAME = 'idx_bir_tenant_tx_tbl'
        `);
        if (Number(idxRows?.[0]?.cnt || 0) > 0) {
          await db.execute(
            sql`ALTER TABLE bankInvoiceReconciliations DROP INDEX uk_bir_tenant_tx_tbl`
          );
        } else {
          await db.execute(sql`
            ALTER TABLE bankInvoiceReconciliations
              DROP INDEX uk_bir_tenant_tx_tbl,
              ADD INDEX idx_bir_tenant_tx_tbl (tenantId, transactionId, invoiceTable)
          `);
        }
      }
    } catch {
      // Safe fallback on engines without INFORMATION_SCHEMA.STATISTICS or already migrated
    }

    // Idempotent migration 2: ensure FX difference (665/765) and multi-invoice groupMatchId columns exist
    try {
      const [colRows]: any = await db.execute(sql`
        SELECT COLUMN_NAME AS colName
        FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'bankInvoiceReconciliations'
      `);
      const existingCols = new Set<string>(
        (colRows || []).map((r: any) => String(r.colName || r.COLUMN_NAME || "").toLowerCase())
      );

      if (!existingCols.has("fxdiffron")) {
        await db
          .execute(
            sql`ALTER TABLE bankInvoiceReconciliations ADD COLUMN fxDiffRon DECIMAL(12, 2) NULL DEFAULT NULL`
          )
          .catch(() => {});
      }
      if (!existingCols.has("fxsagaaccount")) {
        await db
          .execute(
            sql`ALTER TABLE bankInvoiceReconciliations ADD COLUMN fxSagaAccount VARCHAR(16) NULL DEFAULT NULL`
          )
          .catch(() => {});
      }
      if (!existingCols.has("fxinvoicerate")) {
        await db
          .execute(
            sql`ALTER TABLE bankInvoiceReconciliations ADD COLUMN fxInvoiceRate DECIMAL(12, 4) NULL DEFAULT NULL`
          )
          .catch(() => {});
      }
      if (!existingCols.has("fxsettlementrate")) {
        await db
          .execute(
            sql`ALTER TABLE bankInvoiceReconciliations ADD COLUMN fxSettlementRate DECIMAL(12, 4) NULL DEFAULT NULL`
          )
          .catch(() => {});
      }
      if (!existingCols.has("groupmatchid")) {
        await db
          .execute(
            sql`ALTER TABLE bankInvoiceReconciliations ADD COLUMN groupMatchId VARCHAR(64) NULL DEFAULT NULL`
          )
          .catch(() => {});
      }
    } catch {
      // Safe fallback
    }

    _reconciliationsTableEnsured = true;
  } catch (err: any) {
    console.error("[BankReconciliation] Failed to ensure table:", err?.message || err);
  }
}

const _reconciledOnceTenants = new Set<number>();
const _reconcileMutexByTenant = new Map<number, Promise<ReconcileTenantResult>>();

export interface ReconcileTenantResult {
  totalMatched: number;
  newlyMarkedCount: number;
  newlyMarkedForStatement: Array<{
    invoiceTable: ReconcilableInvoiceTable;
    invoiceId: number;
    invoiceNumber: string;
    direction: "in" | "out";
    amount: number;
    currency: string;
  }>;
}

export async function ensureTenantReconciledOnce(
  db: any,
  tenantId: number
): Promise<void> {
  if (!db || !tenantId || _reconciledOnceTenants.has(tenantId)) return;
  _reconciledOnceTenants.add(tenantId);
  try {
    const { ensureBankStatementsTable } = await import("./bankStatementsRouter");
    const { ensureTenantStatementsIndexed } = await import("./bankStatementTransactions");
    await ensureBankStatementsTable(db);
    await ensureTenantStatementsIndexed(db, tenantId);
    await reconcileTenantBankTransactions(db, tenantId);
  } catch (err) {
    _reconciledOnceTenants.delete(tenantId);
    console.error("[BankReconciliation] Initial tenant pass failed:", err);
  }
}

export async function reconcileTenantBankTransactions(
  db: any,
  tenantId: number,
  options?: { focusStatementId?: number }
): Promise<ReconcileTenantResult> {
  if (!db || !tenantId) {
    return { totalMatched: 0, newlyMarkedCount: 0, newlyMarkedForStatement: [] };
  }

  const existingJob = _reconcileMutexByTenant.get(tenantId);
  if (existingJob && !options?.focusStatementId) {
    return existingJob;
  }

  const run = async (): Promise<ReconcileTenantResult> => {
    await ensureBankInvoiceReconciliationsTable(db);

    // First: ensure any received SPV XML invoice that carries verifiable card/online/prepaid proof is marked processed (Achitată)
    try {
      const [pendingXmlRows]: any = await db.execute(sql`
        SELECT id, invoiceNumber, supplierCUI, issueDate, dueDate, rawXml
        FROM invoiceArchive
        WHERE tenantId = ${tenantId}
          AND direction = 'in'
          AND status = 'pending'
          AND rawXml IS NOT NULL
      `);
      const autoPaidArchiveIds: number[] = [];
      for (const r of pendingXmlRows || []) {
        if (
          isPrepaidOrCardPaidReceivedXml({
            rawXml: r.rawXml,
            invoiceNumber: r.invoiceNumber,
            supplierCui: r.supplierCUI,
            issueDate: r.issueDate,
            dueDate: r.dueDate,
          })
        ) {
          autoPaidArchiveIds.push(Number(r.id));
        }
      }
      if (autoPaidArchiveIds.length > 0) {
        await db
          .update(invoiceArchive)
          .set({ status: "processed" })
          .where(
            and(
              eq(invoiceArchive.tenantId, tenantId),
              inArray(invoiceArchive.id, autoPaidArchiveIds)
            )
          );
      }
    } catch (xmlPaidErr: any) {
      console.warn("[BankReconciliation] Prepaid XML pass warning:", xmlPaidErr?.message || xmlPaidErr);
    }

    const [stmtCountRows]: any = await db.execute(
      sql`SELECT COUNT(*) AS cnt FROM bankStatements WHERE tenantId = ${tenantId}`
    );
    const stmtCount = Number(stmtCountRows?.[0]?.cnt || 0);
    if (stmtCount === 0) {
      return { totalMatched: 0, newlyMarkedCount: 0, newlyMarkedForStatement: [] };
    }

    // Remove stale non-dismissed links whose transaction or statement no longer exists
    await db
      .execute(
        sql`
        DELETE bir FROM bankInvoiceReconciliations bir
        LEFT JOIN bankStatementTransactions tx
          ON tx.id = bir.transactionId AND tx.tenantId = bir.tenantId
        WHERE bir.tenantId = ${tenantId}
          AND bir.dismissed = 0
          AND tx.id IS NULL
      `
      )
      .catch(() => {});

    const [txRows]: any = await db.execute(
      sql`
      SELECT
        tx.id,
        tx.statementId,
        tx.txDate,
        COALESCE(bs.currency, tx.currency, 'RON') AS currency,
        COALESCE(bs.bankName, tx.bankName, 'Cont Bancar') AS bankName,
        tx.direction,
        tx.operationType,
        tx.amount,
        tx.counterparty,
        tx.counterpartyCui,
        tx.counterpartyIban,
        tx.reference,
        tx.rawDescription
      FROM bankStatementTransactions tx
      INNER JOIN bankStatements bs
        ON bs.id = tx.statementId AND bs.tenantId = tx.tenantId
      WHERE tx.tenantId = ${tenantId}
        AND COALESCE(tx.operationRef, '') NOT LIKE 'psd2-pdng:%'
      ORDER BY tx.txDate ASC, tx.statementId ASC, tx.txIndex ASC, tx.id ASC
    `
    );

    const transactions: ReconcilableBankTx[] = (txRows || []).map((t: any) => ({
      id: Number(t.id),
      statementId: Number(t.statementId),
      txDate: String(t.txDate || ""),
      currency: String(t.currency || "RON"),
      bankName: String(t.bankName || "Cont Bancar"),
      direction: String(t.direction || "debit") === "credit" ? "credit" : "debit",
      operationType: String(t.operationType || "plata"),
      amount: Number(t.amount || 0),
      counterparty: t.counterparty || null,
      counterpartyCui: t.counterpartyCui || null,
      counterpartyIban: t.counterpartyIban || null,
      reference: t.reference || null,
      rawDescription: t.rawDescription || null,
    }));

    if (transactions.length === 0) {
      return { totalMatched: 0, newlyMarkedCount: 0, newlyMarkedForStatement: [] };
    }

    const [existingRecRows]: any = await db.execute(
      sql`SELECT * FROM bankInvoiceReconciliations WHERE tenantId = ${tenantId}`
    );
    const existingByInvKey = new Map<string, any>();
    const dismissedKeys = new Set<string>();
    const lockedSmartTxIds = new Set<number>();
    const lockedSmartInvKeys = new Set<string>();
    for (const r of existingRecRows || []) {
      const k = `${r.invoiceTable}:${r.invoiceId}`;
      existingByInvKey.set(k, r);
      if (Number(r.dismissed) === 1) {
        dismissedKeys.add(k);
      } else if (
        r.groupMatchId ||
        String(r.matchReason || "").startsWith("smart_")
      ) {
        lockedSmartTxIds.add(Number(r.transactionId));
        lockedSmartInvKeys.add(k);
      }
    }

    const [emRows, arRows, reRows] = await Promise.all([
      db
        .select({
          id: emittedInvoices.id,
          number: emittedInvoices.number,
          series: emittedInvoices.series,
          clientName: emittedInvoices.clientName,
          clientCUI: emittedInvoices.clientCUI,
          issueDate: emittedInvoices.issueDate,
          dueDate: emittedInvoices.dueDate,
          total: emittedInvoices.total,
          currency: emittedInvoices.currency,
          status: emittedInvoices.status,
          spvIndex: emittedInvoices.spvIndex,
          spvStatus: emittedInvoices.spvStatus,
        })
        .from(emittedInvoices)
        .where(eq(emittedInvoices.tenantId, tenantId)),
      db
        .select({
          id: invoiceArchive.id,
          direction: invoiceArchive.direction,
          invoiceNumber: invoiceArchive.invoiceNumber,
          supplierName: invoiceArchive.supplierName,
          supplierCUI: invoiceArchive.supplierCUI,
          issueDate: invoiceArchive.issueDate,
          dueDate: invoiceArchive.dueDate,
          total: invoiceArchive.total,
          currency: invoiceArchive.currency,
          status: invoiceArchive.status,
          spvIndex: invoiceArchive.spvIndex,
        })
        .from(invoiceArchive)
        .where(eq(invoiceArchive.tenantId, tenantId)),
      db
        .select({
          id: reInvoices.id,
          number: reInvoices.number,
          clientName: reInvoices.clientName,
          clientCUI: reInvoices.clientCUI,
          issueDate: reInvoices.issueDate,
          dueDate: reInvoices.dueDate,
          total: reInvoices.total,
          currency: reInvoices.currency,
          status: reInvoices.status,
          spvIndex: reInvoices.spvIndex,
          spvStatus: reInvoices.spvStatus,
        })
        .from(reInvoices)
        .where(eq(reInvoices.tenantId, tenantId)),
    ]);

    const invoices: ReconcilableInvoice[] = [];
    const currentStatusByKey = new Map<string, string>();

    for (const e of emRows) {
      const st = String(e.status || "sent");
      currentStatusByKey.set(`emitted:${e.id}`, st);
      invoices.push({
        table: "emitted",
        id: e.id,
        direction: "out",
        invoiceNumber: e.number || `FACT-${e.id}`,
        series: e.series,
        partnerName: e.clientName,
        partnerCui: e.clientCUI,
        issueDate: e.issueDate,
        dueDate: e.dueDate,
        total: parseFloat(String(e.total || "0")) || 0,
        currency: e.currency || "RON",
        status: st,
        spvIndex: e.spvIndex,
        spvStatus: e.spvStatus,
      });
    }

    for (const a of arRows) {
      const st = String(a.status || "pending");
      currentStatusByKey.set(`archive:${a.id}`, st);
      invoices.push({
        table: "archive",
        id: a.id,
        direction: a.direction === "out" ? "out" : "in",
        invoiceNumber: a.invoiceNumber || `#${a.id}`,
        series: null,
        partnerName: a.supplierName,
        partnerCui: a.supplierCUI,
        issueDate: a.issueDate,
        dueDate: a.dueDate,
        total: parseFloat(String(a.total || "0")) || 0,
        currency: a.currency || "RON",
        status: st,
        spvIndex: a.spvIndex,
        spvStatus: null,
      });
    }

    for (const r of reRows) {
      const st = String(r.status || "sent");
      currentStatusByKey.set(`reinvoice:${r.id}`, st);
      invoices.push({
        table: "reinvoice",
        id: r.id,
        direction: "out",
        invoiceNumber: r.number || `RF-${r.id}`,
        series: null,
        partnerName: r.clientName,
        partnerCui: r.clientCUI,
        issueDate: r.issueDate,
        dueDate: r.dueDate,
        total: parseFloat(String(r.total || "0")) || 0,
        currency: r.currency || "RON",
        status: st,
        spvIndex: r.spvIndex,
        spvStatus: r.spvStatus,
      });
    }

    const singlePassTxs = transactions.filter((t) => !lockedSmartTxIds.has(t.id));
    const singlePassExcludeKeys = new Set<string>(dismissedKeys);
    lockedSmartInvKeys.forEach((k) => singlePassExcludeKeys.add(k));

    const matches = matchBankTransactionsToInvoices(
      singlePassTxs,
      invoices,
      singlePassExcludeKeys
    );

    let newlyMarkedCount = 0;
    let smartAutoMatchedCount = 0;
    const newlyMarkedForStatement: ReconcileTenantResult["newlyMarkedForStatement"] = [];

    for (const m of matches) {
      const invKey = `${m.invoiceTable}:${m.invoiceId}`;
      const existingRec = existingByInvKey.get(invKey);
      if (existingRec && Number(existingRec.dismissed) === 1) continue;

      const curStatus = currentStatusByKey.get(invKey) || "pending";
      let didChangeStatus = false;

      if (m.invoiceTable === "emitted") {
        if (curStatus !== "paid" && curStatus !== "cancelled") {
          await db
            .update(emittedInvoices)
            .set({ status: "paid" })
            .where(
              and(
                eq(emittedInvoices.id, m.invoiceId),
                eq(emittedInvoices.tenantId, tenantId)
              )
            );
          didChangeStatus = true;
        }
      } else if (m.invoiceTable === "reinvoice") {
        if (curStatus !== "paid" && curStatus !== "cancelled") {
          await db
            .update(reInvoices)
            .set({ status: "paid" })
            .where(
              and(
                eq(reInvoices.id, m.invoiceId),
                eq(reInvoices.tenantId, tenantId)
              )
            );
          didChangeStatus = true;
        }
      } else if (m.invoiceTable === "archive") {
        // Preserve 'refactured' status on archive rows while still recording the bank payment match
        if (
          curStatus !== "processed" &&
          curStatus !== "refactured" &&
          curStatus !== "archived"
        ) {
          await db
            .update(invoiceArchive)
            .set({ status: "processed" })
            .where(
              and(
                eq(invoiceArchive.id, m.invoiceId),
                eq(invoiceArchive.tenantId, tenantId)
              )
            );
          didChangeStatus = true;
        }
      }

      const preservedAutoFlag =
        didChangeStatus || (existingRec && Number(existingRec.autoMarkedPaid) === 1)
          ? 1
          : 0;
      const preservedPrevStatus = didChangeStatus
        ? curStatus
        : existingRec?.previousStatus || curStatus;

      if (didChangeStatus) {
        newlyMarkedCount++;
      }
      if (
        options?.focusStatementId &&
        m.statementId === options.focusStatementId &&
        (didChangeStatus || !existingRec)
      ) {
        newlyMarkedForStatement.push({
          invoiceTable: m.invoiceTable,
          invoiceId: m.invoiceId,
          invoiceNumber: m.invoiceNumber,
          direction: m.invoiceDirection,
          amount: m.amount,
          currency: m.currency,
        });
      }

      await db.execute(sql`
        INSERT INTO bankInvoiceReconciliations (
          tenantId, statementId, transactionId, invoiceTable, invoiceId,
          invoiceNumber, invoiceDirection, matchedAmount, currency,
          txDate, bankName, matchReason, confidence,
          autoMarkedPaid, previousStatus, dismissed
        ) VALUES (
          ${tenantId}, ${m.statementId}, ${m.transactionId}, ${m.invoiceTable}, ${m.invoiceId},
          ${m.invoiceNumber ? m.invoiceNumber.slice(0, 100) : null},
          ${m.invoiceDirection},
          ${m.amount.toFixed(2)},
          ${m.currency.slice(0, 10)},
          ${m.txDate.slice(0, 20)},
          ${m.bankName ? m.bankName.slice(0, 150) : null},
          ${m.matchReason},
          ${m.confidence},
          ${preservedAutoFlag},
          ${preservedPrevStatus ? String(preservedPrevStatus).slice(0, 32) : null},
          0
        )
        ON DUPLICATE KEY UPDATE
          statementId = VALUES(statementId),
          transactionId = VALUES(transactionId),
          invoiceNumber = VALUES(invoiceNumber),
          invoiceDirection = VALUES(invoiceDirection),
          matchedAmount = VALUES(matchedAmount),
          currency = VALUES(currency),
          txDate = VALUES(txDate),
          bankName = VALUES(bankName),
          matchReason = VALUES(matchReason),
          confidence = VALUES(confidence),
          autoMarkedPaid = IF(autoMarkedPaid = 1, 1, VALUES(autoMarkedPaid)),
          previousStatus = COALESCE(previousStatus, VALUES(previousStatus))
      `);
    }

    // Auto-reconcile deterministic exact-sum grouped multi-invoice OPs (autoApplicable && |fxDiffRon| <= 0.05)
    try {
      const usedTxIds = new Set<number>(lockedSmartTxIds);
      const usedInvKeys = new Set<string>(dismissedKeys);
      lockedSmartInvKeys.forEach((k) => usedInvKeys.add(k));
      for (const r of existingRecRows || []) {
        if (Number(r.dismissed) === 0) {
          usedTxIds.add(Number(r.transactionId));
          usedInvKeys.add(`${r.invoiceTable}:${r.invoiceId}`);
        }
      }
      for (const m of matches) {
        usedTxIds.add(m.transactionId);
        usedInvKeys.add(`${m.invoiceTable}:${m.invoiceId}`);
      }

      const remainingTxs = transactions.filter((t) => !usedTxIds.has(t.id));
      const remainingOpenInvoices = invoices.filter((inv) => {
        const k = `${inv.table}:${inv.id}`;
        if (usedInvKeys.has(k)) return false;
        const st = String(inv.status || "").toLowerCase();
        return (
          st !== "paid" &&
          st !== "processed" &&
          st !== "refactured" &&
          st !== "cancelled" &&
          st !== "archived" &&
          st !== "storno"
        );
      });

      if (remainingTxs.length > 0 && remainingOpenInvoices.length >= 2) {
        const {
          findMultiInvoiceGroupedMatches,
          applyTenantSmartReconciliationProposal,
        } = await import("./smartMultiInvoiceAndFxReconciliationService");

        const groupedProposals = findMultiInvoiceGroupedMatches(
          remainingTxs,
          remainingOpenInvoices
        );
        const autoGrouped = groupedProposals.filter(
          (p) => p.autoApplicable === true && Math.abs(p.fxDiffRon || 0) <= 0.05
        );

        for (const prop of autoGrouped) {
          const applied = await applyTenantSmartReconciliationProposal(
            db,
            tenantId,
            {
              transactionId: prop.transaction.id,
              invoices: prop.invoices.map((i) => ({
                invoiceTable: i.invoiceTable,
                invoiceId: i.invoiceId,
              })),
            }
          );
          smartAutoMatchedCount += applied.reconciledCount;
          newlyMarkedCount += applied.newlyMarkedCount;
          if (
            options?.focusStatementId &&
            prop.transaction.statementId === options.focusStatementId
          ) {
            for (const item of applied.newlyMarkedInvoices) {
              newlyMarkedForStatement.push(item);
            }
          }
        }
      }
    } catch (groupedErr: any) {
      console.warn(
        "[BankReconciliation] Grouped OP auto-reconcile pass warning:",
        groupedErr?.message || groupedErr
      );
    }

    _reconciledOnceTenants.add(tenantId);

    return {
      totalMatched: matches.length + lockedSmartInvKeys.size + smartAutoMatchedCount,
      newlyMarkedCount,
      newlyMarkedForStatement,
    };
  };

  const promise = run();
  _reconcileMutexByTenant.set(tenantId, promise);
  try {
    return await promise;
  } finally {
    if (_reconcileMutexByTenant.get(tenantId) === promise) {
      _reconcileMutexByTenant.delete(tenantId);
    }
  }
}

export async function rollbackReconciliationsForStatements(
  db: any,
  tenantId: number,
  statementIds: number[]
): Promise<void> {
  if (!db || !tenantId || statementIds.length === 0) return;
  await ensureBankInvoiceReconciliationsTable(db);

  for (const sid of statementIds) {
    const [rows]: any = await db.execute(
      sql`SELECT * FROM bankInvoiceReconciliations WHERE tenantId = ${tenantId} AND statementId = ${sid}`
    );
    for (const r of rows || []) {
      if (Number(r.autoMarkedPaid) === 1 && Number(r.dismissed) === 0) {
        const prev = String(r.previousStatus || "");
        if (r.invoiceTable === "emitted") {
          const restore =
            prev && prev !== "paid" && prev !== "cancelled" ? prev : "sent";
          await db
            .update(emittedInvoices)
            .set({ status: restore as any })
            .where(
              and(
                eq(emittedInvoices.id, Number(r.invoiceId)),
                eq(emittedInvoices.tenantId, tenantId),
                eq(emittedInvoices.status, "paid")
              )
            );
        } else if (r.invoiceTable === "reinvoice") {
          const restore =
            prev && prev !== "paid" && prev !== "cancelled" ? prev : "sent";
          await db
            .update(reInvoices)
            .set({ status: restore as any })
            .where(
              and(
                eq(reInvoices.id, Number(r.invoiceId)),
                eq(reInvoices.tenantId, tenantId),
                eq(reInvoices.status, "paid")
              )
            );
        } else if (r.invoiceTable === "archive") {
          const restore =
            prev && prev !== "processed" ? prev : "pending";
          await db
            .update(invoiceArchive)
            .set({ status: restore as any })
            .where(
              and(
                eq(invoiceArchive.id, Number(r.invoiceId)),
                eq(invoiceArchive.tenantId, tenantId),
                eq(invoiceArchive.status, "processed")
              )
            );
        }
      }
    }
    await db
      .execute(
        sql`DELETE FROM bankInvoiceReconciliations WHERE tenantId = ${tenantId} AND statementId = ${sid}`
      )
      .catch(() => {});
  }
}

export async function handleManualInvoiceStatusOverride(
  db: any,
  tenantId: number,
  invoiceTable: ReconcilableInvoiceTable,
  invoiceId: number,
  newStatus: string
): Promise<void> {
  if (!db || !tenantId) return;
  await ensureBankInvoiceReconciliationsTable(db);
  const isPaidState = newStatus === "paid" || newStatus === "processed";
  if (!isPaidState) {
    // User explicitly unchecked paid/processed -> mark dismissed = 1 so auto-reconcile respects user choice
    await db
      .execute(
        sql`
        UPDATE bankInvoiceReconciliations
        SET dismissed = 1
        WHERE tenantId = ${tenantId}
          AND invoiceTable = ${invoiceTable}
          AND invoiceId = ${invoiceId}
      `
      )
      .catch(() => {});
  }
}

export async function getTenantBankReconciliationMaps(
  db: any,
  tenantId: number
): Promise<{
  byInvoiceKey: Map<string, InvoiceBankPaymentInfo>;
  byTransactionId: Map<number, TransactionMatchedInvoiceInfo>;
  countByStatementId: Map<number, number>;
}> {
  const byInvoiceKey = new Map<string, InvoiceBankPaymentInfo>();
  const byTransactionId = new Map<number, TransactionMatchedInvoiceInfo>();
  const countByStatementId = new Map<number, number>();

  if (!db || !tenantId) {
    return { byInvoiceKey, byTransactionId, countByStatementId };
  }

  await ensureBankInvoiceReconciliationsTable(db);
  await ensureTenantReconciledOnce(db, tenantId);

  const [rows]: any = await db.execute(
    sql`
    SELECT bir.*
    FROM bankInvoiceReconciliations bir
    INNER JOIN bankStatements bs
      ON bs.id = bir.statementId AND bs.tenantId = bir.tenantId
    WHERE bir.tenantId = ${tenantId}
      AND bir.dismissed = 0
    ORDER BY bir.id ASC
  `
  );

  const rowsByTxId = new Map<number, any[]>();
  for (const r of rows || []) {
    const txId = Number(r.transactionId);
    const list = rowsByTxId.get(txId);
    if (list) list.push(r);
    else rowsByTxId.set(txId, [r]);
  }

  const normInvCode = (raw: unknown): string =>
    stripDiacritics(String(raw || ""))
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .replace(/^0+/, "");

  for (const [txId, txRows] of Array.from(rowsByTxId.entries())) {
    const primaryOutNums = new Set<string>(
      txRows
        .filter(
          (r) => r.invoiceTable === "emitted" || r.invoiceTable === "reinvoice"
        )
        .map((r) => normInvCode(r.invoiceNumber))
        .filter(Boolean)
    );

    let primaryRows = txRows.filter(
      (r) =>
        !(
          r.invoiceTable === "archive" &&
          String(r.invoiceDirection || "out") === "out" &&
          primaryOutNums.has(normInvCode(r.invoiceNumber))
        )
    );
    if (primaryRows.length === 0) {
      primaryRows = txRows;
    }

    const matchedInvoices: MatchedInvoiceSummaryItem[] = primaryRows.map((r) => ({
      invoiceTable: String(r.invoiceTable) as ReconcilableInvoiceTable,
      invoiceId: Number(r.invoiceId),
      invoiceNumber: String(r.invoiceNumber || `#${r.invoiceId}`),
      amount: Number(r.matchedAmount || 0),
      currency: String(r.currency || "RON"),
    }));

    let sumFx = 0;
    let hasFx = false;
    let sagaAcc: "665" | "765" | null = null;
    for (const r of primaryRows) {
      if (
        r.fxDiffRon !== null &&
        r.fxDiffRon !== undefined &&
        Number.isFinite(Number(r.fxDiffRon))
      ) {
        const v = Number(r.fxDiffRon);
        sumFx += v;
        if (Math.abs(v) >= 0.005) hasFx = true;
      }
      if (!sagaAcc && (r.fxSagaAccount === "665" || r.fxSagaAccount === "765")) {
        sagaAcc = r.fxSagaAccount;
      }
    }
    const aggFxDiff = hasFx ? Math.round(sumFx * 100) / 100 : null;
    if (!sagaAcc && aggFxDiff !== null && Math.abs(aggFxDiff) >= 0.01) {
      sagaAcc = aggFxDiff > 0 ? "765" : "665";
    }

    let displayInvoiceNumber = matchedInvoices[0]?.invoiceNumber || "";
    if (matchedInvoices.length === 2) {
      displayInvoiceNumber = `${matchedInvoices[0].invoiceNumber} + ${matchedInvoices[1].invoiceNumber}`;
    } else if (matchedInvoices.length >= 3) {
      displayInvoiceNumber = `${matchedInvoices[0].invoiceNumber} + ${matchedInvoices[1].invoiceNumber} (+${matchedInvoices.length - 2})`;
    }

    const first = primaryRows[0];
    byTransactionId.set(txId, {
      invoiceTable: String(first.invoiceTable) as ReconcilableInvoiceTable,
      invoiceId: Number(first.invoiceId),
      invoiceNumber: displayInvoiceNumber,
      direction: String(first.invoiceDirection || "out") === "in" ? "in" : "out",
      autoMarkedPaid: primaryRows.some((r) => Number(r.autoMarkedPaid) === 1),
      invoiceCount: matchedInvoices.length,
      matchedInvoices,
      fxDiffRon: aggFxDiff,
      fxSagaAccount: sagaAcc,
    });

    const stmtId = Number(first.statementId);
    countByStatementId.set(
      stmtId,
      (countByStatementId.get(stmtId) || 0) + matchedInvoices.length
    );

    for (const r of txRows) {
      const table = String(r.invoiceTable) as ReconcilableInvoiceTable;
      const invId = Number(r.invoiceId);
      const rowFx =
        r.fxDiffRon !== null &&
        r.fxDiffRon !== undefined &&
        Number.isFinite(Number(r.fxDiffRon))
          ? Number(r.fxDiffRon)
          : null;
      const rowSaga =
        r.fxSagaAccount === "665" || r.fxSagaAccount === "765"
          ? r.fxSagaAccount
          : null;

      byInvoiceKey.set(`${table}:${invId}`, {
        statementId: Number(r.statementId),
        transactionId: txId,
        txDate: String(r.txDate || ""),
        bankName: String(r.bankName || "Cont Bancar"),
        amount: Number(r.matchedAmount || 0),
        currency: String(r.currency || "RON"),
        matchReason: String(r.matchReason || "invoice_number"),
        autoMarkedPaid: Number(r.autoMarkedPaid) === 1,
        fxDiffRon: rowFx,
        fxSagaAccount: rowSaga,
        groupMatchId: r.groupMatchId ? String(r.groupMatchId) : null,
        groupInvoiceCount: matchedInvoices.length,
      });
    }
  }

  return { byInvoiceKey, byTransactionId, countByStatementId };
}
