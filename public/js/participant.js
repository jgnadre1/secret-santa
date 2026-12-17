'use strict';
(function () {
  const token = location.pathname.split('/')[2] || '';
  const base = '/api/p/' + encodeURIComponent(token);
  const show = (id) => {
    for (const s of ['loading', 'invalid', 'ready', 'result']) $('#' + s).hidden = s !== id;
  };

  function fillMeta(el, ev) {
    const parts = [];
    if (ev.budget) parts.push(h('div', {}, '💰 Budget: ', h('strong', {}, ev.budget)));
    if (ev.message) parts.push(h('div', {}, ev.message));
    el.replaceChildren(...parts);
    el.hidden = parts.length === 0;
  }

  function showResult(data, animate) {
    $('#who').textContent = data.result;
    fillMeta($('#meta2'), data.event);
    $('#bought').checked = !!data.giftBought;
    const flip = $('#flip');
    flip.classList.remove('flipped');
    flip.setAttribute('aria-label', 'Tap to reveal your match');
    show('result');
    const reveal = () => {
      flip.classList.add('flipped');
      flip.setAttribute('aria-label', 'Your match: ' + data.result);
    };
    flip.onclick = () => flip.classList.contains('flipped') ? flip.classList.remove('flipped') : reveal();
    if (animate) setTimeout(reveal, 450);
  }

  async function init() {
    let data;
    try {
      data = await api('GET', base);
    } catch (e) {
      if (e.status === 429) { show('invalid'); $('#invalid h2').textContent = 'Too many attempts'; $('#invalid p').textContent = e.message; return; }
      if (e.status === 404) { show('invalid'); return; }
      show('invalid'); $('#invalid h2').textContent = 'Something went wrong'; $('#invalid p').textContent = e.message;
      return;
    }
    $('#evTitle').textContent = '🎄 ' + data.event.title;
    document.title = data.event.title + ' · Secret Santa';
    if (data.hasDrawn) { showResult(data, false); return; }

    $('#hi').textContent = `Hi ${data.name}! Ready to draw?`;
    fillMeta($('#meta'), data.event);
    show('ready');

    $('#drawBtn').addEventListener('click', async () => {
      const btn = $('#drawBtn');
      btn.disabled = true;
      try {
        const r = await api('POST', base + '/draw', undefined, { retry: true });
        showResult({ ...data, result: r.result, hasDrawn: true }, true);
      } catch (e) {
        if (e.status === 404) { show('invalid'); return; }
        $('#drawNote').textContent = e.message;
        btn.disabled = false;
      }
    });
  }

  $('#bought').addEventListener('change', async (ev) => {
    const box = ev.target;
    try { await api('POST', base + '/bought', { bought: box.checked }); }
    catch (e) { box.checked = !box.checked; toast(e.message, 'error'); }
  });

  init();
})();
