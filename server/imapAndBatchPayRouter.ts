import crypto from "crypto";
import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { protectedProcedure, router } from "./_core/trpc";
import { todayIsoBucharest, unwrapSqlRows } from "./billingAutomationService";
import { getDb, getUserRole } from "./db";
import {
  approveOrSetSupplierTrustedIban,
  decryptImapPassword,
  ensureImapAndBatchPayTables,
  exportBankPaymentBatch,
  getTenantImapStatusAndLogs,
  ingestExternalInvoiceAttachment,
  listSupplierPayablesWithIbanGuard,
  parseRawEmlBuffer,
  saveTenantImapConfig,
  syncSupplierIbanMismatchSmartAlerts,
  syncTenantImapExternalInvoices,
  testImapConnection,
  type IngestExternalInvoiceResult,
} from "./imapExternalInvoicesAndBatchPayService";
import { tenantOf } from "./tenant";
import { assertBankingAndPnlAccess } from "./webauthnPasskeysAndTeamService";

async function assertTenantWriteAccess(
  ctx: any,
  tenantId: number
): Promise<void> {
  if (!ctx.user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Neautentificat." });
  }
  if (ctx.user.role === "superadmin") return;
  const memberRole = await getUserRole(ctx.user.id, tenantId);
  if (!memberRole || memberRole === "viewer") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Contul cu rol de vizualizare (viewer) nu poate modifica datele financiare sau configurările IMAP.",
    });
  }
}

const inboxUploadFileSchema = z.object({
  fileName: z.string().min(1).max(255),
  mimeType: z.string().max(120).optional(),
  base64Content: z.string().min(8),
  fromAddress: z.string().max(320).nullable().optional(),
  subject: z.string().max(500).nullable().optional(),
});

export const imapAndBatchPayRouter = router({
  getBatchPayables: protectedProcedure.query(async ({ ctx }) => {
    await assertBankingAndPnlAccess(ctx);
    const db = await getDb();
    if (!db) {
      return {
        payables: [],
        debtorAccounts: [],
        recentBatches: [],
        stats: {
          totalPayablesCount: 0,
          verifiedCount: 0,
          mismatchCount: 0,
          firstTimeCount: 0,
          missingIbanCount: 0,
          exportedBatchesCount: 0,
          totalsByCurrency: {} as Record<string, number>,
        },
      };
    }
    const tenantId = tenantOf(ctx);
    const result = await listSupplierPayablesWithIbanGuard(db, tenantId);
    await syncSupplierIbanMismatchSmartAlerts(db, tenantId).catch(() => {});
    return result;
  }),

  confirmSupplierIban: protectedProcedure
    .input(
      z.object({
        supplierCui: z.string().max(32).nullable().optional(),
        supplierName: z.string().min(1).max(255),
        iban: z.string().min(8).max(64),
        overrideInvoiceId: z.number().int().positive().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await assertBankingAndPnlAccess(ctx);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);

      return approveOrSetSupplierTrustedIban(db, tenantId, {
        supplierCui: input.supplierCui,
        supplierName: input.supplierName,
        iban: input.iban,
        overrideInvoiceId: input.overrideInvoiceId,
        userEmail: ctx.user?.email || null,
      });
    }),

  exportBatch: protectedProcedure
    .input(
      z.object({
        invoiceIds: z
          .array(z.number().int().positive())
          .min(1, "Selectează cel puțin o factură."),
        debtorIban: z.string().min(8).max(64),
        bankProfile: z.enum([
          "unicredit_pain001",
          "unicredit_businessnet_csv",
          "standard_ro_csv",
        ]),
        executionDate: z.string().max(20).optional(),
        allowUnconfirmedMismatch: z.boolean().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await assertBankingAndPnlAccess(ctx);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);

      return exportBankPaymentBatch(db, tenantId, {
        invoiceIds: input.invoiceIds,
        debtorIban: input.debtorIban,
        bankProfile: input.bankProfile,
        executionDate: input.executionDate,
        allowUnconfirmedMismatch: input.allowUnconfirmedMismatch,
        userEmail: ctx.user?.email || null,
      });
    }),

  getImapStatus: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) {
      return {
        config: {
          configured: false,
          host: "imap.gmail.com",
          port: 993,
          useTls: true,
          username: "",
          hasSavedPassword: false,
          mailbox: "INBOX",
          senderFilter: "",
          subjectFilter: "",
          lookbackDays: 30,
          isEnabled: true,
          lastSyncedAt: null,
          lastSyncStatus: null,
          lastSyncMessage: null,
        },
        logs: [],
        stats: {
          totalImported: 0,
          autoMatchedCount: 0,
          unmatchedCount: 0,
          totalRonEquivalent: 0,
          totalsByCurrency: {} as Record<string, number>,
        },
      };
    }
    const tenantId = tenantOf(ctx);
    return getTenantImapStatusAndLogs(db, tenantId);
  }),

  saveImapConfig: protectedProcedure
    .input(
      z.object({
        host: z.string().min(3).max(255),
        port: z.number().int().min(1).max(65535).default(993),
        useTls: z.boolean().default(true),
        username: z.string().min(1).max(320),
        password: z.string().max(500).optional(),
        mailbox: z.string().min(1).max(120).default("INBOX"),
        senderFilter: z.string().max(500).nullable().optional(),
        subjectFilter: z.string().max(500).nullable().optional(),
        lookbackDays: z.number().int().min(1).max(365).default(30),
        isEnabled: z.boolean().default(true),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await assertBankingAndPnlAccess(ctx);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);

      return saveTenantImapConfig(db, tenantId, input);
    }),

  testImap: protectedProcedure
    .input(
      z
        .object({
          host: z.string().min(3).max(255).optional(),
          port: z.number().int().min(1).max(65535).optional(),
          useTls: z.boolean().optional(),
          username: z.string().max(320).optional(),
          password: z.string().max(500).optional(),
          mailbox: z.string().max(120).optional(),
        })
        .optional()
    )
    .mutation(async ({ input, ctx }) => {
      await assertBankingAndPnlAccess(ctx);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);
      await ensureImapAndBatchPayTables(db);

      const savedRes = await db.execute(sql`
        SELECT *
        FROM tenantImapInvoiceConfigs
        WHERE tenantId = ${tenantId}
        LIMIT 1
      `);
      const saved = unwrapSqlRows<any>(savedRes)[0];

      const host = (input?.host || saved?.host || "").trim();
      const port = Number(input?.port ?? saved?.port ?? 993) || 993;
      const useTls =
        input?.useTls !== undefined
          ? input.useTls
          : saved
            ? Number(saved.useTls) !== 0
            : true;
      const username = (input?.username || saved?.username || "").trim();
      const mailbox = (input?.mailbox || saved?.mailbox || "INBOX").trim();

      let password = input?.password?.trim() || "";
      if (!password && saved?.passwordEnc) {
        try {
          password = decryptImapPassword(String(saved.passwordEnc));
        } catch {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Reintrodu parola de aplicație IMAP pentru testarea conexiunii.",
          });
        }
      }

      if (!host || !username || !password) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Completează serverul IMAP, adresa de email și parola de aplicație pentru testare.",
        });
      }

      return testImapConnection({
        host,
        port,
        useTls,
        username,
        password,
        mailbox,
      });
    }),

  syncImapNow: protectedProcedure.mutation(async ({ ctx }) => {
    const db = await getDb();
    if (!db) {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Baza de date nu este disponibilă.",
      });
    }
    const tenantId = tenantOf(ctx);
    await assertTenantWriteAccess(ctx, tenantId);

    return syncTenantImapExternalInvoices(db, tenantId);
  }),

  uploadEmlOrPdfToInbox: protectedProcedure
    .input(
      z.object({
        files: z.array(inboxUploadFileSchema).max(15).optional(),
        fileName: z.string().min(1).max(255).optional(),
        mimeType: z.string().max(120).optional(),
        base64Content: z.string().min(8).optional(),
        fromAddress: z.string().max(320).nullable().optional(),
        subject: z.string().max(500).nullable().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await assertBankingAndPnlAccess(ctx);
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Baza de date nu este disponibilă.",
        });
      }
      const tenantId = tenantOf(ctx);
      await assertTenantWriteAccess(ctx, tenantId);

      const fileList =
        input.files && input.files.length > 0
          ? input.files
          : input.fileName && input.base64Content
            ? [
                {
                  fileName: input.fileName,
                  mimeType: input.mimeType,
                  base64Content: input.base64Content,
                  fromAddress: input.fromAddress,
                  subject: input.subject,
                },
              ]
            : [];

      if (fileList.length === 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Selectează cel puțin un fișier .eml sau .pdf pentru procesare.",
        });
      }

      let importedCount = 0;
      let matchedPaidCount = 0;
      let skippedDuplicatesCount = 0;
      const items: IngestExternalInvoiceResult[] = [];

      for (const item of fileList) {
        const cleanB64 = item.base64Content
          .replace(/^data:[^;]+;base64,/i, "")
          .replace(/\s+/g, "");
        const buf = Buffer.from(cleanB64, "base64");
        if (buf.length === 0 || buf.length > 25 * 1024 * 1024) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Fișierul «${item.fileName}» este gol sau depășește limita de 25 MB.`,
          });
        }

        const headLatin1 = buf
          .subarray(0, Math.min(1024, buf.length))
          .toString("latin1");
        const isDirectPdf =
          /\.pdf$/i.test(item.fileName) && headLatin1.includes("%PDF-");
        const isEml =
          /\.eml$/i.test(item.fileName) ||
          item.mimeType === "message/rfc822" ||
          !headLatin1.includes("%PDF-");

        if (isDirectPdf && !/\.eml$/i.test(item.fileName)) {
          const hash = crypto
            .createHash("sha256")
            .update(buf)
            .digest("hex")
            .slice(0, 24);
          const ingested = await ingestExternalInvoiceAttachment(db, tenantId, {
            pdfBuffer: buf,
            attachmentName: item.fileName,
            messageUid: `upload:${hash}`,
            fromAddress: item.fromAddress || "Import direct PDF",
            subject: item.subject || item.fileName,
            receivedDate: todayIsoBucharest(),
          });
          items.push(ingested);
          if (ingested.duplicate) skippedDuplicatesCount += 1;
          else {
            importedCount += 1;
            if (ingested.matchedBankTxId) matchedPaidCount += 1;
          }
        } else if (isEml) {
          const parsedEml = parseRawEmlBuffer(buf);
          if (parsedEml.attachments.length === 0) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Emailul «${item.fileName}» nu conține niciun atașament PDF de factură.`,
            });
          }

          const emlHash = crypto
            .createHash("sha256")
            .update(buf)
            .digest("hex")
            .slice(0, 20);
          for (const att of parsedEml.attachments) {
            const ingested = await ingestExternalInvoiceAttachment(
              db,
              tenantId,
              {
                pdfBuffer: att.pdfBuffer,
                attachmentName: att.filename,
                messageUid: parsedEml.messageId || `eml:${emlHash}`,
                fromAddress:
                  parsedEml.fromAddress || item.fromAddress || "Email .eml",
                subject: parsedEml.subject || item.subject || item.fileName,
                receivedDate: parsedEml.receivedDate || todayIsoBucharest(),
              }
            );
            items.push(ingested);
            if (ingested.duplicate) skippedDuplicatesCount += 1;
            else {
              importedCount += 1;
              if (ingested.matchedBankTxId) matchedPaidCount += 1;
            }
          }
        } else {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Formatul fișierului «${item.fileName}» nu este recunoscut. Încarcă un email .eml sau o factură .pdf.`,
          });
        }
      }

      return {
        importedCount,
        matchedPaidCount,
        skippedDuplicatesCount,
        items,
        message:
          importedCount > 0
            ? `Preluare finalizată: ${importedCount} facturi externe procesate, ${matchedPaidCount} cuplate automat cu cardul PSD2.`
            : `Fișierele selectate erau deja importate (${skippedDuplicatesCount} duplicate ignorate).`,
      };
    }),
});
