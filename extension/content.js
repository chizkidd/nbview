(() => {
  'use strict';

  const ORIGIN = 'https://nbview.org';
  const MARK = '<svg class="nbv-ext-mark" viewBox="278 360 468 304" fill="currentColor" aria-hidden="true"><rect x="278" y="360" width="74" height="304" rx="8"/><rect x="672" y="360" width="74" height="304" rx="8"/><rect x="278" y="360" width="150" height="74" rx="8"/><rect x="278" y="590" width="150" height="74" rx="8"/><rect x="596" y="360" width="150" height="74" rx="8"/><rect x="596" y="590" width="150" height="74" rx="8"/><rect x="456" y="452" width="112" height="120" rx="12"/></svg>';

  const isNb = p => /\.ipynb$/i.test(p || '');
  const encPath = p => String(p).split('/').map(encodeURIComponent).join('/');

  function makeBtn(label, href) {
    const a = document.createElement('a');
    a.className = 'nbv-ext-btn';
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    a.innerHTML = `${MARK}<span>${label}</span>`;
    return a;
  }

  function injectBlob() {
    const m = location.pathname.match(/^\/([^/]+)\/([^/]+)\/blob\/(.+\.ipynb)$/i);
    if (!m) return;
    const [, owner, repo, rest] = m;
    const rawBtn = document.querySelector('a[data-testid="raw-button"], #raw-url, a[href*="/raw/"]');
    if (!rawBtn || !rawBtn.parentElement) return;
    const host = rawBtn.parentElement;
    if (host.querySelector('.nbv-ext-btn')) return;
    const href = `${ORIGIN}/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/blob/${rest}`;
    host.insertBefore(makeBtn('Open in nbview', href), rawBtn);
  }

  function prRefs() {
    const baseEl = document.querySelector('.base-ref, .commit-ref.base-ref, [data-testid="base-ref"]');
    const headEl = document.querySelector('.head-ref, .commit-ref.head-ref, [data-testid="head-ref"]');
    const clean = el => (el ? el.textContent.trim().replace(/^[^:]+:/, '') : '');
    const base = clean(baseEl);
    const head = clean(headEl);
    return base && head ? { base, head } : null;
  }

  function compareRefsFromPath() {
    const m = location.pathname.match(/^\/[^/]+\/[^/]+\/compare\/(.+)$/);
    if (!m) return null;
    const parts = m[1].split('...');
    if (parts.length !== 2) return null;
    return { base: decodeURIComponent(parts[0]), head: decodeURIComponent(parts[1]) };
  }

  function injectDiffs() {
    const m = location.pathname.match(/^\/([^/]+)\/([^/]+)\/(pull\/\d+\/(?:files|changes)|compare\/.+)/);
    if (!m) return;
    const [, owner, repo] = m;
    const refs = prRefs() || compareRefsFromPath();
    if (!refs) return;

    const headers = document.querySelectorAll('.file-header[data-path], div[data-file-path]');
    for (const h of headers) {
      const path = h.getAttribute('data-path') || h.getAttribute('data-file-path') || '';
      if (!isNb(path) || h.querySelector('.nbv-ext-btn')) continue;
      const href = `${ORIGIN}/compare/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(refs.base)}...${encodeURIComponent(refs.head)}/${encPath(path)}`;
      const actions = h.querySelector('.file-actions, .file-header-actions, [data-testid="file-actions"]') || h;
      actions.prepend(makeBtn('Diff in nbview', href));
    }
  }

  function scan() {
    injectBlob();
    injectDiffs();
  }

  let timer = 0;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(scan, 120);
  };

  scan();
  document.addEventListener('turbo:load', scan);
  document.addEventListener('pjax:end', scan);
  window.addEventListener('popstate', schedule);
  if (document.body) {
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  }
})();
