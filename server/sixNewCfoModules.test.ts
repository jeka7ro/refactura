import { describe, expect, it } from "vitest";
import {
  isDomesticRomanianInvoice,
  normalizeMonthKey,
  previousMonthKey,
} from "./monthEndClosingAndSpvWatchdogService";
import {
  classifyReceivableEscalationStage,
  normalizePartnerEntityKey,
} from "./receivablesAndManagerialPnlService";
import {
  decodeRfc2047Header,
  decryptImapPassword,
  encryptImapPassword,
  extractForeignAmountsFromDescription,
  findBestMatchingCardOrBankTxForExternalInvoice,
  inferRomanianOrSepaBic,
  isPrivateOrReservedIp,
  isValidSupplierCounterpartyIban,
  parseRawEmlBuffer,
  validateIbanMod97,
} from "./imapExternalInvoicesAndBatchPayService";

describe("Six New CFO, SPV Watchdog, Receivables, P&L, IMAP & Batch Payment Modules", () => {
  it("normalizes accounting month keys, computes previous month across year boundaries, and detects domestic Romanian invoices", () => {
    expect(normalizeMonthKey("2026-12")).toBe("2026-12");
    expect(previousMonthKey("2026-01")).toBe("2025-12");
    expect(previousMonthKey("2026-12")).toBe("2026-11");

    expect(
      isDomesticRomanianInvoice({
        clientCountry: "RO",
        clientCUI: "RO36803566",
        spvStatus: "nesincronizat",
      })
    ).toBe(true);

    expect(
      isDomesticRomanianInvoice({
        clientCountry: "BE",
        clientCUI: "BE0785292895",
        spvStatus: "extern",
      })
    ).toBe(false);
  });

  it("classifies receivable aging escalation stages and normalizes partner keys consistently", () => {
    expect(classifyReceivableEscalationStage(-2)).toBe("upcoming");
    expect(classifyReceivableEscalationStage(0)).toBe("upcoming");
    expect(classifyReceivableEscalationStage(4)).toBe("reminder");
    expect(classifyReceivableEscalationStage(12)).toBe("balance_confirm");
    expect(classifyReceivableEscalationStage(22)).toBe("late_notice");
    expect(classifyReceivableEscalationStage(35)).toBe("summons");

    expect(
      normalizePartnerEntityKey({
        cui: "RO 36803566",
        name: "GURMAND PLĂMĂDEALĂ SRL",
      }).key
    ).toBe("36803566");
  });

  it("encrypts and decrypts IMAP credentials with AES-256-GCM and blocks private/loopback SSRF IPs", () => {
    const secretPass = "AppPass#2026!SmartInvoice";
    const enc = encryptImapPassword(secretPass);
    expect(enc).not.toContain(secretPass);
    expect(decryptImapPassword(enc)).toBe(secretPass);

    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.8")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.25")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("fc00::1")).toBe(true);
    expect(isPrivateOrReservedIp("142.250.185.109")).toBe(false);
  });

  it("parses RFC 2047 headers and extracts PDF attachments from multipart MIME .eml messages", () => {
    const decoded = decodeRfc2047Header(
      "=?UTF-8?B?RmFjdHVyYSBFeHRlcm7EgyBSYWlsd2F5ICMyMDI2?="
    );
    expect(decoded).toBe("Factura Externă Railway #2026");

    const minimalPdf = Buffer.from(
      "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
      "utf8"
    );
    const rawEml = [
      "From: Billing <billing@railway.app>",
      "Subject: =?UTF-8?Q?Your_Railway_Invoice_#RW-8841?=",
      "Date: Tue, 04 Dec 2026 10:15:00 +0000",
      "Message-ID: <rw-8841@railway.app>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="BOUNDARY_TEST_42"',
      "",
      "--BOUNDARY_TEST_42",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Attached is your invoice for USD 49.76.",
      "--BOUNDARY_TEST_42",
      'Content-Type: application/pdf; name="Receipt-Railway-8841.pdf"',
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="Receipt-Railway-8841.pdf"',
      "",
      minimalPdf.toString("base64"),
      "--BOUNDARY_TEST_42--",
      "",
    ].join("\r\n");

    const parsed = parseRawEmlBuffer(Buffer.from(rawEml, "utf8"));
    expect(parsed.subject).toContain("Railway Invoice #RW-8841");
    expect(parsed.fromAddress.toLowerCase()).toContain("billing@railway.app");
    expect(parsed.attachments.length).toBe(1);
    expect(parsed.attachments[0].filename).toBe("Receipt-Railway-8841.pdf");
    expect(
      parsed.attachments[0].pdfBuffer.slice(0, 5).toString("utf8")
    ).toBe("%PDF-");
  });

  it("extracts embedded foreign currency amounts from PSD2 card descriptions and auto-couples external invoices", () => {
    const rawDesc =
      "CONT RO31BACX0000001999343001 — Card:5586-84XX-XXXX-1396 2026.12.07 ULTRAMSG.COM CUMPARARE PRIN POS Auth code 683294 39,00 USD";
    const extracted = extractForeignAmountsFromDescription(rawDesc);
    expect(extracted).toContainEqual({ amount: 39, currency: "USD" });

    const match = findBestMatchingCardOrBankTxForExternalInvoice({
      supplierName: "UltraMsg",
      issueDate: "2026-12-07",
      amount: 39,
      currency: "USD",
      amountRon: 192.02,
      candidates: [
        {
          id: 901,
          statementId: 47,
          txDate: "2026-12-08",
          bankName: "UniCredit Bank",
          accountIban: "RO31BACX0000001999343001",
          amount: 199.97,
          currency: "RON",
          operationType: "card",
          counterparty: "Card POS",
          reference: null,
          operationRef: null,
          rawDescription: rawDesc,
        },
      ],
    });
    expect(match).not.toBeNull();
    expect(match?.tx.id).toBe(901);
  });

  it("validates ISO 13616 Mod-97 IBAN checksums and resolves UniCredit & Romanian BIC codes", () => {
    expect(validateIbanMod97("RO31BACX0000001999343001")).toBe(true);
    expect(validateIbanMod97("RO04BACX0000001999343002")).toBe(true);
    // Tampered check digits must fail Mod-97
    expect(validateIbanMod97("RO32BACX0000001999343001")).toBe(false);
    expect(validateIbanMod97("INVALID-IBAN")).toBe(false);

    expect(inferRomanianOrSepaBic("RO31BACX0000001999343001")).toBe("BACXROBU");
    expect(inferRomanianOrSepaBic("RO49BTRLRONCRT0000000001")).toBe("BTRLRO22");

    // Own debtor IBANs and Card POS transactions must NEVER be treated as supplier beneficiary IBANs
    const ownIbans = new Set(["RO31BACX0000001999343001", "RO04BACX0000001999343002"]);
    expect(
      isValidSupplierCounterpartyIban("RO31BACX0000001999343001", ownIbans, "plata")
    ).toBe(false);
    expect(
      isValidSupplierCounterpartyIban("RO51INGB0001000000018827", ownIbans, "card")
    ).toBe(false);
    expect(
      isValidSupplierCounterpartyIban("RO51INGB0001000000018827", ownIbans, "plata")
    ).toBe(true);
  });
});
