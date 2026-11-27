import fs from "fs";
import path from "path";
import { sql } from "drizzle-orm";
import { getDb } from "./db";

let _storedFilesTableEnsured = false;

export async function ensureStoredFilesTable(dbArg?: any): Promise<any> {
  const db = dbArg || (await getDb());
  if (!db) return null;
  if (!_storedFilesTableEnsured) {
    try {
      await db.execute(sql`
        CREATE TABLE IF NOT EXISTS stored_files (
          fileUrl VARCHAR(500) NOT NULL PRIMARY KEY,
          tenantId INT NOT NULL,
          fileName VARCHAR(255) NOT NULL,
          mimeType VARCHAR(120) NOT NULL DEFAULT 'application/octet-stream',
          fileSize INT NOT NULL DEFAULT 0,
          content LONGBLOB NOT NULL,
          createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          INDEX idx_stored_files_tenant (tenantId)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      _storedFilesTableEnsured = true;
    } catch (err: any) {
      console.error("[FileStore] Failed to ensure stored_files table:", err?.message || err);
    }
  }
  return db;
}

export function guessMimeTypeFromName(fileName: string): string {
  const ext = path.extname(String(fileName || "")).toLowerCase();
  const mimeMap: Record<string, string> = {
    ".pdf": "application/pdf",
    ".csv": "text/csv; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".sta": "text/plain; charset=utf-8",
    ".mt940": "text/plain; charset=utf-8",
    ".940": "text/plain; charset=utf-8",
    ".xml": "application/xml",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".xls": "application/vnd.ms-excel",
    ".zip": "application/zip",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".doc": "application/msword",
  };
  return mimeMap[ext] || "application/octet-stream";
}

function normalizeSafeUploadUrl(rawUrl: string): string | null {
  const clean = String(rawUrl || "").trim();
  if (
    !clean ||
    clean.length > 500 ||
    clean.includes("..") ||
    clean.includes("\0") ||
    clean.includes("\\") ||
    !clean.startsWith("/uploads/")
  ) {
    return null;
  }
  return clean;
}

export async function saveStoredFile(params: {
  tenantId: number;
  fileUrl: string;
  fileName: string;
  mimeType?: string;
  buffer: Buffer;
}): Promise<boolean> {
  const { tenantId, fileUrl, fileName, mimeType, buffer } = params;
  const cleanUrl = normalizeSafeUploadUrl(fileUrl);
  if (!cleanUrl || !Number.isInteger(tenantId) || tenantId <= 0) return false;
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > 50 * 1024 * 1024) {
    return false;
  }

  const db = await ensureStoredFilesTable();
  if (!db) return false;

  const [existingRows]: any = await db.execute(
    sql`SELECT tenantId FROM stored_files WHERE fileUrl = ${cleanUrl} LIMIT 1`
  );
  if (existingRows?.[0] && Number(existingRows[0].tenantId) !== tenantId) {
    throw new Error("Calea fișierului aparține unei alte firme.");
  }

  const safeName = String(fileName || path.basename(cleanUrl)).slice(0, 255);
  const resolvedMime = (mimeType || guessMimeTypeFromName(safeName)).slice(0, 120);

  await db.execute(sql`
    INSERT INTO stored_files (fileUrl, tenantId, fileName, mimeType, fileSize, content)
    VALUES (${cleanUrl}, ${tenantId}, ${safeName}, ${resolvedMime}, ${buffer.length}, ${buffer})
    ON DUPLICATE KEY UPDATE
      fileName = VALUES(fileName),
      mimeType = VALUES(mimeType),
      fileSize = VALUES(fileSize),
      content = VALUES(content)
  `);
  return true;
}

export async function readStoredFileBuffer(params: {
  tenantId: number;
  fileUrl: string;
  cacheDirs?: string[];
}): Promise<{ buffer: Buffer; mimeType: string; fileName: string } | null> {
  const { tenantId, fileUrl, cacheDirs } = params;
  const cleanUrl = normalizeSafeUploadUrl(fileUrl);
  if (!cleanUrl || !Number.isInteger(tenantId) || tenantId <= 0) return null;

  const db = await ensureStoredFilesTable();
  if (!db) return null;

  const [rows]: any = await db.execute(
    sql`SELECT fileName, mimeType, content FROM stored_files WHERE fileUrl = ${cleanUrl} AND tenantId = ${tenantId} LIMIT 1`
  );
  const row = rows?.[0];
  if (!row || !row.content) return null;

  const buffer = Buffer.isBuffer(row.content)
    ? row.content
    : Buffer.from(row.content);
  if (buffer.length === 0) return null;

  const baseName = path.basename(cleanUrl);
  if (
    Array.isArray(cacheDirs) &&
    cacheDirs.length > 0 &&
    baseName &&
    !baseName.includes("..") &&
    (!/^t\d+-/.test(baseName) || baseName.startsWith(`t${tenantId}-`))
  ) {
    for (const dir of cacheDirs) {
      try {
        const resolvedDir = path.resolve(dir);
        const targetPath = path.resolve(resolvedDir, baseName);
        if (targetPath.startsWith(resolvedDir + path.sep)) {
          await fs.promises.mkdir(resolvedDir, { recursive: true }).catch(() => {});
          await fs.promises.writeFile(targetPath, buffer).catch(() => {});
        }
      } catch {}
    }
  }

  return {
    buffer,
    mimeType: String(row.mimeType || guessMimeTypeFromName(row.fileName || baseName)),
    fileName: String(row.fileName || baseName),
  };
}

export async function deleteStoredFile(params: {
  tenantId: number;
  fileUrl: string;
}): Promise<void> {
  const cleanUrl = normalizeSafeUploadUrl(params.fileUrl);
  if (!cleanUrl || !Number.isInteger(params.tenantId) || params.tenantId <= 0) return;
  const db = await ensureStoredFilesTable();
  if (!db) return;
  await db
    .execute(
      sql`DELETE FROM stored_files WHERE fileUrl = ${cleanUrl} AND tenantId = ${params.tenantId}`
    )
    .catch(() => {});
}
