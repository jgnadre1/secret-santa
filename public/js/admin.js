'use strict';
(function () {
  const token = location.pathname.split('/')[2] || '';
  const base = '/api/admin/' + encodeURIComponent(token);
  let state = null;
  let formsFilled = false;

  // ---------- data ----------
  async function act(method, path, body, okMsg) {
    try {
      const r = await api(method, base + path, body);
      const next = r && r.participants ? r : r && r.state ? r.state : null;
      if (next) { state = next; render(); }
      if (okMsg) toast(okMsg);
      return r || {};
    } catch (e) {
      if (e.status === 404 && /invalid_link/.test(e.code || '')) { showInvalid(); return null; }
      toast(e.message, 'error');
      return null;
    }
  }
  function showInvalid() { for (const s of ['loading', 'content']) $('#' + s).hidden = true; $('#invalid').hidden = false; }

  async function load() {
    try {
      state = await api('GET', base + '/');
      $('#loading').hidden = true;
      $('#content').hidden = false;
      render();
      if (new URLSearchParams(location.search).get('new')) {
        history.replaceState(null, '', location.pathname);
        $('#newBanner').replaceChildren(h('div', { class: 'banner info' },
          h('strong', {}, '🎉 Event created! '),
          'Bookmark this page – its link is your only way back in. Next: add participants, then generate the links.'));
      }
    } catch (e) {
      if (e.status === 404) showInvalid(); else { $('#loading').textContent = e.message; }
    }
  }

  // ---------- rendering ----------
  const byId = (id) => state.participants.find((p) => p.id === id);

  function whatsappHref(p) {
    const link = location.origin + p.linkPath;
    const ev = state.event;
    const text = `🎅 Hi ${p.name}! You're in "${ev.title}"${ev.budget ? ` (budget: ${ev.budget})` : ''}. ` +
      `Tap your private link to draw your Secret Santa name – please don't share it: ${link}`;
    // Only use the phone number when it carries a country code (leading + or 00); otherwise let the user pick the chat.
    const raw = (p.phone || '').trim();
    let digits = '';
    if (/^(\+|00)/.test(raw)) digits = raw.replace(/\D/g, '').replace(/^00/, '');
    return `https://wa.me/${digits.length >= 8 ? digits : ''}?text=${encodeURIComponent(text)}`;
  }

  function linkActions(p) {
    if (!p.linkPath) return [];
    const full = location.origin + p.linkPath;
    return [
      h('button', { class: 'btn small', type: 'button', onclick: async () => toast((await copyText(full)) ? 'Link copied' : 'Could not copy – long-press the link instead', 'info') }, 'Copy'),
      h('a', { class: 'btn small wa', href: whatsappHref(p), target: '_blank', rel: 'noopener noreferrer' }, 'Share via WhatsApp'),
      h('button', {
        class: 'btn small ghost', type: 'button',
        onclick: async () => {
          if (!confirm(`Create a new link for ${p.name}? The old link will stop working. ${p.hasDrawn ? 'Their result stays exactly the same.' : ''}`)) return;
          await act('POST', `/participants/${p.id}/reset-link`, undefined, 'New link created');
        },
      }, 'Reset link'),
    ];
  }

  function personRow(p) {
    const locked = state.event.locked;
    const contact = [p.email, p.phone].filter(Boolean).join(' · ');
    return h('div', { class: 'person' },
      h('div', { class: 'top' },
        h('div', {}, h('div', { class: 'nm' }, p.name, p.isOrganizer ? ' 🎅 (you)' : ''), contact ? h('div', { class: 'contact' }, contact) : null),
        h('span', { class: 'chip ' + (p.hasDrawn ? 'yes' : 'no') }, p.hasDrawn ? '✅ Drawn' : '⏳ Not yet')),
      h('div', { class: 'actions' },
        ...linkActions(p),
        locked ? null : h('button', { class: 'btn small ghost', type: 'button', onclick: () => openEdit(p) }, 'Edit'),
        locked || p.isOrganizer ? null : h('button', {
          class: 'btn small ghost', type: 'button',
          onclick: async () => { if (confirm(`Remove ${p.name}?`)) await act('DELETE', `/participants/${p.id}`, undefined, 'Removed'); },
        }, 'Remove')));
  }

  function render() {
    const s = state;
    $('#evTitle').textContent = '🎄 ' + s.event.title;
    document.title = s.event.title + ' · Organizer';
    $('#adminUrl').textContent = location.origin + location.pathname;

    // progress
    const { drawn, total } = s.progress;
    $('#progressNum').textContent = `${drawn}/${total}`;
    $('#bar').style.width = total ? `${Math.round((drawn / total) * 100)}%` : '0%';

    // banners (keep the one-time "new" banner if present)
    const banners = [];
    if (s.event.locked) {
      banners.push(h('div', { class: 'banner info' }, '🔒 The draw has started: the participant list and exclusions are locked. You can still reset lost links.'));
    } else if (!s.readiness.ok) {
      banners.push(h('div', { class: 'banner warn' }, '⚠️ ' + s.readiness.message));
    }
    $('#banners').replaceChildren(...banners);

    // organizer's own link
    const me = s.participants.find((p) => p.isOrganizer);
    $('#mineCard').hidden = !(me && me.linkPath);
    if (me && me.linkPath) {
      $('#mine').replaceChildren(
        h('div', { class: 'linkbox' }, h('code', {}, location.origin + me.linkPath)),
        h('div', { class: 'actions' },
          h('a', { class: 'btn', href: me.linkPath }, me.hasDrawn ? 'See my result' : 'Draw my name'),
          h('button', { class: 'btn ghost', type: 'button', onclick: async () => toast((await copyText(location.origin + me.linkPath)) ? 'Link copied' : 'Could not copy') }, 'Copy')));
    }

    // participants
    $('#lockNote').textContent = s.event.locked ? '' : 'You can edit or remove people until the first person draws.';
    $('#people').replaceChildren(...s.participants.map(personRow));
    $('#addBox').hidden = s.event.locked;
    $('#csvBox').hidden = s.event.locked;

    // exclusions
    const opts = (sel) => {
      const prev = sel.value;
      sel.replaceChildren(...s.participants.map((p) => h('option', { value: String(p.id) }, p.name)));
      if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
    };
    opts($('#exA')); opts($('#exB'));
    if ($('#exA').value === $('#exB').value && s.participants.length > 1) $('#exB').selectedIndex = 1;
    $('#exclList').replaceChildren(...s.exclusions.map((x) => {
      const a = byId(x.a), b = byId(x.b);
      return h('div', { class: 'excl' },
        h('span', {}, `${a ? a.name : '?'}  ↔  ${b ? b.name : '?'}`),
        s.event.locked ? null : h('button', { class: 'btn small ghost', type: 'button', onclick: () => act('DELETE', `/exclusions/${x.id}`, undefined, 'Removed') }, 'Remove'));
    }));
    $('#exclForm').hidden = s.event.locked;
    if (s.exclusions.length === 0) $('#exclList').replaceChildren(h('p', { class: 'hint' }, 'None.'));

    // links
    const gen = $('#genBtn');
    gen.hidden = s.event.linksGenerated;
    gen.disabled = !s.readiness.ok;
    $('#exportBtn').hidden = !s.event.linksGenerated;
    $('#exportBtn').href = base + '/links.csv';
    $('#linksHint').textContent = s.event.linksGenerated
      ? 'Links are ready. Use Copy or WhatsApp on each person above, or export them all. Anyone added later gets a link automatically.'
      : 'Creates one unique, unguessable private link per participant. You need at least 3 people.';

    // forms: fill once so we never overwrite what the user is typing
    if (!formsFilled) {
      $('#evT').value = s.event.title; $('#evB').value = s.event.budget; $('#evM').value = s.event.message;
      formsFilled = true;
    }
  }

  // ---------- edit dialog ----------
  let editingId = null;
  function openEdit(p) {
    editingId = p.id;
    $('#edName').value = p.name; $('#edEmail').value = p.email; $('#edPhone').value = p.phone;
    $('#editDlg').showModal();
  }
  $('#edCancel').addEventListener('click', () => $('#editDlg').close());
  $('#editForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const r = await act('PATCH', `/participants/${editingId}`, { name: $('#edName').value, email: $('#edEmail').value, phone: $('#edPhone').value }, 'Saved');
    if (r) $('#editDlg').close();
  });

  // ---------- forms ----------
  $('#addForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const r = await act('POST', '/participants', { name: $('#addName').value, email: $('#addEmail').value, phone: $('#addPhone').value }, 'Added');
    if (r) { ev.target.reset(); $('#addName').focus(); }
  });
  $('#exclForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if ($('#exA').value === $('#exB').value) { toast('Pick two different people.', 'error'); return; }
    await act('POST', '/exclusions', { a: $('#exA').value, b: $('#exB').value }, 'Pair excluded');
  });
  $('#genBtn').addEventListener('click', () => act('POST', '/links/generate', undefined, 'Links generated'));
  $('#eventForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    await act('PATCH', '/event', { title: $('#evT').value, budget: $('#evB').value, message: $('#evM').value }, 'Details saved');
  });
  $('#copyAdmin').addEventListener('click', async () => toast((await copyText(location.origin + location.pathname)) ? 'Admin link copied' : 'Could not copy'));
  $('#deleteBtn').addEventListener('click', async () => {
    if (!confirm('Delete this event, all participants and all results? This cannot be undone.')) return;
    if ((prompt('Type DELETE to confirm') || '').trim() !== 'DELETE') return;
    const r = await act('DELETE', '/event');
    if (r) { location.href = '/'; }
  });

  // ---------- CSV import: preview -> fix -> confirm ----------
  let csvRows = []; // [{name,email,phone}] being edited
  let csvResult = []; // validation results, same order as csvRows

  function decodeBytes(buf) {
    const u8 = new Uint8Array(buf);
    if (u8[0] === 0xff && u8[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(buf), note: '' };
    if (u8[0] === 0xfe && u8[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(buf), note: '' };
    try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), note: '' }; }
    catch (e) { return { text: new TextDecoder('windows-1252').decode(buf), note: 'This file is not UTF-8, so it was read as Windows-1252. Check the accents below.' }; }
  }

  $('#csvFile').addEventListener('change', async (ev) => {
    const file = ev.target.files[0];
    if (!file) return;
    if (file.size > state.limits.maxCsvBytes) { toast('That file is larger than 1 MB.', 'error'); ev.target.value = ''; return; }
    try {
      const { text, note } = decodeBytes(await file.arrayBuffer());
      const r = await api('POST', base + '/csv/preview', { text });
      csvRows = r.rows.map(({ name, email, phone }) => ({ name, email, phone }));
      csvResult = r.rows;
      renderCsv(note);
    } catch (e) {
      toast(e.message, 'error');
      ev.target.value = '';
    }
  });

  async function revalidate() {
    try {
      const r = await api('POST', base + '/csv/validate', { rows: csvRows });
      csvResult = r.rows;
      renderCsv();
    } catch (e) { toast(e.message, 'error'); }
  }

  function renderCsv(note) {
    const box = $('#csvPreview');
    box.hidden = false;
    const ok = csvResult.filter((r) => r.status === 'ok').length;
    const skipped = csvResult.length - ok;
    $('#csvSummary').replaceChildren(...[
      `${csvResult.length} rows: `, h('strong', {}, `${ok} will be imported`), skipped ? `, ${skipped} will be skipped (highlighted). Fix the names or remove the rows.` : '.',
      note ? h('div', { class: 'issue warn' }, note) : null].filter(Boolean));
    $('#csvConfirm').textContent = `Import ${ok} participant${ok === 1 ? '' : 's'}`;
    $('#csvConfirm').disabled = ok === 0;
    $('#csvDropBad').hidden = skipped === 0;

    const head = h('thead', {}, h('tr', {}, ...['#', 'Name', 'Email', 'Phone', 'Status', ''].map((t) => h('th', {}, t))));
    const body = h('tbody', {}, ...csvResult.map((r, i) => {
      const field = (key, type) => h('input', {
        type, value: csvRows[i][key], 'aria-label': key + ' row ' + (i + 1),
        onchange: (e) => { csvRows[i][key] = e.target.value; revalidate(); },
      });
      const warn = r.issues.some((x) => x.level === 'warn');
      return h('tr', { class: r.status === 'skip' ? 'row-error' : warn ? 'row-warn' : '' },
        h('td', {}, String(i + 1)),
        h('td', {}, field('name', 'text')),
        h('td', {}, field('email', 'text')),
        h('td', {}, field('phone', 'text')),
        h('td', {}, h('span', { class: 'chip ' + (r.status === 'skip' ? 'err' : 'ok') }, r.status === 'skip' ? 'Skipped' : 'OK'),
          ...r.issues.map((x) => h('div', { class: 'issue' + (x.level === 'warn' ? ' warn' : '') }, x.message))),
        h('td', {}, h('button', { class: 'btn small ghost', type: 'button', 'aria-label': 'Remove row ' + (i + 1), onclick: () => { csvRows.splice(i, 1); revalidate(); } }, '✕')));
    }));
    $('#csvTable').replaceChildren(head, body);
  }

  function closeCsv() { csvRows = []; csvResult = []; $('#csvPreview').hidden = true; $('#csvFile').value = ''; }
  $('#csvCancel').addEventListener('click', closeCsv);
  $('#csvDropBad').addEventListener('click', () => {
    csvRows = csvRows.filter((_, i) => csvResult[i].status === 'ok');
    revalidate();
  });
  $('#csvConfirm').addEventListener('click', async () => {
    const r = await act('POST', '/csv/import', { rows: csvRows });
    if (r) {
      toast(`Imported ${r.imported}${r.skipped ? `, skipped ${r.skipped}` : ''}`);
      closeCsv();
    }
  });

  load();
})();
