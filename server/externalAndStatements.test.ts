import { describe, expect, it } from "vitest";
import {
  parseFlexibleDateToIso,
  parseFlexibleAmount,
  extractExternalInvoiceMetadata,
  extractBankStatementMetadata,
} from "./uploadRoute";
import {
  detectBankFromIban,
  findDuplicateBankStatement,
  buildBulkBankStatementPatch,
} from "./bankStatementsRouter";
import {
  enrichTransactionDetails,
  parseBankStatementContent,
  parseBankTxDate,
} from "./bankStatementTransactions";
import {
  groupStatementsByMonth,
  sortStatementItems,
  getStatementBalanceDifference,
  cleanStatementNotes,
} from "../client/src/lib/statementMonthGroups";
import {
  detectPartnerCountry,
  toSagaXmlBuffer,
  detectReverseChargeFlag,
  detectTvaLaIncasareFlag,
  parseUblInvoiceLinesForPrecision,
  reconcileSagaLineMath,
  resolveSagaGestiuneName,
} from "./sagaXmlGenerator";
import {
  guessMimeTypeFromName,
  saveStoredFile,
  readStoredFileBuffer,
  deleteStoredFile,
} from "./fileStore";
import {
  isPureDraftInvoice,
  canSendEmittedInvoiceEmail,
  sendInvoiceEmail,
} from "./emailService";
import {
  adaptRecurringDescriptionMonth,
  canonicalizeRecurringProductKey,
  extractHistoricalBnrRateFromNotes,
  inferCleanForeignBasePrice,
  computeDynamicClientProductPrice,
} from "../shared/clientRecurringProducts";
import iconv from "iconv-lite";

describe("External Non-SPV Invoice & Bank Statement Parsers", () => {
  it("normalizes European, US, and English human-readable invoice dates", () => {
    expect(parseFlexibleDateToIso("2026-11-27")).toBe("2026-11-27");
    expect(parseFlexibleDateToIso("27.11.2026")).toBe("2026-11-27");
    expect(parseFlexibleDateToIso("Nov 25, 2026")).toBe("2026-11-25");
    expect(parseFlexibleDateToIso("15 noiembrie 2026")).toBe("2026-11-15");
  });

  it("normalizes European and US decimal/thousand amounts including storno negatives", () => {
    expect(parseFlexibleAmount("1.234,56")).toBe("1234.56");
    expect(parseFlexibleAmount("1,234.56")).toBe("1234.56");
    expect(parseFlexibleAmount("-150,40")).toBe("-150.40");
    expect(parseFlexibleAmount("(89.99)")).toBe("-89.99");
  });

  it("extracts UBL XML external invoice metadata and detects direction vs tenant CUI", async () => {
    const ublXml = `<?xml version="1.0" encoding="UTF-8"?>
      <Invoice xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"
               xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
        <cbc:ID>GGL-2026-9912</cbc:ID>
        <cbc:IssueDate>2026-11-20</cbc:IssueDate>
        <cbc:DueDate>2026-11-30</cbc:DueDate>
        <cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>
        <cac:AccountingSupplierParty>
          <cac:Party>
            <cac:PartyTaxScheme><cbc:CompanyID>IE6388047V</cbc:CompanyID></cac:PartyTaxScheme>
            <cac:PartyLegalEntity><cbc:RegistrationName>Google Ireland Limited</cbc:RegistrationName></cac:PartyLegalEntity>
          </cac:Party>
        </cac:AccountingSupplierParty>
        <cac:AccountingCustomerParty>
          <cac:Party>
            <cac:PartyTaxScheme><cbc:CompanyID>RO42322117</cbc:CompanyID></cac:PartyTaxScheme>
            <cac:PartyLegalEntity><cbc:RegistrationName>TRADE INVEST NETWORK SRL</cbc:RegistrationName></cac:PartyLegalEntity>
          </cac:Party>
        </cac:AccountingCustomerParty>
        <cac:TaxTotal><cbc:TaxAmount currencyID="EUR">0.00</cbc:TaxAmount></cac:TaxTotal>
        <cac:LegalMonetaryTotal>
          <cbc:TaxInclusiveAmount currencyID="EUR">240.50</cbc:TaxInclusiveAmount>
        </cac:LegalMonetaryTotal>
      </Invoice>`;

    const meta = await extractExternalInvoiceMetadata(
      Buffer.from(ublXml, "utf8"),
      "google_ads_nov.xml",
      "RO42322117",
      "TRADE INVEST NETWORK SRL"
    );

    expect(meta.direction).toBe("in");
    expect(meta.invoiceNumber).toBe("GGL-2026-9912");
    expect(meta.supplierName).toBe("Google Ireland Limited");
    expect(meta.supplierCUI).toBe("IE6388047V");
    expect(meta.currency).toBe("EUR");
    expect(meta.total).toBe("240.50");
    expect(meta.totalVAT).toBe("0.00");
    expect(meta.issueDate).toBe("2026-11-20");
  });

  it("extracts global vendor PDF metadata without confusing buyer CUI with supplier VAT ID", async () => {
    const samplePdfLike = Buffer.from(
      "%PDF-1.4\nGoogle Ireland Limited\nVAT ID: IE6388047V\nBill to: TRADE INVEST NETWORK SRL RO42322117\nInvoice number: 5120998123\nInvoice date: Nov 24, 2026\nTotal in EUR €185.00\nVAT (0%): €0.00\n%%EOF",
      "latin1"
    );
    const meta = await extractExternalInvoiceMetadata(
      samplePdfLike,
      "google-invoice-5120998123.pdf",
      "RO42322117",
      "TRADE INVEST NETWORK SRL"
    );

    expect(meta.supplierName).toBe("Google Ireland Limited");
    expect(meta.supplierCUI).toBe("IE6388047V");
    expect(meta.invoiceNumber).toBe("5120998123");
    expect(meta.issueDate).toBe("2026-11-24");
    expect(meta.currency).toBe("EUR");
    expect(meta.total).toBe("185.00");
    expect(meta.totalVAT).toBe("0.00");
  });

  it("detects Romanian and Revolut banks from IBAN and parses MT940 statements accurately", () => {
    expect(detectBankFromIban("RO96BTRL04401202820193XX")).toBe("Banca Transilvania");
    expect(detectBankFromIban("RO49INGB0000999901234567")).toBe("ING Bank");
    expect(detectBankFromIban("RO12BACX0000001234567000")).toBe("UniCredit Bank");
    expect(detectBankFromIban("RO49ROIN4321000123456789")).toBe("Salt Bank");
    expect(detectBankFromIban("RO49BREL0002001234560100")).toBe("Libra Internet Bank");

    const mt940 = [
      ":20:STMT202611",
      ":25:RO96BTRLEUR01202820193XX",
      ":28C:00011/001",
      ":60F:C261101EUR1500,00",
      ":61:2611101110D185,00NTRFNONREF",
      ":61:2611201120C500,00NTRFNONREF",
      ":62F:C261130EUR1815,00",
    ].join("\r\n");

    const parsed = extractBankStatementMetadata(Buffer.from(mt940, "utf8"), "BT_EUR_2026_11.sta");
    expect(parsed.bankName).toBe("Banca Transilvania");
    expect(parsed.iban).toBe("RO96BTRLEUR01202820193XX");
    expect(parsed.currency).toBe("EUR");
    expect(parsed.statementMonth).toBe("2026-11");
    expect(parsed.periodStart).toBe("2026-11-01");
    expect(parsed.periodEnd).toBe("2026-11-30");
    expect(parsed.openingBalance).toBe("1500.00");
    expect(parsed.closingBalance).toBe("1815.00");
    expect(parsed.transactionsCount).toBe(2);
  });

  it("classifies EU, US, UK, CH and RO partner countries accurately for SAGA C without misclassifying RO SRLs", () => {
    expect(detectPartnerCountry("IE6388047V", "Google Ireland Limited", "EUR")).toBe("IE");
    expect(detectPartnerCountry("DE123456789", "Hetzner Online GmbH", "EUR")).toBe("DE");
    expect(detectPartnerCountry("", "OpenAI, L.L.C.", "USD")).toBe("US");
    expect(detectPartnerCountry("", "Anthropic, PBC", "USD")).toBe("US");
    expect(detectPartnerCountry("", "Cloudflare, Inc.", "USD")).toBe("US");
    expect(detectPartnerCountry("", "Wise Payments Ltd", "GBP")).toBe("GB");
    expect(detectPartnerCountry("", "Proton AG", "CHF")).toBe("CH");
    expect(detectPartnerCountry("RO42322117", "TRADE INVEST NETWORK S.R.L.", "RON")).toBe("RO");
    expect(detectPartnerCountry("", "WOOD GLASS SRL", "RON")).toBe("RO");
    expect(detectPartnerCountry("28396216", "WOOD GLASS SRL", "EUR")).toBe("RO");
  });

  it("encodes SAGA XML buffer strictly as Windows-1250 with cedilla normalization", () => {
    const sampleXml = `<?xml version="1.0" encoding="Windows-1250"?>\n<Facturi><Descriere>Servicii consultanță și producție Țăndărei</Descriere></Facturi>`;
    const buf = toSagaXmlBuffer(sampleXml);
    const decoded = iconv.decode(buf, "windows-1250");
    expect(decoded).toContain("Servicii consultan\u0163ă \u015Fi produc\u0163ie \u0162ăndărei");
  });

  it("persists and reads uploaded files across environments via stored_files with strict tenant isolation", async () => {
    expect(guessMimeTypeFromName("RO31BACX_2026_10.pdf")).toBe("application/pdf");
    expect(guessMimeTypeFromName("BT_2026_10.sta")).toBe("text/plain; charset=utf-8");

    const testUrl = `/uploads/bank_statements/t999999-vitest-${Date.now()}-check.pdf`;
    const sampleBytes = Buffer.from("%PDF-1.4\n%Vitest binary roundtrip\n%%EOF", "latin1");

    try {
      const saved = await saveStoredFile({
        tenantId: 999999,
        fileUrl: testUrl,
        fileName: "check.pdf",
        buffer: sampleBytes,
      });
      if (saved) {
        const ownRead = await readStoredFileBuffer({
          tenantId: 999999,
          fileUrl: testUrl,
        });
        expect(ownRead).not.toBeNull();
        expect(ownRead!.buffer.equals(sampleBytes)).toBe(true);
        expect(ownRead!.mimeType).toBe("application/pdf");

        const crossTenantRead = await readStoredFileBuffer({
          tenantId: 1,
          fileUrl: testUrl,
        });
        expect(crossTenantRead).toBeNull();
      }
    } finally {
      await deleteStoredFile({ tenantId: 999999, fileUrl: testUrl });
    }
  });

  it("strictly blocks sending emails for draft invoices across all email guards", async () => {
    expect(isPureDraftInvoice({ status: "draft", spvIndex: null, spvStatus: "nesincronizat" })).toBe(true);
    expect(isPureDraftInvoice({ status: "draft", spvIndex: "5512345", spvStatus: "validat" })).toBe(false);
    expect(isPureDraftInvoice({ status: "sent", spvIndex: null, spvStatus: "nesincronizat" })).toBe(false);

    expect(
      canSendEmittedInvoiceEmail({
        status: "draft",
        clientEmail: "client@exemplu.ro",
        sendEmailToClient: true,
      }).allowed
    ).toBe(false);

    expect(
      canSendEmittedInvoiceEmail({
        status: "sent",
        clientEmail: "client@exemplu.ro",
        sendEmailToClient: true,
      }).allowed
    ).toBe(true);

    const draftSendAttempt = await sendInvoiceEmail({
      invoiceStatus: "draft",
      toEmail: "client@exemplu.ro",
      invoiceNumber: "FACT-DRAFT-1",
      total: 100,
      pdfBuffer: Buffer.from("%PDF-1.4\n%%EOF", "latin1"),
      filename: "FACT-DRAFT-1.pdf",
    });
    expect(draftSendAttempt.success).toBe(false);
    expect(draftSendAttempt.error).toContain("Ciornă");
  });

  it("adapts recurring client product months without altering contract dates and recalculates EUR-indexed RON prices at today BNR rate", () => {
    // 1. Romanian month + year + contract date preserved untouched
    const hangan = adaptRecurringDescriptionMonth(
      "Servicii ecrane digitale - Noiembrie 2026 - Contract Nr. 10 din data de 10.10.2026",
      "2026-12-07"
    );
    expect(hangan.hadMonthPattern).toBe(true);
    expect(hangan.updatedDescription).toBe(
      "Servicii ecrane digitale - Decembrie 2026 - Contract Nr. 10 din data de 10.10.2026"
    );

    // 2. Standalone Romanian month without year gets target month + year
    const wood = adaptRecurringDescriptionMonth(
      "Servicii digitale platforma Rowood si www.facturaspv.ro - abonament Noiembrie",
      "2026-12-07"
    );
    expect(wood.updatedDescription).toBe(
      "Servicii digitale platforma Rowood si www.facturaspv.ro - abonament Decembrie 2026"
    );

    // 3. English month (including "Octomber" typo) updates to English month + year
    const davide = adaptRecurringDescriptionMonth(
      "ERP Software Subscription – Octomber 2026",
      "2026-12-07"
    );
    expect(davide.updatedDescription).toBe("ERP Software Subscription – December 2026");

    // 4. Canonical deduplication across months
    expect(canonicalizeRecurringProductKey("Servicii ecrane digitale - Octombrie")).toBe(
      canonicalizeRecurringProductKey("Servicii ecrane digitale - Decembrie 2026")
    );

    // 5. Exact EUR base inference + live recalculation at new BNR rate
    const parsedBnr = extractHistoricalBnrRateFromNotes(
      "Factură emisă la cursul BNR la data de 05.11.2026: 1 EUR = 5.3398 RON."
    );
    expect(parsedBnr).toEqual({ foreignCurrency: "EUR", rate: 5.3398 });
    expect(inferCleanForeignBasePrice(53.40, 5.3398)).toBe(10);
    expect(inferCleanForeignBasePrice(26.70, 5.3398)).toBe(5);
    expect(inferCleanForeignBasePrice(213.59, 5.3398)).toBe(40);
    expect(inferCleanForeignBasePrice(1067.96, 5.3398)).toBe(200);

    const recalculated = computeDynamicClientProductPrice({
      candidate: {
        lastUnitPrice: 53.40,
        lastInvoiceCurrency: "RON",
        baseForeignCurrency: "EUR",
        baseForeignPrice: 10,
      },
      targetCurrency: "RON",
      ratesToRon: { EUR: 5.3489 },
    });
    expect(recalculated.recalculatedFromForeign).toBe(true);
    expect(recalculated.unitPrice).toBe(53.49);
  });

  it("extracts total, invoice number, dispatch VAT ID, and invoice date from multi-page German Amazon Business PDFs", async () => {
    const fakePdfStream = [
      "%PDF-1.4",
      "1 0 obj << >> stream",
      "BT",
      "(Rechnung Stammkapital: 37.500 EUR WEEE-Reg.-Nr. DE 89633988 Seite 1 von 2) Tj 0 -14 Td",
      "(USt. Gesamt 391,71 EUR 0,00 EUR CZK0.00 Gesamtpreis 391,71 EUR) Tj 0 -14 Td",
      "(Bestelldatum 17 November 2026 Verkauft von Amazon EU S.a r.l. USt-IDNr. CZ681208919) Tj 0 -14 Td",
      "(Rechnungsdatum /Lieferdatum 18 November 2026 Rechnungsnummer CZ61BB3KAEUI Zahlbetrag 391,71 EUR) Tj 0 -14 Td",
      "(TRADE INVEST NETWORK USt-IDNr. RO42322117 Seite 2 von 2 Rechnung Rechnungsnummer CZ61BB3KAEUI) Tj",
      "ET",
      "endstream endobj",
    ].join("\n");

    const extracted = await extractExternalInvoiceMetadata(
      Buffer.from(fakePdfStream, "latin1"),
      "invoice.pdf",
      "RO42322117",
      "TRADE INVEST NETWORK S.R.L."
    );

    expect(extracted.supplierName).toBe("Amazon EU S.à r.l.");
    expect(extracted.supplierCUI).toBe("CZ681208919");
    expect(extracted.invoiceNumber).toBe("CZ61BB3KAEUI");
    expect(extracted.issueDate).toBe("2026-11-18");
    expect(extracted.currency).toBe("EUR");
    expect(extracted.total).toBe("391.71");
    expect(extracted.totalVAT).toBe("0.00");
  });

  it("extracts Stripe receipts, non-EU TAX IDs / Singapore GST numbers, and ignores buyer RO postal codes", async () => {
    const stripeReceiptStream = [
      "%PDF-1.4",
      "1 0 obj << >> stream",
      "BT",
      "(Receipt) Tj 0 -14 Td",
      "(Invoice number EGSKQLIX-0003) Tj 0 -14 Td",
      "(Receipt number 2621-8379) Tj 0 -14 Td",
      "(Date paid November 9, 2026) Tj 0 -14 Td",
      "(SWIFT TECH TRADING LLC) Tj 0 -14 Td",
      "(info@ultramsg.com) Tj 0 -14 Td",
      "(Bill to) Tj 0 -14 Td",
      "(Eugeniu Cazmal) Tj 0 -14 Td",
      "(Subtotal $39.00) Tj 0 -14 Td",
      "(Total $39.00) Tj 0 -14 Td",
      "(Amount paid $39.00) Tj",
      "ET",
      "endstream endobj",
    ].join("\n");

    const receiptExt = await extractExternalInvoiceMetadata(
      Buffer.from(stripeReceiptStream, "latin1"),
      "Receipt-2621-8379.pdf",
      "RO42322117",
      "TRADE INVEST NETWORK S.R.L."
    );
    expect(receiptExt.supplierName).toBe("SWIFT TECH TRADING LLC");
    expect(receiptExt.invoiceNumber).toBe("EGSKQLIX-0003");
    expect(receiptExt.issueDate).toBe("2026-11-09");
    expect(receiptExt.currency).toBe("USD");
    expect(receiptExt.total).toBe("39.00");
    expect(receiptExt.totalVAT).toBe("0.00");

    const supabaseStream = [
      "%PDF-1.4",
      "1 0 obj << >> stream",
      "BT",
      "(INVOICE) Tj 0 -14 Td",
      "(Supabase Pte. Ltd.) Tj 0 -14 Td",
      "(Bill to: Bucuresti, RO 011434 Romania) Tj 0 -14 Td",
      "(RO VAT RO42322117) Tj 0 -14 Td",
      "(Invoice number KALTWZ-00016) Tj 0 -14 Td",
      "(Invoice date Nov 23, 2026) Tj 0 -14 Td",
      "(Due date Nov 23, 2026) Tj 0 -14 Td",
      "(Memo: For Singapore: GST is applied) Tj 0 -14 Td",
      "(Singapore GST No: 202005760H) Tj 0 -14 Td",
      "(Subtotal $55.00) Tj 0 -14 Td",
      "(Amount due $65.00) Tj",
      "ET",
      "endstream endobj",
    ].join("\n");

    const sbExt = await extractExternalInvoiceMetadata(
      Buffer.from(supabaseStream, "latin1"),
      "Invoice-KALTWZ-00016.pdf",
      "RO42322117",
      "TRADE INVEST NETWORK S.R.L."
    );
    expect(sbExt.supplierName).toBe("Supabase Pte. Ltd.");
    expect(sbExt.supplierCUI).toBe("202005760H");
    expect(sbExt.invoiceNumber).toBe("KALTWZ-00016");
    expect(sbExt.issueDate).toBe("2026-11-23");
    expect(sbExt.dueDate).toBe("2026-11-23");
    expect(sbExt.currency).toBe("USD");
    expect(sbExt.total).toBe("65.00");

    const uaeStream = [
      "%PDF-1.4",
      "1 0 obj << >> stream",
      "BT",
      "(Invoice number #199515) Tj 0 -14 Td",
      "(Date: November 09,2026) Tj 0 -14 Td",
      "(SWIFT TECH TRADING LLC) Tj 0 -14 Td",
      "(TAX ID : 100509468300003) Tj 0 -14 Td",
      "(Bill To : TRADE INVEST NETWORK RO42322117) Tj 0 -14 Td",
      "(Total: $39.00) Tj",
      "ET",
      "endstream endobj",
    ].join("\n");

    const uaeExt = await extractExternalInvoiceMetadata(
      Buffer.from(uaeStream, "latin1"),
      "Invoice-EGSKQLIX-0003.pdf",
      "RO42322117",
      "TRADE INVEST NETWORK S.R.L."
    );
    expect(uaeExt.supplierName).toBe("SWIFT TECH TRADING LLC");
    expect(uaeExt.supplierCUI).toBe("100509468300003");
    expect(uaeExt.invoiceNumber).toBe("199515");
    expect(uaeExt.issueDate).toBe("2026-11-09");
    expect(uaeExt.total).toBe("39.00");
  });

  it("blocks duplicate bank statements on import while allowing distinct dates and currencies", () => {
    const existing = [
      {
        id: 17,
        bankName: "UniCredit Bank",
        iban: "RO04BACX0000001999343002",
        currency: "EUR",
        statementMonth: "2026-09",
        periodStart: "2026-09-09",
        periodEnd: "2026-09-09",
        openingBalance: "40.00",
        closingBalance: "540.00",
        fileName: "RO04BACX0000001999343002_EUR_09092026_09092026_02122026112106132.pdf",
        fileSize: 143902,
      },
    ];

    // 1. Exact same file re-uploaded
    expect(
      findDuplicateBankStatement(
        {
          iban: "RO04BACX0000001999343002",
          currency: "EUR",
          statementMonth: "2026-09",
          periodStart: "2026-09-09",
          periodEnd: "2026-09-09",
          openingBalance: "40.00",
          closingBalance: "540.00",
          fileName: "RO04BACX0000001999343002_EUR_09092026_09092026_02122026112106132.pdf",
          fileSize: 143902,
        },
        existing
      )?.id
    ).toBe(17);

    // 2. Same accounting statement re-exported under a different filename
    expect(
      findDuplicateBankStatement(
        {
          iban: "RO04 BACX 0000 0019 9934 3002",
          currency: "eur",
          statementMonth: "2026-09",
          periodStart: "2026-09-09",
          periodEnd: "2026-09-09",
          openingBalance: 40,
          closingBalance: 540,
          fileName: "extras_unicredit_copie.pdf",
          fileSize: 144000,
        },
        existing
      )?.id
    ).toBe(17);

    // 3. Different currency on the SAME date (RON vs EUR on 2026-09-09) is NOT a duplicate
    expect(
      findDuplicateBankStatement(
        {
          iban: "RO31BACX0000001999343001",
          currency: "RON",
          statementMonth: "2026-09",
          periodStart: "2026-09-09",
          periodEnd: "2026-09-09",
          openingBalance: "104.96",
          closingBalance: "55.96",
          fileName: "RO31BACX0000001999343001_RON_09092026_09092026_15102026113156025.pdf",
          fileSize: 144152,
        },
        existing
      )
    ).toBeNull();

    // 4. Next day on the SAME EUR IBAN is NOT a duplicate
    expect(
      findDuplicateBankStatement(
        {
          iban: "RO04BACX0000001999343002",
          currency: "EUR",
          statementMonth: "2026-09",
          periodStart: "2026-09-17",
          periodEnd: "2026-09-17",
          openingBalance: "540.00",
          closingBalance: "680.00",
          fileName: "RO04BACX0000001999343002_EUR_17092026_17092026_02122026112106297.pdf",
          fileSize: 144365,
        },
        existing
      )
    ).toBeNull();
  });

  it("sorts bank statements by currency (RON -> EUR -> USD) and chronologically within each accounting month", () => {
    const grouped = groupStatementsByMonth([
      {
        id: 1,
        statementMonth: "2026-09",
        currency: "EUR",
        iban: "RO04BACX0000001999343002",
        periodStart: "2026-09-08",
        periodEnd: "2026-09-08",
      },
      {
        id: 2,
        statementMonth: "2026-09",
        currency: "RON",
        iban: "RO31BACX0000001999343001",
        periodStart: "2026-09-18",
        periodEnd: "2026-09-18",
      },
      {
        id: 3,
        statementMonth: "2026-09",
        currency: "USD",
        iban: "RO99BACX0000001999343003",
        periodStart: "2026-09-01",
        periodEnd: "2026-09-01",
      },
      {
        id: 4,
        statementMonth: "2026-09",
        currency: "RON",
        iban: "RO31BACX0000001999343001",
        periodStart: "2026-09-02",
        periodEnd: "2026-09-02",
      },
      {
        id: 5,
        statementMonth: "2026-09",
        currency: "EUR",
        iban: "RO04BACX0000001999343002",
        periodStart: "2026-09-07",
        periodEnd: "2026-09-07",
      },
    ]);

    expect(grouped).toHaveLength(1);
    expect(grouped[0].items.map((i) => `${i.currency}:${i.periodStart}`)).toEqual([
      "RON:2026-09-02",
      "RON:2026-09-18",
      "EUR:2026-09-07",
      "EUR:2026-09-08",
      "USD:2026-09-01",
    ]);
    expect(grouped[0].accounts.map((a) => a.currency)).toEqual(["RON", "EUR", "USD"]);
  });

  it("sorts statements descending by date and supports column sorting while preserving chronological monthly account summaries", () => {
    const sample = [
      {
        id: 1,
        statementMonth: "2026-12",
        bankName: "UniCredit Bank",
        currency: "RON",
        iban: "RO31BACX0000001999343001",
        periodStart: "2026-12-01",
        periodEnd: "2026-12-01",
        fileName: "Extras_01_12.pdf",
        openingBalance: 4366.69,
        closingBalance: 3366.69,
      },
      {
        id: 2,
        statementMonth: "2026-12",
        bankName: "UniCredit Bank",
        currency: "EUR",
        iban: "RO04BACX0000001999343002",
        periodStart: "2026-12-03",
        periodEnd: "2026-12-03",
        fileName: "Extras_03_12_EUR.pdf",
        openingBalance: 1285.61,
        closingBalance: 306.41,
      },
      {
        id: 3,
        statementMonth: "2026-12",
        bankName: "UniCredit Bank",
        currency: "RON",
        iban: "RO31BACX0000001999343001",
        periodStart: "2026-12-09",
        periodEnd: "2026-12-09",
        fileName: "Extras_09_12.pdf",
        openingBalance: 1580.11,
        closingBalance: 1531.11,
      },
    ];

    const groupedDesc = groupStatementsByMonth(sample, {
      column: "date",
      direction: "desc",
    });

    expect(groupedDesc).toHaveLength(1);
    expect(groupedDesc[0].items.map((i) => i.periodEnd)).toEqual([
      "2026-12-09",
      "2026-12-03",
      "2026-12-01",
    ]);

    // Monthly account summary must still keep earliest openingBalance and latest closingBalance!
    const ronAcc = groupedDesc[0].accounts.find((a) => a.currency === "RON");
    expect(ronAcc?.openingBalance).toBe(4366.69);
    expect(ronAcc?.closingBalance).toBe(1531.11);

    // Interactive column sorting across bank, file, openingBalance, closingBalance
    expect(
      sortStatementItems(sample, "closingBalance", "desc").map((i) => i.id)
    ).toEqual([1, 3, 2]);
    expect(
      sortStatementItems(sample, "closingBalance", "asc").map((i) => i.id)
    ).toEqual([2, 3, 1]);
    expect(
      sortStatementItems(sample, "openingBalance", "desc").map((i) => i.id)
    ).toEqual([1, 3, 2]);
    expect(
      sortStatementItems(sample, "file", "asc").map((i) => i.fileName)
    ).toEqual([
      "Extras_01_12.pdf",
      "Extras_03_12_EUR.pdf",
      "Extras_09_12.pdf",
    ]);
    expect(
      sortStatementItems(sample, "bank", "asc").map(
        (i) => `${i.currency}:${i.periodEnd}`
      )
    ).toEqual(["RON:2026-12-09", "RON:2026-12-01", "EUR:2026-12-03"]);

    // Balance difference calculation & sorting + PSD2 boilerplate note cleanup
    expect(getStatementBalanceDifference(sample[0])).toBe(-1000);
    expect(getStatementBalanceDifference(sample[1])).toBe(-979.2);
    expect(getStatementBalanceDifference(sample[2])).toBe(-49);
    expect(
      sortStatementItems(sample, "difference", "desc").map((i) => i.id)
    ).toEqual([3, 2, 1]);
    expect(
      cleanStatementNotes("Sincronizat automat prin Open Banking PSD2")
    ).toBe("");
    expect(cleanStatementNotes("Notă manuală contabilă")).toBe(
      "Notă manuală contabilă"
    );
  });

  it("normalizes only explicitly provided fields in buildBulkBankStatementPatch", () => {
    expect(buildBulkBankStatementPatch({})).toEqual({});
    expect(
      buildBulkBankStatementPatch({
        bankName: "  UniCredit Bank ",
        iban: "ro04 bacx 0000 0019 9934 3002",
        currency: " eur ",
        statementMonth: "2026-10",
      })
    ).toEqual({
      bankName: "UniCredit Bank",
      iban: "RO04BACX0000001999343002",
      currency: "EUR",
      statementMonth: "2026-10",
    });
    expect(
      buildBulkBankStatementPatch({
        notes: "   ",
      })
    ).toEqual({
      notes: null,
    });
  });

  it("extracts structured counterparty, CUI, IBAN, and reference while preserving verbatim bank descriptions", () => {
    expect(parseBankTxDate("15 octombrie 2026")).toBe("2026-10-15");

    const ronIn = enrichTransactionDetails(
      "Incasare Instant in RON 00577651084 WOOD GLASS SRL CUI: 28396216 CONT RO43INGB0000999915654676 LA ING BANK ROMANIA E2E 00000000000000212884641 REF. client ae53f84acafebdc41608ded plata factura 9 INSTANT INTER NONREF",
      "credit"
    );
    expect(ronIn).toMatchObject({
      operationType: "incasare",
      counterparty: "WOOD GLASS SRL",
      counterpartyCui: "28396216",
      counterpartyIban: "RO43INGB0000999915654676",
      counterpartyBank: "ING BANK ROMANIA",
      reference: "plata factura 9",
      operationRef: "00577651084",
    });

    const sepaEur = enrichTransactionDetails(
      "+GPP 6251612734 SCT REF. 6251612734 EUR 40 00 DAVIDE CHAPE SRL 09D44628A6E2A6EF8F618A2 INV-0007 VI/N/0113/Uv8jLYoAPM5a09",
      "credit"
    );
    expect(sepaEur).toMatchObject({
      operationType: "incasare",
      counterparty: "DAVIDE CHAPE SRL",
      reference: "INV-0007",
      operationRef: "6251612734",
    });

    const cardPos = enrichTransactionDetails(
      "+CMS CLT-3566937222 Card 5586-84XX-XXXX-1396 2026.10.14 DIGI ROMANIA SA ROM-BUCURESTI 71004909 Auth code 631838 204 52 RON CUMPARARE PRIN POS",
      "debit"
    );
    expect(cardPos).toMatchObject({
      operationType: "card",
      counterparty: "DIGI ROMANIA SA",
      operationRef: "CLT-3566937222",
    });

    const fee = enrichTransactionDetails("MicroStar/GeniusIMM Package Fee", "debit");
    expect(fee.operationType).toBe("comision");
  });

  it("parses MT940 and CSV bank statement transactions with continuous running balances", () => {
    const mt940 = [
      ":20:STMT202610",
      ":25:RO31BACX0000001999343001",
      ":28C:10/1",
      ":60F:C261009RON1000,00",
      ":61:2610091009C500,50NTRFNONREF",
      ":86:Incasare in RON 00576268182 CLIENT TEST SRL CUI: 12345678 CONT RO58BTRLRONCRT0504796701 LA BANCA TRANSILVANIA E2E 1 CV FACT 10",
      ":61:2610091009D49,00NMSC",
      ":86:MicroStar/GeniusIMM Package Fee",
      ":62F:C261009RON1451,50",
    ].join("\n");

    const parsedMt = parseBankStatementContent(Buffer.from(mt940, "utf8"), "extras.mt940");
    expect(parsedMt.header.openingBalance).toBe(1000);
    expect(parsedMt.header.closingBalance).toBe(1451.5);
    expect(parsedMt.transactions).toHaveLength(2);
    expect(parsedMt.transactions[0]).toMatchObject({
      txDate: "2026-10-09",
      direction: "credit",
      credit: 500.5,
      runningBalance: 1500.5,
      counterparty: "CLIENT TEST SRL",
      counterpartyCui: "12345678",
    });
    expect(parsedMt.transactions[1]).toMatchObject({
      txDate: "2026-10-09",
      direction: "debit",
      operationType: "comision",
      debit: 49,
      runningBalance: 1451.5,
    });

    const csv = [
      "Data;Descriere;Debit;Credit",
      "15.10.2026;Incasare in RON 00577547760 GURMAND PLAMADEALA SRL CUI: 36803566 CONT RO40RZBR0000060023604914 LA RAIFFEISEN BANK;;1716,26",
      "15.10.2026;MicroStar Package Fee;49,00;",
    ].join("\n");
    const parsedCsv = parseBankStatementContent(Buffer.from(csv, "utf8"), "extras.csv", {
      currency: "RON",
      openingBalance: 100,
    });
    expect(parsedCsv.transactions).toHaveLength(2);
    expect(parsedCsv.transactions[0].runningBalance).toBe(1816.26);
    expect(parsedCsv.transactions[1].runningBalance).toBe(1767.26);
  });

  it("reconciles SAGA NIR line math cleanly: positive unit prices on discounts, 3-decimal SPV quantities, and 4-decimal prices without altering partial receptions", () => {
    // 1. Discount line with qty = 1 and negative unitPrice (Holver Rabat 3%) -> qty = -1, price = +615.34
    expect(
      reconcileSagaLineMath({
        rawQty: 1,
        rawPrice: -615.34,
        rawTotal: -615.34,
      })
    ).toEqual({
      qty: -1,
      price: 615.34,
      lineVal: -615.34,
    });

    // 2. 3-decimal SPV InvoicedQuantity (6.091 mp stored as 6.09 in DB) -> restores 6.091 in XML
    const ublXml = `
      <Invoice>
        <cac:InvoiceLine>
          <cbc:ID>1</cbc:ID>
          <cbc:InvoicedQuantity unitCode="MTK">6.091</cbc:InvoicedQuantity>
          <cbc:LineExtensionAmount currencyID="RON">5681.01</cbc:LineExtensionAmount>
          <cac:Price><cbc:PriceAmount currencyID="RON">932.69</cbc:PriceAmount></cac:Price>
        </cac:InvoiceLine>
      </Invoice>
    `;
    const spvLines = parseUblInvoiceLinesForPrecision(ublXml);
    expect(
      reconcileSagaLineMath({
        rawQty: 6.09,
        rawPrice: 932.69,
        rawTotal: 5681.01,
        spvXmlLines: spvLines,
      })
    ).toEqual({
      qty: 6.091,
      price: 932.69,
      lineVal: 5681.01,
    });

    // 3. Partial reception (received 3.00 out of 6.091) -> MUST NOT overwrite received quantity!
    expect(
      reconcileSagaLineMath({
        rawQty: 3,
        rawPrice: 932.69,
        rawTotal: 2798.07,
        spvXmlLines: spvLines,
      })
    ).toEqual({
      qty: 3,
      price: 932.69,
      lineVal: 2798.07,
    });

    // 4. 4-decimal unit price derivation when DB stored 2-decimal rounded unitPrice (50 * 2.9136 = 145.68)
    expect(
      reconcileSagaLineMath({
        rawQty: 50,
        rawPrice: 2.91,
        rawTotal: 145.68,
      })
    ).toEqual({
      qty: 50,
      price: 2.9136,
      lineVal: 145.68,
    });
  });

  it("detects TVA la incasare, domestic reverse charge, and SAGA gestiune mapping accurately", () => {
    expect(
      detectTvaLaIncasareFlag({
        rawXml: `<Invoice><cbc:Note>TVA LA INCASARE#150 EURO+TVA</cbc:Note></Invoice>`,
      })
    ).toBe(true);
    expect(
      detectTvaLaIncasareFlag({
        rawXml: `<Invoice><cac:InvoicePeriod><cbc:DescriptionCode>432</cbc:DescriptionCode></cac:InvoicePeriod></Invoice>`,
      })
    ).toBe(true);
    expect(
      detectTvaLaIncasareFlag({
        rawXml: `<Invoice><cbc:Note>Comanda SO-362340</cbc:Note><cbc:TaxPointDate>2026-10-28</cbc:TaxPointDate></Invoice>`,
      })
    ).toBe(false);
    expect(
      detectTvaLaIncasareFlag({
        rawXml: `<Invoice><cbc:Note>Nu aplica TVA la incasare</cbc:Note></Invoice>`,
      })
    ).toBe(false);

    expect(
      detectReverseChargeFlag({
        partnerCui: "RO13312578",
        totalTva: 0,
        rawXml: `<Invoice><cac:TaxCategory><cbc:ID>AE</cbc:ID><cbc:TaxExemptionReason>taxare inversa</cbc:TaxExemptionReason></cac:TaxCategory></Invoice>`,
      })
    ).toBe(true);
    expect(
      detectReverseChargeFlag({
        partnerCui: "48777754",
        totalTva: 0,
        rawXml: `<Invoice><cac:TaxCategory><cbc:ID>O</cbc:ID></cac:TaxCategory></Invoice>`,
      })
    ).toBe(false);

    const gestiuni = [
      { cod: "0001", denumire: "ATELIER TAMPLARIE" },
      { cod: "0002", denumire: "PARC AUTO-UTILAJE" },
    ];
    expect(resolveSagaGestiuneName("0001", gestiuni)).toBe("ATELIER TAMPLARIE");
    expect(resolveSagaGestiuneName("2", gestiuni)).toBe("PARC AUTO-UTILAJE");
    expect(resolveSagaGestiuneName(null, gestiuni, "0001")).toBe("ATELIER TAMPLARIE");
    expect(resolveSagaGestiuneName("", gestiuni, "")).toBe("");
  });
});

describe("Bank Statement to Invoice Automatic Reconciliation", () => {
  it("matches collected (credit) and paid (debit) invoices accurately without false positives", async () => {
    const { matchBankTransactionsToInvoices } = await import(
      "./bankInvoiceReconciliation"
    );

    const transactions = [
      {
        id: 101,
        statementId: 7,
        txDate: "2026-10-27",
        currency: "RON",
        bankName: "UniCredit Bank",
        direction: "credit" as const,
        operationType: "incasare",
        amount: 1937.44,
        counterparty: "INTERVALLE GROUP SRL",
        counterpartyCui: "25289193",
        reference: "cv factura",
        rawDescription: "Incasare Instant in RON INTERVALLE GROUP SRL CUI: 25289193 cv factura",
      },
      {
        id: 102,
        statementId: 23,
        txDate: "2026-10-15",
        currency: "EUR",
        bankName: "UniCredit Bank",
        direction: "credit" as const,
        operationType: "incasare",
        amount: 540.0,
        counterparty: "DAVIDE CHAPE",
        counterpartyCui: null,
        reference: "Fcat-0012",
        rawDescription: "SCT REF EUR 540 00 DAVIDE CHAPE Fcat-0012",
      },
      {
        id: 103,
        statementId: 4,
        txDate: "2026-10-15",
        currency: "RON",
        bankName: "UniCredit Bank",
        direction: "credit" as const,
        operationType: "incasare",
        amount: 1911.09,
        counterparty: "WOOD GLASS SRL",
        counterpartyCui: "28396216",
        reference: "plata factura 9",
        rawDescription: "Incasare Instant WOOD GLASS SRL CUI: 28396216 plata factura 9",
      },
      {
        id: 104,
        statementId: 5,
        txDate: "2026-10-21",
        currency: "RON",
        bankName: "UniCredit Bank",
        direction: "debit" as const,
        operationType: "plata",
        amount: 3374.8,
        counterparty: "INTEGRAL SUNNY HOLIDAYS SRL",
        counterpartyCui: null,
        reference: "RONISH16615",
        rawDescription: "Plata Instant INTEGRAL SUNNY HOLIDAYS SRL RONISH16615",
      },
      {
        id: 105,
        statementId: 4,
        txDate: "2026-10-15",
        currency: "RON",
        bankName: "UniCredit Bank",
        direction: "debit" as const,
        operationType: "card",
        amount: 204.52,
        counterparty: "DIGI ROMANIA SA",
        counterpartyCui: null,
        reference: "Card 5586-84XX-XXXX-1396 · Auth 631838",
        rawDescription: "Card 5586-84XX-XXXX-1396 2026.10.14 DIGI ROMANIA SA 204 52 RON CUMPARARE PRIN POS",
      },
      {
        id: 106,
        statementId: 13,
        txDate: "2026-09-23",
        currency: "RON",
        bankName: "UniCredit Bank",
        direction: "debit" as const,
        operationType: "card",
        amount: 99.99,
        counterparty: "FIRME ROMANIA",
        counterpartyCui: null,
        reference: "Card 5586-84XX-XXXX-1396 · Auth 686961",
        rawDescription: "Card FIRME ROMANIA 99 99 RON CUMPARARE PRIN POS",
      },
      {
        id: 107,
        statementId: 6,
        txDate: "2026-10-26",
        currency: "RON",
        bankName: "UniCredit Bank",
        direction: "debit" as const,
        operationType: "plata",
        amount: 500.0,
        counterparty: "Cazmal Eugeniu",
        counterpartyCui: null,
        reference: "Restituire imprumut Cazmal Eugeniu cf contract",
        rawDescription: "Plata Instant Cazmal Eugeniu Restituire imprumut Cazmal Eugeniu cf contract",
      },
    ];

    const invoices = [
      {
        table: "emitted" as const,
        id: 777,
        direction: "out" as const,
        invoiceNumber: "FACT-0013",
        series: "FACT",
        partnerName: "INTERVALLE GROUP SRL",
        partnerCui: "RO25289193",
        issueDate: "2026-10-12",
        total: 1937.44,
        currency: "RON",
        status: "sent",
      },
      {
        table: "emitted" as const,
        id: 775,
        direction: "out" as const,
        invoiceNumber: "FACT-0012",
        series: "FACT",
        partnerName: "DAVIDE CHAPE",
        partnerCui: "BE0785292895",
        issueDate: "2026-10-07",
        total: 540.0,
        currency: "EUR",
        status: "sent",
      },
      // Recurring future invoice of identical amount 540 EUR — must NOT match October's payment!
      {
        table: "emitted" as const,
        id: 792,
        direction: "out" as const,
        invoiceNumber: "FACT-0025",
        series: "FACT",
        partnerName: "DAVIDE CHAPE",
        partnerCui: "BE0785292895",
        issueDate: "2026-12-07",
        total: 540.0,
        currency: "EUR",
        status: "sent",
      },
      {
        table: "emitted" as const,
        id: 772,
        direction: "out" as const,
        invoiceNumber: "FACT-0009",
        series: "FACT",
        partnerName: "WOOD GLASS SRL",
        partnerCui: "RO28396216",
        issueDate: "2026-09-23",
        total: 1911.09,
        currency: "RON",
        status: "paid",
      },
      {
        table: "archive" as const,
        id: 1113,
        direction: "in" as const,
        invoiceNumber: "RONISH16615",
        partnerName: "INTEGRAL SUNNY HOLIDAYS SRL",
        partnerCui: "RO31041450",
        issueDate: "2026-10-08",
        total: 3374.8,
        currency: "RON",
        status: "pending",
      },
      {
        table: "archive" as const,
        id: 739,
        direction: "in" as const,
        invoiceNumber: "FDB26 67187718",
        partnerName: "Digi Romania S.A.",
        partnerCui: "RO5888716",
        issueDate: "2026-09-07",
        total: 204.52,
        currency: "RON",
        status: "pending",
      },
      // Unrelated supplier with identical amount 99.99 RON — must NOT match "FIRME ROMANIA"!
      {
        table: "archive" as const,
        id: 955,
        direction: "in" as const,
        invoiceNumber: "API0080",
        partnerName: "OANCEA MIHAI-GABRIEL INTREPRINDERE INDIVIDUALA",
        partnerCui: "30430778",
        issueDate: "2026-09-22",
        total: 99.99,
        currency: "RON",
        status: "pending",
      },
    ];

    const matches = matchBankTransactionsToInvoices(transactions, invoices);
    expect(matches).toHaveLength(5);

    const byInv = new Map(matches.map((m) => [`${m.invoiceTable}:${m.invoiceId}`, m]));
    expect(byInv.get("emitted:777")?.transactionId).toBe(101);
    expect(byInv.get("emitted:775")?.transactionId).toBe(102);
    expect(byInv.get("emitted:772")?.transactionId).toBe(103);
    expect(byInv.get("archive:1113")?.transactionId).toBe(104);
    expect(byInv.get("archive:739")?.transactionId).toBe(105);

    expect(byInv.has("emitted:792")).toBe(false);
    expect(byInv.has("archive:955")).toBe(false);

    // Dismissed (manually unchecked) invoice must be skipped
    const withDismissed = matchBankTransactionsToInvoices(
      transactions,
      invoices,
      new Set(["emitted:777"])
    );
    expect(
      withDismissed.some((m) => m.invoiceTable === "emitted" && m.invoiceId === 777)
    ).toBe(false);
  });

  it("auto-detects online card / prepaid SPV XMLs (CNAIR Rovinieta WEB, PaymentMeansCode 48/10) and matches single-brand Card POS bank rows", async () => {
    const { isPrepaidOrCardPaidReceivedXml, doesPartnerNameMatch } = await import(
      "./bankInvoiceReconciliation"
    );

    // CNAIR Rovinieta WEB (CC-WM*, TOLLRO-ROV-WEB) -> online card prepaid
    expect(
      isPrepaidOrCardPaidReceivedXml({
        invoiceNumber: "CC-WM2600801116",
        supplierCui: "RO16054368",
        issueDate: "2026-10-28",
        dueDate: "2026-10-28",
        rawXml:
          "<Invoice><cbc:ID>CC-WM2600801116</cbc:ID><cbc:Note>Rovinieta conform anexa WEB</cbc:Note><cac:InvoiceLine><cac:Item><cac:SellersItemIdentification><cbc:ID>TOLLRO-ROV-WEB</cbc:ID></cac:SellersItemIdentification></cac:Item></cac:InvoiceLine></Invoice>",
      })
    ).toBe(true);

    // Standard B2B credit invoice (PaymentMeansCode 42, due in 24 days) -> NOT prepaid
    expect(
      isPrepaidOrCardPaidReceivedXml({
        invoiceNumber: "FDB26 88228065",
        supplierCui: "RO5888716",
        issueDate: "2026-12-07",
        dueDate: "2026-12-31",
        rawXml:
          "<Invoice><cbc:ID>FDB26 88228065</cbc:ID><cac:PaymentMeans><cbc:PaymentMeansCode>42</cbc:PaymentMeansCode></cac:PaymentMeans><cbc:Note>24 zile</cbc:Note></Invoice>",
      })
    ).toBe(false);

    // Card PaymentMeansCode 48 -> prepaid
    expect(
      isPrepaidOrCardPaidReceivedXml({
        invoiceNumber: "POS-991",
        supplierCui: "RO11201891",
        issueDate: "2026-12-09",
        dueDate: "2026-12-09",
        rawXml:
          "<Invoice><cbc:ID>POS-991</cbc:ID><cac:PaymentMeans><cbc:PaymentMeansCode>48</cbc:PaymentMeansCode></cac:PaymentMeans></Invoice>",
      })
    ).toBe(true);

    // Single-brand Card POS description matching (e.g. "Card POS" + "WWW.AMAZON.* CUMPARARE PRIN POS" -> "Amazon EU S.à r.l.")
    expect(
      doesPartnerNameMatch(
        "Card POS",
        "CONT RO04BACX0000001999343002 — +CMS CLT-3585691600 Card 5412-19XX-XXXX-1920 2026.11.17 WWW.AMAZON.* GE02H6595 CUMPARARE PRIN POS",
        "Amazon EU S.à r.l."
      )
    ).toBe(true);
  });
});

describe("Enable Banking PSD2 Open Banking Service", () => {
  it("generates RFC-5280 valid self-signed X.509 RSA-2048 certificate and verifies RS256 JWT", async () => {
    const crypto = await import("crypto");
    const { jwtVerify, decodeProtectedHeader } = await import("jose");
    const {
      generateEnableBankingKeyAndCert,
      createEnableBankingJwt,
      createOpenBankingOAuthState,
      verifyOpenBankingOAuthState,
      mapEnableBankingTransactions,
    } = await import("./openBankingService");
    const { matchBankTransactionsToInvoices } = await import(
      "./bankInvoiceReconciliation"
    );

    // 1. Certificate generation & self-signature cryptographic verification
    const { privateKeyPem, publicCertPem, fingerprintSha256 } =
      generateEnableBankingKeyAndCert("UniCredit PSD2 Test");
    expect(publicCertPem).toContain("-----BEGIN CERTIFICATE-----");
    expect(privateKeyPem).toContain("-----BEGIN PRIVATE KEY-----");
    expect(fingerprintSha256.length).toBeGreaterThan(30);

    const x509 = new crypto.X509Certificate(publicCertPem);
    expect(x509.verify(x509.publicKey)).toBe(true);
    expect(x509.subject).toContain("CN=UniCredit PSD2 Test");

    // 2. Enable Banking RS256 JWT header & claim verification against public certificate
    const appId = "11111111-2222-3333-4444-555555555555";
    const jwt = await createEnableBankingJwt({
      applicationId: appId,
      privateKeyPem,
    });
    const protectedHeader = decodeProtectedHeader(jwt);
    expect(protectedHeader.alg).toBe("RS256");
    expect(protectedHeader.typ).toBe("JWT");
    expect(protectedHeader.kid).toBe(appId);

    const verified = await jwtVerify(jwt, x509.publicKey, {
      issuer: "enablebanking.com",
      audience: "api.enablebanking.com",
    });
    expect(verified.payload.iss).toBe("enablebanking.com");

    // 3. HMAC OAuth state verification & tamper rejection
    const state = createOpenBankingOAuthState(1);
    const parsedState = verifyOpenBankingOAuthState(state);
    expect(parsedState?.tenantId).toBe(1);
    expect(verifyOpenBankingOAuthState(`${state}tamper`)).toBeNull();
    expect(verifyOpenBankingOAuthState(`2:${state.slice(2)}`)).toBeNull();

    // 4. Enable Banking AIS transaction mapping -> automatic invoice reconciliation
    const mapped = mapEnableBankingTransactions(
      [
        {
          entry_reference: "UC-2026-0001",
          status: "BOOK",
          booking_date: "2026-12-08",
          credit_debit_indicator: "CRDT",
          transaction_amount: { amount: "1941.40", currency: "RON" },
          debtor: { name: "GURMAND PLAMADEALA SRL", identification: "RO36803566" },
          debtor_account: { iban: "RO40RZBR0000060023604914" },
          remittance_information: ["Plata factura FACT-0026"],
          balance_after_transaction: { balance_amount: { amount: "12540.80" } },
        },
        {
          entry_reference: "UC-2026-PENDING",
          status: "PDNG",
          booking_date: "2026-12-08",
          credit_debit_indicator: "DBIT",
          transaction_amount: { amount: "50.00", currency: "RON" },
          creditor: { name: "TEST PENDING HOLD" },
        },
      ],
      { accountUid: "uid-unicredit-ron", currency: "RON" }
    );

    expect(mapped).toHaveLength(1);
    expect(mapped[0].direction).toBe("credit");
    expect(mapped[0].operationType).toBe("incasare");
    expect(mapped[0].amount).toBe(1941.4);
    expect(mapped[0].counterpartyCui).toBe("RO36803566");
    expect(mapped[0].counterpartyBank).toBe("Raiffeisen Bank");
    expect(mapped[0].runningBalance).toBe(12540.8);

    const recMatches = matchBankTransactionsToInvoices(
      [
        {
          id: 901,
          statementId: 50,
          txDate: mapped[0].txDate,
          currency: mapped[0].currency,
          bankName: "UniCredit Bank",
          direction: mapped[0].direction,
          operationType: mapped[0].operationType,
          amount: mapped[0].amount,
          counterparty: mapped[0].counterparty,
          counterpartyCui: mapped[0].counterpartyCui,
          counterpartyIban: mapped[0].counterpartyIban,
          reference: mapped[0].reference,
          rawDescription: mapped[0].rawDescription,
        },
      ],
      [
        {
          table: "emitted",
          id: 793,
          direction: "out",
          invoiceNumber: "FACT-0026",
          series: "FACT",
          partnerName: "GURMAND PLĂMĂDEALĂ SRL",
          partnerCui: "RO36803566",
          issueDate: "2026-12-08",
          total: 1941.4,
          currency: "RON",
          status: "sent",
        },
      ]
    );
    expect(recMatches).toHaveLength(1);
    expect(recMatches[0].invoiceId).toBe(793);
  });

  it("computes continuous daily openingBalance, closingBalance, and runningBalance across daily PSD2 statements", async () => {
    const { mapEnableBankingTransactions, computeDailyPsd2Balances } =
      await import("./openBankingService");

    const mapped = mapEnableBankingTransactions(
      [
        {
          entry_reference: "EUR-1",
          status: "BOOK",
          booking_date: "2026-11-17",
          credit_debit_indicator: "DBIT",
          transaction_amount: { amount: "82.61", currency: "EUR" },
          creditor: { name: "Amazon.de" },
        },
        {
          entry_reference: "EUR-2",
          status: "BOOK",
          booking_date: "2026-11-18",
          credit_debit_indicator: "DBIT",
          transaction_amount: { amount: "391.71", currency: "EUR" },
          creditor: { name: "WWW.AMAZON.*" },
        },
        {
          entry_reference: "EUR-3",
          status: "BOOK",
          booking_date: "2026-11-26",
          credit_debit_indicator: "CRDT",
          transaction_amount: { amount: "540.00", currency: "EUR" },
          debtor: { name: "DAVIDE CHAPE SRL" },
          remittance_information: ["Factura FACT-0018"],
        },
        {
          entry_reference: "EUR-4",
          status: "BOOK",
          booking_date: "2026-12-03",
          credit_debit_indicator: "DBIT",
          transaction_amount: { amount: "979.20", currency: "EUR" },
          creditor: { name: "Furnizor Extern" },
        },
      ],
      { accountUid: "uid-unicredit-eur", currency: "EUR" }
    );

    const summaries = computeDailyPsd2Balances(mapped, 306.41);

    expect(summaries.get("2026-11-17")).toEqual({
      openingBalance: 1219.93,
      closingBalance: 1137.32,
      totalDebit: 82.61,
      totalCredit: 0,
    });
    expect(summaries.get("2026-11-18")).toEqual({
      openingBalance: 1137.32,
      closingBalance: 745.61,
      totalDebit: 391.71,
      totalCredit: 0,
    });
    expect(summaries.get("2026-11-26")).toEqual({
      openingBalance: 745.61,
      closingBalance: 1285.61,
      totalDebit: 0,
      totalCredit: 540,
    });
    expect(summaries.get("2026-12-03")).toEqual({
      openingBalance: 1285.61,
      closingBalance: 306.41,
      totalDebit: 979.2,
      totalCredit: 0,
    });

    expect(mapped.map((t) => t.runningBalance)).toEqual([
      1137.32,
      745.61,
      1285.61,
      306.41,
    ]);
  });

  it("builds balance change notifications only when post-onboarding balance or transactions actually change", async () => {
    const { buildBalanceChangeNotificationPayload } = await import("./openBankingService");

    // 1. Initial onboarding baseline -> no notification spam
    expect(
      buildBalanceChangeNotificationPayload({
        previousBalance: null,
        newBalance: 1580.11,
        hadPreviousSync: false,
        currency: "RON",
        newlyAddedTxs: [],
      })
    ).toBeNull();

    // 2. Hourly check or historical backfill where previous balance did NOT change -> null
    expect(
      buildBalanceChangeNotificationPayload({
        previousBalance: 1580.11,
        newBalance: 1580.11,
        hadPreviousSync: true,
        currency: "RON",
        newlyAddedTxs: [
          {
            direction: "debit",
            amount: 49.0,
            counterparty: "Comision istoric",
            operationType: "comision",
          },
        ],
      })
    ).toBeNull();

    // 3. New collection increased balance
    const inc = buildBalanceChangeNotificationPayload({
      previousBalance: 1580.11,
      newBalance: 3519.67,
      hadPreviousSync: true,
      currency: "RON",
      newlyAddedTxs: [
        {
          direction: "credit",
          amount: 1939.56,
          counterparty: "INTERVALLE GROUP SRL",
          operationType: "incasare",
        },
      ],
    });
    expect(inc).not.toBeNull();
    expect(inc?.deltaAmount).toBe(1939.56);
    expect(inc?.previousBalance).toBe(1580.11);
    expect(inc?.newBalance).toBe(3519.67);
    expect(inc?.newTxCount).toBe(1);
    expect(inc?.summary).toContain("INTERVALLE GROUP SRL");

    // 4. Intraday card hold changed balance before booked tx settled
    const hold = buildBalanceChangeNotificationPayload({
      previousBalance: 1580.11,
      newBalance: 1380.14,
      hadPreviousSync: true,
      currency: "RON",
      newlyAddedTxs: [],
    });
    expect(hold).toEqual({
      previousBalance: 1580.11,
      newBalance: 1380.14,
      deltaAmount: -199.97,
      newTxCount: 0,
      summary: null,
    });
  });

  it("performs smart deep search inside bank statements (commissions, POS cards, S R L spacing, Romanian amounts & cross-level month queries)", async () => {
    const { evaluateSmartStatementSearch, matchSmartLedgerTransaction } =
      await import("../shared/bankSmartSearch");

    const feeStmt = {
      bankName: "UniCredit Bank",
      iban: "RO31BACX0000001999343001",
      currency: "RON",
      statementMonth: "2026-12",
      periodStart: "2026-12-09",
      periodEnd: "2026-12-09",
      openingBalance: 1580.11,
      closingBalance: 1531.11,
      totalDebit: 49,
      totalCredit: 0,
      fileName: "PSD2_UniCredit_Bank_RON_2026-12-09.json",
      fileType: "psd2",
      transactions: [
        {
          id: 326,
          txDate: "2026-12-09",
          direction: "debit" as const,
          operationType: "comision",
          amount: 49,
          debit: 49,
          credit: null,
          counterparty: null,
          counterpartyIban: "RO31BACX0000001999343001",
          reference: "MicroStar/GeniusIMM Package Fee",
          rawDescription:
            "CONT RO31BACX0000001999343001 — MicroStar/GeniusIMM Package Fee",
        },
      ],
    };

    const posAndClientStmt = {
      bankName: "UniCredit Bank",
      iban: "RO31BACX0000001999343001",
      currency: "RON",
      statementMonth: "2026-11",
      periodStart: "2026-11-10",
      periodEnd: "2026-11-10",
      openingBalance: 3000,
      closingBalance: 4092.26,
      totalDebit: 199.97,
      totalCredit: 1292.23,
      fileName: "PSD2_UniCredit_Bank_RON_2026-11-10.json",
      fileType: "psd2",
      transactions: [
        {
          id: 106,
          txDate: "2026-11-10",
          direction: "debit" as const,
          operationType: "card",
          amount: 199.97,
          debit: 199.97,
          credit: null,
          reference:
            "Card:5586-84XX-XXXX-1396 2026.11.10 ULTRAMSG.COM CUMPARARE PRIN POS Auth code 683294 39,00 USD",
          rawDescription:
            "CONT RO31BACX0000001999343001 — ULTRAMSG.COM CUMPARARE PRIN POS 39,00 USD",
        },
        {
          id: 91,
          txDate: "2026-11-10",
          direction: "credit" as const,
          operationType: "incasare",
          amount: 1292.23,
          debit: null,
          credit: 1292.23,
          counterparty: "CIS REAL EVOLUTION S R L",
          counterpartyIban: "RO58BTRLRONCRT0504796701",
          reference: "CV FF NR. 0015/05.11.2026",
          rawDescription: "CIS REAL EVOLUTION S R L — CV FF NR. 0015/05.11.2026",
          matchedInvoiceNumber: "FACT-0015",
          matchedPartnerName: "CIS REAL EVOLUTION S.R.L.",
        },
      ],
    };

    // 1. "com", "comi", "comision", "speze", "comi dec", "-49,00" must all match the English "Package Fee" commission statement
    for (const q of ["com", "comi", "comision", "speze", "comi dec", "-49,00", "1.531,11"]) {
      const r = evaluateSmartStatementSearch(feeStmt, q);
      expect(r.matches, `query "${q}" should match feeStmt`).toBe(true);
    }
    const comiFee = evaluateSmartStatementSearch(feeStmt, "comi");
    expect(comiFee.headerMatchesAllTokens).toBe(false);
    expect(comiFee.matchedTransactions.map((t) => t.id)).toEqual([326]);

    // 2. "com" and "comi" must NOT false-match "ULTRAMSG.COM" TLD or POS card tags!
    expect(evaluateSmartStatementSearch(posAndClientStmt, "com").matches).toBe(false);
    expect(evaluateSmartStatementSearch(posAndClientStmt, "comi").matches).toBe(false);
    expect(evaluateSmartStatementSearch(posAndClientStmt, "ultramsg.com").matches).toBe(true);

    // 3. "cis srl" and "cis s.r.l." must match "CIS REAL EVOLUTION S R L", returning ONLY tx 91 in matchedTransactions
    const cisMatch = evaluateSmartStatementSearch(posAndClientStmt, "cis s.r.l.");
    expect(cisMatch.matches).toBe(true);
    expect(cisMatch.matchedTransactions.map((t) => t.id)).toEqual([91]);

    // 4. "ultramsg 39,00" and "FACT0015" match inside transactions
    expect(
      evaluateSmartStatementSearch(posAndClientStmt, "ultramsg 39,00").matchedTransactions.map(
        (t) => t.id
      )
    ).toEqual([106]);
    expect(
      evaluateSmartStatementSearch(posAndClientStmt, "FACT0015").matchedTransactions.map(
        (t) => t.id
      )
    ).toEqual([91]);

    // 5. Ledger smart search works consistently
    expect(
      matchSmartLedgerTransaction(
        {
          ...feeStmt.transactions[0],
          bankName: "UniCredit Bank",
          currency: "RON",
          statementMonth: "2026-12",
        },
        "comi dec"
      )
    ).toBe(true);
  });

  it("maps PDNG pending transactions when includePending=true and matches Bell notifications to exact single/multi-POS statement transactions", async () => {
    const {
      extractCardMerchantFromRawDescription,
      mapEnableBankingTransactions,
      matchNotificationsToStatementTransactions,
    } = await import("./openBankingService");

    expect(
      extractCardMerchantFromRawDescription(
        "CONT RO31BACX0000001999343001 — +CMS CLT-3598313356 Card 5586-84XX-XXXX-1396 2026.12.10 WWW.ORANGE.RO CONTUL-M CUMPARARE PRIN POS"
      )
    ).toBe("WWW.ORANGE.RO CONTUL-M");

    const mappedWithPending = mapEnableBankingTransactions(
      [
        {
          entry_reference: "PDNG-448",
          status: "PDNG",
          credit_debit_indicator: "DBIT",
          transaction_amount: { amount: "448.96", currency: "RON" },
          remittance_information: [
            "Card 5586-84XX-XXXX-1396 2026.12.11 COMERCIANT POS CUMPARARE PRIN POS",
          ],
        },
      ],
      {
        accountUid: "uid-uc-ron",
        currency: "RON",
        includePending: true,
        todayIso: "2026-12-11",
      }
    );
    expect(mappedWithPending).toHaveLength(1);
    expect(mappedWithPending[0].isPending).toBe(true);
    expect(mappedWithPending[0].txDate).toBe("2026-12-11");
    expect(mappedWithPending[0].operationRef).toBe("psd2-pdng:PDNG-448");
    expect(mappedWithPending[0].amount).toBe(448.96);

    const latestStmtMap = new Map<string, number>([
      ["RO31BACX0000001999343001|RON", 57],
      ["|RON", 57],
    ]);

    const txs = [
      {
        id: 612,
        statementId: 57,
        txDate: "2026-12-11",
        currency: "RON",
        accountIban: "RO31BACX0000001999343001",
        direction: "debit" as const,
        operationType: "card",
        amount: 159.46,
        counterparty: null,
        rawDescription:
          "CONT RO31BACX0000001999343001 — Card 5586-84XX-XXXX-1396 2026.12.10 WWW.ORANGE.RO CONTUL-M CUMPARARE PRIN POS",
      },
      {
        id: 611,
        statementId: 57,
        txDate: "2026-12-11",
        currency: "RON",
        accountIban: "RO31BACX0000001999343001",
        direction: "debit" as const,
        operationType: "card",
        amount: 84.97,
        counterparty: null,
        rawDescription:
          "CONT RO31BACX0000001999343001 — Card 5586-84XX-XXXX-1396 2026.12.10 WWW.EMAG.RO CUMPARARE PRIN POS",
      },
      {
        id: 326,
        statementId: 56,
        txDate: "2026-12-09",
        currency: "RON",
        accountIban: "RO31BACX0000001999343001",
        direction: "debit" as const,
        operationType: "comision",
        amount: 49.0,
        counterparty: null,
        rawDescription: "MicroStar/GeniusIMM Package Fee",
      },
    ];

    const notifs = [
      {
        id: 3,
        statementId: null,
        transactionId: null,
        transactionIds: [],
        iban: "RO31BACX0000001999343001",
        currency: "RON",
        deltaAmount: -448.96,
        summary: null,
        createdAt: "2026-12-11T15:15:14.000Z",
      },
      {
        id: 2,
        statementId: null,
        transactionId: null,
        transactionIds: [],
        iban: "RO31BACX0000001999343001",
        currency: "RON",
        deltaAmount: -244.43,
        summary: null,
        createdAt: "2026-12-10T14:43:31.000Z",
      },
      {
        id: 1,
        statementId: 56,
        transactionId: null,
        transactionIds: [],
        iban: "RO31BACX0000001999343001",
        currency: "RON",
        deltaAmount: -49.0,
        summary: "Comision bancar (-49,00 RON)",
        createdAt: "2026-12-09T18:29:19.000Z",
      },
    ];

    // Before 448.96 line arrives from bank: #1 -> tx [326], #2 -> stmt 57 txs [612, 611], #3 -> pending on fallback stmt 57
    const resBefore = matchNotificationsToStatementTransactions(
      notifs,
      txs,
      latestStmtMap
    );
    expect(resBefore.get(1)?.statementId).toBe(56);
    expect(resBefore.get(1)?.transactionIds).toEqual([326]);
    expect(resBefore.get(2)?.statementId).toBe(57);
    expect(resBefore.get(2)?.transactionIds).toEqual([612, 611]);
    expect(resBefore.get(2)?.summary).toContain("WWW.ORANGE.RO CONTUL-M");
    expect(resBefore.get(2)?.summary).toContain("WWW.EMAG.RO");
    expect(resBefore.get(3)?.isPendingSettlement).toBe(true);
    expect(resBefore.get(3)?.fallbackStatementId).toBe(57);

    // Once 448.96 arrives (as PDNG or BOOK), #3 immediately resolves to that exact transaction
    const resAfter = matchNotificationsToStatementTransactions(
      notifs,
      [
        {
          id: 700,
          statementId: 58,
          txDate: "2026-12-11",
          currency: "RON",
          accountIban: "RO31BACX0000001999343001",
          direction: "debit" as const,
          operationType: "card",
          amount: 448.96,
          counterparty: null,
          rawDescription:
            "Card 5586-84XX-XXXX-1396 2026.12.11 COMERCIANT POS CUMPARARE PRIN POS",
        },
        ...txs,
      ],
      latestStmtMap
    );
    expect(resAfter.get(3)?.isPendingSettlement).toBe(false);
    expect(resAfter.get(3)?.statementId).toBe(58);
    expect(resAfter.get(3)?.transactionIds).toEqual([700]);
  });
});
