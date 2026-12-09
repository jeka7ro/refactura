export interface MonthAccountSummary {
  key: string;
  bankName: string;
  iban: string;
  currency: string;
  openingBalance: number | null;
  closingBalance: number | null;
  count: number;
}

export interface StatementMonthGroup<T = any> {
  monthKey: string;
  monthLabel: string;
  items: T[];
  accounts: MonthAccountSummary[];
}

export type StatementSortColumn =
  | "date"
  | "bank"
  | "file"
  | "openingBalance"
  | "difference"
  | "closingBalance";

export type SortDirection = "asc" | "desc";

export interface StatementSortOptions {
  column: StatementSortColumn;
  direction: SortDirection;
}

export function formatStatementMonthLabel(ym?: string | null): string {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym || "Fără lună";
  const [y, m] = ym.split("-").map(Number);
  if (!y || m < 1 || m > 12) return ym;
  const d = new Date(y, m - 1, 1);
  const raw = d.toLocaleDateString("ro-RO", { month: "long", year: "numeric" });
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

export function formatStatementPeriodLabel(
  periodStart?: string | null,
  periodEnd?: string | null,
  fallback?: string | null
): string {
  const fmt = (iso?: string | null) => {
    if (!iso) return "";
    const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[3]}.${m[2]}.${m[1]}`;
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    return d.toLocaleDateString("ro-RO", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
  };
  const s = fmt(periodStart);
  const e = fmt(periodEnd);
  if (s && e) {
    return s === e ? s : `${s} – ${e}`;
  }
  return s || e || fallback || "—";
}

const STATEMENT_CURRENCY_ORDER: Record<string, number> = {
  RON: 0,
  LEI: 0,
  EUR: 1,
  USD: 2,
  GBP: 3,
  CHF: 4,
};

export function cleanStatementNotes(notes?: string | null): string {
  const trimmed = String(notes || "").trim();
  if (!trimmed) return "";
  if (/^sincronizat automat prin open banking(\s+psd2)?\.?$/i.test(trimmed)) {
    return "";
  }
  return trimmed;
}

export function getStatementBalanceDifference(
  stmt: Record<string, any>
): number | null {
  const hasOpen =
    stmt.openingBalance !== null &&
    stmt.openingBalance !== undefined &&
    stmt.openingBalance !== "" &&
    !isNaN(Number(stmt.openingBalance));
  const hasClose =
    stmt.closingBalance !== null &&
    stmt.closingBalance !== undefined &&
    stmt.closingBalance !== "" &&
    !isNaN(Number(stmt.closingBalance));
  if (hasOpen && hasClose) {
    return (
      Math.round(
        (Number(stmt.closingBalance) - Number(stmt.openingBalance)) * 100
      ) / 100
    );
  }

  const hasCredit =
    stmt.totalCredit !== null &&
    stmt.totalCredit !== undefined &&
    stmt.totalCredit !== "" &&
    !isNaN(Number(stmt.totalCredit));
  const hasDebit =
    stmt.totalDebit !== null &&
    stmt.totalDebit !== undefined &&
    stmt.totalDebit !== "" &&
    !isNaN(Number(stmt.totalDebit));
  if (hasCredit || hasDebit) {
    const cr = hasCredit ? Number(stmt.totalCredit) : 0;
    const db = hasDebit ? Number(stmt.totalDebit) : 0;
    if (cr !== 0 || db !== 0) {
      return Math.round((cr - db) * 100) / 100;
    }
  }
  return null;
}

function getCurrencySortRank(currency?: string | null): number {
  const cur = String(currency || "RON").trim().toUpperCase();
  return cur in STATEMENT_CURRENCY_ORDER ? STATEMENT_CURRENCY_ORDER[cur] : 99;
}

function compareStatementDatesDesc(
  a: Record<string, any>,
  b: Record<string, any>
): number {
  const aEnd = String(a.periodEnd || a.periodStart || a.statementMonth || "");
  const bEnd = String(b.periodEnd || b.periodStart || b.statementMonth || "");
  if (aEnd !== bEnd) return bEnd.localeCompare(aEnd);
  const aStart = String(a.periodStart || a.periodEnd || "");
  const bStart = String(b.periodStart || b.periodEnd || "");
  if (aStart !== bStart) return bStart.localeCompare(aStart);
  return 0;
}

export function sortStatementItems<T extends Record<string, any>>(
  items: T[],
  column: StatementSortColumn,
  direction: SortDirection
): T[] {
  const dirFactor = direction === "asc" ? 1 : -1;

  return [...items].sort((a, b) => {
    if (column === "date") {
      const aEnd = String(a.periodEnd || a.periodStart || a.statementMonth || "");
      const bEnd = String(b.periodEnd || b.periodStart || b.statementMonth || "");
      if (aEnd !== bEnd) return aEnd.localeCompare(bEnd) * dirFactor;
      const aStart = String(a.periodStart || a.periodEnd || "");
      const bStart = String(b.periodStart || b.periodEnd || "");
      if (aStart !== bStart) return aStart.localeCompare(bStart) * dirFactor;
      const rankDiff =
        getCurrencySortRank(a.currency) - getCurrencySortRank(b.currency);
      if (rankDiff !== 0) return rankDiff;
      const aAcc = String(a.iban || a.bankName || "").toUpperCase();
      const bAcc = String(b.iban || b.bankName || "").toUpperCase();
      if (aAcc !== bAcc) return aAcc.localeCompare(bAcc);
      return (Number(a.id || 0) - Number(b.id || 0)) * dirFactor;
    }

    if (column === "bank") {
      const aBank = String(a.bankName || "").trim();
      const bBank = String(b.bankName || "").trim();
      const bankCmp = aBank.localeCompare(bBank, "ro", { sensitivity: "base" });
      if (bankCmp !== 0) return bankCmp * dirFactor;
      const rankDiff =
        getCurrencySortRank(a.currency) - getCurrencySortRank(b.currency);
      if (rankDiff !== 0) return rankDiff * dirFactor;
      const aCur = String(a.currency || "RON").trim().toUpperCase();
      const bCur = String(b.currency || "RON").trim().toUpperCase();
      if (aCur !== bCur) return aCur.localeCompare(bCur) * dirFactor;
      const aIban = String(a.iban || "").replace(/\s+/g, "").toUpperCase();
      const bIban = String(b.iban || "").replace(/\s+/g, "").toUpperCase();
      if (aIban !== bIban) return aIban.localeCompare(bIban) * dirFactor;
      return compareStatementDatesDesc(a, b);
    }

    if (column === "file") {
      const aFile = String(a.fileName || "");
      const bFile = String(b.fileName || "");
      const fileCmp = aFile.localeCompare(bFile, "ro", {
        numeric: true,
        sensitivity: "base",
      });
      if (fileCmp !== 0) return fileCmp * dirFactor;
      return compareStatementDatesDesc(a, b);
    }

    // "openingBalance" | "difference" | "closingBalance"
    const rawA =
      column === "difference"
        ? getStatementBalanceDifference(a)
        : column === "openingBalance"
          ? a.openingBalance
          : a.closingBalance;
    const rawB =
      column === "difference"
        ? getStatementBalanceDifference(b)
        : column === "openingBalance"
          ? b.openingBalance
          : b.closingBalance;
    const aHas =
      rawA !== null &&
      rawA !== undefined &&
      rawA !== "" &&
      !isNaN(Number(rawA));
    const bHas =
      rawB !== null &&
      rawB !== undefined &&
      rawB !== "" &&
      !isNaN(Number(rawB));
    if (aHas !== bHas) return aHas ? -1 : 1;
    if (aHas && bHas) {
      const diff = Number(rawA) - Number(rawB);
      if (diff !== 0) return diff * dirFactor;
    }
    const rankDiff =
      getCurrencySortRank(a.currency) - getCurrencySortRank(b.currency);
    if (rankDiff !== 0) return rankDiff;
    return compareStatementDatesDesc(a, b);
  });
}

export function groupStatementsByMonth<T extends Record<string, any>>(
  statements: T[],
  sortOptions?: StatementSortOptions
): StatementMonthGroup<T>[] {
  const byMonth = new Map<string, T[]>();

  for (const st of statements) {
    const ym = String(st.statementMonth || "").trim() || "0000-00";
    const list = byMonth.get(ym);
    if (list) list.push(st);
    else byMonth.set(ym, [st]);
  }

  const sortedMonths = Array.from(byMonth.keys()).sort((a, b) =>
    b.localeCompare(a)
  );

  return sortedMonths.map((monthKey) => {
    const rawList = byMonth.get(monthKey) || [];
    // 1) Sort chronologically (01 -> 31) per currency & account FIRST
    //    so accMap always captures accurate month opening & closing balances.
    const chronologicalItems = [...rawList].sort((a, b) => {
      const aCur = String(a.currency || "RON").trim().toUpperCase();
      const bCur = String(b.currency || "RON").trim().toUpperCase();
      const aRank = getCurrencySortRank(aCur);
      const bRank = getCurrencySortRank(bCur);
      if (aRank !== bRank) return aRank - bRank;
      if (aCur !== bCur) return aCur.localeCompare(bCur);

      const aAcc =
        String(a.iban || "").replace(/\s+/g, "").toUpperCase() ||
        String(a.bankName || "").trim().toUpperCase();
      const bAcc =
        String(b.iban || "").replace(/\s+/g, "").toUpperCase() ||
        String(b.bankName || "").trim().toUpperCase();
      if (aAcc !== bAcc) return aAcc.localeCompare(bAcc);

      const aStart = String(a.periodStart || a.periodEnd || "");
      const bStart = String(b.periodStart || b.periodEnd || "");
      if (aStart !== bStart) return aStart.localeCompare(bStart);
      const aEnd = String(a.periodEnd || "");
      const bEnd = String(b.periodEnd || "");
      if (aEnd !== bEnd) return aEnd.localeCompare(bEnd);
      return String(a.fileName || "").localeCompare(
        String(b.fileName || ""),
        undefined,
        { numeric: true }
      );
    });

    const accMap = new Map<string, MonthAccountSummary>();
    for (const item of chronologicalItems) {
      const cur = String(item.currency || "RON").toUpperCase();
      const ibanClean = String(item.iban || "").replace(/\s+/g, "").toUpperCase();
      const bankClean = String(item.bankName || "Cont Bancar").trim();
      const accKey = ibanClean ? `${ibanClean}_${cur}` : `${bankClean}_${cur}`;

      const openNum =
        item.openingBalance !== null &&
        item.openingBalance !== undefined &&
        !isNaN(Number(item.openingBalance))
          ? Number(item.openingBalance)
          : null;
      const closeNum =
        item.closingBalance !== null &&
        item.closingBalance !== undefined &&
        !isNaN(Number(item.closingBalance))
          ? Number(item.closingBalance)
          : null;

      const existing = accMap.get(accKey);
      if (!existing) {
        accMap.set(accKey, {
          key: accKey,
          bankName: bankClean,
          iban: ibanClean,
          currency: cur,
          openingBalance: openNum,
          closingBalance: closeNum,
          count: 1,
        });
      } else {
        existing.count += 1;
        if (existing.openingBalance === null && openNum !== null) {
          existing.openingBalance = openNum;
        }
        if (closeNum !== null) {
          existing.closingBalance = closeNum;
        }
      }
    }

    const items = sortOptions
      ? sortStatementItems(
          chronologicalItems,
          sortOptions.column,
          sortOptions.direction
        )
      : chronologicalItems;

    return {
      monthKey,
      monthLabel: formatStatementMonthLabel(monthKey),
      items,
      accounts: Array.from(accMap.values()),
    };
  });
}
