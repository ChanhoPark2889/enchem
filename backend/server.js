import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import { exec } from "child_process";
import { promisify } from "util";
import dns from "dns";
import express from "express";
import cors from "cors";
import sqlite3 from "sqlite3";
import { open } from "sqlite";
import bcrypt from "bcrypt";
import session from "express-session";
import rateLimit from "express-rate-limit";
import net from "net";
import https from "https";
import multer from "multer";
import { runMigrationsOnDb } from "./db/migrations.mjs";

const execAsync = promisify(exec);
const dnsReverseAsync = promisify(dns.reverse);
const require = createRequire(import.meta.url);
const connectSqlite3 = require("connect-sqlite3");
const SQLiteStore = connectSqlite3(session);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const resolvedDbPath = path.resolve(process.env.DB_PATH || "./assets.db");
const sessionDbPath = path.resolve(
  process.env.SESSION_DB_PATH || path.join(path.dirname(resolvedDbPath), "sessions.db")
);
fs.mkdirSync(path.dirname(sessionDbPath), { recursive: true });

const dormUploadDir = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.join(__dirname, "..", "uploads", "dorms");
fs.mkdirSync(dormUploadDir, { recursive: true });

const dormStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, dormUploadDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "") || ".jpg";
    const safeExt = /^\.[a-zA-Z0-9]+$/.test(ext) ? ext : ".jpg";
    cb(null, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${safeExt}`);
  },
});

const DORM_UPLOAD_MAX_IMAGE = 8 * 1024 * 1024;
const DORM_UPLOAD_MAX_DOC = 20 * 1024 * 1024;

function dormUploadFileFilter(req, file, cb) {
  const m = file.mimetype || "";
  const name = String(file.originalname || "").toLowerCase();
  const extOk = /\.(pdf|png|jpe?g|gif|webp|dwg|dxf)$/i.test(name);
  const img = /^image\//.test(m);
  const pdf = m === "application/pdf";
  const fn = file.fieldname || "";
  if (fn === "facadePhoto" || fn === "mapImage") {
    const ok = img;
    return cb(ok ? null : new Error("Only image files are allowed"), ok);
  }
  if (fn === "floorPlan1f" || fn === "floorPlan2f") {
    const ok = img || pdf || extOk;
    return cb(ok ? null : new Error("Floor plan: image or PDF only"), ok);
  }
  cb(new Error("Unknown file field"), false);
}

const dormUpload = multer({
  storage: dormStorage,
  limits: { fileSize: DORM_UPLOAD_MAX_DOC },
  fileFilter: dormUploadFileFilter,
});

function dormMultipartOrJson(req, res, next) {
  const ct = String(req.headers["content-type"] || "");
  if (ct.includes("multipart/form-data")) {
    return dormUpload.fields([
      { name: "facadePhoto", maxCount: 1 },
      { name: "mapImage", maxCount: 1 },
      { name: "floorPlan1f", maxCount: 1 },
      { name: "floorPlan2f", maxCount: 1 },
    ])(req, res, (err) => {
      if (err) {
        console.error(err);
        const known =
          err.message === "Only image files are allowed" ||
          err.message === "Floor plan: image or PDF only" ||
          err.message === "Unknown file field";
        const msg = known ? err.message : "Upload failed";
        return res.status(400).json({ message: msg });
      }
      if (req.files) {
        const checkSize = (arr, max) => {
          if (!arr || !arr[0]) return null;
          const sz = arr[0].size;
          if (typeof sz === "number" && sz > max) return "File too large";
          return null;
        };
        const msg =
          checkSize(req.files.facadePhoto, DORM_UPLOAD_MAX_IMAGE) ||
          checkSize(req.files.mapImage, DORM_UPLOAD_MAX_IMAGE) ||
          checkSize(req.files.floorPlan1f, DORM_UPLOAD_MAX_DOC) ||
          checkSize(req.files.floorPlan2f, DORM_UPLOAD_MAX_DOC);
        if (msg) return res.status(400).json({ message: msg });
      }
      next();
    });
  }
  next();
}

function tryUnlinkDormUploadedFile(stored) {
  if (stored == null || typeof stored !== "string") return;
  const s = stored.trim();
  if (!s.startsWith("/uploads/dorms/")) return;
  const base = path.basename(s);
  if (!base || base !== s.slice("/uploads/dorms/".length)) return;
  if (!/^[a-zA-Z0-9._-]+$/.test(base)) return;
  const full = path.join(dormUploadDir, base);
  if (!full.startsWith(dormUploadDir)) return;
  fs.unlink(full, () => {});
}

const vehicleUploadDir = process.env.UPLOAD_DIR
  ? path.join(path.dirname(path.resolve(process.env.UPLOAD_DIR)), "vehicles")
  : path.join(__dirname, "..", "uploads", "vehicles");
fs.mkdirSync(vehicleUploadDir, { recursive: true });

const vehicleStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, vehicleUploadDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "") || ".jpg";
    const safeExt = /^\.[a-zA-Z0-9]+$/.test(ext) ? ext : ".jpg";
    cb(null, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${safeExt}`);
  },
});

const VEHICLE_UPLOAD_MAX = 8 * 1024 * 1024;

function vehicleUploadFileFilter(req, file, cb) {
  const m = file.mimetype || "";
  const img = /^image\//.test(m);
  if (file.fieldname === "vehiclePhoto") {
    return cb(img ? null : new Error("Only image files are allowed"), img);
  }
  cb(new Error("Unknown file field"), false);
}

const vehicleUpload = multer({
  storage: vehicleStorage,
  limits: { fileSize: VEHICLE_UPLOAD_MAX },
  fileFilter: vehicleUploadFileFilter,
});

function vehicleMultipartOrJson(req, res, next) {
  const ct = String(req.headers["content-type"] || "");
  if (ct.includes("multipart/form-data")) {
    return vehicleUpload.fields([{ name: "vehiclePhoto", maxCount: 1 }])(req, res, (err) => {
      if (err) {
        console.error(err);
        const known =
          err.message === "Only image files are allowed" || err.message === "Unknown file field";
        return res.status(400).json({ message: known ? err.message : "Upload failed" });
      }
      next();
    });
  }
  next();
}

function tryUnlinkVehicleUploadedFile(stored) {
  if (stored == null || typeof stored !== "string") return;
  const s = stored.trim();
  if (!s.startsWith("/uploads/vehicles/")) return;
  const base = path.basename(s);
  if (!base || base !== s.slice("/uploads/vehicles/".length)) return;
  if (!/^[a-zA-Z0-9._-]+$/.test(base)) return;
  const full = path.join(vehicleUploadDir, base);
  if (!full.startsWith(vehicleUploadDir)) return;
  fs.unlink(full, () => {});
}

const contractUploadDir = process.env.UPLOAD_DIR
  ? path.join(path.dirname(path.resolve(process.env.UPLOAD_DIR)), "contracts")
  : path.join(__dirname, "..", "uploads", "contracts");
fs.mkdirSync(contractUploadDir, { recursive: true });

const contractStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, contractUploadDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "") || ".pdf";
    const safeExt = /^\.[a-zA-Z0-9]+$/.test(ext) ? ext : ".pdf";
    cb(null, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${safeExt}`);
  },
});

const CONTRACT_UPLOAD_MAX = 25 * 1024 * 1024;

function contractUploadFileFilter(req, file, cb) {
  const m = file.mimetype || "";
  const name = String(file.originalname || "").toLowerCase();
  const okMime =
    m === "application/pdf" ||
    m === "application/msword" ||
    m === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    m === "application/vnd.ms-excel" ||
    m === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    /^image\//.test(m);
  const okExt = /\.(pdf|doc|docx|xls|xlsx|png|jpe?g|gif|webp)$/i.test(name);
  if (okMime || okExt) return cb(null, true);
  return cb(new Error("Allowed types: PDF, Word, Excel, or images"), false);
}

const contractUpload = multer({
  storage: contractStorage,
  limits: { fileSize: CONTRACT_UPLOAD_MAX },
  fileFilter: contractUploadFileFilter,
});

function tryUnlinkGaamsContractFile(stored) {
  if (stored == null || typeof stored !== "string") return;
  const s = stored.trim();
  if (!s.startsWith("/uploads/contracts/")) return;
  const base = path.basename(s);
  if (!base || base !== s.slice("/uploads/contracts/".length)) return;
  if (!/^[a-zA-Z0-9._-]+$/.test(base)) return;
  const full = path.join(contractUploadDir, base);
  if (!full.startsWith(contractUploadDir)) return;
  fs.unlink(full, () => {});
}

/** Resize vehicle photo to ~1/4 linear size (area ~1/16), JPEG, for smaller storage and UI. */
async function processVehicleUploadImage(file) {
  if (!file || !file.path) return file;
  const filePath = file.path;
  const dir = path.dirname(filePath);
  const nameWithoutExt = path.basename(filePath, path.extname(filePath));
  const outBase = `${nameWithoutExt}.jpg`;
  const outPath = path.join(dir, outBase);
  const tmpPath = path.join(dir, `${nameWithoutExt}-resizing.jpg`);
  try {
    const sharp = (await import("sharp")).default;
    const meta = await sharp(filePath).metadata();
    const w = meta.width || 0;
    const h = meta.height || 0;
    if (w < 2 || h < 2) return file;
    const maxDim = Math.max(w, h);
    let pipeline = sharp(filePath);
    if (maxDim > 128) {
      const targetW = Math.max(1, Math.floor(w / 4));
      pipeline = pipeline.resize({ width: targetW });
    }
    await pipeline.jpeg({ quality: 82, mozjpeg: true }).toFile(tmpPath);
    try {
      fs.unlinkSync(filePath);
    } catch (_) {}
    try {
      fs.renameSync(tmpPath, outPath);
    } catch (e) {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      throw e;
    }
    file.filename = outBase;
    file.path = outPath;
    file.size = fs.statSync(outPath).size;
  } catch (e) {
    console.warn("[vehicle] image resize failed:", e);
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {}
  }
  return file;
}

const isProduction = process.env.NODE_ENV === "production";
/** In production, do not send raw DB/system error strings to the client. */
const hideErrorDetailsInResponse =
  isProduction || process.env.HIDE_ERROR_DETAILS === "true";

const WEAK_SESSION_SECRETS = new Set([
  "",
  "asset-dashboard-secret-change-in-production",
  "change-this-to-a-long-random-string",
]);

function resolveSessionSecret() {
  const devFallback = "asset-dashboard-secret-change-in-production";
  const raw = process.env.SESSION_SECRET;
  const trimmed = raw != null ? String(raw).trim() : "";
  if (isProduction) {
    if (!trimmed || WEAK_SESSION_SECRETS.has(trimmed) || trimmed.length < 24) {
      console.error(
        "FATAL: Set SESSION_SECRET to a long random string (24+ chars), not a placeholder. " +
          "Example: openssl rand -base64 32"
      );
      process.exit(1);
    }
    return trimmed;
  }
  if (!trimmed) {
    console.warn("Warning: SESSION_SECRET not set; using development default only.");
    return devFallback;
  }
  if (WEAK_SESSION_SECRETS.has(trimmed)) {
    console.warn("Warning: SESSION_SECRET is a known placeholder; change it for any shared or production use.");
  }
  return trimmed;
}

function toFlag(v) {
  return v === 1 || v === "1" || v === true;
}

function generateBootstrapPassword() {
  return crypto.randomBytes(18).toString("base64url");
}

function ensureCsrfToken(sess) {
  if (!sess) return "";
  if (typeof sess.csrfToken === "string" && sess.csrfToken.length >= 24) {
    return sess.csrfToken;
  }
  sess.csrfToken = crypto.randomBytes(24).toString("base64url");
  return sess.csrfToken;
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function normalizeOriginLike(value) {
  if (!value || typeof value !== "string") return null;
  try {
    const u = new URL(value);
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch (_) {
    return null;
  }
}

function buildTrustedOrigins() {
  const raw = String(process.env.CSRF_TRUSTED_ORIGINS || "").trim();
  const out = new Set();
  if (raw) {
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((item) => {
        const norm = normalizeOriginLike(item);
        if (norm) out.add(norm);
      });
  }
  return out;
}

/** Only COM* / MON* asset numbers may be assigned to an employee (not network / other IT). */
function isEmployeeAssignableByAssetNumber(assetNumber) {
  const s = String(assetNumber || "").trim().toUpperCase();
  return s.startsWith("MON") || s.startsWith("COM");
}

/** IT-prefixed asset # (network / other IT equipment). */
function isItPrefixedAssetNumber(assetNumber) {
  const s = String(assetNumber || "").trim().toUpperCase();
  return s.startsWith("IT");
}

const app = express();
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: process.env.JSON_BODY_LIMIT || "5mb" }));
app.use("/uploads/dorms", express.static(dormUploadDir));
app.use("/uploads/vehicles", express.static(vehicleUploadDir));
app.use("/uploads/contracts", express.static(contractUploadDir));

const sessionSecret = resolveSessionSecret();
// Browsers ignore Secure cookies on plain HTTP (e.g. http://NAS:4000). Default off; set SESSION_COOKIE_SECURE=true when served only over HTTPS.
const sessionCookieSecure = process.env.SESSION_COOKIE_SECURE === "true";
const sessionStore = new SQLiteStore({
  db: path.basename(sessionDbPath),
  dir: path.dirname(sessionDbPath),
  table: "sessions",
  concurrentDB: true,
});
app.use(
  session({
    store: sessionStore,
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: sessionCookieSecure,
      maxAge: 24 * 60 * 60 * 1000,
      sameSite: "lax",
    },
  })
);

const csrfTrustedOrigins = buildTrustedOrigins();
function csrfOriginGuard(req, res, next) {
  const method = String(req.method || "").toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return next();
  if (!req.path || !req.path.startsWith("/api")) return next();

  const origin = normalizeOriginLike(req.headers.origin);
  const referer = normalizeOriginLike(req.headers.referer);
  const allowedHostOrigin = req.headers.host
    ? `${req.protocol}://${String(req.headers.host).toLowerCase()}`
    : null;

  const allowedOrigins = new Set(csrfTrustedOrigins);
  if (allowedHostOrigin) allowedOrigins.add(allowedHostOrigin);

  const isAllowed = (candidate) => candidate && allowedOrigins.has(candidate);
  if (isAllowed(origin) || isAllowed(referer)) return next();

  return res.status(403).json({
    message: "CSRF check failed: untrusted origin",
    code: "CSRF_ORIGIN_BLOCKED",
  });
}
app.use(csrfOriginGuard);

function csrfTokenGuard(req, res, next) {
  const method = String(req.method || "").toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return next();
  if (!req.path || !req.path.startsWith("/api")) return next();
  if (req.path === "/api/auth/login" || req.path === "/auth/login") return next();
  if (!req.session || !req.session.user) return next();

  const expected = ensureCsrfToken(req.session);
  const providedRaw = req.headers["x-csrf-token"];
  const provided = typeof providedRaw === "string" ? providedRaw.trim() : "";
  if (constantTimeEqual(provided, expected)) return next();

  return res.status(403).json({
    message: "CSRF token missing or invalid",
    code: "CSRF_TOKEN_INVALID",
  });
}
app.use(csrfTokenGuard);

/** Limit burst traffic on /api (login keeps its own stricter limiter). */
const apiRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Math.max(60, parseInt(process.env.API_RATE_LIMIT_MAX || "400", 10) || 400),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Try again later." },
  skip: (req) => {
    if (req.method !== "POST") return false;
    const p = req.path || "";
    return p === "/api/auth/login" || p === "/auth/login";
  },
});
app.use("/api", apiRequestLimiter);

function getClientIp(req) {
  const xf = req.headers["x-forwarded-for"];
  if (typeof xf === "string" && xf.trim()) {
    return xf.split(",")[0].trim().slice(0, 128);
  }
  return String(req.socket?.remoteAddress || "").slice(0, 128);
}

/** Log mutating API calls + sensitive GETs (network scan, audit log view). Skips noisy read-only list GETs. */
function shouldAuditApiRequest(req) {
  const p = req.path || "";
  if (!p.startsWith("/api")) return false;
  if (req.method === "OPTIONS") return false;
  if (req.method === "GET") {
    if (p === "/api/auth/me") return false;
    return (
      p === "/api/network-scan" ||
      p === "/api/network-scopes" ||
      p === "/api/audit-logs"
    );
  }
  return ["POST", "PATCH", "PUT", "DELETE"].includes(req.method);
}

function auditHttpFinishMiddleware(req, res, next) {
  if (!req.path || !req.path.startsWith("/api")) return next();
  res.on("finish", () => {
    try {
      if (!shouldAuditApiRequest(req)) return;
      void appendAuditLog(req, res).catch(() => {});
    } catch (_) {}
  });
  next();
}

async function appendAuditLog(req, res) {
  if (!db) return;
  const ip = getClientIp(req);
  const ua = String(req.headers["user-agent"] || "").slice(0, 400);
  const method = req.method;
  const path = req.path;
  let qs = "";
  if (req.url && req.url.includes("?")) {
    qs = req.url.slice(req.url.indexOf("?"));
    if (qs.length > 2000) qs = qs.slice(0, 2000) + "…";
  }
  const status = res.statusCode;
  const uid = req.session?.user?.id ?? null;
  let email = req.session?.user?.email ?? null;
  let detail = null;

  if (path === "/api/auth/login" && method === "POST") {
    const em =
      req.body && typeof req.body.email === "string" ? req.body.email.trim().toLowerCase() : "";
    if (em) email = email || em;
    detail = status >= 200 && status < 300 ? "login success" : "login failed";
  } else if (path === "/api/auth/logout" && method === "POST") {
    detail = "logout";
  }

  await db.run(
    `INSERT INTO audit_logs (user_id, user_email, ip, user_agent, method, path, query_string, status_code, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [uid, email, ip, ua, method, path, qs || null, status, detail]
  );
}

app.use(auditHttpFinishMiddleware);

let db;

/** Legacy DBs may lack columns. Try ADD COLUMN each startup; ignore duplicate (column already exists). */
async function ensureAssetsSchemaColumns() {
  if (!db) return;
  const tryAddColumn = async (sql) => {
    try {
      await db.run(sql);
    } catch (e) {
      const msg = String((e && e.message) || "");
      if (/duplicate column name/i.test(msg)) return;
      throw e;
    }
  };
  await tryAddColumn("ALTER TABLE assets ADD COLUMN added_at TEXT");
  await db.run(
    "UPDATE assets SET added_at = datetime('now') WHERE added_at IS NULL OR TRIM(COALESCE(added_at,'')) = ''"
  );
  await tryAddColumn("ALTER TABLE assets ADD COLUMN added_reason TEXT");
  await tryAddColumn("ALTER TABLE assets ADD COLUMN disposed_at TEXT");
  await tryAddColumn("ALTER TABLE assets ADD COLUMN disposed_reason TEXT");
  await tryAddColumn("ALTER TABLE assets ADD COLUMN loaner_only INTEGER NOT NULL DEFAULT 0");
  await tryAddColumn("ALTER TABLE assets ADD COLUMN site_location TEXT");
}

async function initDb() {
  db = await open({
    // NAS/도커 환경에서도 환경변수로 경로를 바꿀 수 있게 함
    filename: process.env.DB_PATH || "./assets.db",
    driver: sqlite3.Database,
  });

  await db.exec("PRAGMA foreign_keys = ON;");
  await runMigrationsOnDb(db, { migrationsDir: path.join(__dirname, "migrations") });

  // 직원 테이블
  await db.exec(`
    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      department TEXT NOT NULL,
      region TEXT NOT NULL DEFAULT 'US'
    );
  `);
  try {
    await db.run("ALTER TABLE employees ADD COLUMN region TEXT NOT NULL DEFAULT 'US'");
  } catch (_) {}

  // 자산 기본 정보 테이블
  await db.exec(`
    CREATE TABLE IF NOT EXISTS assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_number TEXT NOT NULL UNIQUE,
      make TEXT NOT NULL,
      model TEXT NOT NULL,
      serial TEXT NOT NULL,
      asset_type TEXT NOT NULL DEFAULT 'Computer',
      added_at TEXT NOT NULL DEFAULT (datetime('now')),
      added_reason TEXT,
      disposed_at TEXT,
      disposed_reason TEXT
    );
  `);
  try {
    await db.run("ALTER TABLE assets ADD COLUMN asset_type TEXT NOT NULL DEFAULT 'Computer'");
  } catch (_) {}
  await ensureAssetsSchemaColumns();
  try {
    const ac = await db.all("PRAGMA table_info(assets)");
    const names = (Array.isArray(ac) ? ac : []).map((c) => c && c.name).filter(Boolean);
    console.log("[db] assets table columns:", names.join(", "));
  } catch (e) {
    console.warn("[db] could not read PRAGMA table_info(assets)", e);
  }

  // 현재 할당 정보 (1:1, 한 자산에 한 명 기준)
  await db.exec(`
    CREATE TABLE IF NOT EXISTS asset_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id INTEGER NOT NULL UNIQUE,
      employee_id INTEGER NOT NULL,
      computer_name TEXT NOT NULL, -- Name Of Computer
      location TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'In Use',
      FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
    );
  `);

  // Loaner: borrower = employee (employee_id); returned_at = when returned (NULL = still on loan)
  await db.exec(`
    CREATE TABLE IF NOT EXISTS loaners (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      borrower_name TEXT,
      employee_id INTEGER,
      asset_id INTEGER NOT NULL,
      start_date TEXT NOT NULL,
      return_date TEXT NOT NULL,
      returned_at TEXT,
      FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE,
      FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE SET NULL
    );
  `);
  try {
    await db.run("ALTER TABLE loaners ADD COLUMN employee_id INTEGER REFERENCES employees(id)");
  } catch (_) {}
  try {
    await db.run("ALTER TABLE loaners ADD COLUMN returned_at TEXT");
  } catch (_) {}
  try {
    await db.run("ALTER TABLE loaners ADD COLUMN borrower_name TEXT");
  } catch (_) {}
  try {
    await db.run("ALTER TABLE loaners ADD COLUMN remarks TEXT");
  } catch (_) {}
  // Unique constraint: one active loan per asset (we allow same asset in history multiple times - so no UNIQUE on asset_id)
  try {
    await db.run("CREATE UNIQUE INDEX IF NOT EXISTS idx_loaners_asset_active ON loaners(asset_id) WHERE returned_at IS NULL");
  } catch (_) {}
  // Allow multiple rows per asset for history; only one active loan per asset (enforced by index above)

  // Locations (for assignment dropdowns; name must match asset_assignments.location)
  await db.exec(`
    CREATE TABLE IF NOT EXISTS locations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    );
  `);
  const defaultLocations = [
    "BLDG1-Office", "BLDG1-Storage", "BLDG2", "BLDG3", "BLDG4", "BLDG5",
    "PROD BLDG 1F", "PROD BLDG 2F", "PROD BLDG 3F", "CNT"
  ];
  for (const name of defaultLocations) {
    try {
      await db.run("INSERT INTO locations (name) VALUES (?)", [name]);
    } catch (_) {}
  }

  // Dropdown options for assets.asset_type (Add asset, CSV import)
  await db.exec(`
    CREATE TABLE IF NOT EXISTS asset_type_options (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE
    );
  `);
  const defaultAssetTypes = ["Computer", "Monitor", "Network and other"];
  for (const name of defaultAssetTypes) {
    try {
      await db.run("INSERT INTO asset_type_options (name) VALUES (?)", [name]);
    } catch (_) {}
  }

  // Assignment history: who was assigned/unassigned, location changes
  await db.exec(`
    CREATE TABLE IF NOT EXISTS asset_assignment_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      employee_id INTEGER,
      employee_name TEXT,
      computer_name TEXT,
      location TEXT,
      old_location TEXT,
      new_location TEXT,
      status TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (asset_id) REFERENCES assets(id) ON DELETE CASCADE
    );
  `);

  // Users (login): id, email, password_hash, role, created_at
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'IT',
      must_change_password INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  try {
    await db.run("ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0");
  } catch (e) {
    const msg = String((e && e.message) || "");
    if (!/duplicate column name/i.test(msg)) {
      console.warn("[db] users must_change_password migration:", e);
    }
  }
  // GAAMS: fleet / vehicle registry (separate from IT asset inventory)
  await db.exec(`
    CREATE TABLE IF NOT EXISTS vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  try {
    const tryAddVehicleCol = async (sql) => {
      try {
        await db.run(sql);
      } catch (e) {
        const msg = String((e && e.message) || "");
        if (/duplicate column name/i.test(msg)) return;
        throw e;
      }
    };
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN photo_url TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN driver TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN update_date TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN current_location TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN year TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN make TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN model TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN vin TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN license_plate TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN color TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN cost_new TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN last_check_up TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN state_registration TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN tag_renew TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN tag_status TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN insurance TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN insurance_status TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN policy_number TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN expiration TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN remark TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN purchase_mileage TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN purchase_date TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN wiper_blade_size TEXT");
    await tryAddVehicleCol("ALTER TABLE vehicles ADD COLUMN tire_size TEXT");
  } catch (e) {
    console.warn("[db] vehicles column migration:", e);
  }
  await db.exec(`
    CREATE TABLE IF NOT EXISTS vehicle_history_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id INTEGER NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      repair_date TEXT,
      repair_details TEXT,
      repair_shop TEXT,
      amount TEXT,
      current_mileage TEXT,
      oil_change_mileage TEXT,
      next_oil_due TEXT,
      next_oil_emphasis INTEGER NOT NULL DEFAULT 0,
      insurance_start TEXT,
      insurance_end TEXT,
      insurance_company TEXT,
      remind_in TEXT,
      pic TEXT,
      remarks TEXT,
      row_highlight TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (vehicle_id) REFERENCES vehicles(id) ON DELETE CASCADE
    );
  `);
  try {
    await db.run("CREATE INDEX IF NOT EXISTS idx_vehicle_history_vehicle ON vehicle_history_entries(vehicle_id)");
  } catch (_) {}
  await db.exec(`
    CREATE TABLE IF NOT EXISTS dorm_info (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dorm_name TEXT NOT NULL,
      dorm_address TEXT NOT NULL,
      is_purchased INTEGER NOT NULL DEFAULT 1,
      contract_start_date TEXT,
      building_structure TEXT,
      floor_area TEXT,
      room_count INTEGER,
      bathroom_count INTEGER,
      capacity INTEGER,
      facade_photo_url TEXT,
      map_url TEXT,
      distance_from_company TEXT,
      commute_time TEXT,
      korean_mart_time_distance TEXT,
      link_url TEXT,
      mailbox_number TEXT,
      gate_code TEXT,
      water_vendor TEXT,
      groundwater_vendor TEXT,
      gas_vendor TEXT,
      electric_vendor TEXT,
      trash_vendor TEXT,
      internet_vendor TEXT,
      landscaping_vendor TEXT,
      floor_plan_1f_url TEXT,
      floor_plan_2f_url TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  try {
    const tryAddDormCol = async (sql) => {
      try {
        await db.run(sql);
      } catch (e) {
        const msg = String((e && e.message) || "");
        if (/duplicate column name/i.test(msg)) return;
        throw e;
      }
    };
    await tryAddDormCol("ALTER TABLE dorm_info ADD COLUMN water_vendor TEXT");
    await tryAddDormCol("ALTER TABLE dorm_info ADD COLUMN groundwater_vendor TEXT");
    await tryAddDormCol("ALTER TABLE dorm_info ADD COLUMN gas_vendor TEXT");
    await tryAddDormCol("ALTER TABLE dorm_info ADD COLUMN electric_vendor TEXT");
    await tryAddDormCol("ALTER TABLE dorm_info ADD COLUMN trash_vendor TEXT");
    await tryAddDormCol("ALTER TABLE dorm_info ADD COLUMN internet_vendor TEXT");
    await tryAddDormCol("ALTER TABLE dorm_info ADD COLUMN landscaping_vendor TEXT");
    await tryAddDormCol("ALTER TABLE dorm_info ADD COLUMN floor_plan_1f_url TEXT");
    await tryAddDormCol("ALTER TABLE dorm_info ADD COLUMN floor_plan_2f_url TEXT");
  } catch (e) {
    console.warn("[db] dorm_info column migration:", e);
  }
  await db.exec(`
    CREATE TABLE IF NOT EXISTS dorm_rooms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dorm_id INTEGER NOT NULL,
      room_kind TEXT NOT NULL,
      appliances_furniture TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (dorm_id) REFERENCES dorm_info(id) ON DELETE CASCADE
    );
  `);
  try {
    await db.run("CREATE INDEX IF NOT EXISTS idx_dorm_rooms_dorm_id ON dorm_rooms(dorm_id)");
  } catch (_) {}
  try {
    await db.run("ALTER TABLE dorm_rooms ADD COLUMN room_name TEXT");
  } catch (_) {}
  try {
    const legacyDorms = await db.get(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='dorms'"
    );
    if (legacyDorms) {
      const oldRows = await db.all("SELECT id, name, notes, created_at FROM dorms");
      for (const r of oldRows) {
        try {
          const exists = await db.get("SELECT 1 FROM dorm_info WHERE id = ?", [r.id]);
          if (!exists) {
            await db.run(
              `INSERT INTO dorm_info (id, dorm_name, dorm_address, is_purchased, notes, created_at)
               VALUES (?, ?, ?, 1, ?, ?)`,
              [r.id, String(r.name || "").trim() || "—", "", r.notes || null, r.created_at]
            );
          }
        } catch (e) {
          console.warn("[db] skip legacy dorm row id", r && r.id, e && e.message);
        }
      }
      await db.run("DROP TABLE dorms");
      console.log("[db] migrated legacy dorms table into dorm_info");
    }
  } catch (e) {
    console.warn("[db] dorm migration:", e);
  }
  try {
    const n = await db.run("UPDATE users SET role = 'IT' WHERE role = 'user'");
    if (n && n.changes > 0) {
      console.log("[db] migrated legacy role user → IT for", n.changes, "row(s)");
    }
  } catch (e) {
    console.warn("[db] user→IT migration:", e);
  }
  const adminExists = await db.get("SELECT 1 FROM users WHERE email = ?", ["admin"]);
  if (!adminExists) {
    const bootstrapPassword = generateBootstrapPassword();
    const hash = await bcrypt.hash(bootstrapPassword, 12);
    await db.run(
      "INSERT INTO users (email, password_hash, role, must_change_password) VALUES (?, ?, ?, 1)",
      ["admin", hash, "admin"]
    );
    console.warn("============================================================");
    console.warn("[SECURITY] Bootstrap admin account created.");
    console.warn("[SECURITY] ID: admin");
    console.warn("[SECURITY] TEMP PASSWORD (shown once):", bootstrapPassword);
    console.warn("[SECURITY] First login must change password before any access.");
    console.warn("============================================================");
  }

  await db.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      user_id INTEGER,
      user_email TEXT,
      ip TEXT,
      user_agent TEXT,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      query_string TEXT,
      status_code INTEGER,
      detail TEXT
    );
  `);
  try {
    await db.run("CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC)");
  } catch (_) {}
  await db.exec(`
    CREATE TABLE IF NOT EXISTS gaams_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  await db.exec(`
    CREATE TABLE IF NOT EXISTS gaams_contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL DEFAULT '',
      vendor_name TEXT NOT NULL,
      contract_year INTEGER NOT NULL,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      is_recurring INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      stored_filename TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  try {
    await db.run("ALTER TABLE gaams_contracts ADD COLUMN category TEXT NOT NULL DEFAULT ''");
  } catch (e) {
    const msg = String((e && e.message) || "");
    if (!/duplicate column name/i.test(msg)) {
      console.warn("[db] gaams_contracts category migration:", e);
    }
  }
  try {
    await db.run("ALTER TABLE gaams_contracts ADD COLUMN is_recurring INTEGER NOT NULL DEFAULT 0");
  } catch (e) {
    const msg = String((e && e.message) || "");
    if (!/duplicate column name/i.test(msg)) {
      console.warn("[db] gaams_contracts is_recurring migration:", e);
    }
  }
  try {
    await db.run("ALTER TABLE gaams_contracts ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
  } catch (e) {
    const msg = String((e && e.message) || "");
    if (!/duplicate column name/i.test(msg)) {
      console.warn("[db] gaams_contracts status migration:", e);
    }
  }
}

function requireAuth(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  if (req.session.user.role !== "admin") {
    return res.status(403).json({ message: "Admin only" });
  }
  next();
}

app.use("/api", (req, res, next) => {
  if (req.method === "POST" && req.path === "/auth/login") return next();
  if (!req.session || !req.session.user) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  next();
});

app.use("/api", (req, res, next) => {
  const me = req.session && req.session.user ? req.session.user : null;
  if (!me || !me.mustChangePassword) return next();
  const p = req.path || "";
  const isAllowed =
    p === "/auth/me" ||
    p === "/auth/password" ||
    p === "/auth/logout";
  if (isAllowed) return next();
  return res.status(403).json({
    message: "Password change required. Update your password before accessing other features.",
    code: "PASSWORD_CHANGE_REQUIRED",
  });
});

/** req.path is relative to /api mount (e.g. /assets, /auth/me). */
function apiRoleGate(req, res, next) {
  const p = req.path || "";
  const role = req.session && req.session.user ? req.session.user.role : null;

  if (p.startsWith("/vehicles") || p.startsWith("/dorms") || p.startsWith("/gaams")) {
    if (role === "admin" || role === "GA") return next();
    return res.status(403).json({ message: "GAAMS access requires an admin or GA account." });
  }
  if (p.startsWith("/employees")) {
    if (role === "admin" || role === "IT" || role === "GA") return next();
    return res.status(403).json({ message: "Forbidden" });
  }
  const itamsPrefixes = ["/assets", "/loaners", "/locations", "/asset-types", "/network-scopes", "/network-scan"];
  const isItams = itamsPrefixes.some((prefix) => p === prefix || p.startsWith(prefix + "/"));
  if (isItams) {
    if (role === "admin" || role === "IT") return next();
    return res.status(403).json({ message: "ITAMS access requires an IT or admin account." });
  }
  next();
}
app.use("/api", apiRoleGate);

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { message: "Too many login attempts" },
});
app.post("/api/auth/login", loginLimiter, async (req, res) => {
  const { email, password } = req.body || {};
  const emailStr = (email != null && typeof email === "string") ? email.trim().toLowerCase() : "";
  if (!emailStr || !password || typeof password !== "string") {
    return res.status(400).json({ message: "Email and password are required" });
  }
  try {
    const user = await db.get(
      "SELECT id, email, password_hash, role, created_at, must_change_password FROM users WHERE email = ?",
      [emailStr]
    );
    if (!user) {
      return res.status(401).json({ message: "Invalid email or password" });
    }
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ message: "Invalid email or password" });
    }
    req.session.user = {
      id: user.id,
      email: user.email,
      role: user.role,
      mustChangePassword: toFlag(user.must_change_password),
    };
    req.session.save((err) => {
      if (err) return res.status(500).json({ message: "Session error" });
      const csrfToken = ensureCsrfToken(req.session);
      res.json({
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          mustChangePassword: toFlag(user.must_change_password),
          csrfToken,
        },
      });
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Login failed" });
  }
});

app.get("/api/auth/me", async (req, res) => {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  try {
    const row = await db.get("SELECT role, must_change_password FROM users WHERE id = ?", [
      req.session.user.id,
    ]);
    if (row && row.role && row.role !== req.session.user.role) {
      req.session.user.role = row.role;
    }
    if (row) {
      req.session.user.mustChangePassword = toFlag(row.must_change_password);
    }
  } catch (_) {}
  const csrfToken = ensureCsrfToken(req.session);
  req.session.user.csrfToken = csrfToken;
  res.json({ user: req.session.user });
});

app.post("/api/auth/logout", (req, res) => {
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ message: "Logout failed" });
    res.json({ ok: true });
  });
});

app.patch("/api/auth/password", requireAuth, async (req, res) => {
  const { currentPassword, newPassword, userId } = req.body || {};
  const me = req.session.user;
  const targetId = userId != null ? Number(userId) : me.id;
  if (!newPassword || typeof newPassword !== "string") {
    return res.status(400).json({ message: "New password is required" });
  }
  if (newPassword.length < 10) {
    return res.status(400).json({ message: "New password must be at least 10 characters" });
  }
  if (newPassword.length > 128) {
    return res.status(400).json({ message: "New password must be 128 characters or less" });
  }
  if (!/[0-9]/.test(newPassword)) {
    return res.status(400).json({ message: "New password must contain at least one number" });
  }
  if (!/[^A-Za-z0-9]/.test(newPassword)) {
    return res.status(400).json({ message: "New password must contain at least one special character" });
  }
  if (targetId !== me.id) {
    if (me.role !== "admin") {
      return res.status(403).json({ message: "Only admin can change another user's password" });
    }
  } else {
    if (!currentPassword || typeof currentPassword !== "string") {
      return res.status(400).json({ message: "Current password is required to change your own password" });
    }
    const row = await db.get("SELECT password_hash FROM users WHERE id = ?", [me.id]);
    if (!row) return res.status(401).json({ message: "Unauthorized" });
    const valid = await bcrypt.compare(currentPassword, row.password_hash);
    if (!valid) return res.status(400).json({ message: "Current password is incorrect" });
  }
  try {
    const hash = await bcrypt.hash(newPassword, 12);
    await db.run("UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?", [
      hash,
      targetId,
    ]);
    if (targetId === me.id) {
      me.mustChangePassword = false;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update password" });
  }
});

app.get("/api/users", requireAdmin, async (req, res) => {
  try {
    const rows = await db.all("SELECT id, email, role, created_at FROM users ORDER BY id");
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch users" });
  }
});

app.post("/api/users", requireAdmin, async (req, res) => {
  const { email, password } = req.body || {};
  const loginId = (email != null && typeof email === "string") ? email.trim() : "";
  if (!loginId) {
    return res.status(400).json({ message: "ID is required" });
  }
  if (!password || typeof password !== "string") {
    return res.status(400).json({ message: "Password is required" });
  }
  if (password.length < 10) {
    return res.status(400).json({ message: "Password must be at least 10 characters" });
  }
  if (password.length > 128) {
    return res.status(400).json({ message: "Password must be 128 characters or less" });
  }
  if (!/[0-9]/.test(password)) {
    return res.status(400).json({ message: "Password must contain at least one number" });
  }
  if (!/[^A-Za-z0-9]/.test(password)) {
    return res.status(400).json({ message: "Password must contain at least one special character" });
  }
  try {
    const existing = await db.get("SELECT 1 FROM users WHERE email = ?", [loginId]);
    if (existing) {
      return res.status(400).json({ message: "This ID is already in use" });
    }
    const hash = await bcrypt.hash(password, 12);
    const bodyRole = req.body && req.body.role;
    let newRole = "IT";
    if (bodyRole === "admin" || bodyRole === "IT" || bodyRole === "GA") {
      newRole = bodyRole;
    }
    await db.run(
      "INSERT INTO users (email, password_hash, role) VALUES (?, ?, ?)",
      [loginId, hash, newRole]
    );
    res.status(201).json({ message: "Account created" });
  } catch (err) {
    console.error("Account creation error:", err);
    const msg = (err && err.message) ? err.message : "";
    if (msg.includes("UNIQUE") || msg.includes("SQLITE_CONSTRAINT")) {
      return res.status(400).json({ message: "This ID is already in use" });
    }
    res.status(500).json(
      hideErrorDetailsInResponse
        ? { message: "Failed to create account" }
        : { message: "Failed to create account", error: msg }
    );
  }
});

app.patch("/api/users/:id/role", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const { role } = req.body || {};
  if (!Number.isFinite(id) || (role !== "admin" && role !== "IT" && role !== "GA")) {
    return res.status(400).json({ message: "Valid id and role (admin|IT|GA) required" });
  }
  const target = await db.get("SELECT id FROM users WHERE id = ?", [id]);
  if (!target) return res.status(404).json({ message: "User not found" });
  await db.run("UPDATE users SET role = ? WHERE id = ?", [role, id]);
  res.json({ ok: true });
});

app.delete("/api/users/:id", requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Valid user id required" });
  }
  const me = req.session.user;
  if (me && me.id === id) {
    return res.status(400).json({ message: "You cannot delete your own account" });
  }
  const target = await db.get("SELECT id FROM users WHERE id = ?", [id]);
  if (!target) return res.status(404).json({ message: "User not found" });
  await db.run("DELETE FROM users WHERE id = ?", [id]);
  res.status(204).send();
});

// Admin-only: audit trail (who / when / what / where)
app.get("/api/audit-logs", requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(500, Math.max(1, parseInt(String(req.query.limit || "100"), 10) || 100));
    const offset = Math.max(0, parseInt(String(req.query.offset || "0"), 10) || 0);
    const rows = await db.all(
      `SELECT id, created_at, user_id, user_email, ip, user_agent, method, path, query_string, status_code, detail
       FROM audit_logs ORDER BY id DESC LIMIT ? OFFSET ?`,
      [limit, offset]
    );
    const totalRow = await db.get("SELECT COUNT(*) AS c FROM audit_logs");
    res.json({ rows, total: Number(totalRow && totalRow.c) || 0 });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load audit logs" });
  }
});

// 자산 목록 + 현재 할당 정보(있으면) + 직원 정보까지 한 번에 반환
app.get("/api/assets", async (req, res) => {
  try {
    const rows = await db.all(
      `
      SELECT
        a.id,
        a.asset_number,
        a.make,
        a.model,
        a.serial,
        a.asset_type,
        a.loaner_only,
        aa.computer_name,
        COALESCE(aa.location, a.site_location) as location,
        aa.status,
        e.id as employee_id,
        e.name as employee_name,
        e.department as employee_department,
        l.id as loaner_id,
        l.borrower_name as loaner_name,
        l.start_date as loan_start_date,
        l.return_date as loan_return_date
      FROM assets a
      LEFT JOIN asset_assignments aa ON aa.asset_id = a.id
      LEFT JOIN employees e ON e.id = aa.employee_id
      LEFT JOIN loaners l ON l.asset_id = a.id AND l.returned_at IS NULL
      WHERE a.disposed_at IS NULL
      ORDER BY a.asset_number
    `
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch assets" });
  }
});

/** Physical location for unassigned IT assets (stored on assets; merged in GET as `location`). */
app.patch("/api/assets/:id/site-location", async (req, res) => {
  const id = Number(req.params.id);
  const { location } = req.body || {};
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Valid asset id required" });
  }
  const newLoc = typeof location === "string" ? location.trim() : "";
  if (!newLoc) {
    return res.status(400).json({ message: "location is required" });
  }
  try {
    const asset = await db.get(
      "SELECT id, asset_number FROM assets WHERE id = ? AND disposed_at IS NULL",
      [id]
    );
    if (!asset) {
      return res.status(404).json({ message: "Asset not found" });
    }
    if (!isItPrefixedAssetNumber(asset.asset_number)) {
      return res.status(400).json({
        message:
          "Site location on the asset record applies only to IT-prefixed asset numbers.",
      });
    }
    const asg = await db.get(
      "SELECT employee_id FROM asset_assignments WHERE asset_id = ?",
      [id]
    );
    if (asg && asg.employee_id != null) {
      return res.status(400).json({
        message: "Change location via employee assignment while this asset is assigned.",
      });
    }
    await db.run("UPDATE assets SET site_location = ? WHERE id = ?", [newLoc, id]);
    const updated = await db.get(
      `
      SELECT
        a.id,
        a.asset_number,
        a.make,
        a.model,
        a.serial,
        a.asset_type,
        a.loaner_only,
        aa.computer_name,
        COALESCE(aa.location, a.site_location) as location,
        aa.status,
        e.id as employee_id,
        e.name as employee_name,
        e.department as employee_department,
        l.id as loaner_id,
        l.borrower_name as loaner_name,
        l.start_date as loan_start_date,
        l.return_date as loan_return_date
      FROM assets a
      LEFT JOIN asset_assignments aa ON aa.asset_id = a.id
      LEFT JOIN employees e ON e.id = aa.employee_id
      LEFT JOIN loaners l ON l.asset_id = a.id AND l.returned_at IS NULL
      WHERE a.id = ?
    `,
      [id]
    );
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update site location" });
  }
});

// 자산 생성 (기본 정보만)
app.post("/api/assets", async (req, res) => {
  const { assetNumber, make, model, serial, assetType, addedAt, addedReason, loanerOnly } = req.body || {};
  const rawType = typeof assetType === "string" ? assetType.trim() : "";
  let type = "Computer";
  if (rawType) {
    const opt = await db.get("SELECT name FROM asset_type_options WHERE name = ?", [rawType]);
    if (opt) type = opt.name;
  }

  const num = typeof assetNumber === "string" ? assetNumber.trim() : String(assetNumber || "").trim();
  const mk = typeof make === "string" ? make.trim() : String(make || "").trim();
  const md = typeof model === "string" ? model.trim() : String(model || "").trim();
  const ser = typeof serial === "string" ? serial.trim() : String(serial || "").trim();

  if (!num || !mk || !md || !ser) {
    return res.status(400).json({
      message: "assetNumber, make, model, serial are required",
    });
  }
  if (!addedReason || typeof addedReason !== "string" || !addedReason.trim()) {
    return res.status(400).json({ message: "addedReason is required" });
  }
  const safeAddedAt = addedAt && typeof addedAt === "string" && addedAt.trim()
    ? addedAt.trim()
    : new Date().toISOString().slice(0, 10);

  const loanerOnlyVal =
    String(type).toLowerCase() === "computer" && loanerOnly === true ? 1 : 0;

  try {
    const disposedSameNumber = await db.get(
      "SELECT id FROM assets WHERE asset_number = ? AND disposed_at IS NOT NULL",
      [num]
    );
    if (disposedSameNumber) {
      await db.run("DELETE FROM assets WHERE id = ?", [disposedSameNumber.id]);
    }

    const result = await db.run(
      "INSERT INTO assets (asset_number, make, model, serial, asset_type, added_at, added_reason, loaner_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [num, mk, md, ser, type, safeAddedAt, addedReason.trim(), loanerOnlyVal]
    );
    const created = await db.get("SELECT * FROM assets WHERE id = ?", [
      result.lastID,
    ]);
    res.status(201).json(created);
  } catch (err) {
    console.error("POST /api/assets", err);
    const raw = String((err && err.message) || "");
    if (raw.includes("UNIQUE") || raw.includes("SQLITE_CONSTRAINT_UNIQUE")) {
      return res.status(409).json({ message: "assetNumber already exists" });
    }
    if (raw.includes("no such column")) {
      try {
        await ensureAssetsSchemaColumns();
        const disposedSameNumber = await db.get(
          "SELECT id FROM assets WHERE asset_number = ? AND disposed_at IS NOT NULL",
          [num]
        );
        if (disposedSameNumber) {
          await db.run("DELETE FROM assets WHERE id = ?", [disposedSameNumber.id]);
        }
        const result = await db.run(
          "INSERT INTO assets (asset_number, make, model, serial, asset_type, added_at, added_reason, loaner_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [num, mk, md, ser, type, safeAddedAt, addedReason.trim(), loanerOnlyVal]
        );
        const created = await db.get("SELECT * FROM assets WHERE id = ?", [result.lastID]);
        return res.status(201).json(created);
      } catch (err2) {
        console.error("POST /api/assets retry after schema ensure", err2);
        const d2 = String((err2 && err2.message) || "");
        if (hideErrorDetailsInResponse) {
          return res.status(500).json({
            message:
              "Failed to create asset (database schema). Rebuild the Docker image with latest server.js and restart.",
          });
        }
        return res.status(500).json({
          message:
            "Failed to create asset (database schema). Rebuild the Docker image with latest server.js and restart.",
          detail: d2 || undefined,
        });
      }
    }
    if (hideErrorDetailsInResponse) {
      return res.status(500).json({ message: "Failed to create asset" });
    }
    return res.status(500).json({
      message: "Failed to create asset",
      detail: raw || undefined,
    });
  }
});

async function getAssetWithAssignmentRow(id) {
  return db.get(
    `
      SELECT
        a.id,
        a.asset_number,
        a.make,
        a.model,
        a.serial,
        a.asset_type,
        a.loaner_only,
        aa.computer_name,
        COALESCE(aa.location, a.site_location) as location,
        aa.status,
        e.id as employee_id,
        e.name as employee_name,
        e.department as employee_department,
        l.id as loaner_id,
        l.borrower_name as loaner_name,
        l.start_date as loan_start_date,
        l.return_date as loan_return_date
      FROM assets a
      LEFT JOIN asset_assignments aa ON aa.asset_id = a.id
      LEFT JOIN employees e ON e.id = aa.employee_id
      LEFT JOIN loaners l ON l.asset_id = a.id AND l.returned_at IS NULL
      WHERE a.id = ? AND a.disposed_at IS NULL
    `,
    [id]
  );
}

// Update core asset fields (make, model, serial, asset type)
app.patch("/api/assets/:id", async (req, res) => {
  const id = Number(req.params.id);
  const { make, model, serial, assetType } = req.body || {};
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Valid asset id required" });
  }
  const hasField =
    make !== undefined ||
    model !== undefined ||
    serial !== undefined ||
    assetType !== undefined;
  if (!hasField) {
    return res.status(400).json({
      message: "Provide make, model, serial, and/or assetType to update",
    });
  }
  try {
    const asset = await db.get(
      "SELECT * FROM assets WHERE id = ? AND disposed_at IS NULL",
      [id]
    );
    if (!asset) {
      return res.status(404).json({ message: "Asset not found" });
    }
    if (!isItPrefixedAssetNumber(asset.asset_number)) {
      return res.status(400).json({
        message:
          "Editing make/model/serial/type from this API is only allowed for IT-prefixed asset numbers (Network and other IT).",
      });
    }

    let newMake = asset.make;
    let newModel = asset.model;
    let newSerial = asset.serial;
    let newType = asset.asset_type;

    if (make !== undefined) newMake = String(make).trim();
    if (model !== undefined) newModel = String(model).trim();
    if (serial !== undefined) newSerial = String(serial).trim();
    if (assetType !== undefined) {
      const raw = String(assetType).trim();
      const opt = await db.get("SELECT name FROM asset_type_options WHERE name = ?", [raw]);
      if (!opt) {
        return res.status(400).json({ message: "Invalid asset type" });
      }
      newType = opt.name;
    }

    if (!newMake || !newModel || !newSerial) {
      return res.status(400).json({ message: "make, model, and serial cannot be empty" });
    }

    let newLoaner = Number(asset.loaner_only) === 1 ? 1 : 0;
    if (String(newType).toLowerCase() !== "computer") {
      newLoaner = 0;
    }

    await db.run(
      "UPDATE assets SET make = ?, model = ?, serial = ?, asset_type = ?, loaner_only = ? WHERE id = ? AND disposed_at IS NULL",
      [newMake, newModel, newSerial, newType, newLoaner, id]
    );

    const updated = await getAssetWithAssignmentRow(id);
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update asset" });
  }
});

// 자산 폐기 (dispose)
app.patch("/api/assets/:id/dispose", async (req, res) => {
  const id = Number(req.params.id);
  const { disposedAt, disposedReason } = req.body || {};
  if (!Number.isFinite(id)) return res.status(400).json({ message: "Valid asset id required" });
  if (!disposedReason || typeof disposedReason !== "string" || !disposedReason.trim()) {
    return res.status(400).json({ message: "disposedReason is required" });
  }
  const safeDisposedAt =
    disposedAt && typeof disposedAt === "string" && disposedAt.trim()
      ? disposedAt.trim()
      : new Date().toISOString().slice(0, 10);
  try {
    const asset = await db.get("SELECT id FROM assets WHERE id = ? AND disposed_at IS NULL", [id]);
    if (!asset) return res.status(404).json({ message: "Asset not found or already disposed" });

    const assigned = await db.get("SELECT 1 FROM asset_assignments WHERE asset_id = ?", [id]);
    if (assigned) {
      return res.status(400).json({
        message: "Please unassign this asset before disposal.",
      });
    }

    await db.run("UPDATE assets SET disposed_at = ?, disposed_reason = ? WHERE id = ?", [
      safeDisposedAt,
      disposedReason.trim(),
      id,
    ]);

    // Remove active loan records so disposed items disappear from active views.
    await db.run("DELETE FROM loaners WHERE asset_id = ? AND returned_at IS NULL", [id]);

    const updated = await db.get(
      "SELECT id, asset_number, make, model, serial, asset_type, disposed_at, disposed_reason FROM assets WHERE id = ?",
      [id]
    );
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to dispose asset" });
  }
});

function normalizeEmployeeRegion(value) {
  const r = String(value || "").trim().toUpperCase();
  return r === "HQ" ? "HQ" : "US";
}

// 직원 목록 (region: US | HQ)
app.get("/api/employees", async (req, res) => {
  try {
    const q = String(req.query.region || "").trim().toUpperCase();
    let sql = "SELECT id, name, department, region FROM employees";
    const params = [];
    if (q === "US" || q === "HQ") {
      sql += " WHERE region = ?";
      params.push(q);
    }
    sql += " ORDER BY name";
    const rows = await db.all(sql, params);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch employees" });
  }
});

// 직원 추가
app.post("/api/employees", async (req, res) => {
  const { name, department } = req.body || {};
  const region = normalizeEmployeeRegion(req.body?.region);

  if (!name || !department) {
    return res
      .status(400)
      .json({ message: "name and department are required" });
  }

  try {
    const result = await db.run(
      "INSERT INTO employees (name, department, region) VALUES (?, ?, ?)",
      [name, department, region]
    );
    const created = await db.get(
      "SELECT id, name, department, region FROM employees WHERE id = ?",
      [result.lastID]
    );
    res.status(201).json(created);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to create employee" });
  }
});

// 직원 수정 (name, department, region)
app.patch("/api/employees/:id", async (req, res) => {
  const { id } = req.params;
  const { name, department, region } = req.body || {};
  if (name === undefined && department === undefined && region === undefined) {
    return res.status(400).json({ message: "Provide name, department, and/or region to update" });
  }
  try {
    const row = await db.get("SELECT id, name, department, region FROM employees WHERE id = ?", [id]);
    if (!row) {
      return res.status(404).json({ message: "Employee not found" });
    }
    const newName = name != null ? String(name).trim() : row.name;
    const newDept = department !== undefined ? String(department).trim() : row.department;
    const newRegion =
      region !== undefined ? normalizeEmployeeRegion(region) : normalizeEmployeeRegion(row.region);
    if (!newName || !newDept) {
      return res.status(400).json({ message: "name and department cannot be empty" });
    }
    await db.run("UPDATE employees SET name = ?, department = ?, region = ? WHERE id = ?", [
      newName,
      newDept,
      newRegion,
      id,
    ]);
    const updated = await db.get("SELECT id, name, department, region FROM employees WHERE id = ?", [id]);
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update employee" });
  }
});

// Loaners: list active only (returned_at IS NULL), ordered by return_date
app.get("/api/loaners", async (req, res) => {
  try {
    const rows = await db.all(
      `
      SELECT
        l.id,
        l.employee_id,
        l.borrower_name,
        l.asset_id,
        l.start_date,
        l.return_date,
        l.returned_at,
        e.name as employee_name,
        e.department as employee_department,
        a.asset_number,
        a.make,
        a.model,
        a.serial
      FROM loaners l
      JOIN assets a ON a.id = l.asset_id
      LEFT JOIN employees e ON e.id = l.employee_id
      WHERE l.returned_at IS NULL
      ORDER BY l.return_date ASC, l.id ASC
      `
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch loaners" });
  }
});

// Loaners: history (all records, optional employeeId filter)
app.get("/api/loaners/history", async (req, res) => {
  const employeeId = req.query.employeeId ? Number(req.query.employeeId) : null;
  try {
    let sql = `
      SELECT
        l.id,
        l.employee_id,
        l.borrower_name,
        l.asset_id,
        l.start_date,
        l.return_date,
        l.returned_at,
        e.name as employee_name,
        e.department as employee_department,
        a.asset_number,
        a.make,
        a.model,
        a.serial
      FROM loaners l
      JOIN assets a ON a.id = l.asset_id
      LEFT JOIN employees e ON e.id = l.employee_id
    `;
    const params = [];
    if (employeeId != null && Number.isFinite(employeeId)) {
      sql += " WHERE l.employee_id = ?";
      params.push(employeeId);
    }
    sql += " ORDER BY l.start_date DESC, l.id DESC";
    const rows = await db.all(sql, params);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch loaner history" });
  }
});

// Loaners: blacklist (only records not returned by return date: still overdue OR returned late)
app.get("/api/loaners/blacklist", async (req, res) => {
  const employeeId = req.query.employeeId ? Number(req.query.employeeId) : null;
  try {
    let sql = `
      SELECT
        l.id,
        l.employee_id,
        l.borrower_name,
        l.asset_id,
        l.start_date,
        l.return_date,
        l.returned_at,
        l.remarks,
        e.name as employee_name,
        e.department as employee_department,
        a.asset_number,
        a.make,
        a.model,
        a.serial
      FROM loaners l
      JOIN assets a ON a.id = l.asset_id
      LEFT JOIN employees e ON e.id = l.employee_id
      WHERE (
        (l.returned_at IS NULL AND date(l.return_date) < date('now'))
        OR (l.returned_at IS NOT NULL AND date(l.returned_at) > date(l.return_date))
      )
    `;
    const params = [];
    if (employeeId != null && Number.isFinite(employeeId)) {
      sql += " AND l.employee_id = ?";
      params.push(employeeId);
    }
    sql += " ORDER BY l.return_date ASC, l.id DESC";
    const rows = await db.all(sql, params);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch loaner blacklist" });
  }
});

// Loaners: update remarks (for blacklist entries)
app.patch("/api/loaners/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Invalid loaner id" });
  }
  const { remarks } = req.body || {};
  const remarksVal = remarks == null ? null : (String(remarks).trim() || null);
  try {
    try {
      await db.run("UPDATE loaners SET remarks = ? WHERE id = ?", [remarksVal, id]);
    } catch (alterErr) {
      if (alterErr && (alterErr.message || "").includes("no such column")) {
        await db.run("ALTER TABLE loaners ADD COLUMN remarks TEXT");
        await db.run("UPDATE loaners SET remarks = ? WHERE id = ?", [remarksVal, id]);
      } else {
        throw alterErr;
      }
    }
    const row = await db.get("SELECT id, remarks FROM loaners WHERE id = ?", [id]);
    if (!row) return res.status(404).json({ message: "Loaner not found" });
    res.json(row);
  } catch (err) {
    console.error(err);
    const msg = err && err.message ? err.message : "Failed to update loaner remarks";
    res.status(500).json({ message: msg });
  }
});

// Loaners: create (employeeId + assetId + startDate + returnDate)
app.post("/api/loaners", async (req, res) => {
  const { employeeId, assetId, startDate, returnDate, loanerOnly } = req.body || {};
  if (employeeId == null || !assetId || !startDate || !returnDate) {
    return res.status(400).json({
      message: "employeeId, assetId, startDate, returnDate are required",
    });
  }
  const eid = Number(employeeId);
  const aid = Number(assetId);
  if (!Number.isFinite(aid)) {
    return res.status(400).json({ message: "Invalid assetId" });
  }
  try {
    const emp = eid ? await db.get("SELECT id, name FROM employees WHERE id = ?", [eid]) : null;
    if (!emp && eid) {
      return res.status(404).json({ message: "Employee not found" });
    }
    const asset = await db.get("SELECT id, asset_number, asset_type FROM assets WHERE id = ?", [aid]);
    if (!asset) {
      return res.status(404).json({ message: "Asset not found" });
    }
    if (!isEmployeeAssignableByAssetNumber(asset.asset_number)) {
      return res.status(400).json({
        message:
          "Loaner is only for Computer and Monitor assets (asset # starting with COM or MON).",
      });
    }
    const assigned = await db.get("SELECT 1 FROM asset_assignments WHERE asset_id = ?", [aid]);
    if (assigned) {
      return res.status(400).json({ message: "Asset is already assigned to an employee" });
    }
    const borrowerName = (emp && emp.name) ? String(emp.name).trim() : "";
    const startStr = String(startDate).trim();
    const returnStr = String(returnDate).trim();

    const activeRow = await db.get("SELECT id FROM loaners WHERE asset_id = ? AND returned_at IS NULL", [aid]);
    const returnedRow = await db.get(
      "SELECT id FROM loaners WHERE asset_id = ? AND returned_at IS NOT NULL ORDER BY id DESC LIMIT 1",
      [aid]
    );
    let loanerId;
    if (activeRow) {
      await db.run(
        "UPDATE loaners SET employee_id = ?, borrower_name = ?, start_date = ?, return_date = ? WHERE id = ?",
        [eid, borrowerName, startStr, returnStr, activeRow.id]
      );
      loanerId = activeRow.id;
    } else if (returnedRow) {
      await db.run(
        "UPDATE loaners SET employee_id = ?, borrower_name = ?, start_date = ?, return_date = ?, returned_at = NULL WHERE id = ?",
        [eid, borrowerName, startStr, returnStr, returnedRow.id]
      );
      loanerId = returnedRow.id;
    } else {
      const result = await db.run(
        "INSERT INTO loaners (employee_id, borrower_name, asset_id, start_date, return_date) VALUES (?, ?, ?, ?, ?)",
        [eid, borrowerName, aid, startStr, returnStr]
      );
      loanerId = result.lastID;
    }
    if (
      loanerOnly === true &&
      String(asset.asset_type || "").toLowerCase() === "computer"
    ) {
      await db.run("UPDATE assets SET loaner_only = 1 WHERE id = ?", [aid]);
    }
    const created = await db.get(
      `SELECT l.id, l.employee_id, l.borrower_name, l.asset_id, l.start_date, l.return_date, l.returned_at,
        e.name as employee_name, e.department as employee_department,
        a.asset_number, a.make, a.model, a.serial, a.loaner_only
       FROM loaners l JOIN assets a ON a.id = l.asset_id LEFT JOIN employees e ON e.id = l.employee_id WHERE l.id = ?`,
      [loanerId]
    );
    res.status(201).json(created);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to create loaner" });
  }
});

// Loaners: mark as returned
app.patch("/api/loaners/:id/return", async (req, res) => {
  const { id } = req.params;
  const returnDate = req.body && req.body.returnedAt ? req.body.returnedAt : new Date().toISOString().slice(0, 10);
  try {
    const row = await db.get("SELECT id FROM loaners WHERE id = ? AND returned_at IS NULL", [id]);
    if (!row) {
      return res.status(404).json({ message: "Loaner record not found or already returned" });
    }
    await db.run("UPDATE loaners SET returned_at = ? WHERE id = ?", [returnDate.slice(0, 10), id]);
    const updated = await db.get(
      "SELECT l.id, l.employee_id, l.asset_id, l.start_date, l.return_date, l.returned_at FROM loaners l WHERE l.id = ?",
      [id]
    );
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to mark as returned" });
  }
});

// Computer 자산: loaner 전용 여부 설정 (직원 할당이 있으면 true 불가)
app.patch("/api/assets/:id/loaner-only", async (req, res) => {
  const id = Number(req.params.id);
  const { loanerOnly } = req.body || {};
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Valid asset id required" });
  }
  const want = loanerOnly === true;
  try {
    const asset = await db.get("SELECT * FROM assets WHERE id = ? AND disposed_at IS NULL", [id]);
    if (!asset) {
      return res.status(404).json({ message: "Asset not found" });
    }
    if (String(asset.asset_type || "").toLowerCase() !== "computer") {
      return res.status(400).json({ message: "Loaner-only applies to Computer assets only" });
    }
    if (want) {
      const assigned = await db.get("SELECT 1 FROM asset_assignments WHERE asset_id = ?", [id]);
      if (assigned) {
        return res.status(400).json({
          message: "Unassign this asset from the employee before marking as loaner-only.",
        });
      }
    }
    await db.run("UPDATE assets SET loaner_only = ? WHERE id = ?", [want ? 1 : 0, id]);
    const updated = await db.get("SELECT * FROM assets WHERE id = ?", [id]);
    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update loaner-only flag" });
  }
});

// 자산을 직원에게 할당하거나 재할당
app.patch("/api/assets/:id/assign", async (req, res) => {
  const { id } = req.params;
  const {
    employeeId,
    employeeName,
    computerName,
    location,
    status = "In Use",
  } = req.body || {};

  try {
    const asset = await db.get(
      "SELECT * FROM assets WHERE id = ?",
      [id]
    );
    if (!asset) {
      return res.status(404).json({ message: "Asset not found" });
    }

    // 할당 해제: employeeId와 employeeName 둘 다 없으면 assignment 삭제
    if (!employeeId && !employeeName) {
      const current = await db.get(
        `SELECT aa.employee_id, aa.location, aa.computer_name, aa.status, e.name as employee_name
         FROM asset_assignments aa
         LEFT JOIN employees e ON e.id = aa.employee_id
         WHERE aa.asset_id = ?`,
        [id]
      );
      if (current) {
        await db.run(
          `INSERT INTO asset_assignment_history (asset_id, action, employee_id, employee_name, computer_name, location)
           VALUES (?, 'unassigned', ?, ?, ?, ?)`,
          [id, current.employee_id, current.employee_name || "", current.computer_name || "", current.location || ""]
        );
      }
      await db.run(
        "DELETE FROM asset_assignments WHERE asset_id = ?",
        [id]
      );
    } else {
      let targetEmployeeId = employeeId;

      // employeeId가 없고 employeeName만 있는 경우: 이름으로 직원 찾거나 생성
      if (!targetEmployeeId && employeeName) {
        const trimmed = employeeName.trim();
        if (!trimmed) {
          return res
            .status(400)
            .json({ message: "employeeName is empty" });
        }

        let existingEmp = await db.get(
          "SELECT id FROM employees WHERE name = ?",
          [trimmed]
        );
        if (!existingEmp) {
          const insertResult = await db.run(
            "INSERT INTO employees (name, department, region) VALUES (?, ?, ?)",
            [trimmed, "Unspecified", "US"]
          );
          targetEmployeeId = insertResult.lastID;
        } else {
          targetEmployeeId = existingEmp.id;
        }
      }

      if (!targetEmployeeId) {
        return res
          .status(400)
          .json({ message: "employeeId or employeeName is required" });
      }

      const employee = await db.get(
        "SELECT * FROM employees WHERE id = ?",
        [targetEmployeeId]
      );
      if (!employee) {
        return res
          .status(404)
          .json({ message: "Employee not found" });
      }

      const isComputerType =
        String(asset.asset_type || "Computer").toLowerCase() === "computer";
      if (isComputerType && Number(asset.loaner_only) === 1) {
        return res.status(400).json({
          message:
            "This computer is loaner-only: use Loaner Management to assign, not employee assignment.",
        });
      }

      const existing = await db.get(
        `SELECT aa.id, aa.employee_id as old_employee_id, aa.location as old_location, aa.computer_name as old_computer_name, e.name as old_employee_name
         FROM asset_assignments aa
         LEFT JOIN employees e ON e.id = aa.employee_id
         WHERE aa.asset_id = ?`,
        [id]
      );

      if (!isEmployeeAssignableByAssetNumber(asset.asset_number)) {
        if (!existing) {
          return res.status(400).json({
            message:
              "This asset cannot be assigned to an employee. Only Computer and Monitor assets (asset # starting with COM or MON) can be assigned.",
          });
        }
        if (Number(existing.old_employee_id) !== Number(targetEmployeeId)) {
          return res.status(400).json({
            message:
              "This asset cannot be reassigned to another employee. Unassign first, or use a COM/MON asset.",
          });
        }
      }

      const assetType = (asset.asset_type || "Computer").toLowerCase();
      let finalComputerName = (computerName || "").trim();
      if (assetType === "monitor") {
        finalComputerName = "";
      } else {
        if (!finalComputerName) {
          return res.status(400).json({
            message: "Name of computer is required when assigning a computer.",
          });
        }
      }

      if (!location || !location.trim()) {
        return res.status(400).json({
          message: "Location is required when assigning",
        });
      }

      const newLocation = location.trim();
      if (existing) {
        const employeeChanged = existing.old_employee_id !== targetEmployeeId;
        if (employeeChanged) {
          await db.run(
            `INSERT INTO asset_assignment_history (asset_id, action, employee_id, employee_name, computer_name, location)
             VALUES (?, 'unassigned', ?, ?, ?, ?)`,
            [id, existing.old_employee_id, existing.old_employee_name || "", existing.old_computer_name || "", existing.old_location || ""]
          );
          await db.run(
            `INSERT INTO asset_assignment_history (asset_id, action, employee_id, employee_name, computer_name, location, status)
             VALUES (?, 'assigned', ?, ?, ?, ?, ?)`,
            [id, targetEmployeeId, employee.name || "", finalComputerName, newLocation, status]
          );
        } else if (existing.old_location !== newLocation) {
          await db.run(
            `INSERT INTO asset_assignment_history (asset_id, action, employee_id, employee_name, computer_name, old_location, new_location, status)
             VALUES (?, 'location_change', ?, ?, ?, ?, ?, ?)`,
            [id, targetEmployeeId, employee.name || "", finalComputerName, existing.old_location || "", newLocation, status]
          );
        }
        await db.run(
          `
          UPDATE asset_assignments
          SET employee_id = ?, computer_name = ?, location = ?, status = ?
          WHERE asset_id = ?
        `,
          [targetEmployeeId, finalComputerName, newLocation, status, id]
        );
      } else {
        await db.run(
          `
          INSERT INTO asset_assignments (asset_id, employee_id, computer_name, location, status)
          VALUES (?, ?, ?, ?, ?)
        `,
          [id, targetEmployeeId, finalComputerName, newLocation, status]
        );
        await db.run(
          `INSERT INTO asset_assignment_history (asset_id, action, employee_id, employee_name, computer_name, location, status)
           VALUES (?, 'assigned', ?, ?, ?, ?, ?)`,
          [id, targetEmployeeId, employee.name || "", finalComputerName, newLocation, status]
        );
      }
    }

    // 갱신된 자산 + 할당 정보 반환
    const updated = await db.get(
      `
      SELECT
        a.id,
        a.asset_number,
        a.make,
        a.model,
        a.serial,
        a.asset_type,
        a.loaner_only,
        aa.computer_name,
        COALESCE(aa.location, a.site_location) as location,
        aa.status,
        e.id as employee_id,
        e.name as employee_name,
        e.department as employee_department,
        l.id as loaner_id,
        l.borrower_name as loaner_name,
        l.start_date as loan_start_date,
        l.return_date as loan_return_date
      FROM assets a
      LEFT JOIN asset_assignments aa ON aa.asset_id = a.id
      LEFT JOIN employees e ON e.id = aa.employee_id
      LEFT JOIN loaners l ON l.asset_id = a.id AND l.returned_at IS NULL
      WHERE a.id = ?
    `,
      [id]
    );

    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update asset assignment" });
  }
});

// 자산 할당 이력 조회
app.get("/api/assets/:id/assignment-history", async (req, res) => {
  const { id } = req.params;
  try {
    const rows = await db.all(
      `SELECT id, asset_id, action, employee_id, employee_name, computer_name, location, old_location, new_location, status, created_at
       FROM asset_assignment_history
       WHERE asset_id = ?
       ORDER BY created_at DESC`,
      [id]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch assignment history" });
  }
});

// 자산 할당 해제 (unassignAsset)
app.patch("/api/assets/:id/unassign", async (req, res) => {
  const { id } = req.params;

  try {
    const asset = await db.get("SELECT * FROM assets WHERE id = ?", [id]);
    if (!asset) {
      return res.status(404).json({ message: "Asset not found" });
    }

    const current = await db.get(
      `SELECT aa.employee_id, aa.location, aa.computer_name, aa.status, e.name as employee_name
       FROM asset_assignments aa
       LEFT JOIN employees e ON e.id = aa.employee_id
       WHERE aa.asset_id = ?`,
      [id]
    );
    if (current) {
      await db.run(
        `INSERT INTO asset_assignment_history (asset_id, action, employee_id, employee_name, computer_name, location)
         VALUES (?, 'unassigned', ?, ?, ?, ?)`,
        [id, current.employee_id, current.employee_name || "", current.computer_name || "", current.location || ""]
      );
    }
    await db.run("DELETE FROM asset_assignments WHERE asset_id = ?", [id]);

    const updated = await db.get(
      `
      SELECT
        a.id,
        a.asset_number,
        a.make,
        a.model,
        a.serial,
        a.asset_type,
        a.loaner_only,
        aa.computer_name,
        COALESCE(aa.location, a.site_location) as location,
        aa.status,
        e.id as employee_id,
        e.name as employee_name,
        e.department as employee_department,
        l.id as loaner_id,
        l.borrower_name as loaner_name,
        l.start_date as loan_start_date,
        l.return_date as loan_return_date
      FROM assets a
      LEFT JOIN asset_assignments aa ON aa.asset_id = a.id
      LEFT JOIN employees e ON e.id = aa.employee_id
      LEFT JOIN loaners l ON l.asset_id = a.id AND l.returned_at IS NULL
      WHERE a.id = ?
    `,
      [id]
    );

    res.json(updated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to unassign asset" });
  }
});

// 자산 삭제 (asset_assignments는 FK CASCADE로 함께 삭제)
app.delete("/api/assets/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const asset = await db.get("SELECT * FROM assets WHERE id = ?", [id]);
    if (!asset) {
      return res.status(404).json({ message: "Asset not found" });
    }
    await db.run("DELETE FROM asset_assignments WHERE asset_id = ?", [id]);
    await db.run("DELETE FROM assets WHERE id = ?", [id]);
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to delete asset" });
  }
});

// 직원 삭제 (asset_assignments는 FK CASCADE로 함께 삭제)
app.delete("/api/employees/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const employee = await db.get("SELECT * FROM employees WHERE id = ?", [id]);
    if (!employee) {
      return res.status(404).json({ message: "Employee not found" });
    }
    await db.run("DELETE FROM asset_assignments WHERE employee_id = ?", [id]);
    await db.run("DELETE FROM employees WHERE id = ?", [id]);
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to delete employee" });
  }
});

function vehicleRowToJson(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    photoUrl: row.photo_url || null,
    driver: row.driver || null,
    updateDate: row.update_date || null,
    currentLocation: row.current_location || null,
    year: row.year || null,
    make: row.make || null,
    model: row.model || null,
    vin: row.vin || null,
    licensePlate: row.license_plate || null,
    color: row.color || null,
    costNew: row.cost_new || null,
    lastCheckUp: row.last_check_up || null,
    stateRegistration: row.state_registration || null,
    tagRenew: row.tag_renew || null,
    tagStatus: row.tag_status || null,
    insurance: row.insurance || null,
    insuranceStatus: row.insurance_status || null,
    policyNumber: row.policy_number || null,
    expiration: row.expiration || null,
    remark: row.remark || null,
    notes: row.notes || null,
    createdAt: row.created_at,
    purchaseMileage: row.purchase_mileage || null,
    purchaseDate: row.purchase_date || null,
    wiperBladeSize: row.wiper_blade_size || null,
    tireSize: row.tire_size || null,
  };
}

function deriveVehicleName(b) {
  const explicit = typeof b.name === "string" ? b.name.trim() : "";
  if (explicit) return explicit;
  const year = optionalTrimmedString(b.year);
  const make = optionalTrimmedString(b.make);
  const model = optionalTrimmedString(b.model);
  const parts = [year, make, model].filter(Boolean);
  if (parts.length) return parts.join(" ");
  const plate = optionalTrimmedString(b.licensePlate);
  if (plate) return plate;
  const vin = optionalTrimmedString(b.vin);
  if (vin) return vin.length > 8 ? vin.slice(-8) : vin;
  const driver = optionalTrimmedString(b.driver);
  if (driver) return driver;
  return "Vehicle";
}

function collectVehicleFieldsFromBody(b) {
  return {
    driver: optionalTrimmedString(b.driver),
    updateDate: optionalTrimmedString(b.updateDate),
    currentLocation: optionalTrimmedString(b.currentLocation),
    year: optionalTrimmedString(b.year),
    make: optionalTrimmedString(b.make),
    model: optionalTrimmedString(b.model),
    vin: optionalTrimmedString(b.vin),
    licensePlate: optionalTrimmedString(b.licensePlate),
    color: optionalTrimmedString(b.color),
    costNew: optionalTrimmedString(b.costNew),
    lastCheckUp: optionalTrimmedString(b.lastCheckUp),
    stateRegistration: optionalTrimmedString(b.stateRegistration),
    tagRenew: optionalTrimmedString(b.tagRenew),
    tagStatus: optionalTrimmedString(b.tagStatus),
    insurance: optionalTrimmedString(b.insurance),
    insuranceStatus: optionalTrimmedString(b.insuranceStatus),
    policyNumber: optionalTrimmedString(b.policyNumber),
    expiration: optionalTrimmedString(b.expiration),
    remark: optionalTrimmedString(b.remark),
    notes: optionalTrimmedString(b.notes),
    purchaseMileage: optionalTrimmedString(b.purchaseMileage),
    purchaseDate: optionalTrimmedString(b.purchaseDate),
    wiperBladeSize: optionalTrimmedString(b.wiperBladeSize),
    tireSize: optionalTrimmedString(b.tireSize),
  };
}

function vehiclePatchField(b, key, rowSnake) {
  if (!(key in b)) return rowSnake;
  return optionalTrimmedString(b[key]);
}

/** Match history repair_details to maintenance buckets; interval = months until next due from last service. */
const VEHICLE_MAINTENANCE_RULES = [
  {
    id: "regular",
    label: "Regular maintenance",
    intervalMonths: 12,
    match: (d) =>
      /REGULAR CHECKUP|IN HOUSE INSPECTION|TOTAL CHECKUP|DIAGNOSTIC|MILEAGE CHECK|RECALL SERVICE/i.test(d),
  },
  {
    id: "oil",
    label: "Oil change",
    intervalMonths: 6,
    match: (d) => /OIL CHANGE|ENGINE OIL REFILL/i.test(d),
  },
  {
    id: "wiper",
    label: "Wiper",
    intervalMonths: 12,
    match: (d) => /WIPER|WASHER FLUID REFILL/i.test(d),
  },
  {
    id: "tire",
    label: "Tire",
    intervalMonths: 8,
    match: (d) =>
      /TIRE CHANGE|TIRE REPLACEMENT|TIRE REPAIR|TIRE CHECK|TIRE ROTATION|TIRE BALANCE|TIRE PRESSURE CHECK|TIRE PRESSURE ADJUSTMENT|LOW TIRE PRESSURE|FLAT TIRE/i.test(
        d
      ),
  },
  {
    id: "brake",
    label: "Brake",
    intervalMonths: 18,
    match: (d) => /BRAKE/i.test(d),
  },
];

function parseVehicleHistoryRepairDate(s) {
  if (s == null) return null;
  const t = String(s).trim();
  if (!t) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (iso) {
    const y = Number(iso[1]);
    const mo = Number(iso[2]);
    const d = Number(iso[3]);
    if (Number.isFinite(y) && Number.isFinite(mo) && Number.isFinite(d)) {
      return new Date(y, mo - 1, d);
    }
  }
  const ts = Date.parse(t);
  if (Number.isNaN(ts)) return null;
  const dt = new Date(ts);
  return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
}

function addCalendarMonths(date, months) {
  const d = new Date(date.getTime());
  d.setMonth(d.getMonth() + months);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function diffCalendarDaysUtc(a, b) {
  const ua = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const ub = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((ub - ua) / 86400000);
}

function formatMaintenanceDueSummary(daysUntilDue) {
  if (daysUntilDue > 60) {
    const m = Math.round(daysUntilDue / 30);
    return `${m} month(s)`;
  }
  if (daysUntilDue > 14) {
    const w = Math.floor(daysUntilDue / 7);
    return `${w} week(s)`;
  }
  if (daysUntilDue === 1) return "1 day";
  return `${daysUntilDue} days`;
}

function formatMaintenanceOverdueSummary(overdueDays) {
  if (overdueDays >= 60) {
    const m = Math.floor(overdueDays / 30);
    return `${m} month(s) overdue`;
  }
  if (overdueDays >= 14) {
    const w = Math.floor(overdueDays / 7);
    return `${w} week(s) overdue`;
  }
  if (overdueDays === 1) return "1 day overdue";
  return `${overdueDays} days overdue`;
}

function computeMaintenanceItemsForVehicle(historyRows) {
  const today = new Date();
  const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const rows = Array.isArray(historyRows) ? historyRows : [];
  const items = [];
  for (const rule of VEHICLE_MAINTENANCE_RULES) {
    let lastDate = null;
    for (const row of rows) {
      const det = (row.repair_details && String(row.repair_details)) || "";
      if (!rule.match(det)) continue;
      const d = parseVehicleHistoryRepairDate(row.repair_date);
      if (!d) continue;
      if (!lastDate || d.getTime() > lastDate.getTime()) lastDate = d;
    }
    if (!lastDate) {
      items.push({
        id: rule.id,
        label: rule.label,
        status: "ok",
        summary: "No service history",
        lastServiceDate: null,
        dueDate: null,
        daysUntilDue: null,
      });
      continue;
    }
    const due = addCalendarMonths(lastDate, rule.intervalMonths);
    const daysUntilDue = diffCalendarDaysUtc(todayStart, due);
    const lastIso = lastDate.toISOString().slice(0, 10);
    const dueIso = due.toISOString().slice(0, 10);
    if (daysUntilDue < 0) {
      const overdue = -daysUntilDue;
      items.push({
        id: rule.id,
        label: rule.label,
        status: "serious",
        summary: formatMaintenanceOverdueSummary(overdue),
        lastServiceDate: lastIso,
        dueDate: dueIso,
        daysUntilDue,
      });
    } else if (daysUntilDue <= 30) {
      const s =
        daysUntilDue === 0
          ? "Due today"
          : daysUntilDue === 1
            ? "Due in 1 day"
            : `Due in ${daysUntilDue} days`;
      items.push({
        id: rule.id,
        label: rule.label,
        status: "warning",
        summary: s,
        lastServiceDate: lastIso,
        dueDate: dueIso,
        daysUntilDue,
      });
    } else {
      items.push({
        id: rule.id,
        label: rule.label,
        status: "ok",
        summary: formatMaintenanceDueSummary(daysUntilDue),
        lastServiceDate: lastIso,
        dueDate: dueIso,
        daysUntilDue,
      });
    }
  }
  return items;
}

// GAAMS: vehicles (role-gated to admin | GA)
app.get("/api/vehicles", async (req, res) => {
  try {
    const rows = await db.all("SELECT * FROM vehicles ORDER BY name COLLATE NOCASE ASC");
    res.json(rows.map(vehicleRowToJson));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch vehicles" });
  }
});

app.get("/api/vehicles/maintenance-status", async (req, res) => {
  try {
    const vehicles = await db.all("SELECT id, name, license_plate FROM vehicles ORDER BY name COLLATE NOCASE ASC");
    const allHistory = await db.all(
      "SELECT vehicle_id, repair_date, repair_details FROM vehicle_history_entries WHERE repair_date IS NOT NULL AND length(trim(repair_date)) > 0"
    );
    const byVid = new Map();
    for (const row of allHistory) {
      const vid = row.vehicle_id;
      if (!byVid.has(vid)) byVid.set(vid, []);
      byVid.get(vid).push(row);
    }
    const out = vehicles.map((v) => {
      const entries = byVid.get(v.id) || [];
      const items = computeMaintenanceItemsForVehicle(entries);
      return {
        id: v.id,
        name: v.name,
        licensePlate: v.license_plate || null,
        items,
      };
    });
    res.json({ vehicles: out });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to compute maintenance status" });
  }
});

app.post("/api/vehicles", vehicleMultipartOrJson, async (req, res) => {
  const b = req.body || {};
  const f = collectVehicleFieldsFromBody(b);
  const name = deriveVehicleName(b);
  let photoUrl = optionalTrimmedString(b.photoUrl);
  const upFiles = req.files;
  if (upFiles && upFiles.vehiclePhoto && upFiles.vehiclePhoto[0]) {
    await processVehicleUploadImage(upFiles.vehiclePhoto[0]);
    photoUrl = `/uploads/vehicles/${upFiles.vehiclePhoto[0].filename}`;
  }
  try {
    const result = await db.run(
      `INSERT INTO vehicles (
        name, notes, photo_url, driver, update_date, current_location, year, make, model, vin,
        license_plate, color, cost_new, last_check_up, state_registration, tag_renew, tag_status,
        insurance, insurance_status, policy_number, expiration, remark,
        purchase_mileage, purchase_date, wiper_blade_size, tire_size
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        name,
        f.notes,
        photoUrl,
        f.driver,
        f.updateDate,
        f.currentLocation,
        f.year,
        f.make,
        f.model,
        f.vin,
        f.licensePlate,
        f.color,
        f.costNew,
        f.lastCheckUp,
        f.stateRegistration,
        f.tagRenew,
        f.tagStatus,
        f.insurance,
        f.insuranceStatus,
        f.policyNumber,
        f.expiration,
        f.remark,
        f.purchaseMileage,
        f.purchaseDate,
        f.wiperBladeSize,
        f.tireSize,
      ]
    );
    const row = await db.get("SELECT * FROM vehicles WHERE id = ?", [result.lastID]);
    res.status(201).json(vehicleRowToJson(row));
  } catch (err) {
    console.error(err);
    if (upFiles && upFiles.vehiclePhoto && upFiles.vehiclePhoto[0]) {
      tryUnlinkVehicleUploadedFile(`/uploads/vehicles/${upFiles.vehiclePhoto[0].filename}`);
    }
    res.status(500).json({ message: "Failed to create vehicle" });
  }
});

app.patch("/api/vehicles/:id", vehicleMultipartOrJson, async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Valid vehicle id required" });
  }
  const row = await db.get("SELECT * FROM vehicles WHERE id = ?", [id]);
  if (!row) return res.status(404).json({ message: "Vehicle not found" });
  const explicitName =
    b.name !== undefined && typeof b.name === "string" && b.name.trim() ? b.name.trim() : "";
  const newName = explicitName
    ? explicitName
    : deriveVehicleName({
        name: undefined,
        driver: vehiclePatchField(b, "driver", row.driver),
        year: vehiclePatchField(b, "year", row.year),
        make: vehiclePatchField(b, "make", row.make),
        model: vehiclePatchField(b, "model", row.model),
        vin: vehiclePatchField(b, "vin", row.vin),
        licensePlate: vehiclePatchField(b, "licensePlate", row.license_plate),
      });
  if (!newName) {
    return res.status(400).json({ message: "Vehicle name is required" });
  }
  let photoUrl = row.photo_url;
  if (b.photoUrl !== undefined) {
    photoUrl = optionalTrimmedString(b.photoUrl);
  }
  const upFiles = req.files;
  if (upFiles && upFiles.vehiclePhoto && upFiles.vehiclePhoto[0]) {
    tryUnlinkVehicleUploadedFile(row.photo_url);
    await processVehicleUploadImage(upFiles.vehiclePhoto[0]);
    photoUrl = `/uploads/vehicles/${upFiles.vehiclePhoto[0].filename}`;
  }
  const driver = vehiclePatchField(b, "driver", row.driver);
  const updateDate = vehiclePatchField(b, "updateDate", row.update_date);
  const currentLocation = vehiclePatchField(b, "currentLocation", row.current_location);
  const year = vehiclePatchField(b, "year", row.year);
  const make = vehiclePatchField(b, "make", row.make);
  const model = vehiclePatchField(b, "model", row.model);
  const vin = vehiclePatchField(b, "vin", row.vin);
  const licensePlate = vehiclePatchField(b, "licensePlate", row.license_plate);
  const color = vehiclePatchField(b, "color", row.color);
  const costNew = vehiclePatchField(b, "costNew", row.cost_new);
  const lastCheckUp = vehiclePatchField(b, "lastCheckUp", row.last_check_up);
  const stateRegistration = vehiclePatchField(b, "stateRegistration", row.state_registration);
  const tagRenew = vehiclePatchField(b, "tagRenew", row.tag_renew);
  const tagStatus = vehiclePatchField(b, "tagStatus", row.tag_status);
  const insurance = vehiclePatchField(b, "insurance", row.insurance);
  const insuranceStatus = vehiclePatchField(b, "insuranceStatus", row.insurance_status);
  const policyNumber = vehiclePatchField(b, "policyNumber", row.policy_number);
  const expiration = vehiclePatchField(b, "expiration", row.expiration);
  const remark = vehiclePatchField(b, "remark", row.remark);
  let notesVal = row.notes;
  if (b.notes !== undefined) {
    notesVal = optionalTrimmedString(b.notes);
  }
  const purchaseMileage = vehiclePatchField(b, "purchaseMileage", row.purchase_mileage);
  const purchaseDate = vehiclePatchField(b, "purchaseDate", row.purchase_date);
  const wiperBladeSize = vehiclePatchField(b, "wiperBladeSize", row.wiper_blade_size);
  const tireSize = vehiclePatchField(b, "tireSize", row.tire_size);
  try {
    await db.run(
      `UPDATE vehicles SET
        name = ?, notes = ?, photo_url = ?, driver = ?, update_date = ?, current_location = ?,
        year = ?, make = ?, model = ?, vin = ?, license_plate = ?, color = ?, cost_new = ?,
        last_check_up = ?, state_registration = ?, tag_renew = ?, tag_status = ?,
        insurance = ?, insurance_status = ?, policy_number = ?, expiration = ?, remark = ?,
        purchase_mileage = ?, purchase_date = ?, wiper_blade_size = ?, tire_size = ?
      WHERE id = ?`,
      [
        newName,
        notesVal,
        photoUrl,
        driver,
        updateDate,
        currentLocation,
        year,
        make,
        model,
        vin,
        licensePlate,
        color,
        costNew,
        lastCheckUp,
        stateRegistration,
        tagRenew,
        tagStatus,
        insurance,
        insuranceStatus,
        policyNumber,
        expiration,
        remark,
        purchaseMileage,
        purchaseDate,
        wiperBladeSize,
        tireSize,
        id,
      ]
    );
    const updated = await db.get("SELECT * FROM vehicles WHERE id = ?", [id]);
    res.json(vehicleRowToJson(updated));
  } catch (err) {
    console.error(err);
    if (upFiles && upFiles.vehiclePhoto && upFiles.vehiclePhoto[0]) {
      tryUnlinkVehicleUploadedFile(`/uploads/vehicles/${upFiles.vehiclePhoto[0].filename}`);
    }
    res.status(500).json({ message: "Failed to update vehicle" });
  }
});

app.delete("/api/vehicles/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Valid vehicle id required" });
  }
  try {
    const row = await db.get("SELECT * FROM vehicles WHERE id = ?", [id]);
    if (!row) return res.status(404).json({ message: "Vehicle not found" });
    tryUnlinkVehicleUploadedFile(row.photo_url);
    const result = await db.run("DELETE FROM vehicles WHERE id = ?", [id]);
    if (!result || result.changes === 0) {
      return res.status(404).json({ message: "Vehicle not found" });
    }
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to delete vehicle" });
  }
});

function vehicleHistoryRowToJson(row) {
  if (!row) return null;
  return {
    id: row.id,
    vehicleId: row.vehicle_id,
    sortOrder: row.sort_order,
    repairDate: row.repair_date || null,
    repairDetails: row.repair_details || null,
    repairShop: row.repair_shop || null,
    amount: row.amount || null,
    currentMileage: row.current_mileage || null,
    oilChangeMileage: row.oil_change_mileage || null,
    nextOilDue: row.next_oil_due || null,
    nextOilEmphasis: Number(row.next_oil_emphasis) === 1,
    insuranceStart: row.insurance_start || null,
    insuranceEnd: row.insurance_end || null,
    insuranceCompany: row.insurance_company || null,
    remindIn: row.remind_in || null,
    pic: row.pic || null,
    remarks: row.remarks || null,
    rowHighlight: row.row_highlight || null,
    createdAt: row.created_at,
  };
}

function parseVehicleHistoryBody(b) {
  const raw = b || {};
  const nextOilEmphasis =
    raw.nextOilEmphasis === true || raw.nextOilEmphasis === 1 || raw.nextOilEmphasis === "1" ? 1 : 0;
  const rh = optionalTrimmedString(raw.rowHighlight);
  const rowHighlight = rh === "yellow" ? "yellow" : "";
  return {
    repair_date: optionalTrimmedString(raw.repairDate),
    repair_details: optionalTrimmedString(raw.repairDetails),
    repair_shop: optionalTrimmedString(raw.repairShop),
    amount: optionalTrimmedString(raw.amount),
    current_mileage: optionalTrimmedString(raw.currentMileage),
    oil_change_mileage: optionalTrimmedString(raw.oilChangeMileage),
    next_oil_due: optionalTrimmedString(raw.nextOilDue),
    next_oil_emphasis: nextOilEmphasis,
    insurance_start: optionalTrimmedString(raw.insuranceStart),
    insurance_end: optionalTrimmedString(raw.insuranceEnd),
    insurance_company: optionalTrimmedString(raw.insuranceCompany),
    remind_in: optionalTrimmedString(raw.remindIn),
    pic: optionalTrimmedString(raw.pic),
    remarks: optionalTrimmedString(raw.remarks),
    row_highlight: rowHighlight,
  };
}

app.get("/api/vehicles/:vehicleId/ledger", async (req, res) => {
  const vehicleId = Number(req.params.vehicleId);
  if (!Number.isFinite(vehicleId)) {
    return res.status(400).json({ message: "Valid vehicle id required" });
  }
  try {
    const row = await db.get("SELECT * FROM vehicles WHERE id = ?", [vehicleId]);
    if (!row) return res.status(404).json({ message: "Vehicle not found" });
    const entries = await db.all(
      "SELECT * FROM vehicle_history_entries WHERE vehicle_id = ? ORDER BY sort_order ASC, id ASC",
      [vehicleId]
    );
    res.json({
      vehicle: vehicleRowToJson(row),
      entries: entries.map(vehicleHistoryRowToJson),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load vehicle ledger" });
  }
});

app.post("/api/vehicles/:vehicleId/history", async (req, res) => {
  const vehicleId = Number(req.params.vehicleId);
  if (!Number.isFinite(vehicleId)) {
    return res.status(400).json({ message: "Valid vehicle id required" });
  }
  try {
    const vrow = await db.get("SELECT id FROM vehicles WHERE id = ?", [vehicleId]);
    if (!vrow) return res.status(404).json({ message: "Vehicle not found" });
    const sr = await db.get(
      "SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM vehicle_history_entries WHERE vehicle_id = ?",
      [vehicleId]
    );
    const sortOrder = sr && sr.n != null ? sr.n : 0;
    const p = parseVehicleHistoryBody(req.body);
    const result = await db.run(
      `INSERT INTO vehicle_history_entries (
        vehicle_id, sort_order, repair_date, repair_details, repair_shop, amount, current_mileage,
        oil_change_mileage, next_oil_due, next_oil_emphasis, insurance_start, insurance_end, insurance_company,
        remind_in, pic, remarks, row_highlight
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        vehicleId,
        sortOrder,
        p.repair_date,
        p.repair_details,
        p.repair_shop,
        p.amount,
        p.current_mileage,
        p.oil_change_mileage,
        p.next_oil_due,
        p.next_oil_emphasis,
        p.insurance_start,
        p.insurance_end,
        p.insurance_company,
        p.remind_in,
        p.pic,
        p.remarks,
        p.row_highlight,
      ]
    );
    const created = await db.get("SELECT * FROM vehicle_history_entries WHERE id = ?", [result.lastID]);
    res.status(201).json(vehicleHistoryRowToJson(created));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to create history entry" });
  }
});

/** Bulk create (CSV import). One request avoids hitting per-IP API rate limits on large files. */
app.post("/api/vehicles/:vehicleId/history/batch", async (req, res) => {
  const vehicleId = Number(req.params.vehicleId);
  if (!Number.isFinite(vehicleId)) {
    return res.status(400).json({ message: "Valid vehicle id required" });
  }
  const rawEntries = req.body && Array.isArray(req.body.entries) ? req.body.entries : null;
  if (!rawEntries || rawEntries.length === 0) {
    return res.status(400).json({ message: "entries array is required" });
  }
  if (rawEntries.length > 5000) {
    return res.status(400).json({ message: "Too many rows at once (max 5000)" });
  }
  try {
    const vrow = await db.get("SELECT id FROM vehicles WHERE id = ?", [vehicleId]);
    if (!vrow) return res.status(404).json({ message: "Vehicle not found" });
    const sr = await db.get(
      "SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM vehicle_history_entries WHERE vehicle_id = ?",
      [vehicleId]
    );
    let sortOrder = sr && sr.n != null ? sr.n : 0;
    await db.exec("BEGIN");
    try {
      for (const raw of rawEntries) {
        const p = parseVehicleHistoryBody(raw);
        await db.run(
          `INSERT INTO vehicle_history_entries (
            vehicle_id, sort_order, repair_date, repair_details, repair_shop, amount, current_mileage,
            oil_change_mileage, next_oil_due, next_oil_emphasis, insurance_start, insurance_end, insurance_company,
            remind_in, pic, remarks, row_highlight
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            vehicleId,
            sortOrder,
            p.repair_date,
            p.repair_details,
            p.repair_shop,
            p.amount,
            p.current_mileage,
            p.oil_change_mileage,
            p.next_oil_due,
            p.next_oil_emphasis,
            p.insurance_start,
            p.insurance_end,
            p.insurance_company,
            p.remind_in,
            p.pic,
            p.remarks,
            p.row_highlight,
          ]
        );
        sortOrder += 1;
      }
      await db.exec("COMMIT");
    } catch (e) {
      await db.exec("ROLLBACK");
      throw e;
    }
    res.status(201).json({ ok: true, count: rawEntries.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to import history batch" });
  }
});

app.patch("/api/vehicles/:vehicleId/history/:entryId", async (req, res) => {
  const vehicleId = Number(req.params.vehicleId);
  const entryId = Number(req.params.entryId);
  if (!Number.isFinite(vehicleId) || !Number.isFinite(entryId)) {
    return res.status(400).json({ message: "Valid ids required" });
  }
  try {
    const existing = await db.get(
      "SELECT * FROM vehicle_history_entries WHERE id = ? AND vehicle_id = ?",
      [entryId, vehicleId]
    );
    if (!existing) return res.status(404).json({ message: "Entry not found" });
    const p = parseVehicleHistoryBody(req.body);
    await db.run(
      `UPDATE vehicle_history_entries SET
        repair_date = ?, repair_details = ?, repair_shop = ?, amount = ?, current_mileage = ?,
        oil_change_mileage = ?, next_oil_due = ?, next_oil_emphasis = ?, insurance_start = ?, insurance_end = ?,
        insurance_company = ?, remind_in = ?, pic = ?, remarks = ?, row_highlight = ?
      WHERE id = ? AND vehicle_id = ?`,
      [
        p.repair_date,
        p.repair_details,
        p.repair_shop,
        p.amount,
        p.current_mileage,
        p.oil_change_mileage,
        p.next_oil_due,
        p.next_oil_emphasis,
        p.insurance_start,
        p.insurance_end,
        p.insurance_company,
        p.remind_in,
        p.pic,
        p.remarks,
        p.row_highlight,
        entryId,
        vehicleId,
      ]
    );
    const updated = await db.get("SELECT * FROM vehicle_history_entries WHERE id = ?", [entryId]);
    res.json(vehicleHistoryRowToJson(updated));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update history entry" });
  }
});

app.delete("/api/vehicles/:vehicleId/history/:entryId", async (req, res) => {
  const vehicleId = Number(req.params.vehicleId);
  const entryId = Number(req.params.entryId);
  if (!Number.isFinite(vehicleId) || !Number.isFinite(entryId)) {
    return res.status(400).json({ message: "Valid ids required" });
  }
  try {
    const result = await db.run("DELETE FROM vehicle_history_entries WHERE id = ? AND vehicle_id = ?", [
      entryId,
      vehicleId,
    ]);
    if (!result || result.changes === 0) {
      return res.status(404).json({ message: "Entry not found" });
    }
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to delete history entry" });
  }
});

function dormInfoRowToJson(row) {
  if (!row) return null;
  return {
    id: row.id,
    dormName: row.dorm_name,
    dormAddress: row.dorm_address,
    isPurchased: Number(row.is_purchased) === 1,
    contractStartDate: row.contract_start_date || null,
    buildingStructure: row.building_structure || null,
    floorArea: row.floor_area || null,
    roomCount: row.room_count != null ? row.room_count : null,
    bathroomCount: row.bathroom_count != null ? row.bathroom_count : null,
    capacity: row.capacity != null ? row.capacity : null,
    facadePhotoUrl: row.facade_photo_url || null,
    mapUrl: row.map_url || null,
    distanceFromCompany: row.distance_from_company || null,
    commuteTime: row.commute_time || null,
    koreanMartTimeDistance: row.korean_mart_time_distance || null,
    linkUrl: row.link_url || null,
    mailboxNumber: row.mailbox_number || null,
    gateCode: row.gate_code || null,
    waterVendor: row.water_vendor || null,
    groundwaterVendor: row.groundwater_vendor || null,
    gasVendor: row.gas_vendor || null,
    electricVendor: row.electric_vendor || null,
    trashVendor: row.trash_vendor || null,
    internetVendor: row.internet_vendor || null,
    landscapingVendor: row.landscaping_vendor || null,
    floorPlan1fUrl: row.floor_plan_1f_url || null,
    floorPlan2fUrl: row.floor_plan_2f_url || null,
    notes: row.notes || null,
    createdAt: row.created_at,
  };
}

function parseOptionalIntDorm(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = parseInt(String(v), 10);
  return Number.isFinite(n) ? n : null;
}

function parseIsPurchasedBody(b) {
  if (b.isPurchased === true || b.isPurchased === 1 || b.isPurchased === "1") return 1;
  if (b.isPurchased === false || b.isPurchased === 0 || b.isPurchased === "0") return 0;
  if (b.isPurchased === "true") return 1;
  if (b.isPurchased === "false") return 0;
  return null;
}

function optionalTrimmedString(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return String(v).trim() || null;
  const t = v.trim();
  return t ? t : null;
}

// GAAMS: dorm_info (admin | GA); JSON uses camelCase
app.get("/api/dorms", async (req, res) => {
  try {
    const rows = await db.all(
      "SELECT * FROM dorm_info ORDER BY dorm_name COLLATE NOCASE ASC"
    );
    res.json(rows.map(dormInfoRowToJson));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch dorms" });
  }
});

app.post("/api/dorms", dormMultipartOrJson, async (req, res) => {
  const b = req.body || {};
  const dormName = typeof b.dormName === "string" ? b.dormName.trim() : "";
  const dormAddress = typeof b.dormAddress === "string" ? b.dormAddress.trim() : "";
  if (!dormName || !dormAddress) {
    return res.status(400).json({ message: "Dorm name and dorm address are required" });
  }
  const isPurchased = parseIsPurchasedBody(b);
  if (isPurchased === null) {
    return res.status(400).json({ message: "Purchase status is required" });
  }
  let contractStart = optionalTrimmedString(b.contractStartDate);
  if (isPurchased === 1) contractStart = null;
  if (isPurchased === 0 && !contractStart) {
    return res.status(400).json({
      message: "Contract start date is required when purchase is No (lease/contract)",
    });
  }

  const buildingStructure = optionalTrimmedString(b.buildingStructure);
  const floorArea = optionalTrimmedString(b.floorArea);
  const roomCount = parseOptionalIntDorm(b.roomCount);
  const bathroomCount = parseOptionalIntDorm(b.bathroomCount);
  const capacity = parseOptionalIntDorm(b.capacity);
  let facadePhotoUrl = optionalTrimmedString(b.facadePhotoUrl);
  let mapUrl = optionalTrimmedString(b.mapUrl);
  const upFiles = req.files;
  if (upFiles && upFiles.facadePhoto && upFiles.facadePhoto[0]) {
    facadePhotoUrl = `/uploads/dorms/${upFiles.facadePhoto[0].filename}`;
  }
  if (upFiles && upFiles.mapImage && upFiles.mapImage[0]) {
    mapUrl = `/uploads/dorms/${upFiles.mapImage[0].filename}`;
  }
  const distanceFromCompany = optionalTrimmedString(b.distanceFromCompany);
  const commuteTime = optionalTrimmedString(b.commuteTime);
  const koreanMartTimeDistance = optionalTrimmedString(b.koreanMartTimeDistance);
  const linkUrl = optionalTrimmedString(b.linkUrl);
  const mailboxNumber = optionalTrimmedString(b.mailboxNumber);
  const gateCode = optionalTrimmedString(b.gateCode);
  const waterVendor = optionalTrimmedString(b.waterVendor);
  const groundwaterVendor = optionalTrimmedString(b.groundwaterVendor);
  const gasVendor = optionalTrimmedString(b.gasVendor);
  const electricVendor = optionalTrimmedString(b.electricVendor);
  const trashVendor = optionalTrimmedString(b.trashVendor);
  const internetVendor = optionalTrimmedString(b.internetVendor);
  const landscapingVendor = optionalTrimmedString(b.landscapingVendor);
  let floorPlan1fUrl = optionalTrimmedString(b.floorPlan1fUrl);
  let floorPlan2fUrl = optionalTrimmedString(b.floorPlan2fUrl);
  if (upFiles && upFiles.floorPlan1f && upFiles.floorPlan1f[0]) {
    floorPlan1fUrl = `/uploads/dorms/${upFiles.floorPlan1f[0].filename}`;
  }
  if (upFiles && upFiles.floorPlan2f && upFiles.floorPlan2f[0]) {
    floorPlan2fUrl = `/uploads/dorms/${upFiles.floorPlan2f[0].filename}`;
  }
  const notes = optionalTrimmedString(b.notes);

  try {
    const result = await db.run(
      `INSERT INTO dorm_info (
        dorm_name, dorm_address, is_purchased, contract_start_date,
        building_structure, floor_area, room_count, bathroom_count, capacity,
        facade_photo_url, map_url, distance_from_company, commute_time,
        korean_mart_time_distance, link_url, mailbox_number, gate_code,
        water_vendor, groundwater_vendor, gas_vendor, electric_vendor,
        trash_vendor, internet_vendor, landscaping_vendor,
        floor_plan_1f_url, floor_plan_2f_url, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        dormName,
        dormAddress,
        isPurchased,
        contractStart,
        buildingStructure,
        floorArea,
        roomCount,
        bathroomCount,
        capacity,
        facadePhotoUrl,
        mapUrl,
        distanceFromCompany,
        commuteTime,
        koreanMartTimeDistance,
        linkUrl,
        mailboxNumber,
        gateCode,
        waterVendor,
        groundwaterVendor,
        gasVendor,
        electricVendor,
        trashVendor,
        internetVendor,
        landscapingVendor,
        floorPlan1fUrl,
        floorPlan2fUrl,
        notes,
      ]
    );
    const row = await db.get("SELECT * FROM dorm_info WHERE id = ?", [result.lastID]);
    res.status(201).json(dormInfoRowToJson(row));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to create dorm" });
  }
});

app.patch("/api/dorms/:id", dormMultipartOrJson, async (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Valid dorm id required" });
  }
  const row = await db.get("SELECT * FROM dorm_info WHERE id = ?", [id]);
  if (!row) return res.status(404).json({ message: "Dorm not found" });

  const dormName =
    b.dormName !== undefined && typeof b.dormName === "string"
      ? b.dormName.trim()
      : String(row.dorm_name || "").trim();
  const dormAddress =
    b.dormAddress !== undefined && typeof b.dormAddress === "string"
      ? b.dormAddress.trim()
      : String(row.dorm_address || "").trim();
  if (!dormName || !dormAddress) {
    return res.status(400).json({ message: "Dorm name and dorm address cannot be empty" });
  }

  let isPurchased = Number(row.is_purchased) === 1 ? 1 : 0;
  if (b.isPurchased !== undefined && b.isPurchased !== null) {
    const p = parseIsPurchasedBody(b);
    if (p === null) {
      return res.status(400).json({ message: "Invalid purchase status" });
    }
    isPurchased = p;
  }

  let contractStart = row.contract_start_date;
  if (b.contractStartDate !== undefined) {
    const t = optionalTrimmedString(b.contractStartDate);
    contractStart = t;
  }
  if (isPurchased === 1) contractStart = null;
  if (isPurchased === 0 && !(contractStart && String(contractStart).trim())) {
    return res.status(400).json({
      message: "Contract start date is required when purchase is No",
    });
  }

  const mergeStr = (keyDb, keyBody) => {
    if (b[keyBody] !== undefined) return optionalTrimmedString(b[keyBody]);
    return row[keyDb] || null;
  };
  const mergeInt = (keyDb, keyBody) => {
    if (b[keyBody] !== undefined) return parseOptionalIntDorm(b[keyBody]);
    return row[keyDb] != null ? row[keyDb] : null;
  };

  const buildingStructure = mergeStr("building_structure", "buildingStructure");
  const floorArea = mergeStr("floor_area", "floorArea");
  const roomCount = mergeInt("room_count", "roomCount");
  const bathroomCount = mergeInt("bathroom_count", "bathroomCount");
  const capacity = mergeInt("capacity", "capacity");
  let facadePhotoUrl = mergeStr("facade_photo_url", "facadePhotoUrl");
  let mapUrl = mergeStr("map_url", "mapUrl");
  const upFiles = req.files;
  if (upFiles && upFiles.facadePhoto && upFiles.facadePhoto[0]) {
    tryUnlinkDormUploadedFile(row.facade_photo_url);
    facadePhotoUrl = `/uploads/dorms/${upFiles.facadePhoto[0].filename}`;
  }
  if (upFiles && upFiles.mapImage && upFiles.mapImage[0]) {
    tryUnlinkDormUploadedFile(row.map_url);
    mapUrl = `/uploads/dorms/${upFiles.mapImage[0].filename}`;
  }
  const distanceFromCompany = mergeStr("distance_from_company", "distanceFromCompany");
  const commuteTime = mergeStr("commute_time", "commuteTime");
  const koreanMartTimeDistance = mergeStr("korean_mart_time_distance", "koreanMartTimeDistance");
  const linkUrl = mergeStr("link_url", "linkUrl");
  const mailboxNumber = mergeStr("mailbox_number", "mailboxNumber");
  const gateCode = mergeStr("gate_code", "gateCode");
  const waterVendor = mergeStr("water_vendor", "waterVendor");
  const groundwaterVendor = mergeStr("groundwater_vendor", "groundwaterVendor");
  const gasVendor = mergeStr("gas_vendor", "gasVendor");
  const electricVendor = mergeStr("electric_vendor", "electricVendor");
  const trashVendor = mergeStr("trash_vendor", "trashVendor");
  const internetVendor = mergeStr("internet_vendor", "internetVendor");
  const landscapingVendor = mergeStr("landscaping_vendor", "landscapingVendor");
  let floorPlan1fUrl = mergeStr("floor_plan_1f_url", "floorPlan1fUrl");
  let floorPlan2fUrl = mergeStr("floor_plan_2f_url", "floorPlan2fUrl");
  if (upFiles && upFiles.floorPlan1f && upFiles.floorPlan1f[0]) {
    tryUnlinkDormUploadedFile(row.floor_plan_1f_url);
    floorPlan1fUrl = `/uploads/dorms/${upFiles.floorPlan1f[0].filename}`;
  }
  if (upFiles && upFiles.floorPlan2f && upFiles.floorPlan2f[0]) {
    tryUnlinkDormUploadedFile(row.floor_plan_2f_url);
    floorPlan2fUrl = `/uploads/dorms/${upFiles.floorPlan2f[0].filename}`;
  }
  const notes = mergeStr("notes", "notes");

  try {
    await db.run(
      `UPDATE dorm_info SET
        dorm_name = ?, dorm_address = ?, is_purchased = ?, contract_start_date = ?,
        building_structure = ?, floor_area = ?, room_count = ?, bathroom_count = ?, capacity = ?,
        facade_photo_url = ?, map_url = ?, distance_from_company = ?, commute_time = ?,
        korean_mart_time_distance = ?, link_url = ?, mailbox_number = ?, gate_code = ?,
        water_vendor = ?, groundwater_vendor = ?, gas_vendor = ?, electric_vendor = ?,
        trash_vendor = ?, internet_vendor = ?, landscaping_vendor = ?,
        floor_plan_1f_url = ?, floor_plan_2f_url = ?, notes = ?
      WHERE id = ?`,
      [
        dormName,
        dormAddress,
        isPurchased,
        contractStart,
        buildingStructure,
        floorArea,
        roomCount,
        bathroomCount,
        capacity,
        facadePhotoUrl,
        mapUrl,
        distanceFromCompany,
        commuteTime,
        koreanMartTimeDistance,
        linkUrl,
        mailboxNumber,
        gateCode,
        waterVendor,
        groundwaterVendor,
        gasVendor,
        electricVendor,
        trashVendor,
        internetVendor,
        landscapingVendor,
        floorPlan1fUrl,
        floorPlan2fUrl,
        notes,
        id,
      ]
    );
    const updated = await db.get("SELECT * FROM dorm_info WHERE id = ?", [id]);
    res.json(dormInfoRowToJson(updated));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update dorm" });
  }
});

app.delete("/api/dorms/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Valid dorm id required" });
  }
  try {
    const existing = await db.get(
      "SELECT facade_photo_url, map_url, floor_plan_1f_url, floor_plan_2f_url FROM dorm_info WHERE id = ?",
      [id]
    );
    if (!existing) {
      return res.status(404).json({ message: "Dorm not found" });
    }
    const result = await db.run("DELETE FROM dorm_info WHERE id = ?", [id]);
    if (!result || result.changes === 0) {
      return res.status(404).json({ message: "Dorm not found" });
    }
    tryUnlinkDormUploadedFile(existing.facade_photo_url);
    tryUnlinkDormUploadedFile(existing.map_url);
    tryUnlinkDormUploadedFile(existing.floor_plan_1f_url);
    tryUnlinkDormUploadedFile(existing.floor_plan_2f_url);
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to delete dorm" });
  }
});

const GAAMS_TERMITE_KEY = "termite_inspection";

function defaultTermiteInspectionPayload() {
  return { byDormId: {} };
}

app.get("/api/gaams/termite-inspection", async (req, res) => {
  try {
    const row = await db.get("SELECT value FROM gaams_kv WHERE key = ?", [GAAMS_TERMITE_KEY]);
    if (!row || !row.value) {
      return res.json(defaultTermiteInspectionPayload());
    }
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== "object") {
      return res.json(defaultTermiteInspectionPayload());
    }
    if (!parsed.byDormId || typeof parsed.byDormId !== "object") {
      parsed.byDormId = {};
    }
    return res.json(parsed);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load termite inspection data" });
  }
});

app.put("/api/gaams/termite-inspection", async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({ message: "Invalid body" });
  }
  const by = body.byDormId;
  if (by !== undefined && (typeof by !== "object" || Array.isArray(by))) {
    return res.status(400).json({ message: "byDormId must be an object" });
  }
  const payload = {
    byDormId: by && typeof by === "object" && !Array.isArray(by) ? by : {},
  };
  let str;
  try {
    str = JSON.stringify(payload);
  } catch (_) {
    return res.status(400).json({ message: "Could not serialize data" });
  }
  if (str.length > 2 * 1024 * 1024) {
    return res.status(400).json({ message: "Payload too large" });
  }
  try {
    await db.run(
      `INSERT INTO gaams_kv (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      [GAAMS_TERMITE_KEY, str]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to save termite inspection data" });
  }
});

const GAAMS_HOA_FEE_KEY = "hoa_fee_history";

function defaultHoaFeeHistoryPayload() {
  return { byDormId: {} };
}

app.get("/api/gaams/hoa-fee-history", async (req, res) => {
  try {
    const row = await db.get("SELECT value FROM gaams_kv WHERE key = ?", [GAAMS_HOA_FEE_KEY]);
    if (!row || !row.value) {
      return res.json(defaultHoaFeeHistoryPayload());
    }
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== "object") {
      return res.json(defaultHoaFeeHistoryPayload());
    }
    if (!parsed.byDormId || typeof parsed.byDormId !== "object") {
      parsed.byDormId = {};
    }
    return res.json(parsed);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load HOA fee history" });
  }
});

app.put("/api/gaams/hoa-fee-history", async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({ message: "Invalid body" });
  }
  const by = body.byDormId;
  if (by !== undefined && (typeof by !== "object" || Array.isArray(by))) {
    return res.status(400).json({ message: "byDormId must be an object" });
  }
  const payload = {
    byDormId: by && typeof by === "object" && !Array.isArray(by) ? by : {},
  };
  let str;
  try {
    str = JSON.stringify(payload);
  } catch (_) {
    return res.status(400).json({ message: "Could not serialize data" });
  }
  if (str.length > 2 * 1024 * 1024) {
    return res.status(400).json({ message: "Payload too large" });
  }
  try {
    await db.run(
      `INSERT INTO gaams_kv (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      [GAAMS_HOA_FEE_KEY, str]
    );
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to save HOA fee history" });
  }
});

function parseGaamsBool(v) {
  if (v === true || v === 1) return true;
  if (v === false || v === 0) return false;
  if (v == null) return false;
  const s = String(v).trim().toLowerCase();
  return s === "1" || s === "true" || s === "on" || s === "yes";
}

function gaamsContractRowToJson(row) {
  if (!row) return null;
  const st = row.status != null ? String(row.status).trim().toLowerCase() : "active";
  return {
    id: row.id,
    category: row.category != null && String(row.category).trim() !== "" ? String(row.category).trim() : "",
    vendorName: row.vendor_name,
    contractYear: row.contract_year,
    startDate: row.start_date,
    endDate: row.end_date,
    isRecurring: Number(row.is_recurring) === 1,
    status: st === "terminated" ? "terminated" : "active",
    fileUrl: "/uploads/contracts/" + row.stored_filename,
    originalFilename: row.original_filename,
    createdAt: row.created_at,
  };
}

function parseGaamsIsoDate(v) {
  if (v == null || typeof v !== "string") return null;
  const t = v.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return null;
  const parts = t.split("-").map(Number);
  const y = parts[0];
  const mo = parts[1];
  const d = parts[2];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return t;
}

app.get("/api/gaams/contracts", async (req, res) => {
  try {
    const categoryQ = optionalTrimmedString(req.query.category);
    const vendorQ = optionalTrimmedString(req.query.vendor);
    const yearQ = req.query.year;
    let sql = "SELECT * FROM gaams_contracts WHERE 1=1";
    const params = [];
    if (categoryQ) {
      sql += " AND category = ?";
      params.push(categoryQ);
    }
    if (vendorQ) {
      sql += " AND vendor_name = ?";
      params.push(vendorQ);
    }
    if (yearQ != null && String(yearQ).trim() !== "") {
      const y = parseInt(String(yearQ), 10);
      if (Number.isFinite(y)) {
        sql += " AND contract_year = ?";
        params.push(y);
      }
    }
    sql += " ORDER BY end_date ASC, category COLLATE NOCASE ASC, vendor_name COLLATE NOCASE ASC, id ASC";
    const rows = await db.all(sql, params);
    res.json(rows.map(gaamsContractRowToJson));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to load contracts" });
  }
});

app.post(
  "/api/gaams/contracts",
  (req, res, next) => {
    contractUpload.single("file")(req, res, (err) => {
      if (err) {
        const msg =
          err.code === "LIMIT_FILE_SIZE"
            ? "File too large (max 25 MB)"
            : String(err.message || "").includes("Allowed types")
              ? err.message
              : "Upload failed";
        return res.status(400).json({ message: msg });
      }
      next();
    });
  },
  async (req, res) => {
    const f = req.file;
    if (!f) {
      return res.status(400).json({ message: "File is required" });
    }
    const category = optionalTrimmedString(req.body?.category);
    const vendorName = optionalTrimmedString(req.body?.vendorName);
    const year = parseInt(req.body?.contractYear, 10);
    const isRecurring = parseGaamsBool(req.body?.isRecurring);
    const startDate = parseGaamsIsoDate(req.body?.startDate);
    let endDate = parseGaamsIsoDate(req.body?.endDate);
    if (!isRecurring) {
      endDate = startDate;
    }
    if (!category) {
      tryUnlinkGaamsContractFile(`/uploads/contracts/${f.filename}`);
      return res.status(400).json({ message: "Category is required" });
    }
    if (!vendorName) {
      tryUnlinkGaamsContractFile(`/uploads/contracts/${f.filename}`);
      return res.status(400).json({ message: "Vendor name is required" });
    }
    if (!Number.isFinite(year) || year < 1900 || year > 2100) {
      tryUnlinkGaamsContractFile(`/uploads/contracts/${f.filename}`);
      return res.status(400).json({ message: "Valid classification year is required" });
    }
    if (!startDate) {
      tryUnlinkGaamsContractFile(`/uploads/contracts/${f.filename}`);
      return res.status(400).json({ message: "Start date (YYYY-MM-DD) is required" });
    }
    if (isRecurring && !endDate) {
      tryUnlinkGaamsContractFile(`/uploads/contracts/${f.filename}`);
      return res.status(400).json({ message: "End date (YYYY-MM-DD) is required for recurring contracts" });
    }
    if (!endDate) {
      tryUnlinkGaamsContractFile(`/uploads/contracts/${f.filename}`);
      return res.status(400).json({ message: "End date could not be determined" });
    }
    if (endDate < startDate) {
      tryUnlinkGaamsContractFile(`/uploads/contracts/${f.filename}`);
      return res.status(400).json({ message: "End date must be on or after start date" });
    }
    const orig = path.basename(f.originalname || "contract.pdf");
    const safeOrig = orig.length > 240 ? orig.slice(0, 240) : orig;
    try {
      const result = await db.run(
        `INSERT INTO gaams_contracts (
          category, vendor_name, contract_year, start_date, end_date, is_recurring, status, stored_filename, original_filename
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        [category, vendorName, year, startDate, endDate, isRecurring ? 1 : 0, f.filename, safeOrig]
      );
      const created = await db.get("SELECT * FROM gaams_contracts WHERE id = ?", [result.lastID]);
      res.status(201).json(gaamsContractRowToJson(created));
    } catch (err) {
      console.error(err);
      tryUnlinkGaamsContractFile(`/uploads/contracts/${f.filename}`);
      res.status(500).json({ message: "Failed to save contract" });
    }
  }
);

app.patch("/api/gaams/contracts/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Valid id required" });
  }
  try {
    const row = await db.get("SELECT * FROM gaams_contracts WHERE id = ?", [id]);
    if (!row) return res.status(404).json({ message: "Contract not found" });
    const b = req.body || {};
    const category =
      b.category != null ? optionalTrimmedString(b.category) : row.category || "";
    const vendorName =
      b.vendorName != null ? optionalTrimmedString(b.vendorName) : row.vendor_name;
    const yearRaw = b.contractYear != null ? parseInt(b.contractYear, 10) : row.contract_year;
    const isRecurring =
      b.isRecurring != null ? parseGaamsBool(b.isRecurring) : Number(row.is_recurring) === 1;
    const startDate =
      b.startDate != null ? parseGaamsIsoDate(b.startDate) : row.start_date;
    let endDate = b.endDate != null ? parseGaamsIsoDate(b.endDate) : row.end_date;
    if (!isRecurring) {
      endDate = startDate;
    }
    if (!category) {
      return res.status(400).json({ message: "Category is required" });
    }
    if (!vendorName) {
      return res.status(400).json({ message: "Vendor name is required" });
    }
    if (!Number.isFinite(yearRaw) || yearRaw < 1900 || yearRaw > 2100) {
      return res.status(400).json({ message: "Valid classification year is required" });
    }
    if (!startDate) {
      return res.status(400).json({ message: "Start date (YYYY-MM-DD) is required" });
    }
    if (isRecurring && !endDate) {
      return res.status(400).json({ message: "End date (YYYY-MM-DD) is required for recurring contracts" });
    }
    if (!endDate) {
      return res.status(400).json({ message: "End date (YYYY-MM-DD) is required" });
    }
    if (endDate < startDate) {
      return res.status(400).json({ message: "End date must be on or after start date" });
    }
    await db.run(
      `UPDATE gaams_contracts SET
        category = ?, vendor_name = ?, contract_year = ?, start_date = ?, end_date = ?, is_recurring = ?
      WHERE id = ?`,
      [category, vendorName, yearRaw, startDate, endDate, isRecurring ? 1 : 0, id]
    );
    const updated = await db.get("SELECT * FROM gaams_contracts WHERE id = ?", [id]);
    res.json(gaamsContractRowToJson(updated));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update contract" });
  }
});

app.post("/api/gaams/contracts/:id/terminate", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Valid id required" });
  }
  try {
    const row = await db.get("SELECT * FROM gaams_contracts WHERE id = ?", [id]);
    if (!row) return res.status(404).json({ message: "Contract not found" });
    if (Number(row.is_recurring) !== 1) {
      return res.status(400).json({ message: "Only recurring contracts can be terminated" });
    }
    const st = row.status != null ? String(row.status).trim().toLowerCase() : "active";
    if (st === "terminated") {
      return res.status(400).json({ message: "Contract is already terminated" });
    }
    await db.run("UPDATE gaams_contracts SET status = 'terminated' WHERE id = ?", [id]);
    const updated = await db.get("SELECT * FROM gaams_contracts WHERE id = ?", [id]);
    res.json(gaamsContractRowToJson(updated));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to terminate contract" });
  }
});

app.delete("/api/gaams/contracts/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Valid id required" });
  }
  try {
    const row = await db.get("SELECT * FROM gaams_contracts WHERE id = ?", [id]);
    if (!row) return res.status(404).json({ message: "Contract not found" });
    await db.run("DELETE FROM gaams_contracts WHERE id = ?", [id]);
    tryUnlinkGaamsContractFile(`/uploads/contracts/${row.stored_filename}`);
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to delete contract" });
  }
});

const DORM_ROOM_KINDS = new Set(["kitchen", "room", "laundry", "living"]);

function dormRoomRowToJson(row) {
  if (!row) return null;
  return {
    id: row.id,
    dormId: row.dorm_id,
    roomKind: row.room_kind,
    roomName: row.room_name != null && String(row.room_name).trim() !== "" ? String(row.room_name).trim() : null,
    appliancesFurniture: row.appliances_furniture || null,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
  };
}

app.get("/api/dorms/:dormId/rooms", async (req, res) => {
  const dormId = Number(req.params.dormId);
  if (!Number.isFinite(dormId)) {
    return res.status(400).json({ message: "Valid dorm id required" });
  }
  try {
    const d = await db.get("SELECT id FROM dorm_info WHERE id = ?", [dormId]);
    if (!d) return res.status(404).json({ message: "Dorm not found" });
    const rows = await db.all(
      "SELECT * FROM dorm_rooms WHERE dorm_id = ? ORDER BY sort_order ASC, id ASC",
      [dormId]
    );
    res.json(rows.map(dormRoomRowToJson));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch rooms" });
  }
});

app.post("/api/dorms/:dormId/rooms", async (req, res) => {
  const dormId = Number(req.params.dormId);
  if (!Number.isFinite(dormId)) {
    return res.status(400).json({ message: "Valid dorm id required" });
  }
  const b = req.body || {};
  const roomKind =
    typeof b.roomKind === "string" ? b.roomKind.trim() : "";
  if (!roomKind || !DORM_ROOM_KINDS.has(roomKind)) {
    return res.status(400).json({
      message: "roomKind must be one of: kitchen, room, laundry, living",
    });
  }
  const appliancesFurniture = optionalTrimmedString(b.appliancesFurniture);
  const roomName = optionalTrimmedString(b.roomName);
  try {
    const d = await db.get("SELECT id FROM dorm_info WHERE id = ?", [dormId]);
    if (!d) return res.status(404).json({ message: "Dorm not found" });
    const mx = await db.get(
      "SELECT COALESCE(MAX(sort_order), -1) AS m FROM dorm_rooms WHERE dorm_id = ?",
      [dormId]
    );
    const sortOrder = mx && typeof mx.m === "number" ? mx.m + 1 : 0;
    const result = await db.run(
      `INSERT INTO dorm_rooms (dorm_id, room_kind, room_name, appliances_furniture, sort_order)
       VALUES (?, ?, ?, ?, ?)`,
      [dormId, roomKind, roomName, appliancesFurniture, sortOrder]
    );
    const row = await db.get("SELECT * FROM dorm_rooms WHERE id = ?", [result.lastID]);
    res.status(201).json(dormRoomRowToJson(row));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to create room" });
  }
});

app.patch("/api/dorms/:dormId/rooms/:roomId", async (req, res) => {
  const dormId = Number(req.params.dormId);
  const roomId = Number(req.params.roomId);
  if (!Number.isFinite(dormId) || !Number.isFinite(roomId)) {
    return res.status(400).json({ message: "Valid dorm and room id required" });
  }
  const b = req.body || {};
  try {
    const row = await db.get("SELECT * FROM dorm_rooms WHERE id = ?", [roomId]);
    if (!row || Number(row.dorm_id) !== dormId) {
      return res.status(404).json({ message: "Room not found" });
    }
    let roomKind = row.room_kind;
    if (b.roomKind !== undefined) {
      const rk = typeof b.roomKind === "string" ? b.roomKind.trim() : "";
      if (!rk || !DORM_ROOM_KINDS.has(rk)) {
        return res.status(400).json({ message: "Invalid roomKind" });
      }
      roomKind = rk;
    }
    let appliancesFurniture = row.appliances_furniture;
    if (b.appliancesFurniture !== undefined) {
      appliancesFurniture = optionalTrimmedString(b.appliancesFurniture);
    }
    let roomName = row.room_name;
    if (b.roomName !== undefined) {
      roomName = optionalTrimmedString(b.roomName);
    }
    let sortOrder = row.sort_order;
    if (b.sortOrder !== undefined) {
      const n = parseInt(String(b.sortOrder), 10);
      sortOrder = Number.isFinite(n) ? n : row.sort_order;
    }
    await db.run(
      `UPDATE dorm_rooms SET room_kind = ?, room_name = ?, appliances_furniture = ?, sort_order = ? WHERE id = ? AND dorm_id = ?`,
      [roomKind, roomName, appliancesFurniture, sortOrder, roomId, dormId]
    );
    const updated = await db.get("SELECT * FROM dorm_rooms WHERE id = ?", [roomId]);
    res.json(dormRoomRowToJson(updated));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to update room" });
  }
});

app.delete("/api/dorms/:dormId/rooms/:roomId", async (req, res) => {
  const dormId = Number(req.params.dormId);
  const roomId = Number(req.params.roomId);
  if (!Number.isFinite(dormId) || !Number.isFinite(roomId)) {
    return res.status(400).json({ message: "Valid dorm and room id required" });
  }
  try {
    const result = await db.run("DELETE FROM dorm_rooms WHERE id = ? AND dorm_id = ?", [
      roomId,
      dormId,
    ]);
    if (!result || result.changes === 0) {
      return res.status(404).json({ message: "Room not found" });
    }
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to delete room" });
  }
});

// --- Asset type labels (for Add asset / import; extendable list) ---
app.get("/api/asset-types", async (req, res) => {
  try {
    const rows = await db.all("SELECT id, name FROM asset_type_options ORDER BY name ASC");
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch asset types" });
  }
});

app.post("/api/asset-types", async (req, res) => {
  const { name } = req.body || {};
  const trimmed = (name != null && typeof name === "string") ? name.trim() : "";
  if (!trimmed) {
    return res.status(400).json({ message: "Asset type name is required" });
  }
  if (trimmed.length > 120) {
    return res.status(400).json({ message: "Asset type name is too long (max 120 characters)" });
  }
  try {
    const result = await db.run("INSERT INTO asset_type_options (name) VALUES (?)", [trimmed]);
    const row = await db.get("SELECT id, name FROM asset_type_options WHERE id = ?", [result.lastID]);
    res.status(201).json(row);
  } catch (err) {
    if (err && (err.message || "").includes("UNIQUE")) {
      return res.status(400).json({ message: "An asset type with this name already exists" });
    }
    console.error(err);
    res.status(500).json({ message: "Failed to create asset type" });
  }
});

// --- Locations (CRUD for assignment location list) ---
app.get("/api/locations", async (req, res) => {
  try {
    const rows = await db.all("SELECT id, name FROM locations ORDER BY name ASC");
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to fetch locations" });
  }
});

app.post("/api/locations", async (req, res) => {
  const { name } = req.body || {};
  const trimmed = (name != null && typeof name === "string") ? name.trim() : "";
  if (!trimmed) {
    return res.status(400).json({ message: "Location name is required" });
  }
  try {
    const result = await db.run("INSERT INTO locations (name) VALUES (?)", [trimmed]);
    const row = await db.get("SELECT id, name FROM locations WHERE id = ?", [result.lastID]);
    res.status(201).json(row);
  } catch (err) {
    if (err && (err.message || "").includes("UNIQUE")) {
      return res.status(400).json({ message: "A location with this name already exists" });
    }
    console.error(err);
    res.status(500).json({ message: "Failed to create location" });
  }
});

app.patch("/api/locations/:id", async (req, res) => {
  const id = Number(req.params.id);
  const { name } = req.body || {};
  const trimmed = (name != null && typeof name === "string") ? name.trim() : "";
  if (!Number.isFinite(id) || !trimmed) {
    return res.status(400).json({ message: "Valid id and location name are required" });
  }
  try {
    const existing = await db.get("SELECT id, name FROM locations WHERE id = ?", [id]);
    if (!existing) {
      return res.status(404).json({ message: "Location not found" });
    }
    await db.run("UPDATE locations SET name = ? WHERE id = ?", [trimmed, id]);
    if (existing.name !== trimmed) {
      await db.run("UPDATE asset_assignments SET location = ? WHERE location = ?", [trimmed, existing.name]);
    }
    const row = await db.get("SELECT id, name FROM locations WHERE id = ?", [id]);
    res.json(row);
  } catch (err) {
    if (err && (err.message || "").includes("UNIQUE")) {
      return res.status(400).json({ message: "A location with this name already exists" });
    }
    console.error(err);
    res.status(500).json({ message: "Failed to update location" });
  }
});

app.delete("/api/locations/:id", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isFinite(id)) {
    return res.status(400).json({ message: "Invalid location id" });
  }
  try {
    const loc = await db.get("SELECT id, name FROM locations WHERE id = ?", [id]);
    if (!loc) {
      return res.status(404).json({ message: "Location not found" });
    }
    const inUse = await db.get(
      "SELECT 1 FROM asset_assignments WHERE location = ? LIMIT 1",
      [loc.name]
    );
    if (inUse) {
      return res.status(400).json({
        message: "Cannot delete: this location is in use by one or more assignments. Change or unassign them first.",
      });
    }
    await db.run("DELETE FROM locations WHERE id = ?", [id]);
    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Failed to delete location" });
  }
});

// Network scan: ping IPs in subnet and resolve hostnames (ping-info-view style)
function pingHost(ip, timeoutMs = 800) {
  const isWin = process.platform === "win32";
  const winTimeoutMs = Math.max(100, timeoutMs);
  const unixTimeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  const cmd = isWin
    ? `ping -n 1 -w ${winTimeoutMs} ${ip}`
    : `ping -c 1 -W ${unixTimeoutSec} ${ip}`;
  return execAsync(cmd, { timeout: timeoutMs + 500 })
    .then(({ stdout }) => {
      const out = (stdout || "").toLowerCase();
      if (isWin) {
        return /ttl[= ]/i.test(out) || /bytes=\d+/i.test(out) || /바이트=\d+/i.test(out);
      }
      return out.includes("ttl=") || out.includes("bytes from");
    })
    .catch(() => false);
}

/** Reverse DNS + Windows nslookup (PTR often empty on LAN). */
async function resolveDeviceName(ip) {
  try {
    const names = await dnsReverseAsync(ip);
    if (names && names[0]) return names[0];
  } catch (_) {}
  if (process.platform === "win32") {
    try {
      const { stdout } = await execAsync(`nslookup ${ip}`, { timeout: 5000 });
      const m = stdout.match(/Name:\s*([^\r\n]+)/i);
      if (m) {
        const name = m[1].trim().replace(/\s+$/, "");
        if (name && !/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return name;
      }
    } catch (_) {}

    // NetBIOS name (useful when ICMP is blocked and PTR is missing)
    try {
      const { stdout } = await execAsync(`nbtstat -A ${ip}`, { timeout: 5000 });
      // Example: MYPC           <00> - ...
      const m = stdout.match(/^\s*([A-Za-z0-9._-]{1,15})\s*<00>\s*-/im);
      if (m && m[1]) return m[1];
    } catch (_) {}
  }
  return ip;
}

function tcpPortAlive(ip, ports, timeoutMs = 400) {
  const portList = Array.isArray(ports) ? ports : [];
  const attempts = portList.slice(0, 6);
  const checkOne = (port) =>
    new Promise((resolve) => {
      const socket = new net.Socket();
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        try {
          socket.destroy();
        } catch (_) {}
        resolve(v);
      };
      socket.setTimeout(timeoutMs);
      socket.on("connect", () => finish(true));
      socket.on("timeout", () => finish(false));
      socket.on("error", () => finish(false));
      try {
        socket.connect(port, ip);
      } catch (_) {
        finish(false);
      }
    });

  return Promise.race([
    Promise.all(attempts.map((p) => checkOne(p))).then((vals) => vals.some(Boolean)),
    new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs + 200)),
  ]);
}

function normalizeMac(mac) {
  const m = String(mac || "").trim().replace(/-/g, ":").toUpperCase();
  // 00:11:22:33:44:55
  if (/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(m)) return m;
  const compact = m.replace(/[^0-9A-F]/g, "");
  if (compact.length === 12) {
    return compact.match(/.{1,2}/g).join(":");
  }
  return null;
}

function parseArpEntries() {
  // Returns Map(ip -> mac)
  const arpCmd = process.platform === "win32" ? "arp -a" : "arp -an";
  return execAsync(arpCmd, { timeout: 4000 })
    .then(({ stdout }) => {
      const out = stdout || "";
      const ipMac = new Map();
      // Windows: "<ip>   <mac>   dynamic"
      const re = /(\b\d{1,3}(?:\.\d{1,3}){3}\b)\s+((?:[0-9a-fA-F]{2}[-:]){5}[0-9a-fA-F]{2})/g;
      let m;
      while ((m = re.exec(out)) !== null) {
        const ip = m[1];
        const mac = normalizeMac(m[2]);
        if (!mac) continue;
        ipMac.set(ip, mac);
      }
      return ipMac;
    })
    .catch(() => new Map());
}

function ouiFromMac(mac) {
  const nm = normalizeMac(mac);
  if (!nm) return null;
  // First 3 bytes: e.g. 00:11:22
  return nm.split(":").slice(0, 3).join(":");
}

async function fetchManufacturerFromMacVendors(mac, cache) {
  const ou = ouiFromMac(mac);
  if (!ou) return null;
  if (cache.has(ou)) return cache.get(ou);

  const vendor = await new Promise((resolve) => {
    const urlPath = "/" + encodeURIComponent(mac);
    const req = https.get(
      {
        hostname: "api.macvendors.com",
        path: urlPath,
        timeout: 5000,
        headers: { "User-Agent": "node" },
      },
      (resp) => {
        let data = "";
        resp.on("data", (c) => (data += c));
        resp.on("end", () => {
          const v = String(data || "").trim();
          if (resp.statusCode && resp.statusCode >= 400) resolve(null);
          else resolve(v && v.toLowerCase() !== "unknown" ? v : null);
        });
      }
    );
    req.on("timeout", () => {
      try {
        req.destroy();
      } catch (_) {}
      resolve(null);
    });
    req.on("error", () => resolve(null));
  });

  cache.set(ou, vendor);
  return vendor;
}

// IP -> device name mapping (from user-provided inventory)
const DEVICE_NAME_BY_IP = (() => {
  const m = {};
  // Public + gateway
  m["209.96.144.50"] = "Firewall_1동_1층_IT-ROOM_공인IP";
  m["60.60.60.1"] = "Firewall_1동_1층_IT-ROOM";

  // 192.168.60.*
  m["192.168.60.2"] = "L2_SWITCH_1동_1층_IT-ROOM";
  m["192.168.60.3"] = "L2_SWITCH_제조동_1층_제조동";
  m["192.168.60.4"] = "L2_SWITCH_제조동_2층_제조동";
  m["192.168.60.5"] = "L2_SWITCH_제조동_3층_제조동";
  m["192.168.60.6"] = "L2_SWITCH_1동_1층_IDF";
  m["192.168.60.7"] = "L2_SWITCH_1동_1층_IDF";
  m["192.168.60.8"] = "L2_SWITCH_인프라_1층_인프라";
  m["192.168.60.9"] = "L2_SWITCH_품질_컨테이너_1층_품질";
  m["192.168.60.10"] = "L2_SWITCH_2동_1층_창고";
  m["192.168.60.11"] = "L2_SWITCH_3동_1층_창고";
  m["192.168.60.12"] = "L2_SWITCH_4동_1층_창고";
  m["192.168.60.13"] = "L2_SWITCH_5동_1층_창고";
  m["192.168.60.14"] = "WLC_1동_1층_IT-ROOM";

  m["192.168.60.235"] = "복합기_1동_1층_사무실";
  m["192.168.60.236"] = "복합기_1동_1층_사무실";
  m["192.168.60.239"] = "복합기_1동_1층_사무실";
  m["192.168.60.237"] = "복합기_품질_컨테이너_1층_품질";
  m["192.168.60.238"] = "복합기_인프라_1층_인프라";

  m["192.168.60.240"] = "재무_1동_1층_Quick_book";
  m["192.168.60.241"] = "NAS_1동_1층_IT-ROOM";

  m["192.168.60.242"] = "WIFI_품질_컨테이너_1층_품질";
  m["192.168.60.243"] = "WIFI_인프라_1층_인프라";
  m["192.168.60.244"] = "WIFI_제조동_1층_제조동_사무실";
  m["192.168.60.245"] = "WIFI_제조동_2층_제조동_사무실";
  m["192.168.60.246"] = "WIFI_1동_1층_창고";
  m["192.168.60.247"] = "WIFI_1동_1층_보일러";

  // APs
  m["192.168.60.221"] = "AP장비_시스코_1동_enchem5";
  m["192.168.60.222"] = "AP장비_시스코_1동_enchem5";
  m["192.168.60.223"] = "AP장비_시스코_1동_enchem5";
  m["192.168.60.224"] = "AP장비_시스코_1동_enchem5";
  // Note: your list later maps 225~227 to Office; later mappings override.
  m["192.168.60.225"] = "AP장비_시스코_1동_오피스_Office";
  m["192.168.60.226"] = "AP장비_시스코_1동_오피스_Office";
  m["192.168.60.227"] = "AP장비_시스코_1동_오피스_Office";
  m["192.168.60.228"] = "AP장비_시스코_5동_강당_2번AP_enchem5";
  m["192.168.60.229"] = "AP장비_시스코_5동_강당_1번AP_enchem5";
  m["192.168.60.230"] = "AP장비_시스코_5동_오피스_3번AP_enchem5";
  m["192.168.60.231"] = "AP장비_시스코_프로세스타워_1층AP_enchem5";
  m["192.168.60.232"] = "AP장비_시스코_프로세스타워_3층AP_enchem5";
  m["192.168.60.233"] = "AP장비_시스코_프로세스타워_2층AP_enchem5";
  m["192.168.60.234"] = "AP장비_시스코_프로세스타워_1층AP_enchem5";

  // 192.168.165.*
  m["192.168.165.11"] = "확인 요망_Lengda_Technology(Xiamen)_Co.,Ltd.";
  for (let i = 101; i <= 121; i++) {
    m[`192.168.165.${i}`] = "CCTV_LT_SECURITY_INC";
  }
  // minor naming variants from your list
  m["192.168.165.107"] = "CCTV-LT_SECURITY_INC";
  m["192.168.165.113"] = "CCTV-LT_SECURITY_INC";
  m["192.168.165.130"] = "CCTV_LT_SECURITY_INC";

  for (let i = 140; i <= 145; i++) {
    m[`192.168.165.${i}`] = "CCTV_LT_SECURITY_INC";
  }
  for (let i = 151; i <= 158; i++) {
    m[`192.168.165.${i}`] = "CCTV_LT_SECURITY_INC";
  }
  m["192.168.165.152"] = "CCTV-LT_SECURITY_INC";

  m["192.168.165.159"] = "CCTV-ADTEC_PRODUCTIONS_INC.";
  m["192.168.165.160"] = "CCTV_ADTEC_PRODUCTIONS_INC.";
  m["192.168.165.161"] = "CCTV_ADTEC_PRODUCTIONS_INC.";
  m["192.168.165.162"] = "CCTV_ADTEC_PRODUCTIONS_INC.";
  m["192.168.165.163"] = "CCTV_ADTEC_PRODUCTIONS_INC.";
  m["192.168.165.164"] = "CCTV_ADTEC_PRODUCTIONS_INC.";
  m["192.168.165.165"] = "CCTV_ADTEC_PRODUCTIONS_INC.";
  m["192.168.165.166"] = "CCTV_ADTEC_PRODUCTIONS_INC.";
  m["192.168.165.167"] = "CCTV_ADTEC_PRODUCTIONS_INC.";

  m["192.168.165.201"] = "CCTV_controlerLT_SECURITY_INC_장비컨트롤러";
  m["192.168.165.202"] = "CCTV_controlerLT_SECURITY_INC_장비컨트롤러";
  m["192.168.165.223"] = "경비실_모니터링_Amcrest_Surveillance_Pro";

  return m;
})();

app.get("/api/network-scopes", async (req, res) => {
  try {
    // Scopes from ARP (what this server PC can see)
    const arpIpMac = await parseArpEntries();
    const arpIps = [...arpIpMac.keys()];

    const scopeSet = new Set();
    const arpOctets = new Set();
    const addScopeFromIp = (ip) => {
      const parts = String(ip || "").split(".").map((x) => Number(x));
      if (parts.length !== 4) return;
      if (parts[0] === 192 && parts[1] === 168) {
        arpOctets.add(parts[2]);
        scopeSet.add(`192.168.${parts[2]}.0/24`);
      }
    };

    arpIps.forEach(addScopeFromIp);

    // Include configured octets for *probing*, not for immediate dropdown display.
    // Example: NETWORK_SCAN_OCTETS=60,61,165,168
    const cfgOctets = (process.env.NETWORK_SCAN_OCTETS || "60,61,165,168")
      .split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 255);
    // Always include your known baseline octets, even if env overrides them.
    [60, 61, 62, 63, 64, 65, 66, 67, 68, 165, 168].forEach((oct) => {
      if (!cfgOctets.includes(oct)) cfgOctets.push(oct);
    });

    const scopes = [...scopeSet]
      .sort((a, b) => {
        // 192.168.X.0/24
        const ax = Number(a.split(".")[2] || 0);
        const bx = Number(b.split(".")[2] || 0);
        return ax - bx;
      });

    const discoveredFromArp = [...arpOctets].sort((a, b) => a - b);
    const configuredFromEnv = [...new Set(cfgOctets)].sort((a, b) => a - b);

    // Optional probing: if query.probe=1, ping one host in each /24 to discover additional octets.
    // This is a best-effort "scope discovery" (ICMP may be blocked).
    const doProbe = String(req.query.probe || "").trim() === "1";
    if (doProbe) {
      const already = new Set(scopes.map((s) => Number((s.split(".")[2] || "0") * 1)));
      const probeOctets = [...new Set([...cfgOctets, ...arpOctets])];
      const toProbe = probeOctets.filter((oct) => !already.has(oct) && oct >= 1);

      const discoveredFromProbe = [];
      const BATCH = 25;
      const PROBE_IP_SUFFIX = 1;
      const PROBE_PING_MS = Math.max(400, parseInt(process.env.NETWORK_SCOPE_PROBE_PING_MS || "700", 10) || 700);

      for (let i = 0; i < toProbe.length; i += BATCH) {
        const batch = toProbe.slice(i, i + BATCH);
        const aliveFlags = await Promise.all(
          batch.map((oct) =>
            pingHost(`192.168.${oct}.${PROBE_IP_SUFFIX}`, PROBE_PING_MS).catch(() => false)
          )
        );
        for (let j = 0; j < batch.length; j++) {
          if (!aliveFlags[j]) continue;
          const oct = batch[j];
          discoveredFromProbe.push(oct);
          scopeSet.add(`192.168.${oct}.0/24`);
        }
      }

      const mergedScopes = [...scopeSet].sort((a, b) => {
        const ax = Number(a.split(".")[2] || 0);
        const bx = Number(b.split(".")[2] || 0);
        return ax - bx;
      });

      res.json({
        scopes: mergedScopes,
        discoveredFromArp,
        configuredFromEnv,
        discoveredFromProbe: [...new Set(discoveredFromProbe)].sort((a, b) => a - b),
      });
      return;
    }

    res.json({ scopes, discoveredFromArp, configuredFromEnv });
  } catch (e) {
    res.json({ scopes: [], discoveredFromArp: [], configuredFromEnv: [] });
  }
});

app.get("/api/network-scan", async (req, res) => {
  const cidrsStr =
    (req.query.cidrs ||
      process.env.NETWORK_SCAN_CIDRS ||
      "192.168.60.0/24,192.168.165.0/24") + "";

  const cidrs = cidrsStr
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const maxHosts = Math.min(
    50000,
    Math.max(
      1,
      parseInt(req.query.maxHosts || process.env.NETWORK_SCAN_MAX_HOSTS || "1024", 10)
    )
  );

  const ipToInt = (ip) =>
    ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
  const intToIp = (int) =>
    [24, 16, 8, 0].map((s) => (int >>> s) & 255).join(".");

  function parseCidr(cidr) {
    const [ipPart, prefixPart] = cidr.split("/");
    const prefix = prefixPart != null ? Number(prefixPart) : 32;
    if (!ipPart || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    const ipSeg = ipPart.split(".");
    if (ipSeg.length !== 4) return null;
    if (
      ipSeg.some((x) => !/^\d+$/.test(x) || Number(x) < 0 || Number(x) > 255) ||
      prefix < 0 ||
      prefix > 32
    ) {
      return null;
    }
    return { ip: ipPart, prefix };
  }

  function listIpsFromCidr(cidr) {
    const parsed = parseCidr(cidr);
    if (!parsed) return [];
    const { ip, prefix } = parsed;
    const ipInt = ipToInt(ip);
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    const network = ipInt & mask;
    const broadcast = network | (~mask >>> 0);

    // For /31 and /32: include all addresses.
    const start = prefix >= 31 ? network : network + 1;
    const end = prefix >= 31 ? broadcast : broadcast - 1;
    if (end < start) return [];

    const out = [];
    for (let x = start; x <= end; x++) out.push(intToIp(x >>> 0));
    return out;
  }

  let candidates = [];
  for (const c of cidrs) {
    candidates.push(...listIpsFromCidr(c));
    if (candidates.length > maxHosts) break;
  }
  candidates = [...new Set(candidates)].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true })
  );
  if (candidates.length === 0) {
    return res.status(400).json({ message: "No valid CIDR provided." });
  }
  if (candidates.length > maxHosts) {
    return res
      .status(400)
      .json({ message: `Too many hosts (${candidates.length}). Reduce maxHosts or CIDRs.` });
  }

  // ARP gives a fast, best-effort L2 presence signal (helps when ICMP is blocked).
  const arpIpMac = await parseArpEntries();
  const arpIps = [...arpIpMac.keys()];
  const arpSet = new Set(arpIps.map((ip) => String(ip).trim()));

  const devicesMap = new Map();
  for (const ip of candidates) {
    devicesMap.set(ip, {
      ip,
      hostname: DEVICE_NAME_BY_IP[ip] || ip,
      mac: arpIpMac.get(ip) || null,
      manufacturer: null,
      alive: arpSet.has(ip),
    });
  }

  // Ping only ARP-missing IPs.
  let toPing = candidates.filter((ip) => !arpSet.has(ip));
  const MAX_TO_PING = Math.max(
    1,
    parseInt(process.env.NETWORK_SCAN_MAX_TO_PING || "5000", 10)
  );
  if (toPing.length > MAX_TO_PING) toPing = toPing.slice(0, MAX_TO_PING);

  const BATCH = Math.max(10, Math.min(60, parseInt(process.env.NETWORK_SCAN_BATCH || "30", 10) || 30));
  const PING_MS = Math.max(
    200,
    Math.min(2000, parseInt(process.env.NETWORK_SCAN_PING_MS || "700", 10) || 700)
  );

  for (let i = 0; i < toPing.length; i += BATCH) {
    const batch = toPing.slice(i, i + BATCH);
    const aliveFlags = await Promise.all(
      batch.map((ip) => pingHost(ip, PING_MS).catch(() => false))
    );

    for (let j = 0; j < batch.length; j++) {
      if (!aliveFlags[j]) continue;
      const ip = batch[j];
      const cur = devicesMap.get(ip);
      if (!cur) continue;
      cur.alive = true;
      devicesMap.set(ip, cur);
    }

    // Optional TCP check to reduce false negatives when ICMP is blocked.
    if (
      (process.env.NETWORK_SCAN_TCP_ALIVE || "1") !== "0" &&
      typeof tcpPortAlive === "function"
    ) {
      const TCP_CHECK_LIMIT = Math.max(
        0,
        parseInt(process.env.NETWORK_SCAN_TCP_CHECK_LIMIT || "200", 10)
      );
      const TCP_PORTS = (process.env.NETWORK_SCAN_TCP_PORTS || "445,80,443")
        .split(",")
        .map((s) => parseInt(s.trim(), 10))
        .filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
      const TCP_TIMEOUT_MS = Math.max(
        150,
        parseInt(process.env.NETWORK_SCAN_TCP_TIMEOUT_MS || "400", 10)
      );

      // Track how many TCP checks we do in this request.
      // eslint-disable-next-line no-var
      var tcpCheckedCount = res.locals.__tcpCheckedCount || 0;
      // Store back into locals so later batches can see it.
      // eslint-disable-next-line no-var
      res.locals.__tcpCheckedCount = tcpCheckedCount;

      const remaining = Math.max(0, TCP_CHECK_LIMIT - tcpCheckedCount);
      if (remaining > 0 && TCP_PORTS.length > 0) {
        const deadIps = batch.filter((_, idx) => !aliveFlags[idx]);
        const toCheck = deadIps.slice(0, remaining);
        res.locals.__tcpCheckedCount = tcpCheckedCount + toCheck.length;

        const tcpFlags = await Promise.all(
          toCheck.map((ip) =>
            tcpPortAlive(ip, TCP_PORTS, TCP_TIMEOUT_MS).catch(() => false)
          )
        );
        for (let k = 0; k < toCheck.length; k++) {
          if (!tcpFlags[k]) continue;
          const ip = toCheck[k];
          const cur = devicesMap.get(ip);
          if (!cur) continue;
          cur.alive = true;
          devicesMap.set(ip, cur);
        }
      }
    }
  }

  // Refresh ARP after ping so MAC/vendor can be populated for newly discovered alive devices.
  const arpIpMacAfter = await parseArpEntries();
  for (const [ip, dev] of devicesMap.entries()) {
    if (!dev.alive) continue;
    const mac = arpIpMacAfter.get(ip) || dev.mac;
    if (mac && !dev.mac) dev.mac = mac;
    if (mac) dev.mac = mac;
    devicesMap.set(ip, dev);
  }

  // Manufacturer (OUI) lookup: best-effort + capped.
  const manufacturerCache = new Map();
  const MANUFACTURER_MAX = Math.max(
    0,
    parseInt(process.env.NETWORK_SCAN_MANUFACTURER_MAX || "50", 10)
  );
  const aliveWithMac = [...devicesMap.values()]
    .filter((d) => d.alive && d.mac)
    .slice(0, MANUFACTURER_MAX);
  for (const d of aliveWithMac) {
    try {
      d.manufacturer = await fetchManufacturerFromMacVendors(d.mac, manufacturerCache);
      devicesMap.set(d.ip, d);
    } catch (_) {}
  }

  // Resolve names for a limited number of alive IPs without mapping.
  const resolveMax = Math.max(
    0,
    parseInt(process.env.NETWORK_SCAN_RESOLVE_MAX || "80", 10)
  );
  if (resolveMax > 0) {
    const resolveList = [...devicesMap.values()]
      .filter((d) => d.alive && (!DEVICE_NAME_BY_IP[d.ip] || d.hostname === d.ip))
      .slice(0, resolveMax);
    await Promise.all(
      resolveList.map(async (d) => {
        try {
          d.hostname = await resolveDeviceName(d.ip);
          devicesMap.set(d.ip, d);
        } catch (_) {}
      })
    );
  }

  const results = [...devicesMap.values()].sort((a, b) =>
    a.ip.localeCompare(b.ip, undefined, { numeric: true })
  );
  res.json({
    candidates: candidates.length,
    arpEntriesUsed: arpIps.length,
    pingedCandidates: toPing.length,
    devices: results,
  });
});

const PORT = process.env.PORT || 4000;
const frontendDir = path.join(__dirname, "..", "frontend");

function requireAuthPage(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.redirect("/login");
  }
  if (req.session.user.role === "GA") {
    return res.redirect("/gaams#overview");
  }
  next();
}

function requireGaamsPage(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.redirect("/login");
  }
  const r = req.session.user.role;
  if (r !== "admin" && r !== "GA") {
    return res.redirect("/");
  }
  next();
}

function requireAdminPage(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.redirect("/login");
  }
  if (req.session.user.role !== "admin") {
    return res.redirect("/");
  }
  next();
}

app.get("/login", (req, res) => {
  if (req.session && req.session.user) {
    if (req.session.user.role === "GA") {
      return res.redirect("/gaams#overview");
    }
    return res.redirect("/");
  }
  res.sendFile(path.join(frontendDir, "login.html"));
});

app.get("/", requireAuthPage, (req, res) => {
  res.sendFile(path.join(frontendDir, "index.html"));
});

app.get("/gaams", requireGaamsPage, (req, res) => {
  res.sendFile(path.join(frontendDir, "gaams.html"));
});

app.get("/account-management", requireAuthPage, (req, res) => {
  res.sendFile(path.join(frontendDir, "account-management.html"));
});

app.get("/audit-log", requireAdminPage, (req, res) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.sendFile(path.join(frontendDir, "audit-log.html"));
});

app.use(express.static(frontendDir));

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`API server running at http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database", err);
    process.exit(1);
  });

