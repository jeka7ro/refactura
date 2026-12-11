import crypto from "crypto";
import { describe, expect, it } from "vitest";
import {
  allocateNextSeriesNumber,
  amountToRomanianWords,
  buildEpcPaymentQrString,
  buildStornoUblBillingReferenceXml,
} from "./commercialDocsService";
import {
  buildEpcQrPayload,
  computeInvoicePaymentProgress,
  computeNextRecurringDate,
  diffDaysIso,
  extractSupplierIbanFromUblXml,
  generateIso20022Pain001Xml,
  normalizeOverdueDaysCsv,
  parseOverdueDaysThresholdList,
  parseRecurringTemplateLines,
  verifyStripeWebhookSignature,
} from "./billingAutomationService";
import {
  adaptRecurringDescriptionMonth,
  adaptRecurringDescriptionPeriod,
  computeDynamicClientProductPrice,
} from "../shared/clientRecurringProducts";
import {
  computeInventoryDifferences,
  extractReceiptMetadataFromText,
  generateRoETransportXml,
  generateSagaFiscalReceiptsXml,
  verifyShopifyHmac,
  verifyWooCommerceHmac,
} from "./fiscalReceiptsAndETransportService";
import {
  decomposeInvoiceDescriptionToTariff,
  formatTariffInvoiceDescription,
  mapTariffToClientProductCandidate,
} from "./subscriptionTariffsService";

describe("SmartBill-Parity Fiscal, Automation, e-Transport & Multi-Tenant Modules", () => {
  it("allocates isolated per-series document numbers cleanly", () => {
    expect(allocateNextSeriesNumber([], "PROF")).toBe("PROF-0001");
    expect(
      allocateNextSeriesNumber(["PROF-0001", "PROF-0014", "AVZ-0099"], "PROF")
    ).toBe("PROF-0015");
    expect(allocateNextSeriesNumber(["CHIT-0009"], "CHIT")).toBe("CHIT-0010");
  });

  it("injects ANAF CIUS-RO compliant BillingReference into Storno UBL 2.1 XML", () => {
    const baseXml = `<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:ID>FACT-0027</cbc:ID>
  <cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>
  <cac:AccountingSupplierParty><cac:Party/></cac:AccountingSupplierParty>
</Invoice>`;

    const stornoXml = buildStornoUblBillingReferenceXml(
      baseXml,
      "FACT-0026",
      "2026-12-08"
    );
    expect(stornoXml).toContain("<cac:BillingReference>");
    expect(stornoXml).toContain("<cbc:ID>FACT-0026</cbc:ID>");
    expect(stornoXml).toContain("<cbc:IssueDate>2026-12-08</cbc:IssueDate>");
    expect(
      stornoXml.indexOf("<cac:BillingReference>")
    ).toBeLessThan(stornoXml.indexOf("<cac:AccountingSupplierParty>"));
  });

  it("formats Romanian cash receipt words and EPC069-12 bank QR strings", () => {
    const words = amountToRomanianWords(1941.4, "RON");
    expect(words.toLowerCase()).toContain("lei");
    const qr1 = buildEpcPaymentQrString({
      beneficiaryName: "TRADE INVEST NETWORK SRL",
      iban: "RO31 BACX 0000 0019 9934 3001",
      amount: 1941.4,
      currency: "RON",
      reference: "Factura FACT-0026",
    });
    expect(qr1).toContain("BCD\n002\n1\nSCT");
    expect(qr1).toContain("RO31BACX0000001999343001");
    expect(qr1).toContain("RON1941.40");

    const qr2 = buildEpcQrPayload({
      beneficiaryName: "TRADE INVEST NETWORK SRL",
      iban: "RO04 BACX 0000 0019 9934 3002",
      amount: 540,
      currency: "EUR",
      invoiceNumber: "FACT-0025",
    });
    expect(qr2).toContain("EUR540.00");
    expect(qr2).toContain("RO04BACX0000001999343002");
  });

  it("computes partial vs full invoice payment progress accurately", () => {
    const unpaid = computeInvoicePaymentProgress(10000, []);
    expect(unpaid.state).toBe("unpaid");
    expect(unpaid.remainingAmount).toBe(10000);

    const partial = computeInvoicePaymentProgress(10000, [{ amount: 4000 }]);
    expect(partial.state).toBe("partial");
    expect(partial.paidAmount).toBe(4000);
    expect(partial.remainingAmount).toBe(6000);
    expect(partial.percent).toBe(40);

    const settled = computeInvoicePaymentProgress(10000, [
      { amount: 4000 },
      { amount: 6000 },
    ]);
    expect(settled.state).toBe("paid");
    expect(settled.remainingAmount).toBe(0);
    expect(settled.percent).toBe(100);
  });

  it("advances recurring billing schedules across daily, weekly, biweekly, monthly, bimonthly, quarterly, semiannual, and yearly periods", () => {
    expect(computeNextRecurringDate("2026-12-09", "daily")).toBe("2026-12-10");
    expect(computeNextRecurringDate("2026-12-09", "weekly")).toBe("2026-12-16");
    expect(computeNextRecurringDate("2026-12-09", "biweekly")).toBe("2026-12-23");
    expect(computeNextRecurringDate("2026-01-15", "monthly", 15)).toBe("2026-02-15");
    expect(computeNextRecurringDate("2026-01-31", "bimonthly", 31)).toBe("2026-03-31");
    expect(computeNextRecurringDate("2026-03-01", "quarterly", 1)).toBe("2026-06-01");
    expect(computeNextRecurringDate("2026-06-15", "semiannual", 15)).toBe("2026-12-15");
    expect(computeNextRecurringDate("2026-12-09", "yearly")).toBe("2027-12-09");
  });

  it("adapts recurring subscription description reversibly across monthly, weekly, biweekly, quarterly, yearly, and daily without touching contract dates", () => {
    const orig = "Abonament lunar servicii Smart QR Pontaj - Decembrie 2026";
    const weekly = adaptRecurringDescriptionPeriod(orig, "2026-12-09", "weekly").updatedDescription;
    expect(weekly).toBe(
      "Abonament săptămânal servicii Smart QR Pontaj - 09.12.2026 – 15.12.2026"
    );

    const quarterly = adaptRecurringDescriptionPeriod(weekly, "2026-12-09", "quarterly").updatedDescription;
    expect(quarterly).toBe(
      "Abonament trimestrial servicii Smart QR Pontaj - Decembrie 2026 – Februarie 2027"
    );

    const backToMonthly = adaptRecurringDescriptionPeriod(quarterly, "2027-01-09", "monthly").updatedDescription;
    expect(backToMonthly).toBe(
      "Abonament lunar servicii Smart QR Pontaj - Ianuarie 2027"
    );

    const withContract =
      "Servicii ecrane digitale - Decembrie 2026 - Contract Nr. 10 din data de 10.10.2026";
    const weeklyContract = adaptRecurringDescriptionPeriod(
      withContract,
      "2026-12-09",
      "weekly"
    ).updatedDescription;
    expect(weeklyContract).toBe(
      "Servicii ecrane digitale - 09.12.2026 – 15.12.2026 - Contract Nr. 10 din data de 10.10.2026"
    );
    expect(
      adaptRecurringDescriptionPeriod(weeklyContract, "2026-12-09", "monthly")
        .updatedDescription
    ).toBe(withContract);
  });

  it("decomposes historical invoice descriptions into clean subscription tariffs and formats invoice lines as single source of truth", () => {
    const hangan = decomposeInvoiceDescriptionToTariff(
      "Servicii ecrane digitale - Decembrie 2026 - Contract Nr. 10 din data de 10.10.2026"
    );
    expect(hangan.serviceName).toBe("Servicii ecrane digitale");
    expect(hangan.contractRef).toBe("Contract Nr. 10 din data de 10.10.2026");
    expect(hangan.autoAppendPeriod).toBe(true);

    const formattedJan = formatTariffInvoiceDescription(
      {
        serviceName: hangan.serviceName,
        contractRef: hangan.contractRef,
        frequency: "monthly",
        autoAppendPeriod: true,
        periodStyle: hangan.periodStyle,
        periodLanguage: hangan.periodLanguage,
      },
      "2027-01-07"
    );
    expect(formattedJan).toBe(
      "Servicii ecrane digitale - Ianuarie 2027 - Contract Nr. 10 din data de 10.10.2026"
    );

    const davide = decomposeInvoiceDescriptionToTariff(
      "ERP Software Subscription – December 2026"
    );
    expect(davide.serviceName).toBe("ERP Software Subscription");
    expect(davide.periodLanguage).toBe("en");
    expect(
      formatTariffInvoiceDescription(
        {
          serviceName: davide.serviceName,
          contractRef: null,
          frequency: "monthly",
          autoAppendPeriod: true,
          periodStyle: davide.periodStyle,
          periodLanguage: "en",
        },
        "2027-02-07"
      )
    ).toBe("ERP Software Subscription - February 2027");

    const candidate = mapTariffToClientProductCandidate(
      {
        id: 1,
        tenantId: 1,
        clientId: 451,
        clientName: "CIS REAL EVOLUTION S.R.L.",
        clientCUI: "RO23739712",
        serviceName: "Abonament lunar servicii Smart QR Pontaj",
        contractRef: null,
        quantity: 1,
        unit: "pers",
        unitPrice: 200,
        tariffCurrency: "EUR",
        billingCurrency: "RON",
        vatRate: 21,
        frequency: "monthly",
        billingDay: 7,
        autoAppendPeriod: true,
        periodStyle: "dash_period",
        periodLanguage: "ro",
        isActive: true,
        sourceInvoiceNumber: "FACT-0024",
        notes: null,
        sortOrder: 1,
      },
      "2026-12-09",
      5.3494
    );
    expect(candidate.baseForeignCurrency).toBe("EUR");
    expect(candidate.baseForeignPrice).toBe(200);
    expect(candidate.lastUnitPrice).toBe(1069.88);
    expect(candidate.unit).toBe("pers");
  });

  it("preserves EUR contractual base prices on recurring template lines and adapts subscription month dynamically", () => {
    const rawJson = JSON.stringify([
      {
        description: "Abonament lunar servicii Smart QR Pontaj - Decembrie 2026",
        quantity: 1,
        unit: "pers",
        unitPrice: 1069.88,
        vatRate: 21,
        baseForeignCurrency: "EUR",
        baseForeignPrice: 200,
      },
    ]);
    const parsed = parseRecurringTemplateLines(rawJson);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].unit).toBe("pers");
    expect(parsed[0].baseForeignCurrency).toBe("EUR");
    expect(parsed[0].baseForeignPrice).toBe(200);

    const janAdapted = adaptRecurringDescriptionMonth(
      parsed[0].description,
      "2027-01-09"
    );
    expect(janAdapted.updatedDescription).toBe(
      "Abonament lunar servicii Smart QR Pontaj - Ianuarie 2027"
    );

    const dynRon = computeDynamicClientProductPrice({
      candidate: {
        lastUnitPrice: parsed[0].unitPrice,
        lastInvoiceCurrency: "RON",
        baseForeignCurrency: parsed[0].baseForeignCurrency,
        baseForeignPrice: parsed[0].baseForeignPrice,
      },
      targetCurrency: "RON",
      ratesToRon: { EUR: 5.3612 },
    });
    expect(dynRon.recalculatedFromForeign).toBe(true);
    expect(dynRon.unitPrice).toBe(1072.24);
  });

  it("extracts supplier IBAN from SPV UBL XML and builds ISO 20022 pain.001.001.03 batch XML", () => {
    const sampleUbl = `
      <Invoice>
        <cac:PaymentMeans>
          <cbc:PaymentMeansCode>30</cbc:PaymentMeansCode>
          <cac:PayeeFinancialAccount>
            <cbc:ID>RO49 AAAA 1B31 0075 9384 0000</cbc:ID>
          </cac:PayeeFinancialAccount>
        </cac:PaymentMeans>
      </Invoice>
    `;
    expect(extractSupplierIbanFromUblXml(sampleUbl)).toBe("RO49AAAA1B31007593840000");

    const painXml = generateIso20022Pain001Xml({
      messageId: "BATCH-20261209-1",
      executionDate: "2026-12-10",
      debtorName: "TRADE INVEST NETWORK SRL",
      debtorIban: "RO31BACX0000001999343001",
      debtorCui: "RO42322117",
      payments: [
        {
          endToEndId: "INV-101",
          creditorName: "DIGI ROMANIA SA",
          creditorIban: "RO49AAAA1B31007593840000",
          amount: 132.21,
          currency: "RON",
          remittanceInfo: "Plata factura FDB26 88228065",
        },
      ],
    });
    expect(painXml).toContain("urn:iso:std:iso:20022:tech:xsd:pain.001.001.03");
    expect(painXml).toContain("<CtrlSum>132.21</CtrlSum>");
    expect(painXml).toContain("<IBAN>RO49AAAA1B31007593840000</IBAN>");
  });

  it("verifies Stripe, WooCommerce, and Shopify HMAC signatures and rejects cross-tenant tampering", () => {
    const stripeSecret = "whsec_tenant1_secret_key";
    const body = JSON.stringify({ type: "checkout.session.completed", data: { object: { id: "cs_1" } } });
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto
      .createHmac("sha256", stripeSecret)
      .update(`${ts}.${body}`)
      .digest("hex");
    expect(verifyStripeWebhookSignature(body, `t=${ts},v1=${sig}`, stripeSecret)).toBe(true);
    expect(verifyStripeWebhookSignature(body, `t=${ts},v1=${sig}`, "whsec_tenant2_other")).toBe(false);

    const ecomSecret = "ecom_tenant_secret_99";
    const orderPayload = JSON.stringify({ id: 501, total: "250.00" });
    const b64Hmac = crypto
      .createHmac("sha256", ecomSecret)
      .update(orderPayload)
      .digest("base64");
    expect(verifyWooCommerceHmac(orderPayload, b64Hmac, ecomSecret)).toBe(true);
    expect(verifyShopifyHmac(orderPayload, b64Hmac, ecomSecret)).toBe(true);
    expect(verifyShopifyHmac(orderPayload, b64Hmac, "wrong_secret")).toBe(false);
  });

  it("parses real fiscal receipt text without inventing missing dates/totals and exports SAGA BF XML only for CUI receipts", () => {
    const receiptText = `
      OMV PETROM MARKETING SRL
      CIF: RO11201891
      BON FISCAL NR. 0042
      DATA: 09.12.2026
      MOTORINA MAXXMOTION  350,00
      TVA 21%               60,74
      TOTAL LEI            350,00
      CIF BENEFICIAR: RO42322117
    `;
    const parsed = extractReceiptMetadataFromText(receiptText, "RO42322117");
    expect(parsed.supplierCui).toBe("RO11201891");
    expect(parsed.hasBuyerCui).toBe(true);
    expect(parsed.receiptDate).toBe("2026-12-09");
    expect(parsed.total).toBe(350);

    const blankParsed = extractReceiptMetadataFromText("imagine fara text ocr", "RO42322117");
    expect(blankParsed.total).toBeNull();
    expect(blankParsed.receiptDate).toBeNull();

    const sagaXml = generateSagaFiscalReceiptsXml(
      [
        {
          id: 1,
          supplierName: "OMV PETROM MARKETING SRL",
          supplierCui: "RO11201891",
          receiptNumber: "0042",
          receiptDate: "2026-12-09",
          total: 350,
          vatAmount: 60.74,
          vatRate: 21,
          currency: "RON",
          hasBuyerCui: 1,
        },
        {
          id: 2,
          supplierName: "BON FARA CUI",
          supplierCui: "RO999999",
          receiptNumber: "0043",
          receiptDate: "2026-12-09",
          total: 25,
          vatAmount: 0,
          vatRate: 21,
          currency: "RON",
          hasBuyerCui: 0,
        },
      ],
      "RO42322117"
    );
    expect(sagaXml).toContain("OMV PETROM MARKETING SRL");
    expect(sagaXml).not.toContain("BON FARA CUI");
  });

  it("generates ANAF RO e-Transport v2 XML and computes multi-warehouse inventory differences", () => {
    const etXml = generateRoETransportXml(
      {
        operationType: "TTN",
        docNumber: "FACT-0026",
        docDate: "2026-12-08",
        partnerName: "GURMAND PLĂMADEALĂ SRL",
        partnerCui: "RO36803566",
        partnerCountry: "RO",
        carrierName: "TRANS RAPID SRL",
        carrierCui: "RO12345678",
        carrierCountry: "RO",
        vehicleNumber: "B101TRN",
        transportDate: "2026-12-09",
        startCounty: "B",
        startCity: "București",
        endCounty: "IF",
        endCity: "Otopeni",
        items: [
          {
            ncCode: "04069099",
            name: "Produse alimentare",
            quantity: 500,
            unit: "kg",
            netWeightKg: 500,
            grossWeightKg: 540,
            valueWithoutVat: 12500,
          },
        ],
      },
      "RO42322117"
    );
    expect(etXml).toContain("mfp:anaf:dgti:eTransport:declaratie:v2");
    expect(etXml).toContain("B101TRN");
    expect(etXml).toContain("04069099");

    const invDiff = computeInventoryDifferences([
      { scripticQty: 10, fapticQty: 12, unitPrice: 50 }, // +2 => +100
      { scripticQty: 8, fapticQty: 5, unitPrice: 20 }, // -3 => -60
    ]);
    expect(invDiff.totalPlusValue).toBe(100);
    expect(invDiff.totalMinusValue).toBe(60);
    expect(invDiff.netDiffValue).toBe(40);
  });

  it("normalizes and evaluates overdue invoice email notification day thresholds cleanly", () => {
    expect(parseOverdueDaysThresholdList("15, 1, 7, 3, 1, -4, 999, abc")).toEqual([
      1, 3, 7, 15,
    ]);
    expect(parseOverdueDaysThresholdList("")).toEqual([1, 3, 7, 15, 30]);
    expect(normalizeOverdueDaysCsv("30 ; 1 , 7 , 3")).toBe("1,3,7,30");
    expect(diffDaysIso("2026-12-08", "2026-12-11")).toBe(3);
    expect(diffDaysIso("2026-12-13", "2026-12-11")).toBe(-2);
  });
});
