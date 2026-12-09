import { eq, and, or, like, desc, sql, count, isNull, inArray, getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import {
  InsertUser,
  users,
  tenants,
  userTenants,
  costCenters,
  costCenterRules,
  subscriptionPlans,
  clients,
  leads,
  cmsSettings,
  pageVisits,
  accounts,
  modules,
  modulePricing,
  reInvoices,
  reInvoiceLines,
  invoiceArchive,
  invoiceArchiveLines,
  InsertInvoiceArchive,
  integrations,
} from "../drizzle/schema";
import mysql from "mysql2/promise";
import { ENV } from "./_core/env";
import { runHorecaMigrations } from "../modules/horeca/migrations";
import { runSagaMigrations } from "../modules/saga/migrations";

let _pool: mysql.Pool | null = null;
let _db: any = null;

export function getPool(): mysql.Pool | null {
  if (!_pool && process.env.DATABASE_URL) {
    _pool = mysql.createPool({
      uri: process.env.DATABASE_URL,
      enableKeepAlive: true,
      keepAliveInitialDelay: 5000,
      waitForConnections: true,
      connectionLimit: 10,
      idleTimeout: 30000,
      maxIdle: 5,
    });
    (_pool as any).on("error", (err: any) => {
      console.warn("[DB Pool Warning]", err?.message || err);
      resetDb();
    });
  }
  return _pool;
}

export function resetDb() {
  if (_pool) {
    try {
      _pool.end().catch(() => {});
    } catch {}
  }
  _pool = null;
  _db = null;
}

// Lazily create the drizzle instance so local tooling can run without a DB.
export async function getDb(): Promise<ReturnType<typeof drizzle> | null> {
  if (!_db && process.env.DATABASE_URL) {
    try {
      const pool = getPool();
      if (!pool) return null;
      const db = drizzle(pool as any);
      _db = db;
      // Safe migration: add rawXml column if missing
      try {
        await db.execute(
          sql`ALTER TABLE invoiceArchive ADD COLUMN rawXml LONGTEXT NULL`
        );
        console.log("[DB] Added rawXml column to invoiceArchive");
      } catch {
        // Column already exists — ignore
      }

      // Safe migration: add spvSentAt column if missing
      try {
        await db.execute(
          sql`ALTER TABLE emittedInvoices ADD COLUMN spvSentAt TIMESTAMP NULL`
        );
      } catch {}
      try {
        await db.execute(
          sql`ALTER TABLE reInvoices ADD COLUMN spvSentAt TIMESTAMP NULL`
        );
      } catch {}
      try {
        await db.execute(
          sql`UPDATE emittedInvoices SET spvSentAt = COALESCE(updatedAt, createdAt) WHERE spvIndex IS NOT NULL AND spvSentAt IS NULL`
        );
        await db.execute(
          sql`UPDATE reInvoices SET spvSentAt = COALESCE(updatedAt, createdAt) WHERE spvIndex IS NOT NULL AND spvSentAt IS NULL`
        );
      } catch {}

      // Safe migration: ensure tenants.settings is LONGTEXT for large base64 logos
      try {
        await db.execute(
          sql`ALTER TABLE tenants MODIFY COLUMN settings LONGTEXT NULL`
        );
      } catch {}

      // Safe migrations: add indexes for lines tables to prevent full table scans
      try {
        await db.execute(
          sql`CREATE INDEX idx_invoiceArchiveId ON invoiceArchiveLines(invoiceArchiveId)`
        );
      } catch {}
      try {
        await db.execute(
          sql`CREATE INDEX idx_reInvoiceId ON reInvoiceLines(reInvoiceId)`
        );
      } catch {}
      try {
        await db.execute(
          sql`CREATE INDEX idx_emittedInvoiceId ON emittedInvoiceLines(emittedInvoiceId)`
        );
      } catch {}
      // Module migrations — fiecare modul izolat, safe
      await runHorecaMigrations(db as any);
      await runSagaMigrations(db as any);

      // Safe migrations: add currency & exchangeRate to nir table
      try {
        await db.execute(sql`ALTER TABLE nir ADD COLUMN currency VARCHAR(10) DEFAULT 'RON'`);
      } catch {}
      try {
        await db.execute(sql`ALTER TABLE nir ADD COLUMN exchangeRate DECIMAL(12,4) DEFAULT 1.0000`);
      } catch {}

      // TVA standard România = 21% (din 01.08.2025)
      try {
        await db.execute(sql`ALTER TABLE emittedInvoiceLines ALTER COLUMN vatRate SET DEFAULT 21.00`);
      } catch {}

      // Safe migrations: add cron tracking fields to integrations
      try {
        await db.execute(sql`ALTER TABLE integrations ADD COLUMN lastCronImported INT DEFAULT 0`);
      } catch {}
      try {
        await db.execute(sql`ALTER TABLE integrations ADD COLUMN lastCronAt TIMESTAMP NULL`);
      } catch {}
      // API Keys table
      try {
        await db.execute(sql`
          CREATE TABLE IF NOT EXISTS apiKeys (
            id INT AUTO_INCREMENT PRIMARY KEY,
            tenantId INT NOT NULL,
            name VARCHAR(100) NOT NULL,
            keyHash VARCHAR(255) NOT NULL,
            keyPrefix VARCHAR(12) NOT NULL,
            isActive INT NOT NULL DEFAULT 1,
            lastUsedAt TIMESTAMP NULL,
            expiresAt TIMESTAMP NULL,
            createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_apiKeys_tenantId (tenantId),
            INDEX idx_apiKeys_keyHash (keyHash)
          )
        `);
      } catch (e) {
        // Table might already exist — ignore
      }
      // Email Logs table
      try {
        await db.execute(sql`
          CREATE TABLE IF NOT EXISTS emailLogs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            tenantId INT NOT NULL,
            invoiceId INT NULL,
            invoiceNumber VARCHAR(100) NULL,
            recipientEmail VARCHAR(320) NOT NULL,
            recipientName VARCHAR(255) NULL,
            subject VARCHAR(255) NOT NULL,
            status VARCHAR(20) NOT NULL DEFAULT 'trimis',
            messageId VARCHAR(255) NULL,
            error TEXT NULL,
            sentAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_emailLogs_tenantId (tenantId),
            INDEX idx_emailLogs_invoiceId (invoiceId),
            INDEX idx_emailLogs_sentAt (sentAt)
          )
        `);
        console.log("[DB] emailLogs table ready");
      } catch (e) {
        // Table might already exist
      }
      // Cost Center Categories nomenclator
      try {
        await db.execute(sql`
          CREATE TABLE IF NOT EXISTS costCenterCategories (
            id INT AUTO_INCREMENT PRIMARY KEY,
            tenantId INT NOT NULL,
            name VARCHAR(100) NOT NULL,
            color VARCHAR(7) DEFAULT '#6366f1',
            createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_costCenterCategories_tenantId (tenantId)
          )
        `);
        console.log("[DB] costCenterCategories table ready");
      } catch {}
      try {
        await db.execute(sql`ALTER TABLE costCenters ADD COLUMN categoryId INT NULL`);
        console.log("[DB] Added categoryId to costCenters");
      } catch {} // column already exists
      try {
        await db.execute(sql`ALTER TABLE costCenterRules ADD COLUMN lineKeyword VARCHAR(255) NULL`);
        console.log("[DB] Added lineKeyword to costCenterRules");
      } catch {} // column already exists
      try {
        await db.execute(sql`ALTER TABLE users ADD COLUMN phone VARCHAR(30) NULL`);
        console.log("[DB] Added phone to users");
      } catch {} // column already exists
      try {
        await db.execute(sql`ALTER TABLE accounts ADD COLUMN phone VARCHAR(30) NULL`);
        console.log("[DB] Added phone to accounts");
      } catch {} // column already exists

      // Contracts table
      try {
        await db.execute(sql`
          CREATE TABLE IF NOT EXISTS contracts (
            id INT AUTO_INCREMENT PRIMARY KEY,
            tenantId INT NOT NULL,
            partnerId INT NULL,
            parentContractId INT NULL,
            type VARCHAR(50) NOT NULL DEFAULT 'contract',
            title VARCHAR(255) NOT NULL,
            number VARCHAR(100) NOT NULL,
            date VARCHAR(30) NOT NULL,
            validFrom VARCHAR(30) NULL,
            validUntil VARCHAR(30) NULL,
            value DECIMAL(12, 2) DEFAULT 0.00,
            currency VARCHAR(3) DEFAULT 'RON',
            status VARCHAR(20) NOT NULL DEFAULT 'activ',
            contentHtml LONGTEXT NULL,
            fileUrl VARCHAR(512) NULL,
            fileName VARCHAR(255) NULL,
            fileSize INT NULL,
            notes TEXT NULL,
            createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_contracts_tenant (tenantId),
            INDEX idx_contracts_partner (partnerId),
            INDEX idx_contracts_parent (parentContractId)
          )
        `);
        console.log("[DB] contracts table ready");
      } catch (e) {
        console.warn("[DB] Error creating contracts table:", e);
      }

      // Safe migrations for contract signatures (olographic & digital)
      try {
        await db.execute(sql`ALTER TABLE contracts ADD COLUMN supplierSignature LONGTEXT NULL`);
      } catch {}
      try {
        await db.execute(sql`ALTER TABLE contracts ADD COLUMN clientSignature LONGTEXT NULL`);
      } catch {}
      try {
        await db.execute(sql`ALTER TABLE contracts ADD COLUMN signatureType VARCHAR(50) DEFAULT 'none'`);
      } catch {}
      try {
        await db.execute(sql`ALTER TABLE contracts ADD COLUMN digitalSignatureMetadata TEXT NULL`);
      } catch {}
      try {
        await db.execute(sql`ALTER TABLE contracts ADD COLUMN signedAt VARCHAR(30) NULL`);
      } catch {}
      try {
        await db.execute(sql`ALTER TABLE contracts ADD COLUMN language VARCHAR(20) DEFAULT 'ro'`);
      } catch {}

      // Contract Logs table (Audit trail with timestamps & explanations)
      try {
        await db.execute(sql`
          CREATE TABLE IF NOT EXISTS contractLogs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            tenantId INT NOT NULL,
            contractId INT NOT NULL,
            userId INT NULL,
            userName VARCHAR(150) NULL,
            actionType VARCHAR(50) NOT NULL DEFAULT 'modificare',
            explanation TEXT NOT NULL,
            details TEXT NULL,
            createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_contractLogs_contract (contractId),
            INDEX idx_contractLogs_tenant (tenantId)
          )
        `);
        console.log("[DB] contractLogs table ready");
      } catch (e) {
        console.warn("[DB] Error creating contractLogs table:", e);
      }
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  return _db;
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) {
    throw new Error("User openId is required for upsert");
  }

  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot upsert user: database not available");
    return;
  }

  try {
    const values: InsertUser = {
      openId: user.openId,
    };
    const updateSet: Record<string, unknown> = {};

    const textFields = ["name", "email", "loginMethod"] as const;
    type TextField = (typeof textFields)[number];

    const assignNullable = (field: TextField) => {
      const value = user[field];
      if (value === undefined) return;
      const normalized = value ?? null;
      values[field] = normalized;
      updateSet[field] = normalized;
    };

    textFields.forEach(assignNullable);

    if (user.lastSignedIn !== undefined) {
      values.lastSignedIn = user.lastSignedIn;
      updateSet.lastSignedIn = user.lastSignedIn;
    }
    if (user.role !== undefined) {
      values.role = user.role;
      updateSet.role = user.role;
    } else if (user.openId === ENV.ownerOpenId) {
      values.role = "admin";
      updateSet.role = "admin";
    }

    if (!values.lastSignedIn) {
      values.lastSignedIn = new Date();
    }

    if (Object.keys(updateSet).length === 0) {
      updateSet.lastSignedIn = new Date();
    }

    await db.insert(users).values(values).onDuplicateKeyUpdate({
      set: updateSet,
    });
  } catch (error) {
    console.error("[Database] Failed to upsert user:", error);
    throw error;
  }
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot get user: database not available");
    return undefined;
  }

  const result = await db
    .select()
    .from(users)
    .where(eq(users.openId, openId))
    .limit(1);

  return result.length > 0 ? result[0] : undefined;
}

/**
 * Multi-tenant helpers
 */

export async function getTenantsByUser(userId: number) {
  const db = await getDb();
  if (!db) return [];

  return db
    .select({
      id: tenants.id,
      name: tenants.name,
      email: tenants.email,
      phone: tenants.phone,
      address: tenants.address,
      cui: tenants.cui,
      subscriptionPlanId: tenants.subscriptionPlanId,
      subscriptionStatus: tenants.subscriptionStatus,
      subscriptionStartDate: tenants.subscriptionStartDate,
      subscriptionEndDate: tenants.subscriptionEndDate,
      settings: tenants.settings,
      createdAt: tenants.createdAt,
      updatedAt: tenants.updatedAt,
      role: userTenants.role,
    })
    .from(tenants)
    .innerJoin(userTenants, eq(userTenants.tenantId, tenants.id))
    .where(and(eq(userTenants.userId, userId), eq(userTenants.isActive, 1)));
}

export async function getUserRole(userId: number, tenantId: number) {
  const db = await getDb();
  if (!db) return null;

  const result = await db
    .select()
    .from(userTenants)
    .where(
      and(
        eq(userTenants.userId, userId),
        eq(userTenants.tenantId, tenantId),
        eq(userTenants.isActive, 1)
      )
    )
    .limit(1);

  return result.length > 0 ? result[0].role : null;
}

export async function getDefaultTenantForUser(userId: number, isAccount = false) {
  const db = await getDb();
  if (!db) return null;

  const result = await db
    .select()
    .from(userTenants)
    .where(and(eq(userTenants.userId, userId), eq(userTenants.isActive, 1)))
    .limit(1);

  if (result.length > 0) return result[0].tenantId;

  // No membership found yet — check accounts properly first (primary auth table)
  let name = `Workspace ${userId}`;
  let email = `user${userId}@smartinvoice.local`;
  let foundAccount: (typeof accounts.$inferSelect) | null = null;

  const accRes = await db.select().from(accounts).where(eq(accounts.id, userId)).limit(1);
  if (accRes.length > 0) {
    foundAccount = accRes[0];
    if (foundAccount.tenantId) {
      const [existingTenant] = await db
        .select({ id: tenants.id })
        .from(tenants)
        .where(eq(tenants.id, foundAccount.tenantId))
        .limit(1);
      if (existingTenant) {
        await db.insert(userTenants).values({
          userId,
          tenantId: existingTenant.id,
          role: foundAccount.role === "superadmin" ? "superadmin" : "admin",
        });
        return existingTenant.id;
      }
    }
    name = `Workspace ${foundAccount.email}`;
    email = foundAccount.email || email;
  } else if (!isAccount) {
    // Fallback to OAuth users table when not in accounts
    const userRes = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (userRes.length > 0) {
      name = userRes[0].name || userRes[0].email || name;
      email = userRes[0].email || email;
    } else {
      return null;
    }
  } else {
    return null;
  }

  const newTenant = await db.insert(tenants).values({ name, email });
  const tenantId = newTenant[0].insertId;

  await db.insert(userTenants).values({
    userId: userId,
    tenantId: tenantId,
    role: "admin",
  });

  if (foundAccount) {
    await db.update(accounts).set({ tenantId }).where(eq(accounts.id, userId));
  }

  return tenantId;
}

export async function createTenant(data: {
  name: string;
  email: string;
  phone?: string;
  address?: string;
  cui?: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const result = await db.insert(tenants).values(data);
  return result;
}

export async function createCostCenter(data: {
  tenantId: number;
  name: string;
  address?: string;
  cui?: string;
  email?: string;
  phone?: string;
  city?: string;
  country?: string;
  categoryId?: number | null;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  return db.insert(costCenters).values(data);
}

export async function getCostCentersByTenant(tenantId: number) {
  const db = await getDb();
  if (!db) return [];

  return db
    .select()
    .from(costCenters)
    .where(eq(costCenters.tenantId, tenantId));
}

export async function getSubscriptionPlan(planId: number) {
  const db = await getDb();
  if (!db) return null;

  const result = await db
    .select()
    .from(subscriptionPlans)
    .where(eq(subscriptionPlans.id, planId))
    .limit(1);

  return result.length > 0 ? result[0] : null;
}

// TODO: add more feature queries here as your schema grows.

export async function updateCostCenter(
  id: number,
  tenantId: number,
  data: Partial<{
    name: string;
    address?: string;
    cui?: string;
    email?: string;
    phone?: string;
    city?: string;
    country?: string;
    categoryId?: number | null;
  }>
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  return db
    .update(costCenters)
    .set(data)
    .where(and(eq(costCenters.id, id), eq(costCenters.tenantId, tenantId)));
}

export async function deleteCostCenter(id: number, tenantId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  return db
    .delete(costCenters)
    .where(and(eq(costCenters.id, id), eq(costCenters.tenantId, tenantId)));
}

export async function getCostCenterById(id: number, tenantId: number) {
  const db = await getDb();
  if (!db) return null;

  const result = await db
    .select()
    .from(costCenters)
    .where(and(eq(costCenters.id, id), eq(costCenters.tenantId, tenantId)))
    .limit(1);

  return result.length > 0 ? result[0] : null;
}

// ─── In-memory fallback for local dev (no DATABASE_URL) ──────────────────────
type ClientRow = {
  id: number;
  tenantId: number;
  name: string;
  cui?: string;
  regCom?: string;
  tva?: number;
  address?: string;
  city?: string;
  country?: string;
  email?: string;
  phone?: string;
  currency?: string;
  sagaCode?: string;
  isSupplier?: number;
  totalInvoiced?: string;
  invoiceCount?: number;
  reInvoiceCount?: number;
  isActive?: number;
  createdAt: Date;
  updatedAt: Date;
};
let _memClients: ClientRow[] = [];
let _memClientSeq = 1;

const _clientAnafEnrichCooldown = new Map<number, number>();

// Client functions
export async function getClientsByTenant(tenantId: number) {
  const db = await getDb();
  if (!db)
    return _memClients.filter(c => c.tenantId === tenantId && c.isActive !== 0);

  const rows = await db.select().from(clients).where(eq(clients.tenantId, tenantId));

  // Auto-enrich missing official addresses from ANAF v9 for valid Romanian CUIs (at most once per 15 min per tenant)
  const now = Date.now();
  const lastRun = _clientAnafEnrichCooldown.get(tenantId) || 0;
  if (now - lastRun > 15 * 60 * 1000) {
    const missing = rows
      .map(r => {
        if (r.address && String(r.address).trim().length > 0) return null;
        const country = String(r.country || "RO").trim().toUpperCase();
        if (country && country !== "RO" && country !== "ROMANIA" && country !== "ROMÂNIA") {
          return null;
        }
        const raw = String(r.cui || "").trim().replace(/[\s.\-/]+/g, "");
        if (!raw) return null;
        const prefix = raw.match(/^([A-Za-z]{2,3})(.*)$/);
        if (prefix && prefix[1].toUpperCase() !== "RO") return null;
        const digits = raw.replace(/^RO/i, "");
        if (!/^\d{2,10}$/.test(digits)) return null;
        const num = Number(digits);
        if (!Number.isFinite(num) || num <= 0) return null;
        return { row: r, cuiNum: Math.trunc(num) };
      })
      .filter((x): x is { row: (typeof rows)[number]; cuiNum: number } => Boolean(x));

    if (missing.length > 0) {
      _clientAnafEnrichCooldown.set(tenantId, now);
      try {
        const today = new Date().toISOString().split("T")[0];
        const uniqueCuis = Array.from(new Set(missing.map(m => m.cuiNum))).slice(0, 100);
        const anafRes = await fetch(
          "https://webservicesp.anaf.ro/api/PlatitorTvaRest/v9/tva",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(uniqueCuis.map(cui => ({ cui, data: today }))),
            signal: AbortSignal.timeout(4500),
          }
        );
        if (anafRes.ok) {
          const data: any = await anafRes.json().catch(() => null);
          const foundList: any[] = Array.isArray(data?.found) ? data.found : [];
          const byCui = new Map<number, any>();
          for (const f of foundList) {
            const dg = f?.date_generale || f;
            const cNum = Number(dg?.cui);
            if (Number.isFinite(cNum) && cNum > 0) {
              byCui.set(Math.trunc(cNum), f);
            }
          }
          for (const item of missing) {
            const found = byCui.get(item.cuiNum);
            if (!found) continue;
            const dg = found.date_generale || found;
            const sediu = found.adresa_sediu_social;
            const adresa = String(
              dg?.adresa ||
                [sediu?.sdenumire_Strada, sediu?.snumar_Strada]
                  .filter(Boolean)
                  .join(" ") ||
                ""
            )
              .replace(/\s+,/g, ",")
              .replace(/\s{2,}/g, " ")
              .trim();
            if (!adresa) continue;
            const localitate = String(
              sediu?.sdenumire_Localitate || sediu?.sdenumire_Judet || dg?.judet || ""
            ).trim();
            const nrRegCom = String(dg?.nrRegCom || "").trim();

            const patch: Record<string, any> = { address: adresa };
            item.row.address = adresa;
            if (!item.row.city && localitate) {
              patch.city = localitate;
              item.row.city = localitate;
            }
            if (!item.row.regCom && nrRegCom) {
              patch.regCom = nrRegCom;
              item.row.regCom = nrRegCom;
            }
            await db
              .update(clients)
              .set(patch)
              .where(and(eq(clients.id, item.row.id), eq(clients.tenantId, tenantId)));
          }
        }
      } catch {
        // Non-blocking: return existing DB rows if ANAF is temporarily unreachable
      }
    }
  }

  return rows;
}

export async function createClient(data: {
  tenantId: number;
  name: string;
  cui?: string;
  sagaCode?: string;
  regCom?: string;
  tva?: boolean;
  address?: string;
  city?: string;
  country?: string;
  email?: string;
  phone?: string;
  currency?: string;
  isSupplier?: number;
}) {
  const db = await getDb();
  if (!db) {
    const row: ClientRow = {
      ...data,
      tva: data.tva ? 1 : 0,
      isSupplier: data.isSupplier ?? 0,
      id: _memClientSeq++,
      isActive: 1,
      totalInvoiced: "0.00",
      invoiceCount: 0,
      reInvoiceCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    _memClients.push(row);
    console.log(
      "[Dev] Client creat în memorie:",
      row.name,
      "| Total:",
      _memClients.length
    );
    return row;
  }
  return db.insert(clients).values({ ...data, tva: data.tva ? 1 : 0 });
}

export async function updateClient(
  id: number,
  tenantId: number,
  data: Partial<{
    name: string;
    cui: string;
    sagaCode: string;
    regCom: string;
    tva: boolean;
    address: string;
    city: string;
    country: string;
    email: string;
    phone: string;
    currency: string;
    isSupplier: number;
  }>
) {
  const { tva: rawTva, ...restData } = data as any;
  const tvaPatch = rawTva !== undefined ? { tva: rawTva ? 1 : 0 } : {};
  const db = await getDb();
  if (!db) {
    const idx = _memClients.findIndex(
      c => c.id === id && c.tenantId === tenantId
    );
    if (idx !== -1) {
      _memClients[idx] = {
        ..._memClients[idx],
        ...restData,
        ...tvaPatch,
        updatedAt: new Date(),
      };
    }
    return _memClients[idx];
  }
  return db
    .update(clients)
    .set({ ...restData, ...tvaPatch, updatedAt: new Date() })
    .where(and(eq(clients.id, id), eq(clients.tenantId, tenantId)));
}

export async function deleteClient(id: number, tenantId: number) {
  const db = await getDb();
  if (!db) {
    _memClients = _memClients.filter(
      c => !(c.id === id && c.tenantId === tenantId)
    );
    return { success: true };
  }
  return db
    .delete(clients)
    .where(and(eq(clients.id, id), eq(clients.tenantId, tenantId)));
}

export async function getClientById(id: number, tenantId: number) {
  const db = await getDb();
  if (!db)
    return (
      _memClients.find(c => c.id === id && c.tenantId === tenantId) ?? null
    );
  const result = await db
    .select()
    .from(clients)
    .where(and(eq(clients.id, id), eq(clients.tenantId, tenantId)))
    .limit(1);
  return result.length > 0 ? result[0] : null;
}

// ─── Leads / Trial Registrations ─────────────────────────────────────────────

export async function createLead(data: {
  name?: string;
  email: string;
  phone?: string;
  company?: string;
  message?: string;
  planId?: number;
  source?: string;
}) {
  const db = await getDb();
  if (!db) {
    console.warn("Database not available, skipping lead creation in DB:", data);
    return true; // Simulate success for local testing
  }
  return db.insert(leads).values(data);
}

export async function getAllLeads() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(leads).orderBy(desc(leads.createdAt));
}

export async function updateLeadStatus(
  id: number,
  status: "new" | "contacted" | "converted" | "lost"
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return db.update(leads).set({ status }).where(eq(leads.id, id));
}

export async function deleteLead(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return db.delete(leads).where(eq(leads.id, id));
}

// ─── Subscription Plans CRUD ─────────────────────────────────────────────────

export async function getAllSubscriptionPlans() {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(subscriptionPlans)
    .orderBy(subscriptionPlans.monthlyPrice);
}

export async function createSubscriptionPlan(data: {
  name: string;
  description?: string;
  monthlyPrice: number;
  maxCostCenters: number;
  maxUsers: number;
  features?: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return db.insert(subscriptionPlans).values({ ...data, isActive: 1 });
}

export async function updateSubscriptionPlan(
  id: number,
  data: Partial<{
    name: string;
    description: string;
    monthlyPrice: number;
    maxCostCenters: number;
    maxUsers: number;
    features: string;
    isActive: number;
  }>
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return db
    .update(subscriptionPlans)
    .set(data)
    .where(eq(subscriptionPlans.id, id));
}

export async function deleteSubscriptionPlan(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return db.delete(subscriptionPlans).where(eq(subscriptionPlans.id, id));
}

// ─── CMS Settings ─────────────────────────────────────────────────────────────

export async function getCmsSettings(group?: string) {
  const db = await getDb();
  if (!db) return [];
  if (group) {
    return db.select().from(cmsSettings).where(eq(cmsSettings.group, group));
  }
  return db.select().from(cmsSettings);
}

export async function upsertCmsSetting(
  key: string,
  value: string,
  label?: string,
  group?: string
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return db
    .insert(cmsSettings)
    .values({ key, value, label: label ?? key, group: group ?? "general" })
    .onDuplicateKeyUpdate({ set: { value } });
}

// ─── Admin Stats ──────────────────────────────────────────────────────────────

export async function getAdminStats() {
  const db = await getDb();
  if (!db)
    return { totalLeads: 0, newLeads: 0, totalTenants: 0, totalAccounts: 0 };

  const [leadsCount] = await db.select({ total: count() }).from(leads);
  const [newLeadsCount] = await db
    .select({ total: count() })
    .from(leads)
    .where(eq(leads.status, "new"));
  const [tenantsCount] = await db.select({ total: count() }).from(tenants);
  const [accountsCount] = await db.select({ total: count() }).from(accounts);

  return {
    totalLeads: leadsCount?.total ?? 0,
    newLeads: newLeadsCount?.total ?? 0,
    totalTenants: tenantsCount?.total ?? 0,
    totalAccounts: accountsCount?.total ?? 0,
  };
}

export async function getAllAccounts() {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      id: accounts.id,
      email: accounts.email,
      role: accounts.role,
      isActive: accounts.isActive,
      tenantId: accounts.tenantId,
      lastLoginAt: accounts.lastLoginAt,
      createdAt: accounts.createdAt,
    })
    .from(accounts)
    .orderBy(desc(accounts.createdAt));
}

export async function getAllTenants() {
  const db = await getDb();
  if (!db) return [];
  const rows = await db.select().from(tenants).orderBy(desc(tenants.createdAt));
  return rows.map(row => {
    if (!row.settings) return row;
    try {
      const s = JSON.parse(row.settings);
      delete s.accessPinHash;
      delete s.pinHash;
      if (s.sagaWebToken && String(s.sagaWebToken).trim()) {
        s.sagaWebToken = "••••••••";
      } else {
        delete s.sagaWebToken;
      }
      if (s.brevoApiKey && String(s.brevoApiKey).trim()) {
        s.brevoApiKey = "••••••••";
      } else {
        delete s.brevoApiKey;
      }
      if (s.accountantPortal && typeof s.accountantPortal === "object") {
        const {
          pinHash: _ignoredPin,
          token: _ignoredToken,
          ...safePortal
        } = s.accountantPortal;
        s.accountantPortal = safePortal;
      }
      return { ...row, settings: JSON.stringify(s) };
    } catch {
      return row;
    }
  });
}

export async function getAdminUserActivity() {
  const db = await getDb();
  if (!db) {
    return {
      summary: {
        totalUsers: 0,
        activeToday: 0,
        activeThisWeek: 0,
        inactive: 0,
        neverLoggedIn: 0,
        totalTenants: 0,
      },
      tenants: [],
      allUsers: [],
    };
  }

  const [allAccounts, allTenantsList, allUserTenants] = await Promise.all([
    db.select().from(accounts).orderBy(desc(accounts.lastLoginAt)),
    db.select().from(tenants).orderBy(desc(tenants.createdAt)),
    db.select().from(userTenants),
  ]);

  const now = new Date().getTime();
  const ONE_DAY = 24 * 60 * 60 * 1000;
  const SEVEN_DAYS = 7 * ONE_DAY;
  const THIRTY_DAYS = 30 * ONE_DAY;

  // Build a tenant map
  const tenantMap = new Map<number, any>();
  for (const t of allTenantsList) {
    tenantMap.set(t.id, {
      id: t.id,
      name: t.name,
      cui: t.cui,
      createdAt: t.createdAt,
      users: [],
      lastActiveAt: null as Date | null,
    });
  }

  // Account -> tenants mappings
  const accountTenantsMap = new Map<number, number[]>();
  for (const ut of allUserTenants) {
    const list = accountTenantsMap.get(ut.userId) || [];
    if (!list.includes(ut.tenantId)) {
      list.push(ut.tenantId);
    }
    accountTenantsMap.set(ut.userId, list);
  }

  let activeToday = 0;
  let activeThisWeek = 0;
  let inactive = 0;
  let neverLoggedIn = 0;

  const enrichedUsers = allAccounts.map(acc => {
    let activityStatus: "today" | "week" | "month" | "inactive" | "never" = "never";
    let diffDays: number | null = null;

    if (acc.lastLoginAt) {
      const diffMs = now - new Date(acc.lastLoginAt).getTime();
      diffDays = Math.floor(diffMs / ONE_DAY);
      if (diffMs <= ONE_DAY) {
        activityStatus = "today";
        activeToday++;
      } else if (diffMs <= SEVEN_DAYS) {
        activityStatus = "week";
        activeThisWeek++;
      } else if (diffMs <= THIRTY_DAYS) {
        activityStatus = "month";
      } else {
        activityStatus = "inactive";
        inactive++;
      }
    } else {
      activityStatus = "never";
      neverLoggedIn++;
    }

    // Resolve tenant IDs
    let tenantIds = accountTenantsMap.get(acc.id) || [];
    if (tenantIds.length === 0 && acc.tenantId) {
      tenantIds = [acc.tenantId];
    }

    const tenantNames = tenantIds
      .map(tid => tenantMap.get(tid)?.name)
      .filter(Boolean);

    const userObj = {
      id: acc.id,
      email: acc.email,
      role: acc.role,
      isActive: acc.isActive,
      phone: acc.phone,
      lastLoginAt: acc.lastLoginAt,
      createdAt: acc.createdAt,
      activityStatus,
      diffDays,
      tenantIds,
      tenantNames,
      primaryTenantName: tenantNames[0] || "Fără companie",
    };

    // Push into tenant users list
    for (const tid of tenantIds) {
      const t = tenantMap.get(tid);
      if (t) {
        t.users.push(userObj);
        if (acc.lastLoginAt) {
          if (!t.lastActiveAt || new Date(acc.lastLoginAt) > new Date(t.lastActiveAt)) {
            t.lastActiveAt = acc.lastLoginAt;
          }
        }
      }
    }

    return userObj;
  });

  const tenantsArray = Array.from(tenantMap.values()).map(t => ({
    ...t,
    usersCount: t.users.length,
    activeUsersCount: t.users.filter((u: any) => u.activityStatus === "today" || u.activityStatus === "week").length,
  }));

  return {
    summary: {
      totalUsers: allAccounts.length,
      activeToday,
      activeThisWeek,
      inactive,
      neverLoggedIn,
      totalTenants: allTenantsList.length,
    },
    tenants: tenantsArray,
    allUsers: enrichedUsers,
  };
}

// ─── Page Visits ──────────────────────────────────────────────────────────────

export async function recordPageVisit(data: {
  path: string;
  referrer?: string;
  userAgent?: string;
  ip?: string;
}) {
  const db = await getDb();
  if (!db) return;
  return db.insert(pageVisits).values(data);
}

export async function getPageVisitStats() {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      path: pageVisits.path,
      visits: count(),
    })
    .from(pageVisits)
    .groupBy(pageVisits.path)
    .orderBy(desc(count()));
}

// ─── Modules & Module Pricing ─────────────────────────────────────────────────

export async function getAllModules() {
  const db = await getDb();
  if (!db) return [];
  return db.select().from(modules).orderBy(modules.sortOrder);
}

export async function getActiveModulesWithPricing() {
  const db = await getDb();
  if (!db) return [];
  const mods = await db
    .select()
    .from(modules)
    .where(eq(modules.isActive, 1))
    .orderBy(modules.sortOrder);
  const prices = await db
    .select()
    .from(modulePricing)
    .where(eq(modulePricing.isActive, 1));
  return mods.map(m => ({
    ...m,
    pricing: prices.filter(p => p.moduleId === m.id),
  }));
}

export async function upsertModule(data: {
  id?: number;
  slug: string;
  name: string;
  description?: string;
  icon?: string;
  color?: string;
  isCombo?: number;
  comboModules?: string;
  sortOrder?: number;
  isActive?: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  if (data.id) {
    const { id, ...rest } = data;
    return db.update(modules).set(rest).where(eq(modules.id, id));
  }
  return db.insert(modules).values(data);
}

export async function deleteModule(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db.delete(modulePricing).where(eq(modulePricing.moduleId, id));
  return db.delete(modules).where(eq(modules.id, id));
}

export async function upsertModulePricing(data: {
  id?: number;
  moduleId: number;
  currency: string;
  monthlyPrice: string;
  yearlyPrice?: string;
  trialDays?: number;
  isActive?: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  if (data.id) {
    const { id, ...rest } = data;
    return db.update(modulePricing).set(rest).where(eq(modulePricing.id, id));
  }
  return db.insert(modulePricing).values(data);
}

export async function deleteModulePricing(id: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  return db.delete(modulePricing).where(eq(modulePricing.id, id));
}

// ─── Re-Invoices ─────────────────────────────────────────────────────────────

export async function getNextReInvoiceNumber(
  tenantId: number
): Promise<string> {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const year = new Date().getFullYear();
  const prefix = `RF-${year}-`;
  const rows = await db
    .select({ number: reInvoices.number })
    .from(reInvoices)
    .where(
      and(
        eq(reInvoices.tenantId, tenantId),
        like(reInvoices.number, `${prefix}%`)
      )
    );
  let maxSeq = 0;
  for (const r of rows) {
    const suffix = String(r.number || "").slice(prefix.length);
    const m = suffix.match(/^(\d+)/);
    if (m) {
      const num = parseInt(m[1], 10);
      if (Number.isFinite(num) && num > maxSeq) maxSeq = num;
    }
  }
  const seq = String(maxSeq + 1).padStart(4, "0");
  return `${prefix}${seq}`;
}

// ─── In-memory fallback pentru Re-Facturi (local dev fără DB) ───────────────
type ReInvoiceRow = any;
let _memReInvoices: ReInvoiceRow[] = [];
let _memReInvoiceSeq = 1;

export async function createReInvoice(data: {
  tenantId: number;
  number: string;
  sourceInvoiceId?: string;
  sourceInvoiceNumber?: string;
  sourceSupplierName?: string;
  clientId?: number;
  clientName: string;
  clientCUI?: string;
  clientAddress?: string;
  clientCity?: string;
  clientEmail?: string;
  clientPhone?: string;
  issueDate: string;
  dueDate?: string;
  subtotal: number;
  totalVAT: number;
  total: number;
  currency: string;
  status: "draft" | "sent" | "paid" | "overdue" | "cancelled";
  notes?: string;
  lines: Array<{
    description: string;
    quantity: number;
    originalUnitPrice?: number;
    unitPrice: number;
    unit?: string;
    vatRate?: number;
    markupPercent?: number;
    total: number;
    lineOrder: number;
  }>;
}) {
  const db = await getDb();
  if (!db) {
    const id = _memReInvoiceSeq++;
    const row = { ...data, id, createdAt: new Date(), updatedAt: new Date() };
    _memReInvoices.push(row);
    console.log("[Dev] Re-Factură creată în memorie:", data.number);
    return { id, number: data.number };
  }
  const { lines, sourceInvoiceIds, ...header } = data as any;

  let finalLines = lines;
  let devizNum = "";
  let hasDeviz = false;

  const catalogLines = finalLines.filter((l: any) => l.devizType);
  const normalLines = finalLines.filter((l: any) => !l.devizType);

  if (catalogLines.length > 0) {
    hasDeviz = true;
    const baseVat = catalogLines[0]?.vatPercent ?? catalogLines[0]?.vatRate ?? 21;
    const laborTotal = Math.round(
      catalogLines.reduce(
        (sum: number, l: any) => sum + Number(l.quantity) * Number(l.unitPrice),
        0
      ) * 100
    ) / 100;

    normalLines.push({
      description: `Manoperă și materiale conform deviz`,
      quantity: 1,
      unitPrice: laborTotal,
      vatRate: baseVat,
      markupPercent: 0,
      originalUnitPrice: laborTotal,
      total: laborTotal.toFixed(2),
      lineOrder: 9999,
    });
  }

  finalLines = normalLines;

  let tSubtotal = 0;
  let tVat = 0;
  finalLines.forEach((l: any) => {
    const lineVatRate = Number(l.vatPercent ?? l.vatRate ?? 21);
    const rowTotal = Math.round(Number(l.quantity) * Number(l.unitPrice) * 100) / 100;
    const rowVat = Math.round(rowTotal * (lineVatRate / 100) * 100) / 100;
    tSubtotal += rowTotal;
    tVat += rowVat;
  });
  tSubtotal = Math.round(tSubtotal * 100) / 100;
  tVat = Math.round(tVat * 100) / 100;
  const tTotal = Math.round((tSubtotal + tVat) * 100) / 100;

  const [result] = await db.insert(reInvoices).values({
    ...header,
    subtotal: tSubtotal.toFixed(2) as any,
    totalVAT: tVat.toFixed(2) as any,
    total: tTotal.toFixed(2) as any,
  });

  const reInvoiceId = (result as any).insertId as number;

  if (hasDeviz) {
    const { devize, devizeLines, bonuriConsum, bonuriConsumLines } =
      await import("../drizzle/schema");
    devizNum = `DEV-RF-${reInvoiceId}`;
    let tMat = 0;
    let tLab = 0;
    let tTot = 0;
    for (const cl of catalogLines) {
      const lTot = Math.round(Number(cl.quantity) * Number(cl.unitPrice) * 100) / 100;
      tTot += lTot;
      if (cl.devizType === "MATERIAL") tMat += lTot;
      else if (
        cl.devizType === "MANOPERA" ||
        cl.devizType === "NORMA" ||
        cl.devizType === "UTILAJ"
      )
        tLab += lTot;
    }

    const [dRes] = await db.insert(devize).values({
      tenantId: header.tenantId,
      number: devizNum,
      date: new Date(),
      invoiceId: reInvoiceId,
      totalMaterials: tMat.toFixed(2),
      totalLabor: tLab.toFixed(2),
      total: tTot.toFixed(2),
      status: "final",
    });

    await db.insert(devizeLines).values(
      catalogLines.map((cl: any, i: number) => ({
        devizId: dRes.insertId as number,
        type: cl.devizType as "MATERIAL" | "MANOPERA" | "UTILAJ" | "NORMA",
        code: cl.devizCode,
        description: cl.description,
        quantity: String(cl.quantity),
        unitPrice: Number(cl.unitPrice).toFixed(2),
        total: (Math.round(Number(cl.quantity) * Number(cl.unitPrice) * 100) / 100).toFixed(2),
        lineOrder: i,
      }))
    );

    const matLines = catalogLines.filter(
      (l: any) => l.devizType === "MATERIAL"
    );
    if (matLines.length > 0) {
      const [bRes] = await db.insert(bonuriConsum).values({
        tenantId: header.tenantId,
        devizId: dRes.insertId as number,
        number: `BC-RF-${reInvoiceId}`,
        date: new Date(),
        status: "final",
      });
      await db.insert(bonuriConsumLines).values(
        matLines.map(
          (ml: any, i: number) =>
            ({
              bonId: bRes.insertId as number,
              materialCode: ml.devizCode,
              description: ml.description,
              quantity: String(ml.quantity),
              unitPrice: Number(ml.unitPrice).toFixed(2),
              total: (Math.round(Number(ml.quantity) * Number(ml.unitPrice) * 100) / 100).toFixed(2),
              lineOrder: i,
            }) as any
        )
      );
    }

    const lToModify = finalLines.find(
      (l: any) => l.description === "Manoperă și materiale conform deviz"
    );
    if (lToModify) {
      lToModify.description = `Manoperă și materiale conform deviz ${devizNum}`;
    }
  }

  if (finalLines.length > 0) {
    await db.insert(reInvoiceLines).values(
      finalLines.map((l: any, i: number) => ({
        reInvoiceId,
        description: l.description,
        quantity: l.quantity.toString() as any,
        originalUnitPrice:
          l.originalUnitPrice !== undefined
            ? Number(l.originalUnitPrice).toFixed(2)
            : (undefined as any),
        unitPrice: Number(l.unitPrice).toFixed(2) as any,
        unit: l.unit ?? "buc",
        vatRate: (l.vatPercent ?? l.vatRate ?? 21).toString() as any,
        markupPercent: l.markupPercent?.toString() as any,
        total: (
          Math.round(Number(l.quantity) * Number(l.unitPrice) * 100) / 100
        ).toFixed(2) as any,
        lineOrder: l.lineOrder ?? i,
      }))
    );
  }
  return { id: reInvoiceId, number: header.number };
}

const { rawXml: _omitReInvoiceRawXml, ...reInvoicesListColumns } =
  getTableColumns(reInvoices);
const { rawXml: _omitInvoiceArchiveRawXml, ...invoiceArchiveListColumns } =
  getTableColumns(invoiceArchive);

export async function getReInvoicesByTenant(tenantId: number) {
  const db = await getDb();
  if (!db) return _memReInvoices.filter(r => r.tenantId === tenantId);
  const { getTenantBankReconciliationMaps } = await import("./bankInvoiceReconciliation");
  const { byInvoiceKey } = await getTenantBankReconciliationMaps(db, tenantId);
  const items = await db
    .select(reInvoicesListColumns)
    .from(reInvoices)
    .where(eq(reInvoices.tenantId, tenantId))
    .orderBy(desc(reInvoices.createdAt));

  if (items.length === 0) return [];

  const itemIds = items.map(i => i.id);
  const lines = await db
    .select()
    .from(reInvoiceLines)
    .where(inArray(reInvoiceLines.reInvoiceId, itemIds));

  const linesMap = new Map<number, string[]>();
  for (const l of lines) {
    if (!linesMap.has(l.reInvoiceId)) linesMap.set(l.reInvoiceId, []);
    linesMap.get(l.reInvoiceId)!.push(l.description);
  }

  return items.map(item => ({
    ...item,
    itemsText: (linesMap.get(item.id) || []).join(" "),
    bankPayment:
      item.status === "paid" ? byInvoiceKey.get(`reinvoice:${item.id}`) || null : null,
  }));
}

export async function getReInvoiceById(id: number, tenantId: number) {
  const db = await getDb();
  if (!db)
    return (
      _memReInvoices.find(r => r.id === id && r.tenantId === tenantId) ?? null
    );
  const { getTenantBankReconciliationMaps } = await import("./bankInvoiceReconciliation");
  const { byInvoiceKey } = await getTenantBankReconciliationMaps(db, tenantId);
  const [inv] = await db
    .select()
    .from(reInvoices)
    .where(and(eq(reInvoices.id, id), eq(reInvoices.tenantId, tenantId)));
  if (!inv) return null;
  const lines = await db
    .select()
    .from(reInvoiceLines)
    .where(eq(reInvoiceLines.reInvoiceId, id))
    .orderBy(reInvoiceLines.lineOrder);
  return {
    ...inv,
    lines,
    bankPayment:
      inv.status === "paid" ? byInvoiceKey.get(`reinvoice:${inv.id}`) || null : null,
  };
}

// ─── Integrations ──────────────────────────────────────────────────────────────

export async function getIntegrations(tenantId: number) {
  const db = await getDb();
  if (!db) return [];
  return db
    .select()
    .from(integrations)
    .where(eq(integrations.tenantId, tenantId));
}

export async function upsertIntegration(
  tenantId: number,
  provider: "smartbill" | "spv" | "oblio",
  data: {
    apiKey?: string;
    apiSecret?: string;
    tokenExpiresAt?: Date;
    status?: "active" | "inactive" | "error";
  }
) {
  const db = await getDb();
  if (!db) return;

  const [existing] = await db
    .select()
    .from(integrations)
    .where(
      and(
        eq(integrations.tenantId, tenantId),
        eq(integrations.provider, provider)
      )
    );

  if (existing) {
    return db
      .update(integrations)
      .set({ ...data })
      .where(eq(integrations.id, existing.id));
  } else {
    return db
      .insert(integrations)
      .values({ tenantId, provider, ...data, status: data.status || "active" });
  }
}

export async function updateReInvoiceStatus(
  id: number,
  tenantId: number,
  status: "draft" | "sent" | "paid" | "overdue" | "cancelled"
) {
  const db = await getDb();
  if (!db) {
    const r = _memReInvoices.find(r => r.id === id && r.tenantId === tenantId);
    if (r) r.status = status;
    return r;
  }
  const { handleManualInvoiceStatusOverride } = await import("./bankInvoiceReconciliation");
  await handleManualInvoiceStatusOverride(db, tenantId, "reinvoice", id, status);
  return db
    .update(reInvoices)
    .set({ status })
    .where(and(eq(reInvoices.id, id), eq(reInvoices.tenantId, tenantId)));
}

export async function deleteReInvoice(id: number, tenantId: number) {
  const db = await getDb();
  if (!db) {
    _memReInvoices = _memReInvoices.filter(
      r => !(r.id === id && r.tenantId === tenantId)
    );
    return { success: true };
  }
  const [existing] = await db
    .select({
      id: reInvoices.id,
      spvStatus: reInvoices.spvStatus,
      spvIndex: reInvoices.spvIndex,
    })
    .from(reInvoices)
    .where(and(eq(reInvoices.id, id), eq(reInvoices.tenantId, tenantId)))
    .limit(1);
  if (!existing) {
    return { success: false };
  }
  if (existing.spvStatus === "validat" || Boolean(existing.spvIndex)) {
    throw new Error(
      "Nu puteți șterge o re-factură deja transmisă și validată în SPV ANAF. Emiteți o factură storno."
    );
  }
  const { devize, devizeLines, bonuriConsum, bonuriConsumLines } =
    await import("../drizzle/schema");
  const rfDevize = await db
    .select({ id: devize.id })
    .from(devize)
    .where(
      and(
        eq(devize.tenantId, tenantId),
        eq(devize.invoiceId, id),
        like(devize.number, "DEV-RF-%")
      )
    );
  if (rfDevize.length > 0) {
    const devIds = rfDevize.map(d => d.id);
    const rfBonuri = await db
      .select({ id: bonuriConsum.id })
      .from(bonuriConsum)
      .where(
        and(
          eq(bonuriConsum.tenantId, tenantId),
          inArray(bonuriConsum.devizId, devIds),
          like(bonuriConsum.number, "BC-RF-%")
        )
      );
    if (rfBonuri.length > 0) {
      await db
        .delete(bonuriConsumLines)
        .where(inArray(bonuriConsumLines.bonId, rfBonuri.map(b => b.id)));
      await db
        .delete(bonuriConsum)
        .where(
          and(
            eq(bonuriConsum.tenantId, tenantId),
            inArray(bonuriConsum.id, rfBonuri.map(b => b.id))
          )
        );
    }
    await db.delete(devizeLines).where(inArray(devizeLines.devizId, devIds));
    await db
      .delete(devize)
      .where(and(eq(devize.tenantId, tenantId), inArray(devize.id, devIds)));
  }
  await db.delete(reInvoiceLines).where(eq(reInvoiceLines.reInvoiceId, id));
  return db
    .delete(reInvoices)
    .where(and(eq(reInvoices.id, id), eq(reInvoices.tenantId, tenantId)));
}

// ─── Invoice Archive helpers ──────────────────────────────────────────────────

export async function getInvoiceArchiveList(
  tenantId: number,
  filters?: {
    source?: string;
    status?: string;
    search?: string;
    limit?: number;
    offset?: number;
  }
) {
  const db = await getDb();
  if (!db) return { items: [], total: 0 };
  const { getTenantBankReconciliationMaps } = await import("./bankInvoiceReconciliation");
  const { byInvoiceKey } = await getTenantBankReconciliationMaps(db, tenantId);
  const limit = filters?.limit ?? 5000;
  const offset = filters?.offset ?? 0;

  const conditions: any[] = [eq(invoiceArchive.tenantId, tenantId)];
  if (filters?.source && filters.source !== "all") {
    conditions.push(eq(invoiceArchive.source, filters.source as any));
  }
  if (filters?.status && filters.status !== "all") {
    conditions.push(eq(invoiceArchive.status, filters.status as any));
  }
  if (filters?.search && filters.search.trim()) {
    const q = `%${filters.search.trim()}%`;
    conditions.push(
      or(
        like(invoiceArchive.invoiceNumber, q),
        like(invoiceArchive.supplierName, q),
        like(invoiceArchive.supplierCUI, q),
        like(invoiceArchive.fileName, q),
        like(invoiceArchive.notes, q)
      )
    );
  }

  const items = await db
    .select(invoiceArchiveListColumns)
    .from(invoiceArchive)
    .where(and(...conditions))
    .orderBy(desc(invoiceArchive.createdAt))
    .limit(limit)
    .offset(offset);

  let itemsWithLines = items.map(item => ({ ...item, itemsText: "", nirStatus: "none" }));
  if (items.length > 0) {
    const itemIds = items.map(i => i.id);
    const lines = await db
      .select()
      .from(invoiceArchiveLines)
      .where(inArray(invoiceArchiveLines.invoiceArchiveId, itemIds));

    // Get NIRs and NIR lines to calculate NIR status
    const { nir, nirLines } = await import("../drizzle/schema");
    const nirs = await db
      .select({ id: nir.id, invoiceArchiveId: nir.invoiceArchiveId, nirNumber: nir.nirNumber })
      .from(nir)
      .where(and(inArray(nir.invoiceArchiveId, itemIds), eq(nir.tenantId, tenantId)));

    const nirInfoMap = new Map<number, { id: number; nirNumber: string }>();
    for (const n of nirs) {
      if (n.invoiceArchiveId && !nirInfoMap.has(n.invoiceArchiveId)) {
        nirInfoMap.set(n.invoiceArchiveId, { id: n.id, nirNumber: n.nirNumber });
      }
    }

    const nirIds = nirs.map(n => n.id);
    let allNirLines: any[] = [];
    if (nirIds.length > 0) {
      allNirLines = await db
        .select()
        .from(nirLines)
        .where(inArray(nirLines.nirId, nirIds));
    }

    const linesMap = new Map<number, string[]>();
    const invoiceQtyMap = new Map<number, number>(); // Total qty per invoice
    const nirQtyMap = new Map<number, number>(); // Received qty per invoice

    for (const l of lines) {
      if (!linesMap.has(l.invoiceArchiveId))
        linesMap.set(l.invoiceArchiveId, []);
      linesMap.get(l.invoiceArchiveId)!.push(l.description);

      invoiceQtyMap.set(
        l.invoiceArchiveId,
        (invoiceQtyMap.get(l.invoiceArchiveId) || 0) + parseFloat(String(l.quantity || "0"))
      );
    }

    // Map NIR lines to invoices
    const nirToInvoice = new Map(nirs.map(n => [n.id, n.invoiceArchiveId]));
    for (const nl of allNirLines) {
      const invId = nirToInvoice.get(nl.nirId);
      if (invId) {
        nirQtyMap.set(
          invId,
          (nirQtyMap.get(invId) || 0) + parseFloat(String(nl.cantitateReceptionata || "0"))
        );
      }
    }

    itemsWithLines = items.map(item => {
      const totalQty = invoiceQtyMap.get(item.id) || 0;
      const receivedQty = nirQtyMap.get(item.id) || 0;
      let nirStatus = "none";
      if (receivedQty > 0) {
        nirStatus = receivedQty >= totalQty - 0.001 ? "full" : "partial";
      }
      const nirInfo = nirInfoMap.get(item.id);

      return {
        ...item,
        itemsText: (linesMap.get(item.id) || []).join(" "),
        nirStatus: nirInfo ? (nirStatus === "none" ? "full" : nirStatus) : nirStatus,
        nirId: nirInfo?.id || null,
        nirNumber: nirInfo?.nirNumber || null,
        bankPayment:
          item.status === "processed" || item.status === "refactured"
            ? byInvoiceKey.get(`archive:${item.id}`) || null
            : null,
      };
    });
  }

  const [{ total }] = await db
    .select({ total: count() })
    .from(invoiceArchive)
    .where(and(...conditions));

  return { items: itemsWithLines, total };
}

export async function createInvoiceArchiveEntry(data: InsertInvoiceArchive) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  let effectiveStatus = data.status;
  if (
    (!effectiveStatus || effectiveStatus === "pending") &&
    (data.direction || "in") === "in" &&
    data.rawXml
  ) {
    try {
      const { isPrepaidOrCardPaidReceivedXml } = await import("./bankInvoiceReconciliation");
      if (
        isPrepaidOrCardPaidReceivedXml({
          rawXml: data.rawXml,
          invoiceNumber: data.invoiceNumber,
          supplierCui: data.supplierCUI,
          issueDate: data.issueDate,
          dueDate: data.dueDate,
        })
      ) {
        effectiveStatus = "processed";
      }
    } catch {}
  }
  const [result] = await db.insert(invoiceArchive).values({
    ...data,
    ...(effectiveStatus ? { status: effectiveStatus } : {}),
  });
  const id = (result as any).insertId;
  
  if (data.rawXml) {
    try {
      const { XMLParser } = await import("fast-xml-parser");
      const parser = new XMLParser({ numberParseOptions: { leadingZeros: false, hex: false, eNotation: false }, ignoreAttributes: false });
      const parsed = parser.parse(data.rawXml);
      const invoiceObj = parsed.Invoice || parsed.CreditNote || parsed["ubl:Invoice"] || parsed["ubl:CreditNote"] || parsed.Factura;
      const isCreditNote = !!(
        parsed.CreditNote ||
        parsed["ubl:CreditNote"] ||
        invoiceObj?.["cbc:CreditNoteTypeCode"] ||
        invoiceObj?.["CreditNoteTypeCode"] ||
        String(invoiceObj?.["cbc:InvoiceTypeCode"] || invoiceObj?.["InvoiceTypeCode"] || "").trim() === "381"
      );
      
      if (invoiceObj) {
        let xmlLines = invoiceObj["cac:InvoiceLine"] || invoiceObj["cac:CreditNoteLine"] || invoiceObj["InvoiceLine"] || invoiceObj["CreditNoteLine"] || [];
        if (!Array.isArray(xmlLines)) xmlLines = [xmlLines];

        if (xmlLines.length > 0) {
          const linesToInsert = xmlLines.map((line: any) => {
            const item = line["cac:Item"] || line["Item"];
            const price = line["cac:Price"] || line["Price"];
            const description = item?.["cbc:Name"] || item?.["Name"] || item?.["cbc:Description"] || item?.["Description"] || "Articol";
            let qty = parseFloat(
              line["cbc:InvoicedQuantity"]?.["#text"] ||
              line["cbc:InvoicedQuantity"] ||
              line["InvoicedQuantity"]?.["#text"] ||
              line["InvoicedQuantity"] ||
              line["cbc:CreditedQuantity"]?.["#text"] ||
              line["cbc:CreditedQuantity"] ||
              line["CreditedQuantity"]?.["#text"] ||
              line["CreditedQuantity"] ||
              "1"
            );
            if (isNaN(qty)) qty = 1;
            if (isCreditNote && qty > 0) qty = -qty;

            let unitPrice = parseFloat(
              price?.["cbc:PriceAmount"]?.["#text"] ||
              price?.["cbc:PriceAmount"] ||
              price?.["PriceAmount"]?.["#text"] ||
              price?.["PriceAmount"] ||
              "0"
            );
            if (isNaN(unitPrice)) unitPrice = 0;
            const unit =
              line["cbc:InvoicedQuantity"]?.["@_unitCode"] ||
              line["InvoicedQuantity"]?.["@_unitCode"] ||
              line["cbc:CreditedQuantity"]?.["@_unitCode"] ||
              line["CreditedQuantity"]?.["@_unitCode"] ||
              "buc";
            let lineTotal = parseFloat(
              line["cbc:LineExtensionAmount"]?.["#text"] ||
              line["cbc:LineExtensionAmount"] ||
              line["LineExtensionAmount"]?.["#text"] ||
              line["LineExtensionAmount"] ||
              String(Math.abs(qty) * unitPrice)
            );
            if (isNaN(lineTotal)) lineTotal = 0;
            if (isCreditNote && lineTotal > 0) lineTotal = -lineTotal;

            let vatRate = 0;
            {
              let taxCat = item?.["cac:ClassifiedTaxCategory"];
              if (Array.isArray(taxCat)) taxCat = taxCat[0];
              const pctNode = taxCat?.["cbc:Percent"];
              const pctRaw =
                pctNode !== null && typeof pctNode === "object"
                  ? pctNode["#text"]
                  : pctNode;
              const pct = parseFloat(String(pctRaw));
              vatRate = isNaN(pct) ? 0 : pct;
            }

            return {
              invoiceArchiveId: id,
              description: String(description),
              quantity: String(qty) as any,
              unitPrice: String(unitPrice) as any,
              unit: String(unit),
              vatRate: String(vatRate) as any,
              total: String(lineTotal) as any,
              currency: data.currency || "RON",
            };
          });
          
          const { invoiceArchiveLines } = await import("../drizzle/schema");
          await db.insert(invoiceArchiveLines).values(linesToInsert);
        }
      }
    } catch (e) {
      console.warn("Failed to extract lines from manual XML upload:", e);
    }
  } else if (data.total !== undefined && data.total !== null && String(data.total).trim() !== "") {
    try {
      const grossVal = parseFloat(String(data.total));
      const vatVal = parseFloat(String(data.totalVAT || "0"));
      if (!isNaN(grossVal) && grossVal !== 0) {
        const isNeg = grossVal < 0;
        const netBase = Math.round((grossVal - (isNaN(vatVal) ? 0 : vatVal)) * 100) / 100;
        const computedVatPct =
          netBase !== 0 && !isNaN(vatVal) && vatVal !== 0
            ? Math.max(0, Math.round((Math.abs(vatVal) / Math.abs(netBase)) * 10000) / 100)
            : 0;
        const lineDesc =
          (data.notes && String(data.notes).trim().slice(0, 250)) ||
          (data.supplierName ? `Servicii / Achiziție — ${data.supplierName}` : null) ||
          (data.invoiceNumber ? `Factură ${data.invoiceNumber}` : "Factură externă");
        await db.insert(invoiceArchiveLines).values([
          {
            invoiceArchiveId: id,
            description: lineDesc,
            quantity: (isNeg ? "-1" : "1") as any,
            unitPrice: String(Math.abs(netBase)) as any,
            unit: "buc",
            vatRate: String(computedVatPct) as any,
            total: String(netBase) as any,
            currency: (data.currency || "RON").slice(0, 3).toUpperCase(),
          },
        ]);
      }
    } catch (e) {
      console.warn("Failed to create summary line for manual invoice:", e);
    }
  }
  
  if (data.tenantId) {
    const { reconcileTenantBankTransactions } = await import("./bankInvoiceReconciliation");
    await reconcileTenantBankTransactions(db, data.tenantId).catch(() => {});
  }

  const [entry] = await db
    .select()
    .from(invoiceArchive)
    .where(eq(invoiceArchive.id, id));
  return entry;
}

export async function getInvoiceArchiveById(id: number, tenantId: number) {
  const db = await getDb();
  if (!db) return null;
  const { getTenantBankReconciliationMaps } = await import("./bankInvoiceReconciliation");
  const { byInvoiceKey } = await getTenantBankReconciliationMaps(db, tenantId);
  const [entry] = await db
    .select()
    .from(invoiceArchive)
    .where(
      and(eq(invoiceArchive.id, id), eq(invoiceArchive.tenantId, tenantId))
    );
  if (!entry) return null;
  const lines = await db
    .select()
    .from(invoiceArchiveLines)
    .where(eq(invoiceArchiveLines.invoiceArchiveId, id));

  // Compute cantitate deja NIRata
  const { nir, nirLines } = await import("../drizzle/schema");
  const existingNirs = await db
    .select({ id: nir.id })
    .from(nir)
    .where(and(eq(nir.invoiceArchiveId, id), eq(nir.tenantId, tenantId)));

  const nirIds = existingNirs.map(n => n.id);
  let allNirLines: any[] = [];
  if (nirIds.length > 0) {
    allNirLines = await db
      .select()
      .from(nirLines)
      .where(inArray(nirLines.nirId, nirIds));
  }

  const receivedMap = new Map<string, number>();
  for (const nl of allNirLines) {
    const qty = parseFloat(String(nl.cantitateReceptionata || "0"));
    const desc = nl.description || "";
    receivedMap.set(desc, (receivedMap.get(desc) || 0) + qty);
  }

  const isCreditNote = !!(
    (entry.rawXml && (
      entry.rawXml.includes("<CreditNote") ||
      entry.rawXml.includes(":CreditNote") ||
      entry.rawXml.includes("CreditNoteLine") ||
      entry.rawXml.includes("<cbc:InvoiceTypeCode>381</cbc:InvoiceTypeCode>") ||
      entry.rawXml.includes("<InvoiceTypeCode>381</InvoiceTypeCode>")
    )) ||
    (entry.notes && /storno|credit\s*note/i.test(entry.notes)) ||
    parseFloat(entry.total || "0") < 0
  );

  const linesWithReceived = lines.map(l => {
    let q = parseFloat(String(l.quantity || "1"));
    let tot = parseFloat(String(l.total || "0"));
    if (isCreditNote) {
      if (q > 0) q = -q;
      if (tot > 0) tot = -tot;
    }
    return {
      ...l,
      quantity: String(q),
      total: String(tot),
      receivedQuantity: receivedMap.get(l.description || "") || 0,
    };
  });

  let adjustedTotal = entry.total;
  let adjustedTotalVAT = entry.totalVAT;
  if (isCreditNote) {
    if (parseFloat(entry.total || "0") > 0) adjustedTotal = (-Math.abs(parseFloat(entry.total || "0"))).toFixed(2);
    if (parseFloat(entry.totalVAT || "0") > 0) adjustedTotalVAT = (-Math.abs(parseFloat(entry.totalVAT || "0"))).toFixed(2);
  }

  const bankPayment =
    entry.status === "processed" || entry.status === "refactured"
      ? byInvoiceKey.get(`archive:${entry.id}`) || null
      : null;

  return {
    ...entry,
    total: adjustedTotal,
    totalVAT: adjustedTotalVAT,
    isCreditNote,
    lines: linesWithReceived,
    bankPayment,
  } as any;
}

export async function getInvoiceArchiveByIds(ids: number[], tenantId: number) {
  if (!ids || ids.length === 0) return [];
  const db = await getDb();
  if (!db) return [];
  const entries = await db
    .select()
    .from(invoiceArchive)
    .where(
      and(
        inArray(invoiceArchive.id, ids),
        eq(invoiceArchive.tenantId, tenantId)
      )
    );
  if (entries.length === 0) return [];
  const ownedIds = entries.map(e => e.id);
  const lines = await db
    .select()
    .from(invoiceArchiveLines)
    .where(inArray(invoiceArchiveLines.invoiceArchiveId, ownedIds));

  return entries.map(entry => ({
    ...entry,
    lines: lines.filter(l => l.invoiceArchiveId === entry.id),
  }));
}

export async function updateInvoiceArchiveEntry(
  id: number,
  tenantId: number,
  data: Partial<InsertInvoiceArchive>
) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  if (data.status) {
    const { handleManualInvoiceStatusOverride } = await import("./bankInvoiceReconciliation");
    await handleManualInvoiceStatusOverride(db, tenantId, "archive", id, data.status);
  }
  await db
    .update(invoiceArchive)
    .set(data)
    .where(
      and(eq(invoiceArchive.id, id), eq(invoiceArchive.tenantId, tenantId))
    );
  if (!data.status && (data.total !== undefined || data.invoiceNumber !== undefined || data.currency !== undefined)) {
    const { reconcileTenantBankTransactions } = await import("./bankInvoiceReconciliation");
    await reconcileTenantBankTransactions(db, tenantId).catch(() => {});
  }
  return getInvoiceArchiveById(id, tenantId);
}

export async function deleteInvoiceArchiveEntry(id: number, tenantId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [owned] = await db
    .select({ id: invoiceArchive.id })
    .from(invoiceArchive)
    .where(
      and(eq(invoiceArchive.id, id), eq(invoiceArchive.tenantId, tenantId))
    )
    .limit(1);
  if (!owned) return;
  await db
    .delete(invoiceArchiveLines)
    .where(eq(invoiceArchiveLines.invoiceArchiveId, owned.id));
  await db
    .delete(invoiceArchive)
    .where(
      and(eq(invoiceArchive.id, owned.id), eq(invoiceArchive.tenantId, tenantId))
    );
}

export async function getInvoiceArchiveStats(tenantId: number) {
  const db = await getDb();
  if (!db) return { total: 0, pending: 0, processed: 0, refactured: 0 };
  const { ensureTenantReconciledOnce } = await import("./bankInvoiceReconciliation");
  await ensureTenantReconciledOnce(db, tenantId);
  const rows = await db
    .select({
      status: invoiceArchive.status,
      cnt: count(),
    })
    .from(invoiceArchive)
    .where(eq(invoiceArchive.tenantId, tenantId))
    .groupBy(invoiceArchive.status);

  const stats = {
    total: 0,
    pending: 0,
    processed: 0,
    refactured: 0,
    archived: 0,
  };
  for (const r of rows) {
    stats.total += Number(r.cnt);
    if (r.status === "pending") stats.pending = Number(r.cnt);
    if (r.status === "processed") stats.processed = Number(r.cnt);
    if (r.status === "refactured") stats.refactured = Number(r.cnt);
    if (r.status === "archived") stats.archived = Number(r.cnt);
  }
  return stats;
}
