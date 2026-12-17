'use strict';
/* Tiny helpers shared by all pages. Everything user-supplied goes through textContent / text nodes. */
(function () {
  window.$ = (sel, root = document) => root.querySelector(sel);

  window.h = function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === false || v == null) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  };

  // "Waking up" hint: Render's free plan puts the server to sleep, so the first request can take a while.
  let pending = 0;
  let wakeTimer = null;
  function wakeHint(on) {
    let box = $('#wake');
    if (on) {
      if (!box) {
        box = h('div', { id: 'wake', class: 'wake', role: 'status' }, '☃️ Waking up the server… this can take up to a minute the first time.');
        document.body.prepend(box);
      }
    } else if (box) box.remove();
  }
  function requestStarted() {
    pending++;
    if (pending === 1) wakeTimer = setTimeout(() => wakeHint(true), 3000);
  }
  function requestDone() {
    pending = Math.max(0, pending - 1);
    if (pending === 0) { clearTimeout(wakeTimer); wakeHint(false); }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /**
   * opts.retry: retry on network errors / 502 / 503 / 504 (default: only for GET, which are always safe).
   * The draw passes retry:true as well, because the server answers a repeated draw with the same result.
   */
  window.api = async function api(method, url, body, opts) {
    const retry = opts && opts.retry !== undefined ? opts.retry : method === 'GET';
    const maxAttempts = retry ? 5 : 1;
    requestStarted();
    try {
      for (let attempt = 1; ; attempt++) {
        let res = null;
        try {
          res = await fetch(url, {
            method,
            headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
            body: body !== undefined ? JSON.stringify(body) : undefined,
            cache: 'no-store',
          });
        } catch (e) {
          if (attempt < maxAttempts) { await sleep(1500 * attempt); continue; }
          const err = new Error('Network problem – check your connection and try again.');
          err.status = 0;
          throw err;
        }
        if ([502, 503, 504].includes(res.status) && attempt < maxAttempts) { await sleep(1500 * attempt); continue; }
        let data = null;
        try { data = await res.json(); } catch (e) { /* not JSON */ }
        if (!res.ok) {
          const err = new Error((data && data.message) || 'Something went wrong. Please try again.');
          err.status = res.status;
          err.code = data && data.error;
          throw err;
        }
        return data;
      }
    } finally {
      requestDone();
    }
  };

  window.toast = function toast(message, kind) {
    let box = $('#toasts');
    if (!box) { box = h('div', { id: 'toasts', 'aria-live': 'polite' }); document.body.append(box); }
    const t = h('div', { class: 'toast' + (kind === 'error' ? ' error' : '') }, message);
    box.append(t);
    setTimeout(() => t.remove(), kind === 'error' ? 5200 : 2600);
  };

  window.copyText = async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) { /* fall through */ }
    const ta = h('textarea', { readonly: true, 'aria-hidden': 'true' });
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  };
})();
