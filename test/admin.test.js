'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, call, makeEvent, drawAll, assertValidDraw } = require('./helpers');

let srv;
before(async () => { srv = await startServer(); });
after(async () => { await srv.close(); });

const post = (ev, p, body) => ev.admin('POST', p, body);

// ---------------- locking, reset link, delete ----------------
test('after the first draw the list is locked (add / edit / remove / import / exclusions)', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy', 'Di']);
  const people = await ev.people();
  await ev.draw(people.Bea.token);
  assert.equal((await post(ev, '/participants', { name: 'Late' })).status, 409);
  assert.equal((await ev.admin('PATCH', `/participants/${people.Cy.id}`, { name: 'Cyril' })).status, 409);
  assert.equal((await ev.admin('DELETE', `/participants/${people.Cy.id}`)).status, 409);
  assert.equal((await post(ev, '/csv/import', { rows: [{ name: 'Late2' }] })).status, 409);
  assert.equal((await post(ev, '/exclusions', { a: people.Cy.id, b: people.Di.id })).status, 409);
  const s = await ev.state();
  assert.equal(s.event.locked, true);
  assert.equal(s.participants.length, 4);
});

test('reset link: old token dies, new token shows the very same result, never re-drawn', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy', 'Di']);
  const before = await ev.people();
  const first = await ev.draw(before.Bea.token);
  const r = await post(ev, `/participants/${before.Bea.id}/reset-link`);
  assert.equal(r.status, 200);
  const after = await ev.people();
  assert.notEqual(after.Bea.token, before.Bea.token);
  assert.equal((await ev.view(before.Bea.token)).status, 404);
  assert.equal((await ev.draw(before.Bea.token)).status, 404);
  const view = await ev.view(after.Bea.token);
  assert.equal(view.json.hasDrawn, true);
  assert.equal(view.json.hasCode, true, 'the secret code survives a link reset');
  assert.equal((await ev.unlock(after.Bea.token)).json.result, first.json.result);
  assert.equal((await ev.unlock(after.Bea.token, 'wrong-code')).status, 403);
  const again = await ev.draw(after.Bea.token);
  assert.equal(again.json.result, first.json.result);
  assert.equal(again.json.already, true);
  // and a reset before drawing keeps the person able to draw
  const r2 = await post(ev, `/participants/${before.Cy.id}/reset-link`);
  assert.equal(r2.status, 200);
  const fresh = (await ev.people()).Cy.token;
  assert.equal((await ev.draw(fresh)).status, 200);
});

test('delete event removes all its data and invalidates every link', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  const people = await ev.people();
  await ev.draw(people.Bea.token);
  await post(ev, '/exclusions', { a: people.Org.id, b: people.Bea.id }).catch(() => {});
  const eventId = (await srv.db.query('SELECT event_id e FROM participants WHERE id = $1', [people.Org.id])).rows[0].e;
  const del = await ev.admin('DELETE', '/event');
  assert.equal(del.status, 200);
  assert.equal((await ev.admin('GET', '/')).status, 404);
  assert.equal((await ev.view(people.Bea.token)).status, 404);
  for (const t of ['events WHERE id', 'participants WHERE event_id', 'exclusions WHERE event_id']) {
    assert.equal((await srv.db.query(`SELECT COUNT(*)::int n FROM ${t} = $1`, [eventId])).rows[0].n, 0, t);
  }
});

test('event creation validates input; an optional access code can protect the server', async () => {
  const ok = { title: 'X', organizerName: 'A', adminPassword: 'abcdef' };
  assert.equal((await call(srv.url, 'POST', '/api/events', { ...ok, title: '' })).status, 400);
  assert.equal((await call(srv.url, 'POST', '/api/events', { ...ok, organizerName: '  ' })).status, 400);
  const weak = await call(srv.url, 'POST', '/api/events', { ...ok, adminPassword: 'abc' });
  assert.equal(weak.status, 400);
  assert.equal(weak.json.error, 'bad_password');
  assert.equal((await call(srv.url, 'POST', '/api/events', { title: 'X', organizerName: 'A' })).status, 400, 'admin password is mandatory');
  const guarded = await startServer({ createCode: 'ho-ho-ho' });
  try {
    assert.equal((await call(guarded.url, 'POST', '/api/events', ok)).status, 403);
    assert.equal((await call(guarded.url, 'POST', '/api/events', { ...ok, code: 'nope' })).status, 403);
    assert.equal((await call(guarded.url, 'POST', '/api/events', { ...ok, code: 'ho-ho-ho' })).status, 201);
    assert.equal((await call(guarded.url, 'GET', '/api/config')).json.requiresCode, true);
  } finally { await guarded.close(); }
});

test('manual add: names are unique (case-insensitive, accents, whitespace); organizer cannot be removed', async () => {
  const ev = await makeEvent(srv, ['Org', 'Alex', 'Éric'], { generate: false });
  for (const dup of ['alex', ' ALEX  ', 'Alex', 'E\u0301ric', 'éRIC']) {
    const r = await post(ev, '/participants', { name: dup });
    assert.equal(r.status, 409, dup);
    assert.equal(r.json.error, 'duplicate_name');
    assert.match(r.json.message, /suffix/);
  }
  assert.equal((await post(ev, '/participants', { name: 'Alex R.' })).status, 201);
  const people = await ev.people();
  assert.equal((await ev.admin('PATCH', `/participants/${people['Alex R.'].id}`, { name: 'org' })).status, 409);
  assert.equal((await ev.admin('PATCH', `/participants/${people['Alex R.'].id}`, { name: 'Alex Rey' })).status, 200);
  assert.equal((await ev.admin('DELETE', `/participants/${people.Org.id}`)).status, 400);
  assert.equal((await ev.admin('DELETE', `/participants/${people.Alex.id}`)).status, 200);
  assert.equal((await post(ev, '/participants', { name: '😀 Zoë' })).status, 201);
});

test('participants added after links were generated get a link immediately', async () => {
  const ev = await makeEvent(srv, ['Org', 'Bea', 'Cy']);
  await post(ev, '/participants', { name: 'Late' });
  const people = await ev.people();
  assert.ok(people.Late.token);
  assert.equal((await ev.draw(people.Late.token)).status, 200);
});

test('export links as CSV: BOM, name+link, formula-injection guarded', async () => {
  const ev = await makeEvent(srv, ['Org', '=HYPERLINK("x")', 'José'], {});
  const r = await ev.admin('GET', '/links.csv');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-disposition'), /attachment/);
  const raw = Buffer.from(await (await fetch(srv.url + ev.adminApi + '/links.csv', { headers: { Cookie: ev.cookie } })).arrayBuffer());
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 BOM so Excel shows accents');
  assert.ok(r.text.startsWith('name,link\r\n'));
  assert.match(r.text, /José,http:\/\/127\.0\.0\.1:\d+\/p\/[A-Za-z0-9_-]{32}/);
  assert.match(r.text, /"'=HYPERLINK/);
  const noLinks = await makeEvent(srv, ['Org', 'B', 'C'], { generate: false });
  assert.equal((await noLinks.admin('GET', '/links.csv')).status, 409);
});

// ---------------- exclusions ----------------
test('exclusions: couples never draw each other, in either direction (150 runs)', async () => {
  const names = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
  const pairs = [['A1', 'A2'], ['B1', 'B2'], ['C1', 'C2']];
  for (let i = 0; i < 150; i++) {
    const ev = await makeEvent(srv, names);
    const people = await ev.people();
    for (const [a, b] of pairs) assert.equal((await post(ev, '/exclusions', { a: people[a].id, b: people[b].id })).status, 201);
    assertValidDraw(assert, await drawAll(ev), names, pairs);
  }
});

test('exclusions that make a draw impossible are refused with a clear message', async () => {
  // 3 people with one excluded pair: no valid derangement exists
  const ev = await makeEvent(srv, ['A', 'B', 'C'], { generate: false });
  const p = await ev.people();
  const r = await post(ev, '/exclusions', { a: p.A.id, b: p.B.id });
  assert.equal(r.status, 409);
  assert.equal(r.json.error, 'impossible');
  assert.match(r.json.message, /No valid draw is possible/);
  assert.equal((await ev.state()).exclusions.length, 0, 'rolled back');

  // 4 people: A-B, C-D, A-C, B-D is still feasible, adding A-D is not
  const ev4 = await makeEvent(srv, ['A', 'B', 'C', 'D'], { generate: false });
  const q = await ev4.people();
  for (const [x, y] of [['A', 'B'], ['C', 'D'], ['A', 'C'], ['B', 'D']]) {
    assert.equal((await post(ev4, '/exclusions', { a: q[x].id, b: q[y].id })).status, 201, `${x}-${y}`);
  }
  const bad = await post(ev4, '/exclusions', { a: q.A.id, b: q.D.id });
  assert.equal(bad.status, 409);
  await post(ev4, '/links/generate');
  assertValidDraw(assert, await drawAll(ev4), ['A', 'B', 'C', 'D'], [['A', 'B'], ['C', 'D'], ['A', 'C'], ['B', 'D']]);
});

test('removing a participant can make exclusions infeasible: organizer sees an error and cannot generate links', async () => {
  const ev = await makeEvent(srv, ['A', 'B', 'C', 'D'], { generate: false });
  const p = await ev.people();
  await post(ev, '/exclusions', { a: p.A.id, b: p.B.id });
  await ev.admin('DELETE', `/participants/${p.D.id}`);
  const s = await ev.state();
  assert.equal(s.readiness.ok, false);
  assert.equal(s.readiness.code, 'impossible');
  assert.equal((await post(ev, '/links/generate')).status, 409);
});

// ---------------- CSV ----------------
const preview = (ev, text) => post(ev, '/csv/preview', { text });
const statuses = (r) => r.json.rows.map((x) => `${x.name || '∅'}:${x.status}`);

test('CSV: semicolons + accents + emojis + BOM + header; extra columns (email, phone) are ignored and never kept', async () => {
  const ev = await makeEvent(srv, ['Org'], { generate: false });
  const r = await preview(ev, '\ufeffName;Email;Phone\r\nJosé Ñandú;jose@example.fr;+34600111222\r\nZoë 🎅;;\r\n李雷;;\r\n');
  assert.equal(r.status, 200);
  assert.equal(r.json.delimiter, ';');
  assert.equal(r.json.hasHeader, true);
  assert.deepEqual(statuses(r), ['José Ñandú:ok', 'Zoë 🎅:ok', '李雷:ok']);
  assert.ok(!r.text.includes('jose@example.fr') && !r.text.includes('+34600111222'), 'contact data is dropped');
  assert.deepEqual(Object.keys(r.json.rows[0]).sort(), ['issues', 'name', 'row', 'status']);
});

test('CSV: duplicates (case-insensitive, trimmed, accent-normalised) and clash with existing people', async () => {
  const ev = await makeEvent(srv, ['Org'], { generate: false });
  const r = await preview(ev, 'name\nAlex\n  alex \nALEX\nÉric\nE\u0301ric\norg\nAlex R.\n');
  assert.deepEqual(statuses(r), ['Alex:ok', 'alex:skip', 'ALEX:skip', 'Éric:ok', 'Éric:skip', 'org:skip', 'Alex R.:ok']);
  assert.equal(r.json.rows[1].issues[0].code, 'duplicate_in_file');
  assert.match(r.json.rows[1].issues[0].message, /row 1/);
  assert.equal(r.json.rows[5].issues[0].code, 'duplicate_existing');
});

test('CSV: empty rows and rows with only blanks are flagged and skipped', async () => {
  const ev = await makeEvent(srv, ['Org'], { generate: false });
  const r = await preview(ev, 'name,email\nAnn,\n\n  ,x@y.zz\n,,\nBob,\n');
  assert.deepEqual(statuses(r), ['Ann:ok', '∅:skip', '∅:skip', '∅:skip', 'Bob:ok']);
  assert.equal(r.json.rows[1].issues[0].code, 'empty_name');
});

test('CSV: header-less single column of names, and header aliases / column order', async () => {
  const ev = await makeEvent(srv, ['Org'], { generate: false });
  let r = await preview(ev, 'Ann\nBob\nCy\n');
  assert.equal(r.json.hasHeader, false);
  assert.deepEqual(statuses(r), ['Ann:ok', 'Bob:ok', 'Cy:ok']);
  r = await preview(ev, 'Phone,E-mail,Nom\n+33600000000,d@e.fr,Dédé\n');
  assert.deepEqual(statuses(r), ['Dédé:ok']);
  r = await preview(ev, 'Ann;ann@x.com\nBob;bob@x.com');
  assert.equal(r.json.hasHeader, false);
  assert.deepEqual(statuses(r), ['Ann:ok', 'Bob:ok']);
  r = await preview(ev, 'email,phone\na@b.co,123456\n');
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'no_name_column');
});

test('CSV: quoted fields, embedded delimiters/quotes, CR-only line endings', async () => {
  const ev = await makeEvent(srv, ['Org'], { generate: false });
  let r = await preview(ev, 'name,email\n"Doe, Jane",jane@x.com\n"The ""Boss"" Lee",not-an-email\n');
  assert.deepEqual(statuses(r), ['Doe, Jane:ok', 'The "Boss" Lee:ok']);
  r = await preview(ev, 'Ann\rBob\rCy');
  assert.equal(r.json.rows.length, 3);
});

test('CSV: size limit (1 MB) and participant limit (200)', async () => {
  const ev = await makeEvent(srv, ['Org'], { generate: false });
  const big = 'name\n' + 'x'.repeat(1024 * 1024 + 10);
  const r = await preview(ev, big);
  assert.equal(r.status, 413);
  const many = 'name\n' + Array.from({ length: 250 }, (_, i) => 'P' + i).join('\n');
  const m = await preview(ev, many);
  assert.equal(m.json.rows.filter((x) => x.status === 'ok').length, 199, '200 minus the organizer');
  assert.equal(m.json.rows[220].issues[0].code, 'over_limit');
  const imp = await post(ev, '/csv/import', { rows: m.json.rows });
  assert.equal(imp.json.imported, 199);
  assert.equal((await ev.state()).participants.length, 200);
  assert.equal((await post(ev, '/participants', { name: 'one too many' })).status, 409);
});

test('CSV: preview -> fix a row -> remove a row -> confirm imports only the valid rows', async () => {
  const ev = await makeEvent(srv, ['Org'], { generate: false });
  const r = await preview(ev, 'name\nAnn\nann\n\nBob\n');
  assert.deepEqual(statuses(r), ['Ann:ok', 'ann:skip', '∅:skip', 'Bob:ok']);
  const rows = [{ name: 'Ann' }, { name: 'Ann R.' }, { name: 'Bob' }];
  const v = await post(ev, '/csv/validate', { rows });
  assert.ok(v.json.rows.every((x) => x.status === 'ok'));
  // server re-validates on import even if the client lies
  const imp = await post(ev, '/csv/import', { rows: [...rows, { name: 'bob' }, { name: '' }] });
  assert.equal(imp.status, 200);
  assert.equal(imp.json.imported, 3);
  assert.equal(imp.json.skipped, 2);
  assert.deepEqual(imp.json.state.participants.map((p) => p.name).sort(), ['Ann', 'Ann R.', 'Bob', 'Org']);
});

test('CSV template is name-only, downloadable and itself imports cleanly', async () => {
  const t = await call(srv.url, 'GET', '/template.csv');
  assert.equal(t.status, 200);
  assert.match(t.headers.get('content-disposition'), /participants-template\.csv/);
  assert.ok(!/email|phone/i.test(t.text));
  const ev = await makeEvent(srv, ['Org'], { generate: false });
  const r = await preview(ev, t.text);
  assert.ok(r.json.rows.length >= 3);
  assert.ok(r.json.rows.every((x) => x.status === 'ok'));
});

test('imported participants get links, can all draw, and everything stays valid', async () => {
  const ev = await makeEvent(srv, ['Org'], { generate: false });
  const r = await preview(ev, 'name;phone\nÀnge;+33611111111\nBéa;\nChloé 🎄;\n');
  await post(ev, '/csv/import', { rows: r.json.rows });
  await post(ev, '/links/generate');
  assertValidDraw(assert, await drawAll(ev), ['Org', 'Ànge', 'Béa', 'Chloé 🎄']);
});
