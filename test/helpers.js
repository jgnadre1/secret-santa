'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createApp } = require('../server/app');

const DB_URL = process.env.TEST_DATABASE_URL;
if (!DB_URL) {
  throw new Error('Set TEST_DATABASE_URL to a throw-away Postgres database, e.g. postgres://postgres:secret@127.0.0.1:5432/postgres (each test run uses its own temporary schema).');
}

const NO_LIMITS = { apiPerMinute: 1e9, drawPerMinute: 1e9, failuresPer10Min: 1e9, createPerHour: 1e9 };

const newSchema = () => 't_' + crypto.randomBytes(6).toString('hex');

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

async function call(url, method, p, body) {
  const res = await fetch(url + p, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* not json */ }
  return { status: res.status, json, text, headers: res.headers };
}

/**
 * Create an event whose organizer is names[0], add the others, generate links.
 * Returns helpers bound to the event.
 */
async function makeEvent(srv, names, { generate = true, title = 'Test Xmas' } = {}) {
  const url = srv.url;
  const created = await call(url, 'POST', '/api/events', { title, organizerName: names[0] });
  if (created.status !== 201) throw new Error('create failed ' + created.text);
  const adminPath = created.json.adminPath; // /a/<token>
  const adminApi = '/api/admin/' + adminPath.split('/')[2];
  for (const n of names.slice(1)) {
    const r = await call(url, 'POST', adminApi + '/participants', { name: n });
    if (r.status !== 201) throw new Error('add failed ' + r.text);
  }
  if (generate) {
    const g = await call(url, 'POST', adminApi + '/links/generate');
    if (g.status !== 200) throw new Error('generate failed ' + g.text);
  }
  const ev = {
    url, adminApi,
    state: async () => (await call(url, 'GET', adminApi + '/')).json,
    people: async () => {
      const s = await ev.state();
      return Object.fromEntries(s.participants.map((p) => [p.name, { id: p.id, token: p.linkPath ? p.linkPath.split('/')[2] : null }]));
    },
    draw: (token) => call(url, 'POST', `/api/p/${token}/draw`),
    view: (token) => call(url, 'GET', `/api/p/${token}`),
  };
  return ev;
}

// Draw every participant (in the given order or random order) and return Map name -> result name.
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

module.exports = { DB_URL, newSchema, startServer, call, makeEvent, drawAll, assertValidDraw, NO_LIMITS };
