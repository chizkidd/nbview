(() => {
  'use strict';

  const ORIGIN = 'https://nbview.org';
  const MARK = '<svg class="nbv-ext-mark" viewBox="278 360 468 304" fill="currentColor" aria-hidden="true"><rect x="278" y="360" width="74" height="304" rx="8"/><rect x="672" y="360" width="74" height="304" rx="8"/><rect x="278" y="360" width="150" height="74" rx="8"/><rect x="278" y="590" width="150" height="74" rx="8"/><rect x="596" y="360" width="150" height="74" rx="8"/><rect x="596" y="590" width="150" height="74" rx="8"/><rect x="456" y="452" width="112" height="120" rx="12"/></svg>';

  const isNb = p => /\.ipynb$/i.test(p || '');
  const decode = s => { try { return decodeURIComponent(s); } catch { return s; } };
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

  // Where nbview can show the diff that this GitHub page is about, worked out from the address alone: { label, link }
  // with link(path), or null. nbview asks GitHub which commits a pull request covers, so forks and branches that moved
  // on since are its job, not something to read off the page.
  function diffTarget() {
    const m = location.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:pull\/(\d+)\/(?:files|changes)(?:\/(.+?))?|compare\/(.+?))\/?$/);
    if (!m) return null;
    const [, owner, repo, number, part, compared] = m;
    const root = `${ORIGIN}/compare/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const target = (kind, label = 'Diff in nbview') => ({ label, link: path => `${root}/${kind}/${encPath(path)}` });
    const pair = (a, b) => `${encodeURIComponent(a)}...${encodeURIComponent(b)}`;

    if (number) {
      // A page showing some of the commits. Two commit ids can be compared as they are; otherwise offer the whole thing.
      const range = part && part.match(/^([0-9a-f]{40})\.\.([0-9a-f]{40})$/i);
      if (range) return target(pair(range[1], range[2]));
      return target(`pull/${number}`, part ? 'Full PR diff in nbview' : undefined);
    }
    const spec = decode(compared);
    const three = spec.indexOf('...');
    if (three > 0 && three + 3 < spec.length) return target(`changes/${pair(spec.slice(0, three), spec.slice(three + 3))}`);
    if (three >= 0) return null;
    const two = spec.indexOf('..');
    if (two > 0 && spec.includes(':')) return null; // another repository's branch, which only the three-dot form can name
    if (two > 0 && two + 2 < spec.length) return target(pair(spec.slice(0, two), spec.slice(two + 2)));
    return two >= 0 ? null : target(`changes/${pair('HEAD', spec)}`); // GitHub compares a lone branch with the default one
  }

  function injectDiffs() {
    const to = diffTarget();
    if (!to) return;
    const headers = document.querySelectorAll('.file-header[data-path], div[data-file-path]');
    for (const h of headers) {
      const path = h.getAttribute('data-path') || h.getAttribute('data-file-path') || '';
      if (!isNb(path)) continue;
      const href = to.link(path);
      const old = h.querySelector('.nbv-ext-btn');
      if (old && old.getAttribute('href') === href) continue;
      if (old) old.remove(); // left over from the page GitHub swapped out without a reload
      const actions = h.querySelector('.file-actions, .file-header-actions, [data-testid="file-actions"]') || h;
      actions.prepend(makeBtn(to.label, href));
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
