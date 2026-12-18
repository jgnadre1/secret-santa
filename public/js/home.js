'use strict';
(function () {
  const KEY = 'santa_events_v1';
  const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch (e) { return []; } };
  const write = (v) => { try { localStorage.setItem(KEY, JSON.stringify(v.slice(0, 20))); } catch (e) { /* private mode */ } };

  api('GET', '/api/config').then((c) => { if (c.requiresCode) $('#codeBox').hidden = false; }).catch(() => {});

  function showMine() {
    const list = read();
    $('#mine').hidden = list.length === 0;
    const box = $('#mineList');
    box.replaceChildren(...list.map((e) =>
      h('div', { class: 'excl' }, h('strong', {}, e.title), h('a', { class: 'btn small ghost', href: e.path }, 'Open admin'))));
  }
  showMine();

  $('#showPw').addEventListener('change', (e) => { $('#adminPassword').type = e.target.checked ? 'text' : 'password'; });

  $('#createForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('#createBtn');
    btn.disabled = true;
    try {
      const r = await api('POST', '/api/events', {
        title: $('#title').value,
        message: $('#message').value,
        organizerName: $('#orgName').value,
        adminPassword: $('#adminPassword').value,
        code: $('#code').value,
      });
      write([{ title: $('#title').value.trim(), path: r.adminPath }, ...read()]);
      location.href = r.adminPath + '?new=1';
    } catch (e) {
      toast(e.message, 'error');
      btn.disabled = false;
    }
  });
})();
