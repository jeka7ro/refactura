export interface BankStatementTxSearchItem {
  id: number;
  txDate?: string | null;
  direction?: "credit" | "debit" | string | null;
  operationType?: string | null;
  amount?: number | string | null;
  debit?: number | string | null;
  credit?: number | string | null;
  runningBalance?: number | string | null;
  counterparty?: string | null;
  counterpartyCui?: string | null;
  counterpartyIban?: string | null;
  counterpartyBank?: string | null;
  reference?: string | null;
  operationRef?: string | null;
  rawDescription?: string | null;
  matchedInvoiceNumber?: string | null;
  matchedPartnerName?: string | null;
  matchedPartnerCui?: string | null;
  matchedInvoice?: {
    invoiceNumber?: string | null;
    partnerName?: string | null;
    partnerCui?: string | null;
  } | null;
}

export interface SmartStatementSearchResult<
  TTx extends BankStatementTxSearchItem = BankStatementTxSearchItem,
> {
  matches: boolean;
  headerMatchesAllTokens: boolean;
  matchedTransactions: TTx[];
}

const RO_MONTH_NAMES: Record<string, string> = {
  "01": "ianuarie ian",
  "02": "februarie feb",
  "03": "martie mar",
  "04": "aprilie apr",
  "05": "mai",
  "06": "iunie iun",
  "07": "iulie iul",
  "08": "august aug",
  "09": "septembrie sep sept",
  "10": "octombrie oct",
  "11": "noiembrie nov noi",
  "12": "decembrie dec",
};

export function foldBankSearchText(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  const base = String(raw)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u0219\u015f]/gi, "s")
    .replace(/[\u021b\u0163]/gi, "t")
    .toLowerCase();

  // Normalize spaced/dotted legal suffixes like "S R L" / "S.R.L." -> "srl", "S A" / "S.A." -> "sa", "P F A" -> "pfa"
  return base
    .replace(/\bs[\s.]*r[\s.]*l\b\.?/g, "srl")
    .replace(/\bs[\s.]*a\b\.?/g, "sa")
    .replace(/\bp[\s.]*f[\s.]*a\b\.?/g, "pfa")
    .replace(/\bi[\s.]*i\b\.?/g, "ii")
    .replace(/\s+/g, " ")
    .trim();
}

function compactAlphaNum(folded: string): string {
  return folded.replace(/[^a-z0-9]/g, "");
}

export function formatAmountSearchVariants(val: unknown): string {
  if (val === null || val === undefined || val === "") return "";
  const n = typeof val === "number" ? val : Number(val);
  if (!Number.isFinite(n)) return "";
  const abs = Math.abs(n);
  const plain2 = abs.toFixed(2);
  const comma2 = plain2.replace(".", ",");
  const roFormatted = abs.toLocaleString("ro-RO", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const intPart = Math.trunc(abs) === abs ? String(Math.trunc(abs)) : "";
  const sign = n < -0.004 ? "-" : n > 0.004 ? "+" : "";
  const signedVariants = sign
    ? `${sign}${plain2} ${sign}${comma2} ${sign}${roFormatted} ${intPart ? `${sign}${intPart}` : ""}`
    : "";
  return `${plain2} ${comma2} ${roFormatted} ${intPart} ${signedVariants}`.trim();
}

function formatDateSearchVariants(iso?: string | null): string {
  if (!iso) return "";
  const s = String(iso).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return s;
  const [, yyyy, mm, dd] = m;
  const roMonth = RO_MONTH_NAMES[mm] || "";
  return `${s} ${dd}.${mm}.${yyyy} ${dd}/${mm}/${yyyy} ${dd}.${mm} ${mm}.${yyyy} ${roMonth} ${yyyy}`;
}

function formatMonthSearchVariants(ym?: string | null): string {
  if (!ym) return "";
  const s = String(ym).trim();
  const m = s.match(/^(\d{4})-(\d{2})$/);
  if (!m) return s;
  const [, yyyy, mm] = m;
  const roMonth = RO_MONTH_NAMES[mm] || "";
  return `${s} ${mm}.${yyyy} ${mm}/${yyyy} ${roMonth} ${yyyy}`;
}

export function getSmartOperationSummaryLabel(tx: BankStatementTxSearchItem): string {
  const op = String(tx.operationType || "").toLowerCase();
  const cp = String(tx.counterparty || "").trim();
  const ref = String(tx.reference || "").replace(/\s{2,}/g, " ").trim();
  const raw = String(tx.rawDescription || "").replace(/\s{2,}/g, " ").trim();

  if (op === "comision" || /\bpackage fee\b|\bmonthly fee\b|\bcom\.\b|comision/i.test(`${ref} ${raw}`)) {
    if (cp && !/^RO\d{2}[A-Z]{4}/i.test(cp)) return cp;
    if (ref) return `Comision bancar (${ref.slice(0, 42)})`;
    return "Comision bancar";
  }

  if (cp && !/^RO\d{2}[A-Z]{4}/i.test(cp)) {
    return cp;
  }

  // Extract merchant from POS card strings if counterparty is empty
  const posMatch = `${ref} ${raw}`.match(
    /\d{4}\.\d{2}\.\d{2}\s+(.+?)\s+CUMPARARE\s+PRIN\s+POS/i
  );
  if (posMatch && posMatch[1]?.trim()) {
    return posMatch[1].trim();
  }

  if (ref) return ref.slice(0, 56);
  if (raw) return raw.slice(0, 56);
  if (op === "card") return "Plată cu cardul";
  if (String(tx.direction || "") === "credit" || op === "incasare") return "Încasare bancară";
  return "Plată bancară";
}

function expandTxSemanticKeywords(tx: BankStatementTxSearchItem): string {
  const op = String(tx.operationType || "").toLowerCase();
  const dir = String(tx.direction || "").toLowerCase();
  const combinedRaw = `${tx.counterparty || ""} ${tx.reference || ""} ${tx.rawDescription || ""}`;
  const tags: string[] = [];

  const isFee =
    op === "comision" ||
    op === "fee" ||
    /\bpackage fee\b|\bmonthly fee\b|\bfee\b|\bcom\.\b|comision|speze|dobanda|administrare/i.test(
      combinedRaw
    );
  if (isFee) {
    tags.push(
      "comision comisioane comision bancar speze taxa bancara administrare cont pachet fee"
    );
  }

  const isCard =
    op === "card" ||
    /\bpos\b|cumparare prin pos|card[:\s]+\d{4}|epos|apple pay|google pay/i.test(combinedRaw);
  if (isCard) {
    tags.push("card plata card cumparare pos");
  }

  if (dir === "credit" || op === "incasare") {
    tags.push("incasare incasari intrare intrari credit incasat");
  }
  if (dir === "debit" || op === "plata" || isCard || isFee) {
    tags.push("plata plati iesire iesiri debit achitat");
  }
  if (
    op === "transfer" ||
    /\binstant\b|\bordin\b|\bvirament\b|intrabancar|interbancar/i.test(combinedRaw)
  ) {
    tags.push("transfer ordin de plata virament op instant");
  }
  if (op === "schimb" || /\bfx\b|\bexchange\b|schimb valutar|conversie/i.test(combinedRaw)) {
    tags.push("schimb valutar conversie fx exchange");
  }

  const invNumber =
    tx.matchedInvoiceNumber || tx.matchedInvoice?.invoiceNumber || "";
  const invPartner =
    tx.matchedPartnerName || tx.matchedInvoice?.partnerName || "";
  const invCui = tx.matchedPartnerCui || tx.matchedInvoice?.partnerCui || "";

  if (invNumber || invPartner) {
    tags.push(
      `factura bifata facturi bifate reconciliata imperecheata ${invNumber} ${invPartner} ${invCui}`
    );
  } else if (dir === "debit" && !isFee) {
    tags.push("nebifata fara factura document lipsa");
  }

  return tags.join(" ");
}

function buildSearchIndexPair(rawText: string): {
  folded: string;
  dePunctuated: string;
  alnumCompact: string;
} {
  const folded = foldBankSearchText(rawText);
  return {
    folded,
    dePunctuated: folded.replace(/[.\-/_*]+/g, ""),
    alnumCompact: folded.replace(/[^a-z0-9]/g, ""),
  };
}

function normalizeQueryTokens(rawQuery: string): Array<{
  folded: string;
  dePunctuated: string;
  compact: string;
  hasDigit: boolean;
  numericAlt: string | null;
}> {
  const foldedQuery = foldBankSearchText(rawQuery);
  if (!foldedQuery) return [];
  return foldedQuery
    .split(/\s+/)
    .filter(Boolean)
    .map((tok) => {
      // Detect Romanian/English formatted numeric query like "1.531,11", "-49,00", "1,531.11", "49.00"
      let numericAlt: string | null = null;
      if (/^[+-]?[\d.,]+$/.test(tok) && /\d/.test(tok)) {
        let cleaned = tok;
        if (cleaned.includes(",") && cleaned.includes(".")) {
          if (cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")) {
            cleaned = cleaned.replace(/\./g, "").replace(",", ".");
          } else {
            cleaned = cleaned.replace(/,/g, "");
          }
        } else if (cleaned.includes(",")) {
          cleaned = cleaned.replace(",", ".");
        }
        const parsed = Number(cleaned);
        if (Number.isFinite(parsed)) {
          numericAlt = Math.abs(parsed).toFixed(2);
        }
      }
      const compact = compactAlphaNum(tok);
      return {
        folded: tok,
        dePunctuated: tok.replace(/[.\-/_*]+/g, ""),
        compact,
        hasDigit: /\d/.test(compact),
        numericAlt,
      };
    });
}

function tokenMatchesIndex(
  tok: {
    folded: string;
    dePunctuated: string;
    compact: string;
    hasDigit: boolean;
    numericAlt: string | null;
  },
  idx: { folded: string; dePunctuated: string; alnumCompact: string }
): boolean {
  if (tok.folded === "com") {
    // Standalone "com" in banking search means "comision" / "COM." — do not false-match ".com" domain TLDs (e.g. ultramsg.com)
    const withoutDomainTld = idx.folded.replace(/[a-z0-9-]+\.com\b/g, "");
    return withoutDomainTld.includes("com");
  }
  if (idx.folded.includes(tok.folded)) return true;
  if (tok.dePunctuated.length >= 2 && idx.dePunctuated.includes(tok.dePunctuated)) {
    return true;
  }
  if (tok.numericAlt && idx.folded.includes(tok.numericAlt)) return true;
  if (tok.hasDigit && tok.compact.length >= 4 && idx.alnumCompact.includes(tok.compact)) {
    return true;
  }
  return false;
}

export function buildTransactionSearchIndex(
  tx: BankStatementTxSearchItem,
  extraContext = ""
): { folded: string; dePunctuated: string; alnumCompact: string } {
  const amtNum =
    tx.amount !== null && tx.amount !== undefined
      ? Number(tx.amount)
      : tx.credit !== null && tx.credit !== undefined
        ? Number(tx.credit)
        : tx.debit !== null && tx.debit !== undefined
          ? Number(tx.debit)
          : null;
  const signedAmt =
    amtNum !== null && Number.isFinite(amtNum)
      ? String(tx.direction || "").toLowerCase() === "credit"
        ? Math.abs(amtNum)
        : -Math.abs(amtNum)
      : null;

  const rawText = [
    tx.counterparty || "",
    tx.counterpartyCui || "",
    tx.counterpartyIban || "",
    tx.counterpartyBank || "",
    tx.reference || "",
    tx.operationRef || "",
    tx.rawDescription || "",
    tx.operationType || "",
    formatDateSearchVariants(tx.txDate),
    formatAmountSearchVariants(amtNum),
    formatAmountSearchVariants(signedAmt),
    formatAmountSearchVariants(tx.debit),
    formatAmountSearchVariants(tx.credit),
    formatAmountSearchVariants(tx.runningBalance),
    expandTxSemanticKeywords(tx),
    extraContext,
  ].join(" ");

  return buildSearchIndexPair(rawText);
}

export function matchSmartLedgerTransaction(
  tx: BankStatementTxSearchItem & {
    bankName?: string | null;
    accountIban?: string | null;
    currency?: string | null;
    statementMonth?: string | null;
    statementFileName?: string | null;
  },
  rawSearchQuery: string
): boolean {
  const tokens = normalizeQueryTokens(rawSearchQuery);
  if (tokens.length === 0) return true;

  const extra = [
    tx.bankName || "",
    tx.accountIban || "",
    tx.currency || "",
    formatMonthSearchVariants(tx.statementMonth),
    tx.statementFileName || "",
  ].join(" ");

  const idx = buildTransactionSearchIndex(tx, extra);
  return tokens.every((tok) => tokenMatchesIndex(tok, idx));
}

export function evaluateSmartStatementSearch<
  TTx extends BankStatementTxSearchItem = BankStatementTxSearchItem,
>(
  statement: {
    bankName?: string | null;
    iban?: string | null;
    currency?: string | null;
    statementNumber?: string | null;
    statementMonth?: string | null;
    periodStart?: string | null;
    periodEnd?: string | null;
    openingBalance?: number | string | null;
    closingBalance?: number | string | null;
    totalDebit?: number | string | null;
    totalCredit?: number | string | null;
    fileName?: string | null;
    fileType?: string | null;
    notes?: string | null;
    matchedInvoicesCount?: number | null;
    transactions?: TTx[] | null;
  },
  rawSearchQuery: string
): SmartStatementSearchResult<TTx> {
  const txs = Array.isArray(statement.transactions) ? statement.transactions : [];
  const tokens = normalizeQueryTokens(rawSearchQuery);
  if (tokens.length === 0) {
    return {
      matches: true,
      headerMatchesAllTokens: true,
      matchedTransactions: [],
    };
  }

  const openNum =
    statement.openingBalance !== null && statement.openingBalance !== undefined
      ? Number(statement.openingBalance)
      : null;
  const closeNum =
    statement.closingBalance !== null && statement.closingBalance !== undefined
      ? Number(statement.closingBalance)
      : null;
  const netDiff =
    openNum !== null &&
    closeNum !== null &&
    Number.isFinite(openNum) &&
    Number.isFinite(closeNum)
      ? Number((closeNum - openNum).toFixed(2))
      : null;

  const headerRaw = [
    statement.bankName || "",
    statement.iban || "",
    statement.currency || "",
    statement.statementNumber ? `extras ${statement.statementNumber}` : "",
    statement.fileName || "",
    statement.fileType || "",
    statement.notes || "",
    formatMonthSearchVariants(statement.statementMonth),
    formatDateSearchVariants(statement.periodStart),
    formatDateSearchVariants(statement.periodEnd),
    formatAmountSearchVariants(statement.openingBalance),
    formatAmountSearchVariants(statement.closingBalance),
    formatAmountSearchVariants(statement.totalDebit),
    formatAmountSearchVariants(statement.totalCredit),
    formatAmountSearchVariants(netDiff),
    Number(statement.matchedInvoicesCount || 0) > 0
      ? "factura bifata facturi bifate reconciliata"
      : "",
  ].join(" ");

  const headerIdx = buildSearchIndexPair(headerRaw);
  const headerMatchesAllTokens = tokens.every((tok) =>
    tokenMatchesIndex(tok, headerIdx)
  );

  // Check individual transactions combined with parent statement context (so "comision decembrie" or "digi ron" matches the specific transaction!)
  const matchedTransactions: TTx[] = [];
  const txIndices: Array<{
    folded: string;
    dePunctuated: string;
    alnumCompact: string;
  }> = [];

  for (const tx of txs) {
    const txOnlyIdx = buildTransactionSearchIndex(tx);
    txIndices.push(txOnlyIdx);
    const combinedIdx = {
      folded: `${headerIdx.folded} ${txOnlyIdx.folded}`,
      dePunctuated: `${headerIdx.dePunctuated} ${txOnlyIdx.dePunctuated}`,
      alnumCompact: `${headerIdx.alnumCompact}${txOnlyIdx.alnumCompact}`,
    };
    const txSatisfiesAllTokens = tokens.every((tok) =>
      tokenMatchesIndex(tok, combinedIdx)
    );
    // Count a transaction as specifically matched if it contributes to at least one token not already satisfied by header alone (or if header didn't match all tokens)
    if (txSatisfiesAllTokens) {
      const txMatchesNonHeaderToken = tokens.some(
        (tok) =>
          !tokenMatchesIndex(tok, headerIdx) && tokenMatchesIndex(tok, txOnlyIdx)
      );
      if (!headerMatchesAllTokens || txMatchesNonHeaderToken) {
        matchedTransactions.push(tx);
      }
    }
  }

  if (headerMatchesAllTokens || matchedTransactions.length > 0) {
    return {
      matches: true,
      headerMatchesAllTokens,
      matchedTransactions,
    };
  }

  // Fallback: statement as a whole satisfies multi-transaction queries (e.g. searching two different counterparties that both appear in the same monthly PDF statement)
  if (txIndices.length > 1) {
    const wholeIdx = {
      folded: `${headerIdx.folded} ${txIndices.map((x) => x.folded).join(" ")}`,
      dePunctuated: `${headerIdx.dePunctuated} ${txIndices.map((x) => x.dePunctuated).join(" ")}`,
      alnumCompact: `${headerIdx.alnumCompact}${txIndices.map((x) => x.alnumCompact).join("")}`,
    };
    if (tokens.every((tok) => tokenMatchesIndex(tok, wholeIdx))) {
      const contributingTxs = txs.filter((_, i) =>
        tokens.some(
          (tok) =>
            !tokenMatchesIndex(tok, headerIdx) &&
            tokenMatchesIndex(tok, txIndices[i])
        )
      );
      return {
        matches: true,
        headerMatchesAllTokens: false,
        matchedTransactions: contributingTxs,
      };
    }
  }

  return {
    matches: false,
    headerMatchesAllTokens: false,
    matchedTransactions: [],
  };
}
