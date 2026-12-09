import path from "path";
import zlib from "zlib";
import * as XLSX from "xlsx";
import { and, eq, inArray, sql } from "drizzle-orm";
import { bankStatements } from "../drizzle/schema";
import { readStoredFileBuffer } from "./fileStore";

export type BankTxDirection = "credit" | "debit";
export type BankTxOperationType =
  | "incasare"
  | "plata"
  | "card"
  | "comision"
  | "schimb_valutar";

export interface ParsedBankTransaction {
  txIndex: number;
  txDate: string;
  rawDate: string;
  direction: BankTxDirection;
  operationType: BankTxOperationType;
  amount: number;
  debit: number | null;
  credit: number | null;
  runningBalance: number | null;
  counterparty: string | null;
  counterpartyCui: string | null;
  counterpartyIban: string | null;
  counterpartyBank: string | null;
  reference: string | null;
  operationRef: string | null;
  rawDescription: string;
}

export interface ParsedBankStatementHeader {
  companyName: string | null;
  branch: string | null;
  accountType: string | null;
  iban: string | null;
  bankName: string | null;
  currency: string | null;
  statementDate: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  openingBalance: number | null;
  totalDebit: number | null;
  totalCredit: number | null;
  closingBalance: number | null;
}

export interface ParsedBankStatementResult {
  header: ParsedBankStatementHeader;
  transactions: ParsedBankTransaction[];
}

const RO_MONTHS: Record<string, string> = {
  ianuarie: "01",
  februarie: "02",
  martie: "03",
  aprilie: "04",
  mai: "05",
  iunie: "06",
  iulie: "07",
  august: "08",
  septembrie: "09",
  octombrie: "10",
  noiembrie: "11",
  decembrie: "12",
  ian: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  iun: "06",
  iul: "07",
  aug: "08",
  sep: "09",
  sept: "09",
  oct: "10",
  noi: "11",
  nov: "11",
  dec: "12",
  jan: "01",
  may: "05",
  jun: "06",
  jul: "07",
};

function parseStatementAmount(raw?: string | number | null): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? Number(raw.toFixed(2)) : null;
  let s = String(raw).trim().replace(/\s+/g, "");
  if (!s) return null;
  const neg = s.startsWith("-") || (s.startsWith("(") && s.endsWith(")"));
  s = s.replace(/^[+-]/, "").replace(/[()]/g, "").replace(/[^0-9.,]/g, "");
  if (!s) return null;

  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma > -1 && lastDot > -1) {
    if (lastComma > lastDot) {
      s = s.replace(/\./g, "").replace(",", ".");
    } else {
      s = s.replace(/,/g, "");
    }
  } else if (lastComma > -1) {
    const after = s.length - lastComma - 1;
    s = after === 3 ? s.replace(/,/g, "") : s.replace(",", ".");
  } else if (lastDot > -1) {
    const parts = s.split(".");
    if (parts.length > 2) {
      const dec = parts.pop();
      s = `${parts.join("")}.${dec}`;
    } else if (parts[1]?.length === 3 && parts[0].length >= 1) {
      s = parts.join("");
    }
  }

  const num = Number(s);
  if (!Number.isFinite(num)) return null;
  return Number((neg ? -num : num).toFixed(2));
}

export function parseBankTxDate(raw?: string | null): string | null {
  if (!raw) return null;
  const clean = String(raw).trim().replace(/\s+/g, " ");
  const roMatch = clean.toLowerCase().match(/^(\d{1,2})\s+([a-zăâîșț.]+)\s+(20\d{2})$/i);
  if (roMatch) {
    const mKey = roMatch[2].replace(/\.$/, "");
    if (RO_MONTHS[mKey]) {
      return `${roMatch[3]}-${RO_MONTHS[mKey]}-${roMatch[1].padStart(2, "0")}`;
    }
  }
  const dmy = clean.match(/^(\d{1,2})[./-](\d{1,2})[./-](20\d{2})$/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  }
  const dmyShort = clean.match(/^(\d{2})[./-](\d{2})[./-](\d{2})$/);
  if (dmyShort) {
    return `20${dmyShort[3]}-${dmyShort[2]}-${dmyShort[1]}`;
  }
  const iso = clean.match(/^(20\d{2})-(\d{2})-(\d{2})/);
  if (iso) {
    return `${iso[1]}-${iso[2]}-${iso[3]}`;
  }
  return null;
}

function parsePdfToUnicodeCmap(s: string): Map<number, string> {
  const cmap = new Map<number, string>();
  const charBlocks = s.match(/beginbfchar([\s\S]*?)endbfchar/g) || [];
  for (const b of charBlocks) {
    const pairs = b.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g) || [];
    for (const p of pairs) {
      const m = p.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/);
      if (m) {
        const src = parseInt(m[1], 16);
        const dstHex = m[2];
        let str = "";
        for (let i = 0; i < dstHex.length; i += 4) {
          str += String.fromCharCode(parseInt(dstHex.slice(i, i + 4), 16));
        }
        cmap.set(src, str);
      }
    }
  }
  const rangeBlocks = s.match(/beginbfrange([\s\S]*?)endbfrange/g) || [];
  for (const b of rangeBlocks) {
    for (const line of b.split(/[\r\n]+/)) {
      const arrMatch = line.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([^\]]+)\]/);
      if (arrMatch) {
        const start = parseInt(arrMatch[1], 16);
        const end = parseInt(arrMatch[2], 16);
        const hexes = (arrMatch[3].match(/<([0-9A-Fa-f]+)>/g) || []).map((h) =>
          parseInt(h.slice(1, -1), 16)
        );
        for (let code = start, idx = 0; code <= end && idx < hexes.length; code++, idx++) {
          cmap.set(code, String.fromCharCode(hexes[idx]));
        }
        continue;
      }
      const m = line.match(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/);
      if (m) {
        const start = parseInt(m[1], 16);
        const end = parseInt(m[2], 16);
        let dst = parseInt(m[3], 16);
        for (let code = start; code <= end; code++) {
          cmap.set(code, String.fromCharCode(dst++));
        }
      }
    }
  }
  return cmap;
}

export interface PositionedPdfItem {
  page: number;
  x: number;
  y: number;
  text: string;
}

export function extractPositionedPdfItems(buf: Buffer): PositionedPdfItem[] {
  const raw = buf.toString("latin1");
  const objMap = new Map<number, string>();
  const objStreamMap = new Map<number, string>();
  const objRegex = /(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g;
  let om: RegExpExecArray | null;

  while ((om = objRegex.exec(raw)) !== null) {
    const id = Number(om[1]);
    const body = om[2];
    objMap.set(id, body);
    const sm = body.match(/stream[\r\n]+([\s\S]*?)[\r\n]+endstream/);
    if (sm) {
      let dec: string | null = null;
      const bytes = Buffer.from(sm[1], "latin1");
      try {
        dec = zlib.inflateSync(bytes, { maxOutputLength: 32 * 1024 * 1024 }).toString("latin1");
      } catch (e: any) {
        if (e?.code !== "ERR_BUFFER_TOO_LARGE") {
          try {
            dec = zlib
              .inflateRawSync(bytes, { maxOutputLength: 32 * 1024 * 1024 })
              .toString("latin1");
          } catch (re: any) {
            dec = re?.code === "ERR_BUFFER_TOO_LARGE" ? null : sm[1];
          }
        }
      }
      if (dec !== null) {
        objStreamMap.set(id, dec);
        if (/\/Type\s*\/ObjStm\b/.test(body)) {
          const firstM = body.match(/\/First\s+(\d+)/);
          if (firstM) {
            const first = Number(firstM[1]);
            const headerTokens = dec
              .slice(0, first)
              .trim()
              .split(/\s+/)
              .map(Number);
            const pairs: Array<{ id: number; off: number }> = [];
            for (let k = 0; k + 1 < headerTokens.length; k += 2) {
              if (Number.isFinite(headerTokens[k]) && Number.isFinite(headerTokens[k + 1])) {
                pairs.push({ id: headerTokens[k], off: first + headerTokens[k + 1] });
              }
            }
            for (let k = 0; k < pairs.length; k++) {
              const endOff = k + 1 < pairs.length ? pairs[k + 1].off : dec.length;
              objMap.set(pairs[k].id, dec.slice(pairs[k].off, endOff));
            }
          }
        }
      }
    }
  }

  const fontObjCmap = new Map<number, Map<number, string>>();
  const globalCmap = new Map<number, string>();
  for (const [id, body] of objMap.entries()) {
    const tu = body.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
    if (tu) {
      const cs = objStreamMap.get(Number(tu[1]));
      if (cs && (cs.includes("beginbfchar") || cs.includes("beginbfrange"))) {
        const cm = parsePdfToUnicodeCmap(cs);
        fontObjCmap.set(id, cm);
        cm.forEach((v, k) => {
          if (!globalCmap.has(k)) globalCmap.set(k, v);
        });
      }
    }
  }

  const resolveFontDict = (dictStr: string): Map<string, Map<number, string>> => {
    const map = new Map<string, Map<number, string>>();
    const refRegex = /\/(F\w+)\s+(\d+)\s+0\s+R/g;
    let rm: RegExpExecArray | null;
    while ((rm = refRegex.exec(dictStr)) !== null) {
      const cm = fontObjCmap.get(Number(rm[2]));
      if (cm) map.set(rm[1], cm);
    }
    return map;
  };

  let pageIds: number[] = [];
  for (const [, body] of objMap.entries()) {
    if (/\/Type\s*\/Pages\b/.test(body)) {
      const km = body.match(/\/Kids\s*\[([^\]]+)\]/);
      if (km) {
        const rr = /(\d+)\s+0\s+R/g;
        let m: RegExpExecArray | null;
        while ((m = rr.exec(km[1])) !== null) pageIds.push(Number(m[1]));
      }
    }
  }
  if (pageIds.length === 0) {
    for (const [id, body] of objMap.entries()) {
      if (/\/Type\s*\/Page\b/.test(body) && !/\/Type\s*\/Pages\b/.test(body)) {
        pageIds.push(id);
      }
    }
  }

  const decodeLiteralBytes = (inner: string): number[] => {
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i++) {
      const ch = inner.charCodeAt(i);
      if (ch === 0x5c && i + 1 < inner.length) {
        const nxt = inner[++i];
        if (nxt >= "0" && nxt <= "7") {
          let oct = nxt;
          if (i + 1 < inner.length && inner[i + 1] >= "0" && inner[i + 1] <= "7") {
            oct += inner[++i];
          }
          if (i + 1 < inner.length && inner[i + 1] >= "0" && inner[i + 1] <= "7") {
            oct += inner[++i];
          }
          bytes.push(parseInt(oct, 8) & 0xff);
        } else if (nxt === "n") bytes.push(0x0a);
        else if (nxt === "r") bytes.push(0x0d);
        else if (nxt === "t") bytes.push(0x09);
        else if (nxt === "\r" || nxt === "\n") {
          if (nxt === "\r" && inner[i + 1] === "\n") i++;
        } else {
          bytes.push(nxt.charCodeAt(0) & 0xff);
        }
      } else {
        bytes.push(ch & 0xff);
      }
    }
    return bytes;
  };

  const decodeToken = (tok: string, cmap: Map<number, string>): string => {
    if (tok.startsWith("<")) {
      const hex = tok.slice(1, -1);
      const step = cmap.size > 0 && hex.length % 4 === 0 ? 4 : 2;
      let out = "";
      for (let i = 0; i < hex.length; i += step) {
        const code = parseInt(hex.slice(i, i + step), 16);
        if (cmap.has(code)) out += cmap.get(code);
        else if (code >= 32 && code <= 126) out += String.fromCharCode(code);
      }
      return out;
    }
    const bytes = decodeLiteralBytes(tok.slice(1, -1));
    if (cmap.size > 0 && bytes.length >= 2 && bytes.length % 2 === 0) {
      let hits = 0;
      for (let k = 0; k < bytes.length; k += 2) {
        if (cmap.has((bytes[k] << 8) | bytes[k + 1])) hits++;
      }
      if (hits > 0) {
        let out = "";
        for (let k = 0; k < bytes.length; k += 2) {
          const cid = (bytes[k] << 8) | bytes[k + 1];
          if (cmap.has(cid)) out += cmap.get(cid);
          else if (cid >= 32 && cid <= 126) out += String.fromCharCode(cid);
        }
        return out;
      }
    }
    let out = "";
    for (const b of bytes) {
      if (cmap.has(b)) out += cmap.get(b);
      else if (b >= 32) out += String.fromCharCode(b);
    }
    return out;
  };

  const items: PositionedPdfItem[] = [];

  const parseContentStream = (
    content: string,
    pageNum: number,
    fonts: Map<string, Map<number, string>>
  ) => {
    const btBlocks = content.match(/BT[\s\S]*?ET/g) || [];
    for (const block of btBlocks) {
      let curFont = "";
      let x = 0;
      let y = 0;
      const opRegex =
        /\/(F\w+)\s+[-\d.]+\s+Tf|([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+Tm|([-\d.]+)\s+([-\d.]+)\s+T[dD]|(\[(?:[^\[\]]|\((?:\\.|[^\\)])*\))*\]|\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f]+>)\s*T[jJ]/g;
      let m: RegExpExecArray | null;
      while ((m = opRegex.exec(block)) !== null) {
        if (m[1]) {
          curFont = m[1];
        } else if (m[6] !== undefined && m[7] !== undefined) {
          x = parseFloat(m[6]);
          y = parseFloat(m[7]);
        } else if (m[8] !== undefined && m[9] !== undefined) {
          x += parseFloat(m[8]);
          y += parseFloat(m[9]);
        } else if (m[10]) {
          const cmap = fonts.get(curFont) || globalCmap;
          let txt = "";
          const sub = /\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f]+>/g;
          let st: RegExpExecArray | null;
          while ((st = sub.exec(m[10])) !== null) {
            txt += decodeToken(st[0], cmap);
          }
          txt = txt.normalize("NFKC").replace(/\s+/g, " ").trim();
          if (txt) {
            items.push({ page: pageNum, x, y, text: txt });
          }
        }
      }
    }
  };

  if (pageIds.length > 0) {
    pageIds.forEach((pid, idx) => {
      const body = objMap.get(pid) || "";
      const fonts = resolveFontDict(body);
      const resRef = body.match(/\/Resources\s+(\d+)\s+0\s+R/);
      if (resRef && objMap.has(Number(resRef[1]))) {
        const resBody = objMap.get(Number(resRef[1]))!;
        resolveFontDict(resBody).forEach((v, k) => fonts.set(k, v));
        const fdr = resBody.match(/\/Font\s+(\d+)\s+0\s+R/);
        if (fdr && objMap.has(Number(fdr[1]))) {
          resolveFontDict(objMap.get(Number(fdr[1]))!).forEach((v, k) => fonts.set(k, v));
        }
      }
      const fdd = body.match(/\/Font\s+(\d+)\s+0\s+R/);
      if (fdd && objMap.has(Number(fdd[1]))) {
        resolveFontDict(objMap.get(Number(fdd[1]))!).forEach((v, k) => fonts.set(k, v));
      }

      const contentIds: number[] = [];
      const arrC = body.match(/\/Contents\s*\[([^\]]+)\]/);
      if (arrC) {
        const rr = /(\d+)\s+0\s+R/g;
        let m: RegExpExecArray | null;
        while ((m = rr.exec(arrC[1])) !== null) contentIds.push(Number(m[1]));
      } else {
        const sc = body.match(/\/Contents\s+(\d+)\s+0\s+R/);
        if (sc) contentIds.push(Number(sc[1]));
      }
      const content = contentIds.map((cid) => objStreamMap.get(cid) || "").join("\n");
      if (content) parseContentStream(content, idx + 1, fonts);
    });
  } else {
    // Fallback for minimal synthetic PDFs without /Type /Page dictionaries
    let p = 1;
    for (const [, cs] of objStreamMap.entries()) {
      if (cs.includes("BT") && cs.includes("ET")) {
        parseContentStream(cs, p++, new Map());
      }
    }
  }

  return items;
}

export function enrichTransactionDetails(
  rawDescription: string,
  direction: BankTxDirection
): {
  operationType: BankTxOperationType;
  counterparty: string | null;
  counterpartyCui: string | null;
  counterpartyIban: string | null;
  counterpartyBank: string | null;
  reference: string | null;
  operationRef: string | null;
} {
  const desc = String(rawDescription || "").replace(/\s+/g, " ").trim();
  let operationType: BankTxOperationType =
    direction === "credit" ? "incasare" : "plata";
  let counterparty: string | null = null;
  let counterpartyCui: string | null = null;
  let counterpartyIban: string | null = null;
  let counterpartyBank: string | null = null;
  let reference: string | null = null;
  let operationRef: string | null = null;

  // 1. Extract IBAN & CUI if present
  const ibanMatch = desc.match(
    /\b(?:CONT\s+)?(RO\d{2}[A-Z]{4}[A-Z0-9]{16}|[A-Z]{2}\d{2}[A-Z0-9]{10,28})\b/
  );
  if (ibanMatch && /^[A-Z]{2}\d{2}/.test(ibanMatch[1])) {
    counterpartyIban = ibanMatch[1];
  }
  const cuiMatch = desc.match(/\b(?:CUI|CIF)\s*[:.]?\s*(RO?\s*\d{4,10}|\d{4,10})\b/i);
  if (cuiMatch) {
    counterpartyCui = cuiMatch[1].replace(/\s+/g, "").toUpperCase();
  }

  // 2. Bank fees / interest
  if (
    /\b(?:Package\s+Fee|COM\.\s*SENT|COMISION|DOBANDA\s+APLICATA|Account\s+Fee|Monthly\s+Fee)\b/i.test(
      desc
    )
  ) {
    operationType = "comision";
    counterparty = "Comision / Dobândă bancară";
    reference = desc;
    return {
      operationType,
      counterparty,
      counterpartyCui,
      counterpartyIban,
      counterpartyBank,
      reference,
      operationRef,
    };
  }

  // 3. FX / Internal compensation ("compensare debit 001002 EUR 20 32 @5 285")
  if (/^compensare\s+/i.test(desc) || /\b(?:schimb\s+valutar|FX\s+conversion)\b/i.test(desc)) {
    operationType = "schimb_valutar";
    const rateM = desc.match(/@\s*(\d+)\s+(\d{2,4})|@\s*(\d+[.,]\d+)/);
    const refNum = desc.match(/\b(\d{5,12})\b/)?.[1] || null;
    operationRef = refNum;
    counterparty = "Compensare / Schimb valutar";
    reference = rateM
      ? `Curs ${rateM[3] || `${rateM[1]}.${rateM[2]}`}`
      : desc;
    return {
      operationType,
      counterparty,
      counterpartyCui,
      counterpartyIban,
      counterpartyBank,
      reference,
      operationRef,
    };
  }

  // 4. Card POS purchase ("+CMS CLT-3566937222 Card 5586-84XX-XXXX-1396 2026.10.14 DIGI ROMANIA SA ROM-BUCURESTI ...")
  if (/\bCard\s+\d{4}[-*X0-9]+/i.test(desc) || /\bCUMPARARE\s+PRIN\s+POS\b/i.test(desc)) {
    operationType = "card";
    const clt = desc.match(/\bCLT-\d+\b/i)?.[0] || null;
    const cardM = desc.match(/\b(Card\s+[0-9X*-]{10,22})/i)?.[1] || null;
    operationRef = clt;
    const merchM = desc.match(
      /\b20\d{2}[./-]\d{2}[./-]\d{2}\s+(.+?)(?:\s+ROM-[A-Z-]+|\s+[A-Z]{2,3}-[A-Z-]+|\s+\d{6,}\s*Auth|\s+Auth\s+code)/i
    );
    if (merchM) {
      counterparty = merchM[1]
        .replace(/\d{3}[A-Z0-9]{5,}$/, "")
        .trim();
    }
    const authM = desc.match(/Auth\s+code\s+(\d+)/i)?.[1];
    reference = [cardM, authM ? `Auth ${authM}` : null].filter(Boolean).join(" · ") || "Plată POS";
    return {
      operationType,
      counterparty,
      counterpartyCui,
      counterpartyIban,
      counterpartyBank,
      reference,
      operationRef,
    };
  }

  // 5. SEPA EUR incoming/outgoing ("+GPP 6251612734 SCT REF. 6251612734 EUR 40 00 DAVIDE CHAPE SRL 09D446... INV-0007 VI/N/...")
  const sepaM = desc.match(
    /^\+?GPP\s+(\d+)\s+SCT\s+REF\.\s+\d+\s+[A-Z]{3}\s+\d+(?:\s+\d{2})?\s+(.+)$/i
  );
  if (sepaM) {
    operationRef = sepaM[1];
    const rest = sepaM[2].trim();
    // Split at 16+ hex/alnum end-to-end token if present
    const tokenSplit = rest.match(/^(.+?)\s+([A-Z0-9]{18,35})\s*(.*)$/i);
    if (tokenSplit) {
      counterparty = tokenSplit[1].trim();
      const tail = tokenSplit[3]
        .replace(/\s+VI\/[A-Z0-9\/]+$/i, "")
        .trim();
      reference = tail || tokenSplit[2];
    } else {
      counterparty = rest.slice(0, 80);
    }
    return {
      operationType,
      counterparty,
      counterpartyCui,
      counterpartyIban,
      counterpartyBank,
      reference,
      operationRef,
    };
  }

  // 6. Domestic RON transfer ("Incasare [Instant] in RON 00577547760 GURMAND PLAMADEALA SRL CUI: 36803566 CONT RO40... LA RAIFFEISEN BANK ... E2E ... fact nr FACT 0010 NONREF")
  const domPrefix = desc.match(
    /^(?:Incasare|Plata)(?:\s+(?:Instant|electronica|interbancara|intrabancara))*\s+in\s+[A-Z]{3}\s+(\d{6,15})\s+([\s\S]+)$/i
  );
  if (domPrefix) {
    operationRef = domPrefix[1];
    const body = domPrefix[2];
    const beforeCuiOrCont = body.match(/^(.+?)(?:\s+CUI\s*:|\s+CIF\s*:|\s+CONT\s+[A-Z]{2}\d{2})/i);
    if (beforeCuiOrCont) {
      counterparty = beforeCuiOrCont[1]
        .replace(/\bS\s+R\s+L\b/gi, "SRL")
        .replace(/\bS\s+A\b/gi, "SA")
        .trim();
    }
    const bankAfterIban = body.match(
      /\bCONT\s+[A-Z0-9]+\s+LA\s+(.+?)(?:\s+E2E\b|\s+REF\.\s*client\b|$)/i
    );
    if (bankAfterIban) {
      // If there's no E2E / REF. client, bank name ends after S.A. / ROMANIA / TRANSILVANIA / BANK
      const rawBankAndTail = bankAfterIban[1].trim();
      const bankSplit = rawBankAndTail.match(
        /^((?:BANCA\s+TRANSILVANIA|UNICREDIT\s+BANK(?:\s+S\.A\.)?|ING\s+BANK(?:\s+ROMANIA)?|RAIFFEISEN\s+BANK(?:\s+ROMANIA\s+S\.A\.)?|BCR|BRD|CEC\s+BANK|REVOLUT(?:\s+BANK)?|LIBRA\s+INTERNET\s+BANK|SALT\s+BANK|TREZORERIA(?:\s+STATULUI)?))(?:\s+(.+))?$/i
      );
      if (bankSplit) {
        counterpartyBank = bankSplit[1].trim();
        if (bankSplit[2]) {
          reference = bankSplit[2]
            .replace(/\s*\b(?:INSTANT\s+INTRA|INSTANT\s+INTER|NONREF)\b\s*/gi, " ")
            .trim();
        }
      } else {
        counterpartyBank = rawBankAndTail;
      }
    }

    if (!reference) {
      // Extract meaningful payment explanation after E2E <id> or REF. client <token>
      let afterRefs = body;
      const refClientM = afterRefs.match(/\bREF\.\s*client\s+\S+\s*(.*)$/i);
      if (refClientM) {
        afterRefs = refClientM[1];
      } else {
        const e2eM = afterRefs.match(/\bE2E\s+\S+\s*(.*)$/i);
        if (e2eM) afterRefs = e2eM[1];
        else afterRefs = "";
      }
      const cleanedRef = afterRefs
        .replace(/\b(?:INSTANT\s+INTRA|INSTANT\s+INTER|NONREF)\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleanedRef) reference = cleanedRef;
    }

    return {
      operationType,
      counterparty,
      counterpartyCui,
      counterpartyIban,
      counterpartyBank,
      reference,
      operationRef,
    };
  }

  return {
    operationType,
    counterparty,
    counterpartyCui,
    counterpartyIban,
    counterpartyBank,
    reference,
    operationRef,
  };
}

const PDF_FOOTER_NOISE_RE =
  /^(?:Fondurile disponibile [îi]n acest cont|de Garantare a Depozitelor|depozitele garantate [șs]i comisioanele|www\.unicredit\.ro|\.$|Nume,\s*pozi[țt]ie\s*[șs]i\s*semn[ăa]tur[ăa]|Banc[ăa] membr[ăa] a UniCredit|Capital social:|Operator de date cu caracter|UniCredit Bank S\.A\.|Bulevardul Expozi[țt]iei|Sector \d+,\s*Bucure[șs]ti|Tel:\s*\+40|Email:\s*Infocenter|unicredit\.ro|\d+\/\d+$|Extras de cont\s*\||Petru[țt]\s+Alin\s+IORDAN|Alexandra\s+GOGOI|[ȘS]ef\s+(?:Serviciu|Departament)|Administrare\s+Flux|Lichidit[ăa][țt]i\s+Clien[țt]i|Electronic\s+Banking|Tranzac[țt]ii\s+[șs]i\s+Servicii)/i;

function parsePdfBankStatement(
  buf: Buffer,
  fallbackMeta?: {
    currency?: string | null;
    openingBalance?: number | string | null;
    closingBalance?: number | string | null;
  }
): ParsedBankStatementResult {
  const items = extractPositionedPdfItems(buf);

  const findHeaderField = (prefixRe: RegExp): string | null => {
    const hit = items.find((i) => i.page === 1 && prefixRe.test(i.text));
    if (!hit) return null;
    const after = hit.text.replace(prefixRe, "").trim();
    if (after) return after;
    // Value may be in adjacent item at same Y on the right
    const right = items
      .filter((i) => i.page === 1 && i.x > hit.x + 10 && Math.abs(i.y - hit.y) < 5)
      .sort((a, b) => a.x - b.x)[0];
    return right ? right.text.trim() : null;
  };

  const findSummaryAmount = (labelRe: RegExp): number | null => {
    const lbl = items.find((i) => i.page === 1 && labelRe.test(i.text));
    if (!lbl) return null;
    const valItem = items
      .filter(
        (i) =>
          i.page === 1 &&
          Math.abs(i.x - lbl.x) < 65 &&
          i.y < lbl.y &&
          lbl.y - i.y < 50 &&
          /^-?[0-9.,]+$/.test(i.text)
      )
      .sort((a, b) => lbl.y - a.y - (lbl.y - b.y))[0];
    return valItem ? parseStatementAmount(valItem.text) : null;
  };

  const companyName = findHeaderField(/^DENUMIRE\s+COMPANIE\s*:\s*/i);
  const branch = findHeaderField(/^SUCURSALA\s*:\s*/i);
  const accountType = findHeaderField(/^TIP\s+CONT\s*:\s*/i);
  const iban = findHeaderField(/^IBAN\s*:\s*/i)?.replace(/\s+/g, "").toUpperCase() || null;
  const currency =
    findHeaderField(/^MONEDA\s*:\s*/i)?.toUpperCase() ||
    (fallbackMeta?.currency ? String(fallbackMeta.currency).toUpperCase() : null);
  const rawStmtDate = findHeaderField(/^DATA\s+EXTRAS\s+CONT\s*:?\s*/i);
  const statementDate = parseBankTxDate(rawStmtDate) || rawStmtDate;

  let periodStart: string | null = null;
  let periodEnd: string | null = null;
  const rawPeriod = findHeaderField(/^PERIOADA\s*:?\s*/i);
  if (rawPeriod) {
    const pm = rawPeriod.match(
      /(\d{2}[./-]\d{2}[./-]20\d{2})\s*[-–—]\s*(\d{2}[./-]\d{2}[./-]20\d{2})/
    );
    if (pm) {
      periodStart = parseBankTxDate(pm[1]);
      periodEnd = parseBankTxDate(pm[2]);
    }
  }

  let bankName: string | null = null;
  if (items.some((i) => /UniCredit/i.test(i.text))) bankName = "UniCredit Bank";
  else if (items.some((i) => /Banca\s+Transilvania/i.test(i.text))) bankName = "Banca Transilvania";
  else if (items.some((i) => /\bSalt\s+Bank\b|\bROINROBU\b/i.test(i.text)) || (iban && /^RO\d{2}ROIN/.test(iban))) {
    bankName = "Salt Bank";
  } else if (items.some((i) => /\bING\s+Bank/i.test(i.text))) bankName = "ING Bank";
  else if (items.some((i) => /Raiffeisen/i.test(i.text))) bankName = "Raiffeisen Bank";
  else if (items.some((i) => /\bBCR\b|Banca\s+Comercial/i.test(i.text))) {
    bankName = "BCR (Banca Comercială Română)";
  } else if (items.some((i) => /Libra\s+Internet/i.test(i.text)) || (iban && /^RO\d{2}(?:BREL|LIBR)/.test(iban))) {
    bankName = "Libra Internet Bank";
  } else if (items.some((i) => /Revolut/i.test(i.text))) bankName = "Revolut Bank";

  const openingBalance =
    findSummaryAmount(/^(?:Sold\s+ini[tț]ial|Opening\s+balance|Initial\s+balance)$/i) ??
    parseStatementAmount(fallbackMeta?.openingBalance);
  const totalDebit = findSummaryAmount(/^(?:Sume\s+debitate|Total\s+debit)$/i);
  const totalCredit = findSummaryAmount(/^(?:Sume\s+creditate|Total\s+credit)$/i);
  const closingBalance =
    findSummaryAmount(/^(?:Sold\s+final|Sold\s+disponibil|Closing\s+balance|Ending\s+balance|Final\s+balance)$/i) ??
    parseStatementAmount(fallbackMeta?.closingBalance);

  // Detect transaction table header coordinates
  const hdrData = items.find((i) => /^(?:Data|Data\s+tranzac[tț]iei)$/i.test(i.text));
  const hdrDesc = items.find(
    (i) =>
      /^(?:Descriere|Detalii|Explica[tț]ii|Detalii\s+tranzac[tț]ie)$/i.test(i.text) &&
      (!hdrData || Math.abs(i.y - hdrData.y) < 10)
  );
  const hdrDebit = items.find(
    (i) =>
      /^(?:Debit|Pl[aă][tț]i|Rulaj\s+debitor)$/i.test(i.text) &&
      (!hdrData || Math.abs(i.y - hdrData.y) < 10)
  );
  const hdrCredit = items.find(
    (i) =>
      /^(?:Credit|[IÎ]ncas[aă]ri|Rulaj\s+creditor)$/i.test(i.text) &&
      (!hdrData || Math.abs(i.y - hdrData.y) < 10)
  );

  const descMinX = hdrDesc ? hdrDesc.x - 15 : 120;
  const amountMinX = hdrDebit ? hdrDebit.x - 45 : 345;
  const amountSplitX =
    hdrDebit && hdrCredit ? (hdrDebit.x + hdrCredit.x) / 2 : 445;

  const rawRows: Array<{
    txDate: string;
    rawDate: string;
    rawDescription: string;
    debit: number;
    credit: number;
  }> = [];

  const maxPage = items.length > 0 ? Math.max(...items.map((i) => i.page)) : 0;

  for (let pg = 1; pg <= maxPage; pg++) {
    const pgHdrData = items.find(
      (i) => i.page === pg && /^(?:Data|Data\s+tranzac[tț]iei)$/i.test(i.text)
    );
    const topCutoffY = pgHdrData
      ? pgHdrData.y - 4
      : pg === 1
      ? (hdrData?.y ?? 535) - 4
      : 760;

    const footerMarkers = items.filter(
      (i) =>
        i.page === pg &&
        i.y < topCutoffY &&
        (/^Fondurile disponibile [îi]n acest cont/i.test(i.text) ||
          /^Nume,\s*pozi[țt]ie\s*[șs]i\s*semn[ăa]tur[ăa]/i.test(i.text))
    );
    const bottomCutoffY =
      footerMarkers.length > 0
        ? Math.max(...footerMarkers.map((f) => f.y)) + 8
        : 85;

    const bodyItems = items.filter(
      (i) =>
        i.page === pg &&
        i.y < topCutoffY &&
        i.y > bottomCutoffY &&
        !PDF_FOOTER_NOISE_RE.test(i.text)
    );

    const dateAnchors = bodyItems
      .filter((i) => i.x < descMinX && parseBankTxDate(i.text) !== null)
      .sort((a, b) => b.y - a.y);

    if (dateAnchors.length === 0) continue;

    const amountItems = bodyItems.filter(
      (i) =>
        i.x >= amountMinX &&
        /^-?[0-9]{1,3}(?:[.,][0-9]{3})*[.,][0-9]{2}$|^-?[0-9]+[.,][0-9]{2}$/.test(i.text)
    );
    const descItems = bodyItems
      .filter((i) => i.x >= descMinX && i.x < amountMinX)
      .sort((a, b) => b.y - a.y);

    // Group description lines into row clusters (intra-row line step is ~10-14pt; inter-row gap is >=18pt)
    const descClusters: Array<{
      topY: number;
      botY: number;
      midY: number;
      lines: string[];
    }> = [];
    for (const d of descItems) {
      const prev = descClusters[descClusters.length - 1];
      if (!prev || prev.botY - d.y > 16.5) {
        descClusters.push({ topY: d.y, botY: d.y, midY: d.y, lines: [d.text] });
      } else {
        prev.lines.push(d.text);
        prev.botY = d.y;
        prev.midY = (prev.topY + prev.botY) / 2;
      }
    }

    const usedAmounts = new Set<PositionedPdfItem>();
    const usedClusters = new Set<number>();

    for (const anchor of dateAnchors) {
      const txDate = parseBankTxDate(anchor.text)!;
      const amt = amountItems
        .filter((a) => !usedAmounts.has(a) && Math.abs(a.y - anchor.y) < 22)
        .sort((a, b) => Math.abs(a.y - anchor.y) - Math.abs(b.y - anchor.y))[0];
      if (amt) usedAmounts.add(amt);

      let bestClusterIdx = -1;
      let bestDist = Infinity;
      descClusters.forEach((c, cIdx) => {
        if (usedClusters.has(cIdx)) return;
        const withinVerticalSpan =
          anchor.y <= c.topY + 15 && anchor.y >= c.botY - 15;
        if (!withinVerticalSpan) return;
        // Support both vertically-centered anchors (UniCredit: anchor.y ~= c.midY) and top-aligned anchors (anchor.y ~= c.topY)
        const dist = Math.min(
          Math.abs(c.midY - anchor.y),
          Math.abs(c.topY - anchor.y)
        );
        if (dist < bestDist) {
          bestDist = dist;
          bestClusterIdx = cIdx;
        }
      });
      if (bestClusterIdx >= 0) usedClusters.add(bestClusterIdx);

      const rawVal = amt ? Math.abs(parseStatementAmount(amt.text) || 0) : 0;
      const isCredit = amt ? amt.x >= amountSplitX : false;
      const rawDescription =
        bestClusterIdx >= 0 ? descClusters[bestClusterIdx].lines.join(" ") : "";

      if (rawVal > 0 || rawDescription) {
        rawRows.push({
          txDate,
          rawDate: anchor.text,
          rawDescription,
          debit: isCredit ? 0 : rawVal,
          credit: isCredit ? rawVal : 0,
        });
      }
    }
  }

  let running = openingBalance;
  const transactions: ParsedBankTransaction[] = rawRows.map((r, idx) => {
    const direction: BankTxDirection = r.credit > 0 ? "credit" : "debit";
    const amount = direction === "credit" ? r.credit : r.debit;
    if (running !== null) {
      running = Number((running + r.credit - r.debit).toFixed(2));
    }
    const enriched = enrichTransactionDetails(r.rawDescription, direction);
    return {
      txIndex: idx + 1,
      txDate: r.txDate,
      rawDate: r.rawDate,
      direction,
      operationType: enriched.operationType,
      amount,
      debit: r.debit > 0 ? r.debit : null,
      credit: r.credit > 0 ? r.credit : null,
      runningBalance: running,
      counterparty: enriched.counterparty,
      counterpartyCui: enriched.counterpartyCui,
      counterpartyIban: enriched.counterpartyIban,
      counterpartyBank: enriched.counterpartyBank,
      reference: enriched.reference,
      operationRef: enriched.operationRef,
      rawDescription: r.rawDescription,
    };
  });

  const computedDebit =
    transactions.length > 0
      ? Number(transactions.reduce((s, t) => s + (t.debit || 0), 0).toFixed(2))
      : null;
  const computedCredit =
    transactions.length > 0
      ? Number(transactions.reduce((s, t) => s + (t.credit || 0), 0).toFixed(2))
      : null;

  return {
    header: {
      companyName,
      branch,
      accountType,
      iban,
      bankName,
      currency,
      statementDate,
      periodStart,
      periodEnd,
      openingBalance,
      totalDebit: totalDebit ?? computedDebit,
      totalCredit: totalCredit ?? computedCredit,
      closingBalance,
    },
    transactions,
  };
}

function parseMt940Transactions(
  text: string,
  openingBalance: number | null
): ParsedBankTransaction[] {
  const results: ParsedBankTransaction[] = [];
  const blockRegex = /:61:([^\r\n]+)[\r\n]+(?::86:([\s\S]*?)(?=\r?\n:(?:61|62[FM]|64|65):|$))?/g;
  let m: RegExpExecArray | null;
  let running = openingBalance;
  let idx = 1;

  while ((m = blockRegex.exec(text)) !== null) {
    const line61 = m[1].trim();
    const raw86 = (m[2] || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
    const t61 = line61.match(/^(\d{2})(\d{2})(\d{2})(?:\d{4})?(R?[CD])([0-9,]+)/);
    if (!t61) continue;
    const txDate = `20${t61[1]}-${t61[2]}-${t61[3]}`;
    const dcCode = t61[4];
    const isCredit = dcCode === "C" || dcCode === "RD";
    const val = Math.abs(parseStatementAmount(t61[5]) || 0);
    const debit = isCredit ? 0 : val;
    const credit = isCredit ? val : 0;
    if (running !== null) running = Number((running + credit - debit).toFixed(2));
    const direction: BankTxDirection = isCredit ? "credit" : "debit";
    const desc = raw86 || line61;
    const enriched = enrichTransactionDetails(desc, direction);
    results.push({
      txIndex: idx++,
      txDate,
      rawDate: txDate,
      direction,
      operationType: enriched.operationType,
      amount: val,
      debit: debit > 0 ? debit : null,
      credit: credit > 0 ? credit : null,
      runningBalance: running,
      counterparty: enriched.counterparty,
      counterpartyCui: enriched.counterpartyCui,
      counterpartyIban: enriched.counterpartyIban,
      counterpartyBank: enriched.counterpartyBank,
      reference: enriched.reference,
      operationRef: enriched.operationRef,
      rawDescription: desc,
    });
  }
  return results;
}

function parseCamt053Transactions(
  xml: string,
  openingBalance: number | null
): ParsedBankTransaction[] {
  const entries = xml.match(/<Ntry\b[\s\S]*?<\/Ntry>/gi) || [];
  let running = openingBalance;
  const results: ParsedBankTransaction[] = [];

  entries.forEach((ntry, i) => {
    const amtStr = ntry.match(/<Amt[^>]*>\s*([0-9.,]+)\s*<\/Amt>/i)?.[1];
    const ind = ntry.match(/<CdtDbtInd>\s*(CRDT|DBIT)\s*<\/CdtDbtInd>/i)?.[1]?.toUpperCase();
    const dt =
      ntry.match(/<BookgDt>[\s\S]*?<Dt>\s*(\d{4}-\d{2}-\d{2})\s*<\/Dt>/i)?.[1] ||
      ntry.match(/<ValDt>[\s\S]*?<Dt>\s*(\d{4}-\d{2}-\d{2})\s*<\/Dt>/i)?.[1] ||
      "";
    const ustrd = (ntry.match(/<Ustrd>([\s\S]*?)<\/Ustrd>/gi) || [])
      .map((u) => u.replace(/<\/?Ustrd>/gi, "").trim())
      .join(" ");
    const dbtrName = ntry.match(/<Dbtr>[\s\S]*?<Nm>([\s\S]*?)<\/Nm>/i)?.[1]?.trim();
    const cdtrName = ntry.match(/<Cdtr>[\s\S]*?<Nm>([\s\S]*?)<\/Nm>/i)?.[1]?.trim();
    const partyIban = ntry
      .match(/<(?:DbtrAcct|CdtrAcct)>[\s\S]*?<IBAN>\s*([A-Z0-9]+)\s*<\/IBAN>/i)?.[1]
      ?.trim();

    const val = Math.abs(parseStatementAmount(amtStr) || 0);
    const isCredit = ind === "CRDT";
    const debit = isCredit ? 0 : val;
    const credit = isCredit ? val : 0;
    if (running !== null) running = Number((running + credit - debit).toFixed(2));
    const direction: BankTxDirection = isCredit ? "credit" : "debit";
    const partner = isCredit ? dbtrName : cdtrName;
    const rawDescription = [partner, partyIban, ustrd].filter(Boolean).join(" · ") || "Tranzacție CAMT.053";
    const enriched = enrichTransactionDetails(rawDescription, direction);

    results.push({
      txIndex: i + 1,
      txDate: dt || "2026-01-01",
      rawDate: dt || "—",
      direction,
      operationType: enriched.operationType,
      amount: val,
      debit: debit > 0 ? debit : null,
      credit: credit > 0 ? credit : null,
      runningBalance: running,
      counterparty: partner || enriched.counterparty,
      counterpartyCui: enriched.counterpartyCui,
      counterpartyIban: partyIban || enriched.counterpartyIban,
      counterpartyBank: enriched.counterpartyBank,
      reference: ustrd || enriched.reference,
      operationRef: enriched.operationRef,
      rawDescription,
    });
  });

  return results;
}

function parseTabularRowsTransactions(
  rows: string[][],
  openingBalance: number | null
): ParsedBankTransaction[] {
  if (rows.length < 2) return [];
  let headerIdx = -1;
  for (let i = 0; i < Math.min(rows.length, 25); i++) {
    const joined = rows[i].join(" ").toLowerCase();
    if (
      /\bdata\b|\bdate\b/.test(joined) &&
      (/\bdebit\b|\bcredit\b|\bsuma\b|\bamount\b|\bdetalii\b|\bdescriere\b/.test(joined))
    ) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx < 0) return [];

  const headers = rows[headerIdx].map((h) => String(h || "").trim().toLowerCase());
  const dateCol = headers.findIndex((h) => /\bdata\b|\bdate\b/.test(h));
  const descCol = headers.findIndex((h) =>
    /descriere|detalii|explica|description|details|narrative/.test(h)
  );
  const partnerCol = headers.findIndex((h) =>
    /beneficiar|platitor|partener|ordonator|counterparty|name/.test(h)
  );
  const ibanCol = headers.findIndex((h) => /\biban\b|\bcont\b/.test(h));
  const debitCol = headers.findIndex((h) => /\bdebit\b|pl[aă][tț]i|ie[sș]iri/.test(h));
  const creditCol = headers.findIndex((h) => /\bcredit\b|[iî]ncas[aă]ri|intr[aă]ri/.test(h));
  const amountCol = headers.findIndex((h) => /\bsum[aă]\b|\bamount\b|\bvaloare\b/.test(h));
  const balCol = headers.findIndex((h) => /\bsold\b|\bbalance\b/.test(h));

  let running = openingBalance;
  const results: ParsedBankTransaction[] = [];

  for (let r = headerIdx + 1; r < rows.length; r++) {
    const cols = rows[r];
    if (!cols || cols.length < 2) continue;
    const rawDate = dateCol >= 0 ? String(cols[dateCol] || "").trim() : "";
    const txDate = parseBankTxDate(rawDate);
    if (!txDate) continue;

    let debit = 0;
    let credit = 0;
    if (debitCol >= 0 || creditCol >= 0) {
      debit = Math.abs(parseStatementAmount(debitCol >= 0 ? cols[debitCol] : null) || 0);
      credit = Math.abs(parseStatementAmount(creditCol >= 0 ? cols[creditCol] : null) || 0);
    } else if (amountCol >= 0) {
      const signed = parseStatementAmount(cols[amountCol]) || 0;
      if (signed < 0) debit = Math.abs(signed);
      else credit = signed;
    }
    if (debit === 0 && credit === 0) continue;

    const explicitBal = balCol >= 0 ? parseStatementAmount(cols[balCol]) : null;
    if (explicitBal !== null) running = explicitBal;
    else if (running !== null) running = Number((running + credit - debit).toFixed(2));

    const desc =
      (descCol >= 0 ? String(cols[descCol] || "").trim() : "") ||
      cols
        .filter((_, ci) => ci !== dateCol && ci !== debitCol && ci !== creditCol && ci !== amountCol)
        .join(" ")
        .trim();
    const direction: BankTxDirection = credit > 0 ? "credit" : "debit";
    const enriched = enrichTransactionDetails(desc, direction);

    results.push({
      txIndex: results.length + 1,
      txDate,
      rawDate,
      direction,
      operationType: enriched.operationType,
      amount: direction === "credit" ? credit : debit,
      debit: debit > 0 ? debit : null,
      credit: credit > 0 ? credit : null,
      runningBalance: running,
      counterparty:
        (partnerCol >= 0 && String(cols[partnerCol] || "").trim()) || enriched.counterparty,
      counterpartyCui: enriched.counterpartyCui,
      counterpartyIban:
        (ibanCol >= 0 && String(cols[ibanCol] || "").trim()) || enriched.counterpartyIban,
      counterpartyBank: enriched.counterpartyBank,
      reference: enriched.reference,
      operationRef: enriched.operationRef,
      rawDescription: desc,
    });
  }

  return results;
}

export function parseBankStatementContent(
  buf: Buffer,
  originalName: string,
  fallbackMeta?: {
    currency?: string | null;
    statementMonth?: string | null;
    openingBalance?: number | string | null;
    closingBalance?: number | string | null;
  }
): ParsedBankStatementResult {
  const ext = path.extname(String(originalName || "")).toLowerCase();
  const fallbackOpen = parseStatementAmount(fallbackMeta?.openingBalance);
  const fallbackClose = parseStatementAmount(fallbackMeta?.closingBalance);

  if (ext === ".pdf") {
    return parsePdfBankStatement(buf, fallbackMeta);
  }

  if (ext === ".xlsx" || ext === ".xls") {
    try {
      const wb = XLSX.read(buf, { type: "buffer" });
      const sheetName = wb.SheetNames[0];
      const rows = sheetName
        ? (XLSX.utils.sheet_to_json(wb.Sheets[sheetName], {
            header: 1,
            raw: false,
          }) as string[][])
        : [];
      const transactions = parseTabularRowsTransactions(rows, fallbackOpen);
      return {
        header: {
          companyName: null,
          branch: null,
          accountType: null,
          iban: null,
          bankName: null,
          currency: fallbackMeta?.currency || null,
          statementDate: null,
          periodStart: transactions[0]?.txDate || null,
          periodEnd: transactions[transactions.length - 1]?.txDate || null,
          openingBalance: fallbackOpen,
          totalDebit: transactions.reduce((s, t) => s + (t.debit || 0), 0),
          totalCredit: transactions.reduce((s, t) => s + (t.credit || 0), 0),
          closingBalance:
            fallbackClose ??
            (transactions.length > 0
              ? transactions[transactions.length - 1]?.runningBalance ?? null
              : null),
        },
        transactions,
      };
    } catch {
      return {
        header: {
          companyName: null,
          branch: null,
          accountType: null,
          iban: null,
          bankName: null,
          currency: fallbackMeta?.currency || null,
          statementDate: null,
          periodStart: null,
          periodEnd: null,
          openingBalance: fallbackOpen,
          totalDebit: null,
          totalCredit: null,
          closingBalance: fallbackClose,
        },
        transactions: [],
      };
    }
  }

  const text = buf.toString("utf8").slice(0, 500_000);

  // MT940
  if (text.includes(":20:") && (text.includes(":60F:") || text.includes(":60M:"))) {
    const m60 = text.match(/:60[FM]:([CD])(\d{2})(\d{2})(\d{2})([A-Z]{3})([0-9,]+)/);
    const m62 = text.match(/:62[FM]:([CD])(\d{2})(\d{2})(\d{2})([A-Z]{3})([0-9,]+)/);
    const open = m60
      ? (m60[1] === "D" ? -1 : 1) * (parseStatementAmount(m60[6]) || 0)
      : fallbackOpen;
    const close = m62
      ? (m62[1] === "D" ? -1 : 1) * (parseStatementAmount(m62[6]) || 0)
      : fallbackClose;
    const transactions = parseMt940Transactions(text, open);
    return {
      header: {
        companyName: null,
        branch: null,
        accountType: null,
        iban: text.match(/:25:([A-Z0-9/\-]+)/)?.[1]?.replace(/[^A-Z0-9]/gi, "") || null,
        bankName: null,
        currency: m60?.[5] || fallbackMeta?.currency || "RON",
        statementDate: null,
        periodStart: m60 ? `20${m60[2]}-${m60[3]}-${m60[4]}` : null,
        periodEnd: m62 ? `20${m62[2]}-${m62[3]}-${m62[4]}` : null,
        openingBalance: open,
        totalDebit: Number(transactions.reduce((s, t) => s + (t.debit || 0), 0).toFixed(2)),
        totalCredit: Number(transactions.reduce((s, t) => s + (t.credit || 0), 0).toFixed(2)),
        closingBalance: close,
      },
      transactions,
    };
  }

  // CAMT.053 XML
  if (ext === ".xml" && text.includes("<BkToCstmrStmt")) {
    const transactions = parseCamt053Transactions(text, fallbackOpen);
    return {
      header: {
        companyName: null,
        branch: null,
        accountType: null,
        iban: text.match(/<IBAN>\s*([A-Z0-9]+)\s*<\/IBAN>/i)?.[1] || null,
        bankName: null,
        currency: text.match(/<Ccy>\s*([A-Z]{3})\s*<\/Ccy>/i)?.[1] || fallbackMeta?.currency || "RON",
        statementDate: null,
        periodStart: text.match(/<FrDtTm>\s*(\d{4}-\d{2}-\d{2})/i)?.[1] || null,
        periodEnd: text.match(/<ToDtTm>\s*(\d{4}-\d{2}-\d{2})/i)?.[1] || null,
        openingBalance: fallbackOpen,
        totalDebit: Number(transactions.reduce((s, t) => s + (t.debit || 0), 0).toFixed(2)),
        totalCredit: Number(transactions.reduce((s, t) => s + (t.credit || 0), 0).toFixed(2)),
        closingBalance:
          fallbackClose ??
          (transactions.length > 0
            ? transactions[transactions.length - 1]?.runningBalance ?? null
            : null),
      },
      transactions,
    };
  }

  // CSV / TSV
  if (ext === ".csv" || ext === ".txt") {
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const sample = lines.slice(0, 10).join("\n");
    const delim =
      (sample.match(/;/g)?.length || 0) > (sample.match(/,/g)?.length || 0) ? ";" : ",";
    const splitCsvLine = (line: string): string[] => {
      const cols: string[] = [];
      let cur = "";
      let inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
          if (inQ && line[i + 1] === '"') {
            cur += '"';
            i++;
          } else {
            inQ = !inQ;
          }
        } else if (ch === delim && !inQ) {
          cols.push(cur.trim());
          cur = "";
        } else {
          cur += ch;
        }
      }
      cols.push(cur.trim());
      return cols;
    };
    const rows = lines.map(splitCsvLine);
    const transactions = parseTabularRowsTransactions(rows, fallbackOpen);
    return {
      header: {
        companyName: null,
        branch: null,
        accountType: null,
        iban: null,
        bankName: null,
        currency: fallbackMeta?.currency || null,
        statementDate: null,
        periodStart: transactions[0]?.txDate || null,
        periodEnd: transactions[transactions.length - 1]?.txDate || null,
        openingBalance: fallbackOpen,
        totalDebit: Number(transactions.reduce((s, t) => s + (t.debit || 0), 0).toFixed(2)),
        totalCredit: Number(transactions.reduce((s, t) => s + (t.credit || 0), 0).toFixed(2)),
        closingBalance:
          fallbackClose ??
          (transactions.length > 0
            ? transactions[transactions.length - 1]?.runningBalance ?? null
            : null),
      },
      transactions,
    };
  }

  return {
    header: {
      companyName: null,
      branch: null,
      accountType: null,
      iban: null,
      bankName: null,
      currency: fallbackMeta?.currency || null,
      statementDate: null,
      periodStart: null,
      periodEnd: null,
      openingBalance: fallbackOpen,
      totalDebit: null,
      totalCredit: null,
      closingBalance: fallbackClose,
    },
    transactions: [],
  };
}

let _bankTxTableEnsured = false;

export async function ensureBankStatementTransactionsTable(db: any): Promise<void> {
  if (_bankTxTableEnsured || !db) return;
  try {
    await db.execute(sql`
      CREATE TABLE IF NOT EXISTS bankStatementTransactions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        tenantId INT NOT NULL,
        statementId INT NOT NULL,
        statementMonth VARCHAR(20) NOT NULL,
        txIndex INT NOT NULL DEFAULT 1,
        txDate VARCHAR(20) NOT NULL,
        rawDate VARCHAR(64) NULL,
        currency VARCHAR(10) NOT NULL DEFAULT 'RON',
        bankName VARCHAR(150) NOT NULL,
        accountIban VARCHAR(64) NULL,
        direction VARCHAR(10) NOT NULL,
        operationType VARCHAR(32) NOT NULL DEFAULT 'plata',
        amount DECIMAL(14, 2) NOT NULL DEFAULT 0,
        debit DECIMAL(14, 2) NULL,
        credit DECIMAL(14, 2) NULL,
        runningBalance DECIMAL(14, 2) NULL,
        counterparty VARCHAR(255) NULL,
        counterpartyCui VARCHAR(32) NULL,
        counterpartyIban VARCHAR(64) NULL,
        counterpartyBank VARCHAR(150) NULL,
        reference VARCHAR(500) NULL,
        operationRef VARCHAR(100) NULL,
        rawDescription TEXT NOT NULL,
        createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uk_bstx_stmt_idx (tenantId, statementId, txIndex),
        INDEX idx_bstx_tenant_month (tenantId, statementMonth),
        INDEX idx_bstx_tenant_stmt (tenantId, statementId)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await db
      .execute(sql`
        DELETE t1 FROM bankStatementTransactions t1
        INNER JOIN bankStatementTransactions t2
        WHERE t1.id > t2.id
          AND t1.tenantId = t2.tenantId
          AND t1.statementId = t2.statementId
          AND t1.txIndex = t2.txIndex
      `)
      .catch(() => {});
    await db
      .execute(sql`
        ALTER TABLE bankStatementTransactions
        ADD UNIQUE KEY uk_bstx_stmt_idx (tenantId, statementId, txIndex)
      `)
      .catch(() => {});
    _bankTxTableEnsured = true;
  } catch (err: any) {
    console.error("[BankStatementTx] Failed to ensure table:", err?.message || err);
  }
}

export async function syncStatementTransactions(
  db: any,
  stmtRow: Record<string, any>,
  explicitBuffer?: Buffer | null
): Promise<ParsedBankStatementResult> {
  await ensureBankStatementTransactionsTable(db);
  const tenantId = Number(stmtRow.tenantId);
  const statementId = Number(stmtRow.id);
  const fileType = String(stmtRow.fileType || "").toLowerCase();

  if (fileType === "zip" || fileType === "psd2") {
    return {
      header: {
        companyName: null,
        branch: null,
        accountType: null,
        iban: stmtRow.iban || null,
        bankName: stmtRow.bankName || null,
        currency: stmtRow.currency || "RON",
        statementDate: null,
        periodStart: stmtRow.periodStart || null,
        periodEnd: stmtRow.periodEnd || null,
        openingBalance: parseStatementAmount(stmtRow.openingBalance),
        totalDebit: parseStatementAmount(stmtRow.totalDebit),
        totalCredit: parseStatementAmount(stmtRow.totalCredit),
        closingBalance: parseStatementAmount(stmtRow.closingBalance),
      },
      transactions: [],
    };
  }

  let buf = explicitBuffer || null;
  if (!buf && stmtRow.fileUrl) {
    const stored = await readStoredFileBuffer({
      tenantId,
      fileUrl: String(stmtRow.fileUrl),
    });
    buf = stored?.buffer || null;
  }

  if (!buf) {
    return {
      header: {
        companyName: null,
        branch: null,
        accountType: null,
        iban: stmtRow.iban || null,
        bankName: stmtRow.bankName || null,
        currency: stmtRow.currency || "RON",
        statementDate: null,
        periodStart: stmtRow.periodStart || null,
        periodEnd: stmtRow.periodEnd || null,
        openingBalance: parseStatementAmount(stmtRow.openingBalance),
        totalDebit: parseStatementAmount(stmtRow.totalDebit),
        totalCredit: parseStatementAmount(stmtRow.totalCredit),
        closingBalance: parseStatementAmount(stmtRow.closingBalance),
      },
      transactions: [],
    };
  }

  const parsed = parseBankStatementContent(buf, String(stmtRow.fileName || "statement.pdf"), {
    currency: stmtRow.currency,
    statementMonth: stmtRow.statementMonth,
    openingBalance: stmtRow.openingBalance,
    closingBalance: stmtRow.closingBalance,
  });

  await db.execute(
    sql`DELETE FROM bankStatementTransactions WHERE tenantId = ${tenantId} AND statementId = ${statementId} AND txIndex > ${parsed.transactions.length}`
  );

  const cur = String(stmtRow.currency || parsed.header.currency || "RON").toUpperCase();
  const bank = String(stmtRow.bankName || parsed.header.bankName || "Cont Bancar");
  const iban = stmtRow.iban || parsed.header.iban || null;
  const month = String(stmtRow.statementMonth || "").trim() || "0000-00";

  for (const tx of parsed.transactions) {
    await db.execute(sql`
      INSERT INTO bankStatementTransactions (
        tenantId, statementId, statementMonth, txIndex, txDate, rawDate,
        currency, bankName, accountIban, direction, operationType,
        amount, debit, credit, runningBalance,
        counterparty, counterpartyCui, counterpartyIban, counterpartyBank,
        reference, operationRef, rawDescription
      ) VALUES (
        ${tenantId}, ${statementId}, ${month}, ${tx.txIndex}, ${tx.txDate}, ${tx.rawDate},
        ${cur}, ${bank}, ${iban}, ${tx.direction}, ${tx.operationType},
        ${tx.amount.toFixed(2)},
        ${tx.debit !== null ? tx.debit.toFixed(2) : null},
        ${tx.credit !== null ? tx.credit.toFixed(2) : null},
        ${tx.runningBalance !== null ? tx.runningBalance.toFixed(2) : null},
        ${tx.counterparty ? tx.counterparty.slice(0, 255) : null},
        ${tx.counterpartyCui ? tx.counterpartyCui.slice(0, 32) : null},
        ${tx.counterpartyIban ? tx.counterpartyIban.slice(0, 64) : null},
        ${tx.counterpartyBank ? tx.counterpartyBank.slice(0, 150) : null},
        ${tx.reference ? tx.reference.slice(0, 500) : null},
        ${tx.operationRef ? tx.operationRef.slice(0, 100) : null},
        ${tx.rawDescription || ""}
      )
      ON DUPLICATE KEY UPDATE
        statementMonth = VALUES(statementMonth),
        txDate = VALUES(txDate),
        rawDate = VALUES(rawDate),
        currency = VALUES(currency),
        bankName = VALUES(bankName),
        accountIban = VALUES(accountIban),
        direction = VALUES(direction),
        operationType = VALUES(operationType),
        amount = VALUES(amount),
        debit = VALUES(debit),
        credit = VALUES(credit),
        runningBalance = VALUES(runningBalance),
        counterparty = VALUES(counterparty),
        counterpartyCui = VALUES(counterpartyCui),
        counterpartyIban = VALUES(counterpartyIban),
        counterpartyBank = VALUES(counterpartyBank),
        reference = VALUES(reference),
        operationRef = VALUES(operationRef),
        rawDescription = VALUES(rawDescription)
    `);
  }

  // Heal missing summary metadata on bankStatements directly from the real parsed file
  const patch: Record<string, any> = {
    transactionsCount: parsed.transactions.length,
  };
  if (
    (stmtRow.openingBalance === null || stmtRow.openingBalance === undefined) &&
    parsed.header.openingBalance !== null
  ) {
    patch.openingBalance = parsed.header.openingBalance.toFixed(2);
  }
  if (
    (stmtRow.closingBalance === null || stmtRow.closingBalance === undefined) &&
    parsed.header.closingBalance !== null
  ) {
    patch.closingBalance = parsed.header.closingBalance.toFixed(2);
  }
  if (
    (stmtRow.totalDebit === null || stmtRow.totalDebit === undefined) &&
    parsed.header.totalDebit !== null
  ) {
    patch.totalDebit = parsed.header.totalDebit.toFixed(2);
  }
  if (
    (stmtRow.totalCredit === null || stmtRow.totalCredit === undefined) &&
    parsed.header.totalCredit !== null
  ) {
    patch.totalCredit = parsed.header.totalCredit.toFixed(2);
  }

  await db
    .update(bankStatements)
    .set(patch)
    .where(and(eq(bankStatements.id, statementId), eq(bankStatements.tenantId, tenantId)));

  return parsed;
}

export async function deleteTransactionsForStatements(
  db: any,
  tenantId: number,
  statementIds: number[]
): Promise<void> {
  if (!db || statementIds.length === 0) return;
  await ensureBankStatementTransactionsTable(db);
  for (const sid of statementIds) {
    await db
      .execute(
        sql`DELETE FROM bankStatementTransactions WHERE tenantId = ${tenantId} AND statementId = ${sid}`
      )
      .catch(() => {});
  }
}

const _indexingByTenant = new Map<number, Promise<void>>();

export async function ensureTenantStatementsIndexed(
  db: any,
  tenantId: number
): Promise<void> {
  const existingJob = _indexingByTenant.get(tenantId);
  if (existingJob) {
    await existingJob;
    return;
  }

  const job = (async () => {
    await ensureBankStatementTransactionsTable(db);
    const stmts = await db
      .select()
      .from(bankStatements)
      .where(eq(bankStatements.tenantId, tenantId));

    if (stmts.length === 0) return;

    const [indexedRows]: any = await db.execute(
      sql`SELECT DISTINCT statementId FROM bankStatementTransactions WHERE tenantId = ${tenantId}`
    );
    const indexedSet = new Set<number>(
      (indexedRows || []).map((r: any) => Number(r.statementId))
    );

    for (const st of stmts) {
      const fType = String(st.fileType || "").toLowerCase();
      if (fType === "zip" || fType === "psd2") continue;
      if (
        st.transactionsCount === null ||
        st.transactionsCount === undefined ||
        !indexedSet.has(st.id)
      ) {
        await syncStatementTransactions(db, st);
      }
    }
  })();

  _indexingByTenant.set(tenantId, job);
  try {
    await job;
  } finally {
    _indexingByTenant.delete(tenantId);
  }
}
