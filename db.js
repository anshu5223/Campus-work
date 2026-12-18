// Uses Node's built-in SQLite (Node 22.13+), so there is nothing native to compile.
require('./config'); // loads .env first, so DB_FILE can come from it
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const dbFile = process.env.DB_FILE || path.join(__dirname, 'campuswork.db');
const db = new DatabaseSync(dbFile);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

// Tiny helper so callers can wrap several statements in one all-or-nothing transaction.
db.transaction = fn => (...args) => {
  db.exec('BEGIN');
  try { const r = fn(...args); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
};

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  college       TEXT NOT NULL DEFAULT '',
  bio           TEXT NOT NULL DEFAULT '',
  role          TEXT NOT NULL DEFAULT 'member',        -- member | admin
  referral_code TEXT,                                   -- this user's own code to share
  referred_by   INTEGER REFERENCES users(id),           -- who referred them (if anyone)
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A "badge" = admin-approved skill in one domain (the trust layer)
CREATE TABLE IF NOT EXISTS badges (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domain        TEXT NOT NULL,
  portfolio_url TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'pending',       -- pending | approved | rejected
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (user_id, domain)
);

CREATE TABLE IF NOT EXISTS jobs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  requester_id    INTEGER NOT NULL REFERENCES users(id),
  title           TEXT NOT NULL,
  description     TEXT NOT NULL,
  category        TEXT NOT NULL,
  kind            TEXT NOT NULL DEFAULT 'project_help', -- project_help | startup_work
  budget          INTEGER NOT NULL,                     -- rupees
  deadline        TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'open',         -- open | in_progress | submitted | disputed | completed | cancelled
  helper_id       INTEGER REFERENCES users(id),
  agreed_price    INTEGER,
  escrow_status   TEXT NOT NULL DEFAULT 'none',         -- none | held | released | refunded
  fee             INTEGER NOT NULL DEFAULT 0,
  payout          INTEGER NOT NULL DEFAULT 0,
  submission_text TEXT NOT NULL DEFAULT '',
  submission_url  TEXT NOT NULL DEFAULT '',
  revision_count  INTEGER NOT NULL DEFAULT 0,
  dispute_reason  TEXT NOT NULL DEFAULT '',
  submitted_at    TEXT,                                 -- last delivery; starts the auto-release clock
  auto_released   INTEGER NOT NULL DEFAULT 0,           -- 1 if escrow was released because the client did not respond
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS proposals (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  helper_id  INTEGER NOT NULL REFERENCES users(id),
  price      INTEGER NOT NULL,
  message    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',           -- pending | accepted | rejected
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (job_id, helper_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  sender_id  INTEGER NOT NULL REFERENCES users(id),
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reviews (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id      INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  reviewer_id INTEGER NOT NULL REFERENCES users(id),
  reviewee_id INTEGER NOT NULL REFERENCES users(id),
  rating      INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment     TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (job_id, reviewer_id)
);

-- Simple ledger so every rupee movement is traceable
CREATE TABLE IF NOT EXISTS transactions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id     INTEGER NOT NULL REFERENCES jobs(id),
  user_id    INTEGER REFERENCES users(id),
  type       TEXT NOT NULL,   -- escrow_hold | payout | platform_fee | refund
  amount     INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Razorpay orders. One row per order; the escrow is "held" once the row is paid.
CREATE TABLE IF NOT EXISTS payments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id      INTEGER NOT NULL REFERENCES jobs(id),
  proposal_id INTEGER NOT NULL REFERENCES proposals(id),
  payer_id    INTEGER NOT NULL REFERENCES users(id),
  amount      INTEGER NOT NULL,                         -- rupees
  currency    TEXT NOT NULL DEFAULT 'INR',
  order_id    TEXT NOT NULL UNIQUE,                     -- order_xxx
  payment_id  TEXT,                                     -- pay_xxx
  status      TEXT NOT NULL DEFAULT 'created',          -- created | paid | refund_due | refunded
  note        TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,
  body       TEXT NOT NULL,
  link       TEXT NOT NULL DEFAULT '',
  read_at    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_jobs_status   ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_category ON jobs(category);
CREATE INDEX IF NOT EXISTS idx_prop_job      ON proposals(job_id);
CREATE INDEX IF NOT EXISTS idx_msg_job       ON messages(job_id);
`);

// ---------- migrations for databases created by older versions ----------
const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
const addColumn = (table, col, def) => { if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
addColumn('users', 'referral_code', 'TEXT');
addColumn('users', 'referred_by', 'INTEGER REFERENCES users(id)');
addColumn('badges', 'ai_score', 'INTEGER');
addColumn('badges', 'ai_level', 'INTEGER');
addColumn('badges', 'ai_decision', 'TEXT');
addColumn('badges', 'ai_report', 'TEXT');
addColumn('badges', 'ai_checked_at', 'TEXT');
addColumn('jobs', 'difficulty', 'INTEGER NOT NULL DEFAULT 0'); // 0 = poster did not say; 1-5 otherwise
addColumn('jobs', 'submitted_at', 'TEXT');
addColumn('jobs', 'auto_released', 'INTEGER NOT NULL DEFAULT 0');
// Deliveries made before this column existed: start their clock at the last update.
db.exec("UPDATE jobs SET submitted_at = updated_at WHERE status = 'submitted' AND submitted_at IS NULL");

db.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ref ON users(referral_code);
CREATE INDEX IF NOT EXISTS idx_users_referred ON users(referred_by);
CREATE INDEX IF NOT EXISTS idx_pay_job       ON payments(job_id);
CREATE INDEX IF NOT EXISTS idx_notif_user    ON notifications(user_id, read_at);
`);

module.exports = db;
