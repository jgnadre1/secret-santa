'use strict';
const { Pool } = require('pg');

// Rules that must never be broken are also enforced by the database itself:
//  - a name is unique inside an event (name_key = normalised, lower-cased name)
//  - nobody can be assigned to themselves (CHECK)
//  - a person can be assigned to at most one giver (partial UNIQUE index)
//  - exclusions are stored once per pair (a_id < b_id)
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS events (
  id              SERIAL PRIMARY KEY,
  title           TEXT NOT NULL,
  budget          TEXT,
  message         TEXT,
  admin_token     TEXT NOT NULL UNIQUE,
  links_generated BOOLEAN NOT NULL DEFAULT false,
  assignment_done BOOLEAN NOT NULL DEFAULT false,   -- true once the first draw has started (list is locked)
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS participants (
  id                      SERIAL PRIMARY KEY,
  event_id                INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  name                    TEXT NOT NULL,
  name_key                TEXT NOT NULL,
  email                   TEXT,
  phone                   TEXT,
  token                   TEXT UNIQUE,
  is_organizer            BOOLEAN NOT NULL DEFAULT false,
  has_drawn               BOOLEAN NOT NULL DEFAULT false,
  assigned_participant_id INTEGER REFERENCES participants(id) ON DELETE SET NULL,
  gift_bought             BOOLEAN NOT NULL DEFAULT false,
  drawn_at                TIMESTAMPTZ,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (event_id, name_key),
  CHECK (assigned_participant_id IS NULL OR assigned_participant_id <> id)
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_participants_assigned
  ON participants(assigned_participant_id) WHERE assigned_participant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_participants_event ON participants(event_id);

CREATE TABLE IF NOT EXISTS exclusions (
  id       SERIAL PRIMARY KEY,
  event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  a_id     INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  b_id     INTEGER NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  UNIQUE (event_id, a_id, b_id),
  CHECK (a_id < b_id)
);
`;

const CONN_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN',
  '57P01', '57P02', '57P03', '08000', '08001', '08003', '08004', '08006',
]);
const CONN_MSG = /Connection terminated|timeout exceeded when trying to connect|connection error|server closed the connection|Connection refused|the database system is (starting up|shutting down)/i;
function isConnError(e) {
  return !!e && (CONN_CODES.has(e.code) || CONN_MSG.test(e.message || ''));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function poolConfig(opts = {}) {
  const raw = opts.databaseUrl || process.env.DATABASE_URL;
  if (!raw) {
    throw new Error('DATABASE_URL is not set. Add your Neon connection string as the DATABASE_URL environment variable.');
  }
  const url = new URL(raw);
  const local = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname);
  // SSL is configured explicitly below, so drop the libpq-style parameters that Neon strings carry.
  for (const k of ['sslmode', 'channel_binding', 'sslrootcert', 'sslcert', 'sslkey']) url.searchParams.delete(k);

  const mode = process.env.DATABASE_SSL; // "disable" | "no-verify" | unset
  let ssl = { rejectUnauthorized: true };
  if (mode === 'disable' || (local && mode !== 'require')) ssl = false;
  else if (mode === 'no-verify') ssl = { rejectUnauthorized: false };

  const cfg = {
    connectionString: url.toString(),
    ssl,
    max: Number(process.env.PGPOOL_MAX || 5),
    idleTimeoutMillis: 10_000, // Neon closes idle connections; don't hold on to them
    connectionTimeoutMillis: 20_000, // allows for a Neon cold start
    keepAlive: true,
  };
  const schema = opts.schema || process.env.DB_SCHEMA; // used by the tests to isolate runs
  if (schema) {
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error('Invalid DB_SCHEMA');
    cfg.options = `-c search_path=${schema}`;
  }
  return { cfg, schema };
}

function createDb(opts = {}) {
  const { cfg, schema } = poolConfig(opts);
  const pool = new Pool(cfg);
  pool.on('error', (e) => console.error('Idle database connection error:', e.code || e.name));

  // Single statement; retried once if the (possibly stale) connection was dropped.
  async function query(text, params) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await pool.query(text, params);
      } catch (e) {
        if (attempt === 0 && isConnError(e)) { await sleep(300); continue; }
        throw e;
      }
    }
  }

  // Transaction. Only a failure while connecting / issuing BEGIN is retried (nothing has happened yet),
  // so no statement is ever executed twice.
  async function tx(fn) {
    for (let attempt = 0; ; attempt++) {
      let client;
      try {
        client = await pool.connect();
        await client.query('BEGIN');
      } catch (e) {
        if (client) client.release(true);
        if (attempt === 0 && isConnError(e)) { await sleep(300); continue; }
        throw e;
      }
      try {
        const out = await fn(client);
        await client.query('COMMIT');
        client.release();
        return out;
      } catch (e) {
        try { await client.query('ROLLBACK'); client.release(); } catch (e2) { client.release(true); }
        throw e;
      }
    }
  }

  async function migrate() {
    // The advisory lock stops two freshly started instances from creating the tables at the same time.
    for (let attempt = 0; ; attempt++) {
      try {
        if (schema) {
          const admin = new Pool({ ...cfg, options: undefined, max: 1 });
          try { await admin.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`); } finally { await admin.end(); }
        }
        await tx(async (c) => {
          await c.query('SELECT pg_advisory_xact_lock(727274)');
          await c.query(SCHEMA_SQL);
        });
        return;
      } catch (e) {
        if (attempt < 3 && isConnError(e)) { await sleep(1500 * (attempt + 1)); continue; }
        throw e;
      }
    }
  }

  async function dropSchema() {
    if (!schema) throw new Error('No schema configured');
    const admin = new Pool({ ...cfg, options: undefined, max: 1 });
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await admin.end(); }
  }

  return { pool, query, tx, migrate, dropSchema, close: () => pool.end() };
}

module.exports = { createDb, isConnError };
