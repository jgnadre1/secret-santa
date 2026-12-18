'use strict';
(function () {
  const token = location.pathname.split('/')[2] || '';
  const base = '/api/p/' + encodeURIComponent(token);
  const STATES = ['loading', 'invalid', 'ready', 'unlock', 'setcode', 'result'];
  let info = null;

  function show(id) {
    for (const s of STATES) $('#' + s).hidden = s !== id;
    const normal = !['loading', 'invalid'].includes(id);
    $('#pFooter').hidden = !normal;
    $('#eventMsg').hidden = !(normal && info && info.event.message);
  }

  // "Show code" toggles inside each form
  for (const box of document.querySelectorAll('.showcode')) {
    box.addEventListener('change', () => {
      for (const input of box.closest('form').querySelectorAll('input[type=password], input[data-pw]')) {
        input.type = box.checked ? 'text' : 'password';
        input.dataset.pw = '1';
      }
    });
  }

  function showResult(result, animate) {
    $('#who').textContent = result;
    $('#hiResult').textContent = `Hi ${info.name}! Here is your Secret Santa match`;
    const flip = $('#flip');
    flip.classList.remove('flipped');
    flip.setAttribute('aria-label', 'Tap to reveal your match');
    show('result');
    const reveal = () => { flip.classList.add('flipped'); flip.setAttribute('aria-label', 'Your match: ' + result); };
    flip.onclick = () => (flip.classList.contains('flipped') ? flip.classList.remove('flipped') : reveal());
    if (animate) setTimeout(reveal, 450);
    // the code fields are no longer needed: wipe them
    for (const f of ['#drawCode', '#drawCode2', '#unlockCode', '#setCode', '#setCode2']) $(f).value = '';
  }

  function checkNewCode(a, b, errEl) {
    if (a.length < 4) { errEl.textContent = 'Please choose a code of at least 4 characters.'; return false; }
    if (a !== b) { errEl.textContent = 'The two codes are not the same.'; return false; }
    errEl.textContent = '';
    return true;
  }

  async function submit(btn, errEl, fn) {
    btn.disabled = true;
    errEl.textContent = '';
    try {
      await fn();
    } catch (e) {
      if (e.status === 404) { show('invalid'); return; }
      errEl.textContent = e.message;
      btn.disabled = false;
      return;
    }
    btn.disabled = false;
  }

  async function init() {
    try {
      info = await api('GET', base);
    } catch (e) {
      show('invalid');
      if (e.status !== 404) { $('#invalid h2').textContent = 'Something went wrong'; $('#invalid p').textContent = e.message; }
      return;
    }
    $('#evTitle').textContent = '🎄 ' + info.event.title;
    document.title = info.event.title + ' · Secret Santa';
    $('#eventMsg').textContent = info.event.message;
    const hi = `Hi ${info.name}!`;
    $('#hiReady').textContent = `${hi} Ready to draw your Secret Santa match?`;
    $('#hiUnlock').textContent = `${hi} Enter your secret code to see your match.`;
    $('#hiSet').textContent = `${hi} Choose a new secret code.`;

    if (!info.hasDrawn) show('ready');
    else if (info.hasCode) show('unlock');
    else show('setcode');
  }

  // First draw: choose a code and draw
  $('#drawForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const a = $('#drawCode').value, b = $('#drawCode2').value;
    if (!checkNewCode(a, b, $('#drawErr'))) return;
    submit($('#drawBtn'), $('#drawErr'), async () => {
      const r = await api('POST', base + '/draw', { code: a }, { retry: true });
      showResult(r.result, true);
    });
  });

  // Returning visit: enter the code
  $('#unlockForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    submit($('#unlockBtn'), $('#unlockErr'), async () => {
      const r = await api('POST', base + '/unlock', { code: $('#unlockCode').value });
      showResult(r.result, true);
    });
  });

  // Organizer reset a forgotten code: choose a new one
  $('#setForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const a = $('#setCode').value, b = $('#setCode2').value;
    if (!checkNewCode(a, b, $('#setErr'))) return;
    submit($('#setBtn'), $('#setErr'), async () => {
      const r = await api('POST', base + '/code', { code: a });
      showResult(r.result, true);
    });
  });

  init();
})();
