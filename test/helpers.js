'use strict';
// Small scrypt cost so the suite is fast (the real default is 16384; the cost is stored inside each hash).
process.env.SCRYPT_COST = process.env.SCRYPT_COST || '1024';

const http = require('http');
const crypto = require('crypto');
const { createApp } = require('../server/app');

const DB_URL = process.env.TEST_DATABASE_URL;
if (!DB_URL) {
  throw new Error('Set TEST_DATABASE_URL to a throw-away Postgres database, e.g. postgres://postgres:secret@127.0.0.1:5432/postgres (each test run uses its own temporary schema).');
}

const NO_LIMITS = { apiPerMinute: 1e9, drawPerMinute: 1e9, failuresPer10Min: 1e9, loginFailuresPer10Min: 1e9, createPerHour: 1e9 };
const newSchema = () => 't_' + crypto.randomBytes(6).toString('hex');
const CODE = 'secret1'; // default participant code used by the helpers
const PASSWORD = 'adminpw1'; // default admin password

async function startServer(opts = {}) {
  const schema = opts.schema || newSchema();
  const app = createApp({
    databaseUrl: DB_URL, schema, createCode: opts.createCode ?? '',
    rateLimits: { ...NO_LIMITS, ...(opts.rateLimits || {}) },
  });
  await app.locals.ensureSchema();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url, app, db: app.locals.db, schema,
    close: async () => {
      await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
      await app.locals.db.close();
      await app.locals.db.dropSchema();
    },
  };
}

async function call(url, method, p, body, headers = {}) {
  const res = await fetch(url + p, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* not json */ }
  return { status: res.status, json, text, headers: res.headers, setCookie: res.headers.getSetCookie?.() || [] };
}
const cookieOf = (r) => (r.setCookie[0] || '').split(';')[0]; // "santa_admin=<token>"

/**
 * Create an event whose organizer is names[0] (signed in as admin), add the others, generate links.
 */
async function makeEvent(srv, names, { generate = true, title = 'Test Xmas', message, password = PASSWORD } = {}) {
  const url = srv.url;
  const created = await call(url, 'POST', '/api/events', { title, message, organizerName: names[0], adminPassword: password });
  if (created.status !== 201) throw new Error('create failed ' + created.text);
  const adminPath = created.json.adminPath; // /a/<token>
  const adminToken = adminPath.split('/')[2];
  const adminApi = '/api/admin/' + adminToken;
  const cookie = cookieOf(created);
  const ev = {
    url, adminApi, adminToken, cookie, password,
    admin: (method, p, body) => call(url, method, adminApi + p, body, { Cookie: ev.cookie }),
    state: async () => (await ev.admin('GET', '/')).json,
    people: async () => {
      const s = await ev.state();
      return Object.fromEntries(s.participants.map((p) => [p.name, { id: p.id, token: p.linkPath ? p.linkPath.split('/')[2] : null }]));
    },
    draw: (token, code = CODE) => call(url, 'POST', `/api/p/${token}/draw`, { code }),
    unlock: (token, code = CODE) => call(url, 'POST', `/api/p/${token}/unlock`, { code }),
    setCode: (token, code) => call(url, 'POST', `/api/p/${token}/code`, { code }),
    view: (token) => call(url, 'GET', `/api/p/${token}`),
  };
  for (const n of names.slice(1)) {
    const r = await ev.admin('POST', '/participants', { name: n });
    if (r.status !== 201) throw new Error('add failed ' + r.text);
  }
  if (generate) {
    const g = await ev.admin('POST', '/links/generate');
    if (g.status !== 200) throw new Error('generate failed ' + g.text);
  }
  return ev;
}

// Everyone draws (sequentially in random order, or all at once). Returns Map name -> result name.
async function drawAll(ev, { shuffleOrder = true, parallel = false } = {}) {
  const people = await ev.people();
  let names = Object.keys(people);
  if (shuffleOrder) names = names.sort(() => Math.random() - 0.5);
  const results = new Map();
  const one = async (n) => {
    const r = await ev.draw(people[n].token);
    if (r.status !== 200) throw new Error(`draw failed for ${n}: ${r.status} ${r.text}`);
    results.set(n, r.json.result);
  };
  if (parallel) await Promise.all(names.map(one));
  else for (const n of names) await one(n);
  return results;
}

function assertValidDraw(assert, results, allNames, forbiddenPairs = []) {
  assert.equal(results.size, allNames.length, 'everyone drew');
  const received = [...results.values()];
  assert.equal(new Set(received).size, allNames.length, 'every name drawn exactly once');
  assert.deepEqual([...received].sort(), [...allNames].sort(), 'received names are exactly the participants');
  for (const [giver, receiver] of results) {
    assert.notEqual(giver, receiver, `${giver} drew themselves`);
    for (const [a, b] of forbiddenPairs) {
      const bad = (giver === a && receiver === b) || (giver === b && receiver === a);
      assert.ok(!bad, `excluded pair ${a}/${b} drew each other`);
    }
  }
}

module.exports = { DB_URL, CODE, PASSWORD, newSchema, startServer, call, cookieOf, makeEvent, drawAll, assertValidDraw, NO_LIMITS };
