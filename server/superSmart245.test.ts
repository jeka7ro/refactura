import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  extractDocumentDeterministicFallback,
  scoreScannedDocAgainstBankTransactions,
} from "./receiptAiOcrService";
import {
  classifyRomanianFxDifference,
  findBnrFxDifferenceMatches,
  findMultiInvoiceGroupedMatches,
} from "./smartMultiInvoiceAndFxReconciliationService";
import {
  assertBankingAndPnlAccess,
  computePermissionsForTeamRole,
  consumeWebAuthnChallenge,
  getAccountBiometricLockState,
  normalizeBiometricAppLockScope,
  normalizeBiometricReLockSeconds,
  normalizeEffectiveTeamRole,
  toBase64Url,
  upsertAccountBiometricLockPrefs,
  verifyPasskeyAuthenticationResponse,
  verifyPasskeyRegistrationResponse,
} from "./webauthnPasskeysAndTeamService";
import type {
  ReconcilableBankTx,
  ReconcilableInvoice,
} from "./bankInvoiceReconciliation";

/**
 * Minimal deterministic RFC 8949 CBOR encoder used strictly in tests to build
 * genuine WebAuthn COSE EC2 (P-256) public keys and attestationObject payloads.
 */
function cborEncodeUint(major: number, n: number): Buffer {
  const prefix = major << 5;
  if (n < 24) return Buffer.from([prefix | n]);
  if (n < 256) return Buffer.from([prefix | 24, n]);
  if (n < 65536) {
    const b = Buffer.alloc(3);
    b[0] = prefix | 25;
    b.writeUInt16BE(n, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = prefix | 26;
  b.writeUInt32BE(n, 1);
  return b;
}

function cborEncodeInt(n: number): Buffer {
  if (n >= 0) return cborEncodeUint(0, n);
  return cborEncodeUint(1, -1 - n);
}

function cborEncodeBytes(buf: Buffer): Buffer {
  return Buffer.concat([cborEncodeUint(2, buf.length), buf]);
}

function cborEncodeText(str: string): Buffer {
  const utf8 = Buffer.from(str, "utf8");
  return Buffer.concat([cborEncodeUint(3, utf8.length), utf8]);
}

function cborEncodeMap(entries: Array<[Buffer, Buffer]>): Buffer {
  return Buffer.concat([
    cborEncodeUint(5, entries.length),
    ...entries.flatMap(([k, v]) => [k, v]),
  ]);
}

describe("Super Smart Modules #2, #4, #5", () => {
  describe("Feature #2 — Camera AI OCR Fallback & POS Card Auto-Matcher", () => {
    it("separates seller CUI from buyer tenant CUI on Romanian fuel receipts and sets hasBuyerCui=true", async () => {
      const receiptText = [
        "MOL ROMANIA PETROLEUM PRODUCTS SRL",
        "CIF: RO7745470",
        "BON FISCAL NR. 0042",
        "DATA: 01.12.2026",
        "EVO DIESEL PLUS 26.50 L   200,30 RON",
        "TVA 21%: 34,76 RON",
        "TOTAL: 200,30 LEI",
        "CUI CUMPARATOR: RO42322117",
        "PLATA CARD MASTERCARD CONTACTLESS",
      ].join("\n");

      const extracted = await extractDocumentDeterministicFallback({
        hintText: receiptText,
        buyerTenantCui: "RO42322117",
      });

      expect(extracted.docKind).toBe("fiscal_receipt");
      expect(extracted.category).toBe("combustibil");
      expect(extracted.hasBuyerCui).toBe(true);
      expect(extracted.supplierCui?.replace(/^RO/i, "")).toBe("7745470");
      expect(extracted.total).toBeCloseTo(200.3, 2);
      expect(extracted.currency).toBe("RON");
      expect(extracted.paymentMethod).toBe("card");
    });

    it("detects foreign USD SaaS invoices as external_invoice", async () => {
      const saasText = [
        "OpenAI Ireland Ltd",
        "VAT ID: IE3668997OH",
        "Invoice number 4B82C1-0012",
        "Date paid: 2026-12-03",
        "ChatGPT Plus Subscription",
        "Amount paid $20.00 USD",
      ].join("\n");

      const extracted = await extractDocumentDeterministicFallback({
        hintText: saasText,
        buyerTenantCui: "RO42322117",
      });

      expect(extracted.docKind).toBe("external_invoice");
      expect(extracted.currency).toBe("USD");
      expect(extracted.total).toBeCloseTo(20, 2);
    });

    it("matches POS card bank debits across 1-4 day POS settlement lag and foreign USD POS hints", () => {
      const candidateTxs = [
        {
          id: 101,
          statementId: 10,
          txDate: "2026-12-02",
          amount: 200.3,
          currency: "RON",
          bankName: "UniCredit Bank",
          iban: "RO31BACX0000001999343001",
          counterparty: "Comerciant POS",
          counterpartyCui: null,
          rawDescription: "CUMPARARE PRIN POS 01.12.2026 MOL 91410 BUCURESTI Card 5311****9912",
          operationType: "card",
        },
        {
          id: 102,
          statementId: 11,
          txDate: "2026-12-05",
          amount: 194.2,
          currency: "RON",
          bankName: "UniCredit Bank",
          iban: "RO31BACX0000001999343001",
          counterparty: "Comerciant POS",
          counterpartyCui: null,
          rawDescription: "CUMPARARE PRIN POS ULTRAMSG.COM 39,00 USD CURS 4.9795",
          operationType: "card",
        },
      ];

      const molMatch = scoreScannedDocAgainstBankTransactions(
        {
          supplierName: "MOL România",
          supplierCui: "RO7745470",
          receiptDate: "2026-12-01",
          total: 200.3,
          currency: "RON",
          paymentMethod: "card",
        },
        candidateTxs
      );

      expect(molMatch.bestMatch).not.toBeNull();
      expect(molMatch.bestMatch?.id).toBe(101);
      expect(molMatch.bestMatch?.matchScore).toBeGreaterThanOrEqual(80);

      const ultraMsgMatch = scoreScannedDocAgainstBankTransactions(
        {
          supplierName: "UltraMsg",
          supplierCui: null,
          receiptDate: "2026-12-04",
          total: 39.0,
          currency: "USD",
          paymentMethod: "card",
        },
        candidateTxs,
        { RON: 1, USD: 4.92, EUR: 4.97 }
      );

      expect(ultraMsgMatch.bestMatch).not.toBeNull();
      expect(ultraMsgMatch.bestMatch?.id).toBe(102);
      expect(ultraMsgMatch.bestMatch?.matchScore).toBeGreaterThanOrEqual(80);
    });
  });

  describe("Feature #4 — Multi-Invoice Grouped OP & BNR FX (Cont SAGA 665 / 765)", () => {
    it("classifies all 4 Romanian OMFP 1802 / SAGA 665 & 765 exchange-rate difference quadrants accurately", () => {
      // 1. Outgoing client invoice: collected MORE RON than book value -> 765 favorable gain
      const outGain = classifyRomanianFxDifference({
        direction: "out",
        invoiceBookRon: 4975.0,
        settledRon: 4988.5,
      });
      expect(outGain.fxSagaAccount).toBe("765");
      expect(outGain.fxDiffRon).toBeCloseTo(13.5, 2);
      expect(outGain.isFavorable).toBe(true);

      // 2. Outgoing client invoice: collected LESS RON than book value -> 665 unfavorable loss
      const outLoss = classifyRomanianFxDifference({
        direction: "out",
        invoiceBookRon: 4975.0,
        settledRon: 4966.8,
      });
      expect(outLoss.fxSagaAccount).toBe("665");
      expect(outLoss.fxDiffRon).toBeCloseTo(-8.2, 2);
      expect(outLoss.isFavorable).toBe(false);

      // 3. Incoming supplier invoice: paid MORE RON than book value -> 665 unfavorable loss
      const inLoss = classifyRomanianFxDifference({
        direction: "in",
        invoiceBookRon: 2500.0,
        settledRon: 2515.0,
      });
      expect(inLoss.fxSagaAccount).toBe("665");
      expect(inLoss.fxDiffRon).toBeCloseTo(-15.0, 2);
      expect(inLoss.isFavorable).toBe(false);

      // 4. Incoming supplier invoice: paid LESS RON than book value -> 765 favorable gain
      const inGain = classifyRomanianFxDifference({
        direction: "in",
        invoiceBookRon: 2500.0,
        settledRon: 2490.6,
      });
      expect(inGain.fxSagaAccount).toBe("765");
      expect(inGain.fxDiffRon).toBeCloseTo(9.4, 2);
      expect(inGain.isFavorable).toBe(true);
    });

    it("solves 1:N grouped OP payments via both explicit multi-invoice references and bounded subset-sum", () => {
      const openInvoices: ReconcilableInvoice[] = [
        {
          table: "emitted",
          id: 1,
          direction: "out",
          invoiceNumber: "FACT-0015",
          series: "FACT",
          partnerName: "ENTERTAINMENT SOLUTIONS SRL",
          partnerCui: "RO25059607",
          issueDate: "2026-11-10",
          dueDate: "2026-11-25",
          total: 1200,
          currency: "RON",
          status: "sent",
        },
        {
          table: "emitted",
          id: 2,
          direction: "out",
          invoiceNumber: "FACT-0016",
          series: "FACT",
          partnerName: "ENTERTAINMENT SOLUTIONS SRL",
          partnerCui: "RO25059607",
          issueDate: "2026-11-20",
          dueDate: "2026-12-05",
          total: 800,
          currency: "RON",
          status: "sent",
        },
        // Partner 2 with 4 open invoices where 3 of them (1000 + 1100 + 1400 = 3500) match 1 grouped OP
        {
          table: "emitted",
          id: 11,
          direction: "out",
          invoiceNumber: "TIN-0101",
          series: "TIN",
          partnerName: "ALBUMO DECOR S.R.L.",
          partnerCui: "RO39485831",
          issueDate: "2026-11-01",
          total: 1000,
          currency: "RON",
          status: "sent",
        },
        {
          table: "emitted",
          id: 12,
          direction: "out",
          invoiceNumber: "TIN-0102",
          series: "TIN",
          partnerName: "ALBUMO DECOR S.R.L.",
          partnerCui: "RO39485831",
          issueDate: "2026-11-10",
          total: 950,
          currency: "RON",
          status: "sent",
        },
        {
          table: "emitted",
          id: 13,
          direction: "out",
          invoiceNumber: "TIN-0103",
          series: "TIN",
          partnerName: "ALBUMO DECOR S.R.L.",
          partnerCui: "RO39485831",
          issueDate: "2026-11-18",
          total: 1100,
          currency: "RON",
          status: "sent",
        },
        {
          table: "emitted",
          id: 14,
          direction: "out",
          invoiceNumber: "TIN-0104",
          series: "TIN",
          partnerName: "ALBUMO DECOR S.R.L.",
          partnerCui: "RO39485831",
          issueDate: "2026-11-28",
          total: 1400,
          currency: "RON",
          status: "sent",
        },
      ];

      const txs: ReconcilableBankTx[] = [
        {
          id: 501,
          statementId: 50,
          txDate: "2026-12-04",
          currency: "RON",
          bankName: "UniCredit Bank",
          direction: "credit",
          operationType: "incasare",
          amount: 2000,
          counterparty: "ENTERTAINMENT SOLUTIONS SRL",
          counterpartyCui: "25059607",
          reference: "Plata fact FACT-0015, FACT-0016",
          rawDescription: "INCASARE OP Plata fact FACT-0015, FACT-0016",
        },
        {
          id: 502,
          statementId: 50,
          txDate: "2026-12-06",
          currency: "RON",
          bankName: "UniCredit Bank",
          direction: "credit",
          operationType: "incasare",
          amount: 3500,
          counterparty: "ALBUMO DECOR SRL",
          counterpartyCui: "RO39485831",
          reference: "Contravaloare servicii conform contract",
          rawDescription: "INCASARE OP ALBUMO DECOR SRL CUI RO39485831",
        },
      ];

      const proposals = findMultiInvoiceGroupedMatches(txs, openInvoices);
      expect(proposals.length).toBe(2);

      const pExplicit = proposals.find((p) => p.transaction.id === 501)!;
      expect(pExplicit).toBeDefined();
      expect(pExplicit.invoices.map((i) => i.invoiceId).sort((a, b) => a - b)).toEqual([1, 2]);
      expect(pExplicit.autoApplicable).toBe(true);

      const pSubset = proposals.find((p) => p.transaction.id === 502)!;
      expect(pSubset).toBeDefined();
      expect(pSubset.invoices.map((i) => i.invoiceId).sort((a, b) => a - b)).toEqual([11, 13, 14]);
      expect(pSubset.autoApplicable).toBe(true);
    });

    it("detects EUR invoice settled in RON bank account with BNR FX difference on Cont 765", () => {
      const eurInvoice: ReconcilableInvoice[] = [
        {
          table: "emitted",
          id: 77,
          direction: "out",
          invoiceNumber: "FACT-0099",
          series: "FACT",
          partnerName: "GURMAND PLĂMADEALĂ SRL",
          partnerCui: "RO36803566",
          issueDate: "2026-11-15",
          total: 1000,
          currency: "EUR",
          status: "sent",
        },
      ];

      const ronTx: ReconcilableBankTx[] = [
        {
          id: 801,
          statementId: 80,
          txDate: "2026-12-05",
          currency: "RON",
          bankName: "UniCredit Bank",
          direction: "credit",
          operationType: "incasare",
          amount: 4988.5,
          counterparty: "GURMAND PLAMADEALA SRL",
          counterpartyCui: "RO36803566",
          reference: "Plata FACT-0099 curs BNR",
          rawDescription: "INCASARE FACT-0099",
        },
      ];

      const fxProposals = findBnrFxDifferenceMatches(ronTx, eurInvoice, {
        byDate: {
          "2026-11-15": { EUR: 4.975 },
          "2026-12-05": { EUR: 4.9885 },
        },
      });

      expect(fxProposals.length).toBe(1);
      expect(fxProposals[0].fxSagaAccount).toBe("765");
      expect(fxProposals[0].fxDiffRon).toBeCloseTo(13.5, 2);
    });
  });

  describe("Feature #5 — Apple Passkeys WebAuthn (node:crypto ES256) & Granular Team RBAC", () => {
    it("verifies real ECDSA P-256 WebAuthn registration + login assertion and blocks tampered challenges/origins/clones", () => {
      const rpId = "facturaspv.ro";
      const origin = "https://facturaspv.ro";
      const regChallenge = toBase64Url(crypto.randomBytes(32));

      // Generate real ECDSA P-256 keypair simulating Apple Secure Enclave (Face ID / Touch ID)
      const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", {
        namedCurve: "prime256v1",
      });
      const pubJwk = publicKey.export({ format: "jwk" }) as {
        x: string;
        y: string;
      };
      const xBytes = Buffer.from(pubJwk.x, "base64url");
      const yBytes = Buffer.from(pubJwk.y, "base64url");

      // Build COSE_Key (kty=2 EC2, alg=-7 ES256, crv=1 P-256, -2=x, -3=y)
      const cosePublicKey = cborEncodeMap([
        [cborEncodeInt(1), cborEncodeInt(2)],
        [cborEncodeInt(3), cborEncodeInt(-7)],
        [cborEncodeInt(-1), cborEncodeInt(1)],
        [cborEncodeInt(-2), cborEncodeBytes(xBytes)],
        [cborEncodeInt(-3), cborEncodeBytes(yBytes)],
      ]);

      const rpIdHash = crypto.createHash("sha256").update(rpId, "utf8").digest();
      const flagsReg = Buffer.from([0x01 | 0x04 | 0x40]); // UP + UV + AT
      const signCountReg = Buffer.alloc(4);
      signCountReg.writeUInt32BE(1, 0);
      const aaguid = Buffer.alloc(16, 0);
      const credIdBytes = crypto.randomBytes(32);
      const credIdLen = Buffer.alloc(2);
      credIdLen.writeUInt16BE(credIdBytes.length, 0);

      const authDataReg = Buffer.concat([
        rpIdHash,
        flagsReg,
        signCountReg,
        aaguid,
        credIdLen,
        credIdBytes,
        cosePublicKey,
      ]);

      const attestationObject = cborEncodeMap([
        [cborEncodeText("fmt"), cborEncodeText("none")],
        [cborEncodeText("attStmt"), cborEncodeMap([])],
        [cborEncodeText("authData"), cborEncodeBytes(authDataReg)],
      ]);

      const regClientData = Buffer.from(
        JSON.stringify({
          type: "webauthn.create",
          challenge: regChallenge,
          origin,
          crossOrigin: false,
        }),
        "utf8"
      );

      const regVerified = verifyPasskeyRegistrationResponse({
        clientDataJSON: toBase64Url(regClientData),
        attestationObject: toBase64Url(attestationObject),
        expectedChallenge: regChallenge,
        expectedOrigin: origin,
        expectedRpId: rpId,
      });

      expect(regVerified.verified).toBe(true);
      expect(regVerified.coseAlg).toBe(-7);
      expect(regVerified.publicKeyPem).toContain("BEGIN PUBLIC KEY");

      // Now simulate Face ID / Touch ID authentication assertion (`navigator.credentials.get`)
      const authChallenge = toBase64Url(crypto.randomBytes(32));
      const authClientData = Buffer.from(
        JSON.stringify({
          type: "webauthn.get",
          challenge: authChallenge,
          origin,
          crossOrigin: false,
        }),
        "utf8"
      );
      const signCountAuth = Buffer.alloc(4);
      signCountAuth.writeUInt32BE(2, 0);
      const authDataGet = Buffer.concat([
        rpIdHash,
        Buffer.from([0x01 | 0x04]),
        signCountAuth,
      ]);

      const clientDataHash = crypto
        .createHash("sha256")
        .update(authClientData)
        .digest();
      const signature = crypto.sign(
        "sha256",
        Buffer.concat([authDataGet, clientDataHash]),
        privateKey
      );

      const authVerified = verifyPasskeyAuthenticationResponse({
        clientDataJSON: toBase64Url(authClientData),
        authenticatorData: toBase64Url(authDataGet),
        signature: toBase64Url(signature),
        publicKeyPem: regVerified.publicKeyPem,
        storedSignCount: 1,
        expectedChallenge: authChallenge,
        expectedOrigin: origin,
        expectedRpId: rpId,
      });

      expect(authVerified.verified).toBe(true);
      expect(authVerified.newSignCount).toBe(2);

      // Security checks: tampered challenge, phishing origin, and replayed signCount must all fail!
      expect(() =>
        verifyPasskeyAuthenticationResponse({
          clientDataJSON: toBase64Url(authClientData),
          authenticatorData: toBase64Url(authDataGet),
          signature: toBase64Url(signature),
          publicKeyPem: regVerified.publicKeyPem,
          storedSignCount: 1,
          expectedChallenge: toBase64Url(crypto.randomBytes(32)),
          expectedOrigin: origin,
          expectedRpId: rpId,
        })
      ).toThrow();

      expect(() =>
        verifyPasskeyAuthenticationResponse({
          clientDataJSON: toBase64Url(authClientData),
          authenticatorData: toBase64Url(authDataGet),
          signature: toBase64Url(signature),
          publicKeyPem: regVerified.publicKeyPem,
          storedSignCount: 1,
          expectedChallenge: authChallenge,
          expectedOrigin: "https://evil-phishing.ro",
          expectedRpId: rpId,
        })
      ).toThrow();

      expect(() =>
        verifyPasskeyAuthenticationResponse({
          clientDataJSON: toBase64Url(authClientData),
          authenticatorData: toBase64Url(authDataGet),
          signature: toBase64Url(signature),
          publicKeyPem: regVerified.publicKeyPem,
          storedSignCount: 2, // replay / cloned authenticator
          expectedChallenge: authChallenge,
          expectedOrigin: origin,
          expectedRpId: rpId,
        })
      ).toThrow();
    });

    it("enforces granular team roles: legacy/admin have full access while facturare & gestiune are blocked from PSD2 banking & P&L", async () => {
      expect(normalizeEffectiveTeamRole("admin", null, "user")).toBe("admin");
      expect(normalizeEffectiveTeamRole("user", null, "superadmin")).toBe("admin");
      expect(normalizeEffectiveTeamRole("user", "facturare", "user")).toBe("facturare");
      expect(normalizeEffectiveTeamRole("user", "gestiune", "user")).toBe("gestiune");
      expect(normalizeEffectiveTeamRole("viewer", "contabil", "user")).toBe("contabil");

      const adminPerms = computePermissionsForTeamRole("admin");
      expect(adminPerms.canViewBankingAndBalances).toBe(true);
      expect(adminPerms.canViewManagerialPnl).toBe(true);
      expect(adminPerms.canManageTeamAndSecurity).toBe(true);

      const facturarePerms = computePermissionsForTeamRole("facturare");
      expect(facturarePerms.canEditInvoices).toBe(true);
      expect(facturarePerms.canScanReceipts).toBe(true);
      expect(facturarePerms.canViewBankingAndBalances).toBe(false);
      expect(facturarePerms.canViewManagerialPnl).toBe(false);
      expect(facturarePerms.canManageTeamAndSecurity).toBe(false);

      const gestiunePerms = computePermissionsForTeamRole("gestiune");
      expect(gestiunePerms.canEditGestiune).toBe(true);
      expect(gestiunePerms.canScanReceipts).toBe(true);
      expect(gestiunePerms.canViewBankingAndBalances).toBe(false);
      expect(gestiunePerms.canViewManagerialPnl).toBe(false);

      const contabilPerms = computePermissionsForTeamRole("contabil");
      expect(contabilPerms.canViewBankingAndBalances).toBe(true);
      expect(contabilPerms.canViewManagerialPnl).toBe(true);
      expect(contabilPerms.canManageTeamAndSecurity).toBe(false);

      // Mock DB verification for assertBankingAndPnlAccess
      const mockDbForRole = (teamRole: string) => ({
        execute: async (q: any) => {
          const text = JSON.stringify(q);
          if (text.includes("SELECT") && text.includes("userTenants")) {
            return [[{ id: 1, tenantId: 1, role: "user", teamRole }]];
          }
          return [[]];
        },
      });

      await expect(
        assertBankingAndPnlAccess({
          db: mockDbForRole("facturare"),
          user: { id: 42, accountId: 42, role: "user", tenantId: 1 },
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        assertBankingAndPnlAccess({
          db: mockDbForRole("gestiune"),
          user: { id: 43, accountId: 43, role: "user", tenantId: 1 },
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      await expect(
        assertBankingAndPnlAccess({
          db: mockDbForRole("admin"),
          user: { id: 44, accountId: 44, role: "admin", tenantId: 1 },
        })
      ).resolves.toBeUndefined();
    });

    it("enables Biometric App Lock automatically when passkeyCount > 0, never locks accounts with 0 passkeys, and rejects cross-account unlock challenges", async () => {
      expect(normalizeBiometricAppLockScope(undefined)).toBe("mobile_pwa");
      expect(normalizeBiometricAppLockScope("ALL")).toBe("all");
      expect(normalizeBiometricReLockSeconds(0)).toBe(0);
      expect(normalizeBiometricReLockSeconds(-5)).toBe(15);
      expect(normalizeBiometricReLockSeconds(9999)).toBe(3600);

      let storedPref: {
        appLockEnabled: number;
        appLockScope: string;
        reLockAfterSeconds: number;
      } | null = null;
      let passkeyCount = 0;

      const mockBioDb = {
        execute: async (q: any) => {
          const text = JSON.stringify(q);
          if (text.includes("COUNT(*)") && text.includes("webauthnCredentials")) {
            return [[{ cnt: passkeyCount }]];
          }
          if (text.includes("SELECT") && text.includes("webauthnAccountPrefs")) {
            return [storedPref ? [storedPref] : []];
          }
          if (text.includes("INSERT INTO webauthnAccountPrefs")) {
            const vals = (q?.queryChunks || []).filter(
              (c: any) => typeof c === "number" || (typeof c === "string" && !c.includes("INSERT"))
            );
            // Parse from bound parameters
            const numsAndStrs = (q?.queryChunks || []).filter(
              (c: any) => typeof c === "number" || c === "mobile_pwa" || c === "all"
            );
            storedPref = {
              appLockEnabled: Number(numsAndStrs[1] ?? 1),
              appLockScope: String(numsAndStrs[2] ?? "mobile_pwa"),
              reLockAfterSeconds: Number(numsAndStrs[3] ?? 15),
            };
            return [{ affectedRows: 1 }];
          }
          if (text.includes("SELECT") && text.includes("webauthnChallenges")) {
            return [
              [
                {
                  id: 99,
                  challenge: "test-challenge-b64url-123456",
                  accountId: 7,
                  purpose: "authenticate",
                  rpId: "facturaspv.ro",
                  origin: "https://facturaspv.ro",
                  expiresAt: Date.now() + 60_000,
                },
              ],
            ];
          }
          return [[]];
        },
      };

      // 1. Account with 0 passkeys is NEVER locked
      const stateZero = await getAccountBiometricLockState(mockBioDb, 1);
      expect(stateZero.passkeyCount).toBe(0);
      expect(stateZero.appLockEnabled).toBe(false);

      // 2. As soon as 1 passkey is registered (even without an explicit prefs row), appLockEnabled defaults to true!
      passkeyCount = 1;
      const stateDefaultActive = await getAccountBiometricLockState(mockBioDb, 1);
      expect(stateDefaultActive.passkeyCount).toBe(1);
      expect(stateDefaultActive.appLockEnabled).toBe(true);
      expect(stateDefaultActive.appLockScope).toBe("mobile_pwa");
      expect(stateDefaultActive.reLockAfterSeconds).toBe(15);

      // 3. Updating scope to 'all' and reLockAfterSeconds to 0 ('Imediat') persists cleanly
      const updated = await upsertAccountBiometricLockPrefs(mockBioDb, 1, {
        appLockEnabled: true,
        appLockScope: "all",
        reLockAfterSeconds: 0,
      });
      expect(updated.appLockEnabled).toBe(true);
      expect(updated.appLockScope).toBe("all");
      expect(updated.reLockAfterSeconds).toBe(0);

      // 4. Toggling appLockEnabled off disables lock while keeping passkeyCount
      const disabled = await upsertAccountBiometricLockPrefs(mockBioDb, 1, {
        appLockEnabled: false,
      });
      expect(disabled.passkeyCount).toBe(1);
      expect(disabled.appLockEnabled).toBe(false);

      // 5. Cross-account challenge consumption must throw FORBIDDEN
      await expect(
        consumeWebAuthnChallenge(mockBioDb, {
          challenge: "test-challenge-b64url-123456",
          purpose: "authenticate",
          expectedAccountId: 1, // challenge belongs to accountId 7!
        })
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  });
});
