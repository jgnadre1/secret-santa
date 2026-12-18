'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const { spawn } = require('node:child_process');
const { DB_URL, newSchema, startServer, call, makeEvent, drawAll, assertValidDraw } = require('./helpers');
const { createDb } = require('../server/db');

test('simultaneous draws (40 people at once): exactly one name each, nobody twice, nobody themselves', async () => {
  const srv = await startServer();
  try {
    for (let round = 0; round < 5; round++) {
      const names = Array.from({ length: 40 }, (_, i) => 'P' + i);
      const ev = await makeEvent(srv, names);
      const results = await drawAll(ev, { parallel: true });
      assertValidDraw(assert, results, names);
      const s = await ev.state();
      assert.equal(s.progress.drawn, 40);
    }
  } finally { await srv.close(); }
});

test('same person double-clicking 15 times at once still gets exactly one result', async () => {
  const srv = await startServer();
  try {
    const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy', 'Di']);
    const { Ann } = await ev.people();
    const rs = await Promise.all(Array.from({ length: 15 }, () => ev.draw(Ann.token)));
    assert.ok(rs.every((r) => r.status === 200));
    assert.equal(new Set(rs.map((r) => r.json.result)).size, 1);
    assert.equal(rs.filter((r) => !r.json.already).length, 1, 'exactly one request performed the draw');
    assert.equal((await ev.state()).progress.drawn, 1);
  } finally { await srv.close(); }
});

test('draw is rate limited per IP and the limiter does not reveal whether a token exists', async () => {
  const srv = await startServer({ rateLimits: { drawPerMinute: 4 } });
  try {
    const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
    const { Ann } = await ev.people();
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await ev.draw(Ann.token)).status);
    assert.deepEqual(codes, [200, 200, 200, 200]);
    const limited = await ev.draw(Ann.token);
    assert.equal(limited.status, 429);
    const limitedUnknown = await ev.draw('Z'.repeat(32));
    assert.equal(limitedUnknown.status, 429, 'unknown tokens are limited the same way');
    assert.deepEqual(limited.json, limitedUnknown.json);
    assert.equal((await ev.view(Ann.token)).status, 200, 'viewing is not blocked by the draw limiter');
  } finally { await srv.close(); }
});

test('token guessing is throttled (repeated unknown links get 429)', async () => {
  const srv = await startServer({ rateLimits: { failuresPer10Min: 5 } });
  try {
    const codes = [];
    for (let i = 0; i < 8; i++) codes.push((await call(srv.url, 'GET', `/api/p/${'A'.repeat(31)}${i}`)).status);
    assert.deepEqual(codes.slice(0, 5), [404, 404, 404, 404, 404]);
    assert.ok(codes.slice(5).every((c) => c === 429), codes.join(','));
  } finally { await srv.close(); }
});

// Two separate Node processes sharing one Postgres schema: the event row lock must keep them consistent.
test('two server processes on one database: 40 concurrent draws, still a perfect derangement', async () => {
  const schema = newSchema();
  const setup = createDb({ databaseUrl: DB_URL, schema });
  await setup.migrate();
  const root = path.join(__dirname, '..');
  const ports = [41731, 41732];
  const code = `const {createApp}=require(${JSON.stringify(path.join(root, 'server/app.js'))});
    createApp({rateLimits:{apiPerMinute:1e9,drawPerMinute:1e9,failuresPer10Min:1e9,loginFailuresPer10Min:1e9,createPerHour:1e9}}).listen(Number(process.env.PORT),'127.0.0.1',()=>console.log('up'));`;
  const procs = ports.map((port) => spawn(process.execPath, ['-e', code], {
    env: { ...process.env, PORT: String(port), DATABASE_URL: DB_URL, DB_SCHEMA: schema, SCRYPT_COST: '1024' }, stdio: ['ignore', 'pipe', 'inherit'],
  }));
  try {
    await Promise.all(procs.map((p) => new Promise((res, rej) => { p.stdout.once('data', res); p.once('error', rej); p.once('exit', () => rej(new Error('server exited early'))); })));
    const urls = ports.map((p) => `http://127.0.0.1:${p}`);
    for (let round = 0; round < 3; round++) {
      const names = Array.from({ length: 40 }, (_, i) => 'P' + i);
      const ev = await makeEvent({ url: urls[0] }, names);
      const people = await ev.people();
      const results = new Map();
      await Promise.all(names.map(async (n, i) => {
        const r = await call(urls[i % 2], 'POST', `/api/p/${people[n].token}/draw`, { code: 'code-' + n });
        assert.equal(r.status, 200, r.text);
        results.set(n, r.json.result);
      }));
      assertValidDraw(assert, results, names);
      // refreshing through the *other* process gives the same answers
      for (const [i, n] of names.entries()) {
        const v = await call(urls[(i + 1) % 2], 'POST', `/api/p/${people[n].token}/unlock`, { code: 'code-' + n });
        assert.equal(v.json.result, results.get(n));
      }
    }
  } finally {
    for (const p of procs) p.kill();
    await new Promise((r) => setTimeout(r, 300));
    await setup.close();
    await setup.dropSchema();
  }
});
