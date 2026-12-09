import { describe, expect, it } from "vitest";
import {
  detectMerchantTokenFromText,
  extractCleanMerchantFromBankTx,
  inferSuggestedDocKind,
  isNonDocumentBankOperation,
} from "./missingReceiptsDetectorService";
import {
  computeVatDueDateForMonth,
  extractVatFromUblXml,
  projectSubscriptionBillingDates,
} from "./vatAndCashFlowRadarService";
import {
  generateClientPortalToken,
  isValidClientPortalTokenFormat,
} from "./clientSelfServicePortalService";
import { normalizeRomanianOrIntlPhone } from "./whatsappBillingService";
import {
  evaluateAnafV9RecordRisk,
  extractValidRomanianNumericCui,
} from "./anafPartnerRiskService";
import {
  buildTariffAddendumHtml,
  computeNextAddendumNumber,
  parseContractHtmlToPdfBlocks,
} from "./tariffContractAddendumService";

describe("6 Smart Modules — Domain, Fiscal & Multi-Tenant Invariants", () => {
  it("1. Missing Bank Docs Detector: classifies exempt banking/tax ops vs commercial card/ SaaS payments", () => {
    const tenantCtx = {
      tenantCuiNorm: "41234567",
      tenantNameNorm: "TRADE INVEST NETWORK",
      tenantIbans: new Set(["RO31BACX0000001999343001"]),
    };

    expect(
      isNonDocumentBankOperation(
        {
          operationType: "comision",
          rawDescription: "Comision administrare pachet cont",
        },
        tenantCtx
      ).excluded
    ).toBe(true);

    expect(
      isNonDocumentBankOperation(
        {
          operationType: "plata",
          counterparty: "TREZORERIA SECTOR 1",
          counterpartyIban: "RO90TREZ70120A470300XXXX",
          rawDescription: "Plata TVA si obligatii bugetul de stat",
        },
        tenantCtx
      ).excluded
    ).toBe(true);

    expect(
      isNonDocumentBankOperation(
        {
          operationType: "plata",
          counterpartyIban: "RO31BACX0000001999343001",
          rawDescription: "Alimentare cont propriu",
        },
        tenantCtx
      ).excluded
    ).toBe(true);

    const openAiTx = {
      operationType: "card" as const,
      counterparty: "POS ECOM OPENAI *CHATGPT SUBSCR",
      rawDescription: "Tranzactie card 199.45 RON / 39.00 USD OPENAI",
    };
    expect(isNonDocumentBankOperation(openAiTx, tenantCtx).excluded).toBe(false);

    const rule = detectMerchantTokenFromText(openAiTx.counterparty);
    expect(rule).not.toBeNull();
    const cleanMerchant = extractCleanMerchantFromBankTx(openAiTx);
    expect(cleanMerchant.merchantName.toLowerCase()).toContain("openai");
    expect(cleanMerchant.merchantToken).toBe("OPENAI");
    expect(
      inferSuggestedDocKind({
        operationType: "card",
        currency: "RON",
        amountRonApprox: 199.45,
        rawDescription: openAiTx.rawDescription,
        matchedRule: rule,
      })
    ).toBe("external_invoice");
  });

  it("2. Radar TVA & Cash-Flow: computes statutory 25th VAT due date, parses UBL TaxAmount, and projects subscription dates", () => {
    expect(computeVatDueDateForMonth("2026-12")).toBe("2027-01-25");
    expect(computeVatDueDateForMonth("2026-11")).toBe("2026-12-25");

    const sampleUbl = `
      <Invoice>
        <cac:TaxTotal>
          <cbc:TaxAmount currencyID="RON">399.00</cbc:TaxAmount>
        </cac:TaxTotal>
        <cac:LegalMonetaryTotal>
          <cbc:TaxExclusiveAmount currencyID="RON">1900.00</cbc:TaxExclusiveAmount>
          <cbc:TaxInclusiveAmount currencyID="RON">2299.00</cbc:TaxInclusiveAmount>
        </cac:LegalMonetaryTotal>
      </Invoice>
    `;
    const parsedVat = extractVatFromUblXml(sampleUbl);
    expect(parsedVat?.vatAmount).toBe(399);

    const projected = projectSubscriptionBillingDates({
      frequency: "monthly",
      billingDay: 7,
      windowStartIso: "2026-12-09",
      windowEndIso: "2027-02-08",
      skipMonth: "2026-12",
    });
    expect(projected).toEqual(["2027-01-07", "2027-02-07"]);
  });

  it("3. Client Self-Service Portal: generates 192-bit CSPRNG tokens and rejects malformed tokens", () => {
    const tok1 = generateClientPortalToken();
    const tok2 = generateClientPortalToken();
    expect(tok1).not.toBe(tok2);
    expect(tok1.startsWith("cp_")).toBe(true);
    expect(isValidClientPortalTokenFormat(tok1)).toBe(true);
    expect(isValidClientPortalTokenFormat("cp_short")).toBe(false);
    expect(isValidClientPortalTokenFormat("../etc/passwd")).toBe(false);
  });

  it("4. ANAF Partner Fiscal Risk Radar: flags inactive & cancelled-VAT suppliers and skips foreign EU VAT IDs", () => {
    expect(extractValidRomanianNumericCui("RO23739712", "RO")).toBe("23739712");
    expect(extractValidRomanianNumericCui("BE0785292895", "BE")).toBeNull();

    const inactiveEval = evaluateAnafV9RecordRisk(
      {
        stare_inactiv: {
          statusInactivi: true,
          dataInactivare: "2026-09-15",
        },
        inregistrare_scop_Tva: { scpTVA: false },
      },
      { spvInvoicesCount: 2, hasSpvWithVat: true }
    );
    expect(inactiveEval.riskLevel).toBe("critical");

    const rtvaiEval = evaluateAnafV9RecordRisk(
      {
        stare_inactiv: { statusInactivi: false },
        inregistrare_scop_Tva: { scpTVA: true },
        inregistrare_RTVAI: { statusTvaIncasare: true },
      },
      { spvInvoicesCount: 1, hasSpvWithVat: true }
    );
    expect(rtvaiEval.tvaLaIncasare).toBe(true);
    expect(["info", "ok"]).toContain(rtvaiEval.riskLevel);
  });

  it("5. WhatsApp Billing: normalizes Romanian mobile & international numbers cleanly", () => {
    expect(normalizeRomanianOrIntlPhone("0757 77 77 12")).toBe("40757777712");
    expect(normalizeRomanianOrIntlPhone("+40 (722) 123-456")).toBe("40722123456");
    expect(normalizeRomanianOrIntlPhone("0040744112233")).toBe("40744112233");
    expect(normalizeRomanianOrIntlPhone("+32 470 12 34 56")).toBe("32470123456");
  });

  it("6. Tariff <-> Contract Addendum Generator: increments AA-N and generates comparative PDF blocks", () => {
    expect(computeNextAddendumNumber([])).toBe("AA-1");
    expect(computeNextAddendumNumber(["AA-1", "AA-2"])).toBe("AA-3");

    const html = buildTariffAddendumHtml({
      language: "ro",
      addendumNumber: "AA-1",
      addendumDate: "2026-12-09",
      effectiveDate: "2027-01-01",
      baseContractNumber: "CTR-104",
      baseContractDate: "2026-10-10",
      supplier: {
        name: "TRADE INVEST NETWORK SRL",
        cui: "RO12345678",
        regCom: "J40/100/2020",
        address: "București",
        iban: "RO31BACX0000001999343001",
        bank: "UniCredit Bank",
        legalRep: "Administrator",
      },
      beneficiary: {
        name: "GURMAND PLĂMĂDEALĂ SRL",
        cui: "RO36803566",
        regCom: "J40/200/2018",
        address: "București",
      },
      previousServiceName: "Servicii ecrane digitale",
      newServiceName: "Servicii ecrane digitale",
      previousQuantity: 22,
      newQuantity: 25,
      unit: "buc",
      previousUnitPrice: 5,
      newUnitPrice: 5,
      tariffCurrency: "EUR",
      billingCurrency: "RON",
      vatRate: 21,
      reason: "Suplimentare 3 ecrane digitale în locație",
    });

    expect(html).toContain("AA-1");
    expect(html).toContain("CTR-104");
    expect(html).toContain("GURMAND PLĂMĂDEALĂ SRL");
    const blocks = parseContractHtmlToPdfBlocks(html);
    expect(blocks.length).toBeGreaterThan(3);
  });
});
