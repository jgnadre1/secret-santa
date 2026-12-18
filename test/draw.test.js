'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, call, makeEvent, drawAll, assertValidDraw, CODE } = require('./helpers');

let srv;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

test('minimum of 3 participants is required before links can be generated', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea'], { generate: false });
  let g = await ev.admin('POST', '/links/generate');
  assert.equal(g.status, 409);
  assert.equal(g.json.error, 'too_few');
  await ev.admin('POST', '/participants', { name: 'Cy' });
  g = await ev.admin('POST', '/links/generate');
  assert.equal(g.status, 200);
});

test('3 participants: always a valid derangement, any draw order (100 runs)', async () => {
  for (let i = 0; i < 100; i++) {
    const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
    assertValidDraw(assert, await drawAll(ev), ['Ann', 'Bob', 'Cy']);
  }
});

test('"last person problem": sizes 3-7, random orders, nobody is ever stuck (200 runs)', async () => {
  const pool = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
  for (let i = 0; i < 200; i++) {
    const names = pool.slice(0, 3 + (i % 5));
    const ev = await makeEvent(srv, names);
    assertValidDraw(assert, await drawAll(ev), names);
  }
});

test('refreshing after the draw; drawing twice never re-draws; the link alone never shows the result', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy', 'Di']);
  const people = await ev.people();
  const first = await ev.draw(people.Ann.token);
  assert.equal(first.status, 200);
  assert.equal(first.json.already, false);
  for (let i = 0; i < 4; i++) {
    const again = await ev.draw(people.Ann.token);
    assert.equal(again.json.result, first.json.result);
    assert.equal(again.json.already, true);
    // opening the link (GET) never returns the result, with or without having drawn
    const view = await ev.view(people.Ann.token);
    assert.deepEqual(Object.keys(view.json).sort(), ['event', 'hasCode', 'hasDrawn', 'name']);
    assert.equal(view.json.hasDrawn, true);
    assert.equal(view.json.hasCode, true);
    assert.ok(!view.text.includes(first.json.result), 'result must not appear in the GET payload');
    // the correct code returns the same result
    const u = await ev.unlock(people.Ann.token);
    assert.deepEqual(u.json, { result: first.json.result });
  }
  assert.equal((await ev.state()).progress.drawn, 1);
});

test('before drawing: no result, no code, and the DB holds no assignments yet', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const people = await ev.people();
  const view = await ev.view(people.Bob.token);
  assert.deepEqual(view.json, { name: 'Bob', event: { title: 'Test Xmas', message: '' }, hasDrawn: false, hasCode: false });
  const { rows } = await srv.db.query('SELECT COUNT(*)::int n FROM participants WHERE assigned_participant_id IS NOT NULL AND event_id = (SELECT event_id FROM participants WHERE token = $1)', [people.Bob.token]);
  assert.equal(rows[0].n, 0, 'assignment is only computed when the first draw starts');
  assert.equal((await ev.unlock(people.Bob.token)).status, 409, 'cannot unlock before drawing');
});

test('the draw requires a valid secret code (4+ chars) and does nothing without one', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const { Ann } = await ev.people();
  for (const bad of ['', 'abc', '   ', undefined]) {
    const r = await call(srv.url, 'POST', `/api/p/${Ann.token}/draw`, bad === undefined ? {} : { code: bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.json.error, 'bad_code_format');
  }
  assert.equal((await ev.view(Ann.token)).json.hasDrawn, false);
  assert.equal((await ev.state()).event.locked, false, 'a rejected draw must not lock the event');
  assert.equal((await ev.draw(Ann.token, 'ok12')).status, 200);
});

test('secret code is stored only as a salted hash and never returned or logged', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const { Ann, Bob } = await ev.people();
  const logs = [];
  const orig = console.error; console.error = (...a) => logs.push(a.join(' '));
  try {
    const r = await ev.draw(Ann.token, 'my-very-secret-code');
    assert.ok(!r.text.includes('my-very-secret-code'));
    await ev.draw(Bob.token, 'my-very-secret-code');
    await ev.unlock(Ann.token, 'wrong-wrong');
  } finally { console.error = orig; }
  const { rows } = await srv.db.query('SELECT code_hash FROM participants WHERE token = $1 OR token = $2', [Ann.token, Bob.token]);
  assert.equal(rows.length, 2);
  for (const row of rows) assert.match(row.code_hash, /^s1\$\d+\$/);
  assert.notEqual(rows[0].code_hash, rows[1].code_hash, 'same code, different salts');
  assert.ok(!rows[0].code_hash.includes('my-very-secret-code'));
  assert.ok(!logs.join('\n').includes('my-very-secret-code'));
});

test('wrong code: no result; 5 wrong codes lock the person for 15 minutes; the lock expires', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const { Ann } = await ev.people();
  const first = await ev.draw(Ann.token);
  for (let i = 0; i < 4; i++) {
    const r = await ev.unlock(Ann.token, 'nope' + i);
    assert.equal(r.status, 403);
    assert.equal(r.json.error, 'wrong_code');
    assert.ok(!r.text.includes(first.json.result));
  }
  // a wrong code on /draw after drawing counts too (5th failure -> locked)
  const fifth = await ev.draw(Ann.token, 'nope-draw');
  assert.equal(fifth.status, 429);
  assert.equal(fifth.json.error, 'locked');
  // even the correct code is refused while locked
  assert.equal((await ev.unlock(Ann.token)).status, 429);
  assert.equal((await ev.draw(Ann.token)).status, 429);
  // simulate the 15 minutes passing
  await srv.db.query("UPDATE participants SET code_locked_until = now() - interval '1 second' WHERE token = $1", [Ann.token]);
  const ok = await ev.unlock(Ann.token);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.result, first.json.result);
  const { rows } = await srv.db.query('SELECT code_fails, code_locked_until FROM participants WHERE token = $1', [Ann.token]);
  assert.equal(rows[0].code_fails, 0);
  assert.equal(rows[0].code_locked_until, null);
  // a correct code resets the failure counter: 3 wrong, 1 right, then 4 more wrong are still not a lock
  for (let i = 0; i < 3; i++) await ev.unlock(Ann.token, 'bad' + i);
  assert.equal((await ev.unlock(Ann.token)).status, 200);
  for (let i = 0; i < 4; i++) assert.equal((await ev.unlock(Ann.token, 'bad' + i)).status, 403);
});

test('the organizer cannot read results: not in the admin payload, not with a participant link alone', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy', 'Di']);
  const people = await ev.people();
  const mine = await ev.draw(people.Org.token, 'org-code');
  assert.equal(mine.status, 200);
  assert.notEqual(mine.json.result, 'Org');
  const bea = await ev.draw(people.Bea.token, 'bea-code');
  assert.equal(bea.status, 200);

  const raw = (await ev.admin('GET', '/')).text;
  assert.ok(!/assign/i.test(raw) && !/result/i.test(raw) && !/hash/i.test(raw), 'no assignments, results or hashes in the admin payload');
  const state = JSON.parse(raw);
  assert.equal(state.progress.drawn, 2);
  assert.deepEqual(Object.keys(state.participants[0]).sort(), ['codeReset', 'hasDrawn', 'id', 'isOrganizer', 'linkPath', 'name']);
  assert.deepEqual(Object.keys(state.event).sort(), ['linksGenerated', 'locked', 'message', 'title']);
  for (const p of ['/results', '/assignments', '/draws']) assert.equal((await ev.admin('GET', p)).status, 404);

  // the organizer has Bea's link but not her code
  assert.equal((await ev.unlock(people.Bea.token, 'org-code')).status, 403);
  assert.equal((await ev.unlock(people.Bea.token, '')).status, 403);
  assert.equal((await ev.view(people.Bea.token)).json.result, undefined);
  assert.equal((await ev.unlock(people.Bea.token, 'bea-code')).json.result, bea.json.result);
});

test('participant sees only their own result: nothing about anyone else', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy', 'Di']);
  const people = await ev.people();
  await ev.draw(people.Ann.token);
  const u = await ev.unlock(people.Ann.token);
  assert.deepEqual(Object.keys(u.json), ['result']);
  for (const other of ['Bob', 'Cy', 'Di']) if (other !== u.json.result) assert.ok(!u.text.includes(other));
  for (const t of Object.values(people)) if (t.token !== people.Ann.token) assert.ok(!u.text.includes(t.token));
});

test('tokens: 32 URL-safe chars, unique, not sequential', async () => {
  const names = Array.from({ length: 40 }, (_, i) => 'P' + i);
  const ev = await makeEvent(srv, names);
  const tokens = Object.values(await ev.people()).map((p) => p.token);
  assert.equal(new Set(tokens).size, 40);
  for (const t of tokens) assert.match(t, /^[A-Za-z0-9_-]{32}$/);
  assert.match(ev.adminToken, /^[A-Za-z0-9_-]{32}$/);
});

test('invalid links: identical friendly answer for malformed and unknown tokens, on every participant endpoint', async () => {
  const unknown = 'A'.repeat(32);
  const probes = [];
  for (const t of [unknown, 'short']) {
    probes.push(call(srv.url, 'GET', `/api/p/${t}`));
    for (const a of ['draw', 'unlock', 'code']) probes.push(call(srv.url, 'POST', `/api/p/${t}/${a}`, { code: 'abcd' }));
  }
  for (const r of await Promise.all(probes)) {
    assert.equal(r.status, 404);
    assert.deepEqual(r.json, { error: 'invalid_link', message: 'This link is not valid.' });
  }
  assert.equal((await call(srv.url, 'GET', `/api/admin/${unknown}/status`)).status, 404);
  // the HTML page is the same for any token (it renders the friendly error client-side)
  const p1 = await call(srv.url, 'GET', `/p/${unknown}`);
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const { Ann } = await ev.people();
  const p2 = await call(srv.url, 'GET', `/p/${Ann.token}`);
  assert.equal(p1.status, 200);
  assert.equal(p1.text, p2.text);
  const a1 = await call(srv.url, 'GET', `/a/${unknown}`);
  const a2 = await call(srv.url, 'GET', `/a/${ev.adminToken}`);
  assert.equal(a1.text, a2.text);
  const nf = await call(srv.url, 'GET', '/nope/nothing');
  assert.equal(nf.status, 404);
  assert.match(nf.text, /doesn't lead anywhere/);
});

test('security headers: no Referer leakage, no indexing, no caching', async () => {
  const r = await call(srv.url, 'GET', '/');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('x-robots-tag'), /noindex/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
});

test('database enforces the rules too (defence in depth)', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const ids = Object.values(await ev.people()).map((p) => p.id);
  await assert.rejects(srv.db.query('UPDATE participants SET assigned_participant_id = id WHERE id = $1', [ids[0]]), /check constraint/);
  await srv.db.query('UPDATE participants SET assigned_participant_id = $1 WHERE id = $2', [ids[1], ids[0]]);
  await assert.rejects(srv.db.query('UPDATE participants SET assigned_participant_id = $1 WHERE id = $2', [ids[1], ids[2]]), /duplicate key|unique/i);
  await assert.rejects(srv.db.query("INSERT INTO participants (event_id, name, name_key) SELECT event_id, 'ANN', 'ann' FROM participants WHERE id = $1", [ids[0]]), /duplicate key|unique/i);
  await assert.rejects(srv.db.query('INSERT INTO exclusions (event_id, a_id, b_id) SELECT event_id, id, id FROM participants WHERE id = $1', [ids[0]]), /check constraint/);
});

test('health check answers 200 when the database is reachable', async () => {
  const r = await call(srv.url, 'GET', '/healthz');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true });
});

test('survives the database dropping its idle connections (Neon scale-to-zero)', async () => {
  const ev = await makeEvent(srv, ['Ann', 'Bob', 'Cy']);
  const { Ann } = await ev.people();
  await srv.db.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await ev.view(Ann.token)).status, 200);
  assert.equal((await ev.draw(Ann.token, CODE)).status, 200);
  assert.equal((await ev.admin('POST', '/participants', { name: 'Late' })).status, 409, 'locked after the first draw');
});
