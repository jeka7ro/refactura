export interface HistoricalBnrInfo {
  foreignCurrency: "EUR" | "USD" | "GBP";
  rate: number;
}

export interface RecurringLineCandidate {
  key: string;
  rawDescription: string;
  unit: string;
  defaultQuantity: number;
  vatRate: number;
  devizCode?: string | null;
  devizType?: string | null;
  lastUnitPrice: number;
  lastInvoiceCurrency: string;
  lastIssueDate: string;
  lastInvoiceNumber: string;
  baseForeignCurrency?: "EUR" | "USD" | "GBP" | null;
  baseForeignPrice?: number | null;
  historicalRate?: number | null;
}

const RO_MONTHS_LOWER = [
  "ianuarie",
  "februarie",
  "martie",
  "aprilie",
  "mai",
  "iunie",
  "iulie",
  "august",
  "septembrie",
  "octombrie",
  "noiembrie",
  "decembrie",
];

const EN_MONTHS_LOWER = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

// Include common real-world typos such as "octomber"
const MONTH_PATTERNS_RO =
  "ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie";
const MONTH_PATTERNS_EN =
  "january|february|march|april|may|june|july|august|september|octom?ber|november|december";

function matchCapitalization(sample: string, targetLower: string): string {
  if (!sample) return targetLower;
  if (sample === sample.toUpperCase() && sample.length > 1) {
    return targetLower.toUpperCase();
  }
  const first = sample.charAt(0);
  if (first === first.toUpperCase() && first !== first.toLowerCase()) {
    return targetLower.charAt(0).toUpperCase() + targetLower.slice(1);
  }
  return targetLower;
}

function parseIssueDateYearMonth(issueDate?: string | null): {
  year: number;
  monthIdx: number; // 0..11
} {
  const now = new Date();
  if (!issueDate) {
    return { year: now.getFullYear(), monthIdx: now.getMonth() };
  }
  const m = String(issueDate).trim().match(/^(\d{4})-(\d{2})/);
  if (m) {
    const yr = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    if (yr >= 2000 && yr <= 2100 && mo >= 1 && mo <= 12) {
      return { year: yr, monthIdx: mo - 1 };
    }
  }
  const d = new Date(issueDate);
  if (!isNaN(d.getTime())) {
    return { year: d.getFullYear(), monthIdx: d.getMonth() };
  }
  return { year: now.getFullYear(), monthIdx: now.getMonth() };
}

/**
 * Updates month (+ year) mentions in a recurring invoice description to match `issueDate`,
 * while NEVER touching full DD.MM.YYYY contract dates (e.g. "Contract Nr. 10 din data de 10.10.2026").
 */
export function adaptRecurringDescriptionMonth(
  description: string,
  issueDate?: string | null
): { updatedDescription: string; hadMonthPattern: boolean } {
  const raw = String(description || "");
  if (!raw.trim()) {
    return { updatedDescription: raw, hadMonthPattern: false };
  }

  const { year, monthIdx } = parseIssueDateYearMonth(issueDate);
  const roLower = RO_MONTHS_LOWER[monthIdx];
  const enLower = EN_MONTHS_LOWER[monthIdx];
  let hadMonthPattern = false;

  // 1. Romanian month + optional 4-digit year (or standalone Romanian month after separator/keyword)
  const roWithYearRe = new RegExp(
    `\\b(${MONTH_PATTERNS_RO})(?:\\s+(20\\d{2}))?\\b`,
    "gi"
  );
  let out = raw.replace(roWithYearRe, (full, monthWord: string, yearWord?: string) => {
    // Avoid matching "mai" when used as Romanian adverb ("mai mult", "mai mic", "mai sus", etc.)
    if (monthWord.toLowerCase() === "mai" && !yearWord) {
      return full;
    }
    hadMonthPattern = true;
    const formattedMonth = matchCapitalization(monthWord, roLower);
    return `${formattedMonth} ${year}`;
  });

  // 2. English month + optional 4-digit year
  const enWithYearRe = new RegExp(
    `\\b(${MONTH_PATTERNS_EN})(?:\\s+(20\\d{2}))?\\b`,
    "gi"
  );
  out = out.replace(enWithYearRe, (full, monthWord: string, yearWord?: string) => {
    // Avoid matching English modal verb "may" unless capitalized or followed by year
    if (
      monthWord.toLowerCase() === "may" &&
      !yearWord &&
      monthWord.charAt(0) !== "M"
    ) {
      return full;
    }
    hadMonthPattern = true;
    const formattedMonth = matchCapitalization(monthWord, enLower);
    return `${formattedMonth} ${year}`;
  });

  // 3. Standalone MM/YYYY or MM.YYYY NOT preceded by DD. or DD/ (protects DD.MM.YYYY contract dates)
  if (!hadMonthPattern) {
    const numericMonthYearRe = /(?<![0-9./-])(0[1-9]|1[0-2])([/.])(20\d{2})\b/g;
    out = out.replace(numericMonthYearRe, (_full, _mm: string, sep: string) => {
      hadMonthPattern = true;
      const targetMm = String(monthIdx + 1).padStart(2, "0");
      return `${targetMm}${sep}${year}`;
    });
  }

  return { updatedDescription: out, hadMonthPattern };
}

export type RecurringBillingFrequency =
  | "daily"
  | "weekly"
  | "biweekly"
  | "monthly"
  | "bimonthly"
  | "quarterly"
  | "semiannual"
  | "yearly";

const RO_PERIOD_ADJECTIVES: Record<RecurringBillingFrequency, string> = {
  daily: "zilnic",
  weekly: "săptămânal",
  biweekly: "bilunar",
  monthly: "lunar",
  bimonthly: "la 2 luni",
  quarterly: "trimestrial",
  semiannual: "semestrial",
  yearly: "anual",
};

const EN_PERIOD_ADJECTIVES: Record<RecurringBillingFrequency, string> = {
  daily: "daily",
  weekly: "weekly",
  biweekly: "biweekly",
  monthly: "monthly",
  bimonthly: "bimonthly",
  quarterly: "quarterly",
  semiannual: "semiannual",
  yearly: "annual",
};

function parseIsoDateParts(issueDate?: string | null): {
  year: number;
  monthIdx: number; // 0..11
  day: number;
} {
  const now = new Date();
  if (issueDate) {
    const m = String(issueDate).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) {
      const yr = parseInt(m[1], 10);
      const mo = parseInt(m[2], 10);
      const dy = parseInt(m[3], 10);
      if (yr >= 2000 && yr <= 2100 && mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) {
        return { year: yr, monthIdx: mo - 1, day: dy };
      }
    }
  }
  const ym = parseIssueDateYearMonth(issueDate);
  return { year: ym.year, monthIdx: ym.monthIdx, day: now.getDate() };
}

function formatRoDateDots(year: number, monthIdx: number, day: number): string {
  const dt = new Date(Date.UTC(year, monthIdx, day));
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const yyyy = dt.getUTCFullYear();
  return `${dd}.${mm}.${yyyy}`;
}

function addMonthsLabel(
  year: number,
  monthIdx: number,
  offsetMonths: number,
  useEnglish: boolean,
  sampleCapitalization: string
): string {
  const total = year * 12 + monthIdx + offsetMonths;
  const targetYear = Math.floor(total / 12);
  const targetMonthIdx = ((total % 12) + 12) % 12;
  const baseWord = useEnglish
    ? EN_MONTHS_LOWER[targetMonthIdx]
    : RO_MONTHS_LOWER[targetMonthIdx];
  return `${matchCapitalization(sampleCapitalization, baseWord)} ${targetYear}`;
}

/**
 * Updates both the subscription period adjective ("Abonament lunar" <-> "Abonament săptămânal" / "trimestrial" / "anual")
 * and the period token ("Decembrie 2026" <-> "09.12.2026 – 15.12.2026" <-> "Decembrie 2026 – Februarie 2027")
 * according to `issueDate` and `frequency`, while NEVER altering contract dates ("din data de 10.10.2026").
 */
export function adaptRecurringDescriptionPeriod(
  description: string,
  issueDate?: string | null,
  frequency: RecurringBillingFrequency = "monthly"
): { updatedDescription: string; hadMonthPattern: boolean } {
  const raw = String(description || "");
  if (!raw.trim()) {
    return { updatedDescription: raw, hadMonthPattern: false };
  }

  let out = raw;
  let hadPattern = false;

  // 1. Adapt explicit Romanian period qualifier after "abonament"
  const roAdjRe =
    /\b(abonament(?:ul)?)\s+(zilnic|s[ăa]pt[ăa]m[âa]nal|bilunar|la\s+2\s+s[ăa]pt[ăa]m[âa]ni|lunar|la\s+2\s+luni|trimestrial|semestrial|anual)\b/gi;
  out = out.replace(roAdjRe, (_full, noun: string, oldAdj: string) => {
    hadPattern = true;
    const targetAdj = matchCapitalization(
      oldAdj,
      RO_PERIOD_ADJECTIVES[frequency] || "lunar"
    );
    return `${noun} ${targetAdj}`;
  });

  // 2. Adapt explicit English period qualifier before "subscription"
  const enAdjRe =
    /\b(daily|weekly|biweekly|monthly|bimonthly|quarterly|semiannual|annual|yearly)\s+(subscription)\b/gi;
  out = out.replace(enAdjRe, (_full, oldAdj: string, noun: string) => {
    hadPattern = true;
    const targetAdj = matchCapitalization(
      oldAdj,
      EN_PERIOD_ADJECTIVES[frequency] || "monthly"
    );
    return `${targetAdj} ${noun}`;
  });

  const { year, monthIdx, day } = parseIsoDateParts(issueDate);
  const isEnglishText =
    new RegExp(`\\b(${MONTH_PATTERNS_EN})\\b`, "i").test(out) &&
    !new RegExp(`\\b(${MONTH_PATTERNS_RO})\\b`, "i").test(out);

  const buildPeriodToken = (sampleWord = "Decembrie"): string => {
    if (frequency === "daily") {
      return formatRoDateDots(year, monthIdx, day);
    }
    if (frequency === "weekly") {
      return `${formatRoDateDots(year, monthIdx, day)} – ${formatRoDateDots(year, monthIdx, day + 6)}`;
    }
    if (frequency === "biweekly") {
      return `${formatRoDateDots(year, monthIdx, day)} – ${formatRoDateDots(year, monthIdx, day + 13)}`;
    }
    if (frequency === "bimonthly") {
      return `${addMonthsLabel(year, monthIdx, 0, isEnglishText, sampleWord)} – ${addMonthsLabel(year, monthIdx, 1, isEnglishText, sampleWord)}`;
    }
    if (frequency === "quarterly") {
      return `${addMonthsLabel(year, monthIdx, 0, isEnglishText, sampleWord)} – ${addMonthsLabel(year, monthIdx, 2, isEnglishText, sampleWord)}`;
    }
    if (frequency === "semiannual") {
      return `${addMonthsLabel(year, monthIdx, 0, isEnglishText, sampleWord)} – ${addMonthsLabel(year, monthIdx, 5, isEnglishText, sampleWord)}`;
    }
    if (frequency === "yearly") {
      return `${addMonthsLabel(year, monthIdx, 0, isEnglishText, sampleWord)} – ${addMonthsLabel(year, monthIdx, 11, isEnglishText, sampleWord)}`;
    }
    return addMonthsLabel(year, monthIdx, 0, isEnglishText, sampleWord);
  };

  let replacedToken = false;

  // 3a. Existing DD.MM.YYYY – DD.MM.YYYY date range (from weekly / biweekly)
  const dateRangeRe =
    /\b\d{2}\.\d{2}\.20\d{2}\s*[–—-]\s*\d{2}\.\d{2}\.20\d{2}\b/g;
  if (dateRangeRe.test(out)) {
    out = out.replace(dateRangeRe, () => {
      replacedToken = true;
      hadPattern = true;
      return buildPeriodToken("Decembrie");
    });
  }

  // 3b. Existing Month [YYYY] – Month YYYY range (from bimonthly / quarterly / semiannual / yearly)
  if (!replacedToken) {
    const allMonths = `${MONTH_PATTERNS_RO}|${MONTH_PATTERNS_EN}`;
    const monthRangeRe = new RegExp(
      `\\b(${allMonths})(?:\\s+20\\d{2})?\\s*[–—-]\\s*(?:${allMonths})\\s+20\\d{2}\\b`,
      "gi"
    );
    if (monthRangeRe.test(out)) {
      out = out.replace(monthRangeRe, (_full, firstMonth: string) => {
        replacedToken = true;
        hadPattern = true;
        return buildPeriodToken(firstMonth);
      });
    }
  }

  // 3c. Existing trailing "- DD.MM.YYYY" (from daily mode, NOT preceded by "data de" or "din")
  if (!replacedToken) {
    const trailingDailyRe = /([-–—]\s*)(\d{2}\.\d{2}\.20\d{2})(\s*)$/;
    if (trailingDailyRe.test(out) && !/(?:data\s+de|din)\s+\d{2}\.\d{2}\.20\d{2}\s*$/i.test(out)) {
      out = out.replace(trailingDailyRe, (_full, prefix: string, _dt: string, suffix: string) => {
        replacedToken = true;
        hadPattern = true;
        return `${prefix}${buildPeriodToken("Decembrie")}${suffix}`;
      });
    }
  }

  // 3d. Standard single month token (monthly or first time switching from monthly to another period)
  if (!replacedToken) {
    if (frequency === "monthly") {
      const mRes = adaptRecurringDescriptionMonth(out, issueDate);
      out = mRes.updatedDescription;
      if (mRes.hadMonthPattern) hadPattern = true;
    } else {
      const roMonthRe = new RegExp(
        `\\b(${MONTH_PATTERNS_RO})(?:\\s+(20\\d{2}))?\\b`,
        "gi"
      );
      out = out.replace(roMonthRe, (full, monthWord: string, yearWord?: string) => {
        if (monthWord.toLowerCase() === "mai" && !yearWord) return full;
        replacedToken = true;
        hadPattern = true;
        return buildPeriodToken(monthWord);
      });

      if (!replacedToken) {
        const enMonthRe = new RegExp(
          `\\b(${MONTH_PATTERNS_EN})(?:\\s+(20\\d{2}))?\\b`,
          "gi"
        );
        out = out.replace(enMonthRe, (full, monthWord: string, yearWord?: string) => {
          if (
            monthWord.toLowerCase() === "may" &&
            !yearWord &&
            monthWord.charAt(0) !== "M"
          ) {
            return full;
          }
          replacedToken = true;
          hadPattern = true;
          return buildPeriodToken(monthWord);
        });
      }
    }
  }

  return { updatedDescription: out, hadMonthPattern: hadPattern };
}

/**
 * Produces a month-independent canonical signature so "Servicii - Octombrie",
 * "Servicii - Noiembrie 2026" and "Servicii - Decembrie 2026" deduplicate cleanly into one item.
 */
export function canonicalizeRecurringProductKey(description: string): string {
  const s = String(description || "").trim();
  if (!s) return "";
  return s
    .replace(
      new RegExp(`\\b(${MONTH_PATTERNS_RO}|${MONTH_PATTERNS_EN})(?:\\s+20\\d{2})?\\b`, "gi"),
      "<MONTH>"
    )
    .replace(/(?<![0-9./-])(0[1-9]|1[0-2])[/.](20\d{2})\b/g, "<MONTH>")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * Extracts historical BNR exchange rate and reference foreign currency from invoice notes.
 * Matches:
 * - "Factură emisă la cursul BNR la data de 05.11.2026: 1 EUR = 5.3398 RON."
 * - "Curs EUR = 5.3426 Lei (din 2026-11-09)"
 * - "curs EUR = 5.3527 LEI"
 * - "EUR la curs 5.2429"
 */
export function extractHistoricalBnrRateFromNotes(
  notes?: string | null
): HistoricalBnrInfo | null {
  const txt = String(notes || "");
  if (!txt) return null;

  const patterns: RegExp[] = [
    /1\s*(EUR|USD|GBP)\s*=\s*([0-9]+[.,][0-9]{2,6})\s*(?:RON|LEI)/i,
    /curs(?:\s+bnr|\s+valutar)?\s*(EUR|USD|GBP)\s*[:=]\s*([0-9]+[.,][0-9]{2,6})/i,
    /(EUR|USD|GBP)\s+la\s+curs(?:ul)?\s*[:=]?\s*([0-9]+[.,][0-9]{2,6})/i,
  ];

  for (const re of patterns) {
    const m = txt.match(re);
    if (m) {
      const cur = m[1].toUpperCase() as "EUR" | "USD" | "GBP";
      const rate = parseFloat(m[2].replace(",", "."));
      if (Number.isFinite(rate) && rate > 0.5 && rate < 50) {
        return { foreignCurrency: cur, rate };
      }
    }
  }
  return null;
}

/**
 * Infers the exact contractual foreign unit price (e.g. 5, 10, 40, 100, 200, 300 EUR)
 * from a historical RON unitPrice and the BNR exchange rate printed on that invoice.
 */
export function inferCleanForeignBasePrice(
  unitPriceRon: number,
  historicalRate: number
): number | null {
  if (
    !Number.isFinite(unitPriceRon) ||
    unitPriceRon <= 0 ||
    !Number.isFinite(historicalRate) ||
    historicalRate <= 0
  ) {
    return null;
  }

  const rawForeign = unitPriceRon / historicalRate;
  const roundedRon = Math.round(unitPriceRon * 100) / 100;

  // Check clean contractual increments first: integer, 0.50, 0.25, 0.10, 0.05, 0.01
  const steps = [1, 2, 4, 10, 20, 100];
  for (const factor of steps) {
    const candidate = Math.round(rawForeign * factor) / factor;
    if (candidate <= 0) continue;
    const reconverted = Math.round(candidate * historicalRate * 100) / 100;
    if (Math.abs(reconverted - roundedRon) <= 0.01) {
      return candidate;
    }
  }

  return Math.round(rawForeign * 10000) / 10000;
}

export function computeDynamicClientProductPrice(params: {
  candidate: Pick<
    RecurringLineCandidate,
    | "lastUnitPrice"
    | "lastInvoiceCurrency"
    | "baseForeignCurrency"
    | "baseForeignPrice"
  >;
  targetCurrency: string;
  ratesToRon: Record<string, number | undefined>;
}): {
  unitPrice: number;
  recalculatedFromForeign: boolean;
  foreignCurrency?: string;
  foreignUnitPrice?: number;
  appliedRate?: number;
} {
  const { candidate, targetCurrency, ratesToRon } = params;
  const targetCur = String(targetCurrency || "RON").toUpperCase();
  const lastCur = String(candidate.lastInvoiceCurrency || "RON").toUpperCase();

  // Case A: Invoice was in RON, backed by a known foreign currency (EUR/USD/GBP) at BNR rate
  if (candidate.baseForeignCurrency && candidate.baseForeignPrice && candidate.baseForeignPrice > 0) {
    const fCur = candidate.baseForeignCurrency.toUpperCase();
    if (targetCur === fCur) {
      return {
        unitPrice: Math.round(candidate.baseForeignPrice * 100) / 100,
        recalculatedFromForeign: true,
        foreignCurrency: fCur,
        foreignUnitPrice: candidate.baseForeignPrice,
        appliedRate: 1,
      };
    }
    if (targetCur === "RON") {
      const liveRate = ratesToRon[fCur];
      if (liveRate && liveRate > 0) {
        return {
          unitPrice: Math.round(candidate.baseForeignPrice * liveRate * 100) / 100,
          recalculatedFromForeign: true,
          foreignCurrency: fCur,
          foreignUnitPrice: candidate.baseForeignPrice,
          appliedRate: liveRate,
        };
      }
    }
  }

  // Case B: Previous invoice was directly in EUR/USD/GBP (e.g. external client)
  if (lastCur !== "RON") {
    if (targetCur === lastCur) {
      return {
        unitPrice: Math.round(candidate.lastUnitPrice * 100) / 100,
        recalculatedFromForeign: false,
        foreignCurrency: lastCur,
        foreignUnitPrice: candidate.lastUnitPrice,
      };
    }
    if (targetCur === "RON" && ratesToRon[lastCur]) {
      const r = ratesToRon[lastCur]!;
      return {
        unitPrice: Math.round(candidate.lastUnitPrice * r * 100) / 100,
        recalculatedFromForeign: true,
        foreignCurrency: lastCur,
        foreignUnitPrice: candidate.lastUnitPrice,
        appliedRate: r,
      };
    }
  }

  // Case C: Fixed RON price without foreign currency indexing
  return {
    unitPrice: Math.round(candidate.lastUnitPrice * 100) / 100,
    recalculatedFromForeign: false,
  };
}
