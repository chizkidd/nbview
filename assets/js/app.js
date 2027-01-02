/* nbview: a fully client-side Jupyter notebook viewer for GitHub repos. Private repos work with a saved token.
 *
 * Routes (hash-based, so it works on any static host):
 *   #/                                         home
 *   #/github/{owner}                           list a user's or org's repos
 *   #/github/{owner}/{repo}                    resolve default branch, then browse
 *   #/github/{owner}/{repo}/tree/{ref}/{path}  browse a folder
 *   #/github/{owner}/{repo}/blob/{ref}/{path}  render a notebook
 *   #/gist/{id}                               open the first notebook in a gist
 *   #/url/{encoded url}                        render a notebook from any CORS-friendly URL
 */
(() => {
  'use strict';

  const API = 'https://api.github.com';
  const RAW = 'https://raw.githubusercontent.com';
  // GitHub's own file hosts already know a notebook was opened, so images from them are not held back.
  const IMG_OK = /(^|\.)githubusercontent\.com$/;
  const app = document.getElementById('app');
  // The embed shell (/embed/...) runs this same app without the toolbar; assets/js/embed-boot.js sets the flag.
  const EMBED = document.documentElement.dataset.embed === '1';

  let routeId = 0;
  let katexMacros = {};
  let downloadUrl = null;
  let current = null; // the notebook on screen: { name, cells, lang, rendered } for exports

  const pref = {
    get(k) { try { return localStorage.getItem('nbv.' + k) === '1'; } catch { return false; } },
    set(k, v) { try { localStorage.setItem('nbv.' + k, v ? '1' : '0'); } catch { /* storage unavailable */ } },
  };
  const BIG_NB = 10 * 1024 * 1024;
  const bigOk = new Set();

  /* ---------- small helpers ---------- */

  const store = {
    get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* storage unavailable */ } },
  };

  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = s => String(s).replace(/[&<>"']/g, c => ESC[c]);

  // The site's policy turns on Trusted Types: the browser refuses a plain string wherever it could become HTML or a script.
  // Notebook HTML gets in through DOMPurify only. The page's own HTML gets in here, and is checked before it is shown, so a
  // name somebody forgot to escape still cannot run anything. Browsers without Trusted Types take the same path.
  const LIBRARY = /^assets\/vendor\/[\w./-]+\.js$/;
  const trusted = window.trustedTypes ? trustedTypes.createPolicy('nbview', {
    createHTML: html => html,
    createScriptURL: url => { if (!LIBRARY.test(url) || url.includes('..')) throw new TypeError(`Not a library of this site: ${url}`); return url; },
  }) : { createHTML: html => html, createScriptURL: url => url };
  const NEVER_OURS = /^(?:script|iframe|object|embed|base|meta|link|style)$/i;
  const RUNS = /^(?:javascript|vbscript|data):$/;

  function runsCode(value) {
    if (/^(?:#|\/|https?:)/i.test(value)) return false;
    try { return RUNS.test(new URL(value, location.href).protocol); } catch { return false; }
  }

  function setHtml(el, html) {
    const t = document.createElement('template'); // nothing in a template loads or runs
    t.innerHTML = trusted.createHTML(html);
    for (const n of t.content.querySelectorAll('*')) {
      if (NEVER_OURS.test(n.tagName)) { n.remove(); continue; }
      for (const { name, value } of [...n.attributes]) {
        if (/^on|^srcdoc$/i.test(name) || (/^(?:xlink:href|href|action|formaction)$/i.test(name) && runsCode(value))) n.removeAttribute(name);
      }
    }
    el.replaceChildren(t.content);
  }

  // Highlighted code and colored logs run to thousands of elements, all of them plain spans, so one search is enough.
  const NOT_A_TOKEN = /<(?!\/span>|span(?: (?:class|style)="[^"<>]*")?>)/;
  function setTokens(el, html) {
    if (NOT_A_TOKEN.test(html)) setHtml(el, html);
    else el.innerHTML = trusted.createHTML(html);
  }

  const enc = p => String(p).split('/').map(encodeURIComponent).join('/');
  const join = v => Array.isArray(v) ? v.join('') : (v == null ? '' : String(v));
  const safeDecode = s => { try { return decodeURIComponent(s); } catch { return s; } };
  const stale = id => id !== routeId;
  const nextFrame = () => new Promise(r => requestAnimationFrame(() => r()));
  const yieldTask = typeof MessageChannel === 'function'
    ? () => new Promise(r => { const ch = new MessageChannel(); ch.port1.onmessage = () => r(); ch.port2.postMessage(0); })
    : () => new Promise(r => setTimeout(r, 0));
  const isNbName = n => /\.ipynb$/i.test(n);
  const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Aggregate counts for the two things a page-view counter cannot see, because this app routes on the hash: one
  // word from a fixed list, posted to this site's own /count endpoint. No cookie, no identifier, and nothing is sent
  // when the browser asks not to be tracked. See functions/count/[[path]].js.
  function count(name) {
    try {
      if (navigator.doNotTrack === '1' || navigator.globalPrivacyControl === true || !navigator.sendBeacon) return;
      navigator.sendBeacon('/count/' + name);
    } catch { /* counting is never worth breaking the page over */ }
  }

  class ViewError extends Error {
    constructor(title, detail, opts = {}) {
      super(title);
      this.title = title;
      this.detail = detail;
      this.opts = opts;
    }
  }

  const ICONS = {
    dir: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M1.5 3.5A1.5 1.5 0 0 1 3 2h3.1l1.6 1.8H13a1.5 1.5 0 0 1 1.5 1.5v7.2A1.5 1.5 0 0 1 13 14H3a1.5 1.5 0 0 1-1.5-1.5z"/></svg>',
    nb: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="1.5" width="11" height="13" rx="1.5" fill="none" stroke="currentColor"/><path d="M5 5h6M5 8h6M5 11h3.5" stroke="currentColor"/></svg>',
    file: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 1.5h6l3 3v10h-9z M9.5 1.5v3h3" fill="none" stroke="currentColor"/></svg>',
    repo: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 2.5A1.5 1.5 0 0 1 4.5 1h8v11h-8A1.5 1.5 0 0 0 3 13.5zm0 11A1.5 1.5 0 0 0 4.5 15h8v-3" fill="none" stroke="currentColor"/></svg>',
    up: '<svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>',
  };

  function fmtSize(b) {
    if (b == null) return '';
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / 1024 / 1024).toFixed(1)} MB`;
  }

  /* ---------- URLs ---------- */

  function hashFor(owner, repo, kind, ref, path = '') {
    const seg = ['github', owner, repo, kind, ref]
      .filter(x => x != null && x !== '')
      .map(encodeURIComponent);
    let h = '#/' + seg.join('/');
    if (path) h += '/' + enc(path);
    else if (kind === 'tree') h += '/';
    return h;
  }

  // This site is https only (its security policy and the browser both refuse plain http requests), so notebook links
  // written as http:// are fetched over https.
  const secureUrl = u => String(u).replace(/^http:\/\//i, 'https://');

  // nbviewer writes /url/host/path (http) and /urls/host/path (https) with no scheme; both end up as https here.
  function nbviewerUrl(kind, rest) {
    rest = rest.trim();
    if (/^https?:\/+/i.test(rest)) return rest.replace(/^(https?:)\/+/i, '$1//');
    // Another scheme (data:, javascript:, file:) stays as written so it is refused, not turned into a host name.
    if (/^[a-z][a-z0-9+.-]*:(?!\d+(\/|$))/i.test(rest)) return rest;
    return 'https://' + rest;
  }

  // Rewrites browser blob URLs from other public code hosts to their raw notebook endpoints.
  function crossForgeRaw(input) {
    const clean = input.replace(/[?#].*$/, '');
    let m;
    if ((m = clean.match(/^(?:https?:\/\/)?(?:www\.)?huggingface\.co\/((?:datasets|spaces)\/[^/]+\/[^/]+|[^/]+\/[^/]+)\/(?:blob|resolve)\/([^/]+)\/(.+\.ipynb)$/i))) {
      return `https://huggingface.co/${m[1]}/resolve/${m[2]}/${m[3]}`;
    }
    if ((m = clean.match(/^(?:https?:\/\/)?(?:www\.)?gitlab\.com\/(.+?)\/(?:-\/)?(?:blob|raw)\/([^/]+)\/(.+\.ipynb)$/i))) {
      return `https://gitlab.com/${m[1]}/-/raw/${m[2]}/${m[3]}`;
    }
    if ((m = clean.match(/^(?:https?:\/\/)?(?:www\.)?codeberg\.org\/([^/]+\/[^/]+)\/(?:src|raw)\/(branch|tag|commit)\/([^/]+)\/(.+\.ipynb)$/i))) {
      return `https://codeberg.org/${m[1]}/raw/${m[2]}/${m[3]}/${m[4]}`;
    }
    return null;
  }

  // Turns whatever the user pastes into a route.
  function parseInput(input) {
    let s = input.trim();
    if (!s) return null;
    let m;

    if ((m = s.match(/^(?:https?:\/\/)?raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+?)(?:[?#].*)?$/i))) {
      return hashFor(m[1], m[2], 'blob', m[3], safeDecode(m[4]));
    }
    if ((m = s.match(/^(?:https?:\/\/)?gist\.github\.com\/(?:[^/]+\/)?([0-9a-f]+)(?:\/([0-9a-f]{7,40}))?(?:[/?#].*)?$/i))) {
      return '#/gist/' + m[1] + (m[2] ? '/' + m[2] : '');
    }
    const forge = crossForgeRaw(s);
    if (forge) return '#/url/' + encodeURIComponent(forge);
    if ((m = s.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/(.+)$/i))) {
      s = m[1];
    } else if ((m = s.match(/^(?:https?:\/\/)?nbviewer\.(?:org|jupyter\.org)\/github\/(.+)$/i))) {
      s = m[1];
    } else if ((m = s.match(/^(?:https?:\/\/)?colab\.research\.google\.com\/github\/(.+)$/i))) {
      s = m[1];
    } else if ((m = s.match(/^git@github\.com:(.+)$/i))) {
      s = m[1];
    } else if (/^(?:https?:\/\/)?(?:www\.)?github\.com\/?(?:[?#].*)?$/i.test(s)) {
      return null;
    } else if ((m = s.match(/^(?:https?:\/\/)?nbviewer\.(?:org|jupyter\.org)\/gist\/(?:[^/]+\/)?([0-9a-f]+)(?:[/?#].*)?$/i))) {
      return '#/gist/' + m[1];
    } else if ((m = s.match(/^(?:https?:\/\/)?nbviewer\.(?:org|jupyter\.org)\/(urls?)\/(.+)$/i))) {
      return '#/url/' + encodeURIComponent(nbviewerUrl(m[1], m[2]));
    } else if (/^https?:\/\//i.test(s)) {
      return '#/url/' + encodeURIComponent(s);
    }

    s = s.replace(/[?#].*$/, '').replace(/\/+$/, '');
    const p = s.split('/').filter(Boolean).map(safeDecode);
    if (p.length >= 2) p[1] = p[1].replace(/\.git$/i, '');
    if (p.length === 1) return hashFor(p[0]);
    if (p.length === 2) return hashFor(p[0], p[1]);
    if ((p[2] === 'tree' || p[2] === 'blob') && p[3]) {
      const path = p.slice(4).join('/');
      if (p[2] === 'blob' && isNbName(path)) return hashFor(p[0], p[1], 'blob', p[3], path);
      if (p[2] === 'blob') return hashFor(p[0], p[1], 'tree', p[3], path.split('/').slice(0, -1).join('/'));
      return hashFor(p[0], p[1], 'tree', p[3], path);
    }
    return hashFor(p[0], p[1]);
  }

  /* ---------- GitHub ---------- */

  // With a token a conditional request is free, so a five-minute copy is revalidated with its ETag.
  // Signed out, even a 304 spends one of the 60 hourly requests, so a copy is simply reused for longer.
  const CACHE_MS = 5 * 60 * 1000;
  const CACHE_ANON_MS = 30 * 60 * 1000;
  const TOKEN_OK = /^[\x21-\x7e]+$/;

  function cacheEntry(path) {
    try {
      const v = JSON.parse(sessionStorage.getItem('nbv.c:' + path));
      return v && v.d !== undefined ? v : null;
    } catch { return null; }
  }

  function cacheGet(path, ms) {
    const v = cacheEntry(path);
    return v && Date.now() - v.t < ms ? v.d : null;
  }

  // The ETag is kept beside the body: once the entry is older than CACHE_MS the copy is revalidated
  // instead of being downloaded again.
  function cacheSet(path, d, etag) {
    try { sessionStorage.setItem('nbv.c:' + path, JSON.stringify({ t: Date.now(), d, e: etag || '' })); } catch { /* storage full or unavailable */ }
  }

  // Signing in through the GitHub App ends by itself after eight hours. From then on the reader counts as signed out:
  // sending the dead token would get public repos refused as well.
  const signInEnded = () => { const exp = Number(store.get('nbv.exp')); return Boolean(exp) && Date.now() >= exp; };
  const installUrl = () => { const u = String(store.get('nbv.install') || ''); return /^https:\/\/github\.com\/apps\/[a-z0-9-]+\/installations\/new$/i.test(u) ? u : ''; };
  const appSignedIn = () => Boolean(store.get('nbv.token') && store.get('nbv.oauth') && installUrl()) && !signInEnded();

  // The saved token, checked for characters that cannot appear in one (usually an invisible space from copying).
  function tokenOf() {
    if (signInEnded()) return '';
    const token = store.get('nbv.token');
    if (token && !TOKEN_OK.test(String(token))) {
      throw new ViewError('The saved GitHub token looks wrong', 'It contains a character a token cannot have, often an invisible space picked up when copying. Enter it again.', { token: true });
    }
    return token ? String(token) : '';
  }

  async function gh(path) {
    const token = tokenOf();
    const cached = cacheGet(path, token ? CACHE_MS : CACHE_ANON_MS);
    if (cached) return cached;
    const stale = cacheEntry(path);
    const headers = { Accept: 'application/vnd.github+json' };
    if (stale && stale.e) headers['If-None-Match'] = stale.e;
    if (token) headers.Authorization = `Bearer ${token}`;

    let res;
    try {
      res = await fetch(API + path, { headers, signal: AbortSignal.timeout(20000) });
    } catch (e) {
      throw e && e.name === 'TimeoutError'
        ? new ViewError('GitHub took too long to answer', 'Try again in a moment.')
        : new ViewError("Couldn’t reach GitHub", 'The network request failed. Check your connection and try again.');
    }
    // An unchanged resource comes back as 304 with no body, and the copy already in this tab is the answer.
    if (res.status === 304 && stale && stale.e) {
      cacheSet(path, stale.d, stale.e);
      return stale.d;
    }

    if (res.ok) {
      const data = await res.json();
      cacheSet(path, data, res.headers.get('ETag'));
      return data;
    }

    if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      const mins = Math.max(1, Math.ceil((reset - Date.now()) / 60000));
      throw new ViewError(
        'GitHub rate limit reached',
        `Folder browsing is paused for about ${mins} min. Add a GitHub token to raise the limit, or paste a notebook link directly, since opening notebooks doesn’t count.`,
        { token: true, rateLimited: true, reset }
      );
    }
    if (res.status === 401) {
      throw new ViewError('Token rejected', "GitHub didn’t accept the saved token. Update or remove it.", { token: true });
    }
    if (res.status === 403) {
      throw noAccess();
    }
    if (res.status === 404) {
      if (appSignedIn() || signInEnded()) throw new ViewError('Not found', `That repo, branch or folder doesn’t exist, or nbview can’t see it. ${accessHint()}`, { token: true, access: true, status: 404 });
      throw new ViewError('Not found', "That repo, branch or folder doesn’t exist, or the saved token can’t see it. For a private repo, give the token Contents: Read access.", { status: 404 });
    }
    throw new ViewError(`GitHub returned ${res.status}`, 'The request was refused. Try again in a moment.');
  }

  // What to do about a repository that may be private, which depends on how the reader is signed in.
  const accessHint = () => (appSignedIn() ? 'If the repository is private, choose it for nbview on GitHub and come back. An organization’s repository may need an owner’s approval.'
    : signInEnded() ? 'Your GitHub sign-in has ended, so if the repository is private, sign in again.'
    : 'If the repository is private, add a GitHub token with Contents: Read access to it.');

  const noAccess = () => new ViewError('No access to this repository', appSignedIn() ? accessHint()
    : 'The saved token cannot read it. Give the token Contents: Read access to this repo.', { token: true, access: true, status: 403 });

  // A failed raw or Contents API response, as the error the page should show.
  function ghTextError(r, title, detail, opts) {
    if (r.status === 401) {
      return new ViewError('Token rejected', "GitHub didn’t accept the saved token. Update or remove it.", { token: true });
    }
    if (r.status === 403 && r.remaining === '0') {
      const mins = Math.max(1, Math.ceil((r.reset - Date.now()) / 60000));
      return new ViewError('GitHub rate limit reached', `Try again in about ${mins} min. A token raises the limit to 5,000 requests an hour.`, { token: true });
    }
    if (r.status === 403) {
      return noAccess();
    }
    if (r.status === 404) return new ViewError(title, detail, opts);
    return new ViewError(`Request failed (${r.status})`, 'The server refused the request. Try again in a moment.');
  }

  // Reads one file from a GitHub repo. Public files come from raw.githubusercontent.com, which does not use the API
  // quota. If that 404s and a token is saved, the file is retried through the Contents API: the raw host refuses CORS
  // preflights that carry an Authorization header, so the API is the only way to read a private repo from a page.
  // Returns { text } or { status, remaining, reset }; only network failures throw.
  async function githubTextDirect(owner, repo, ref, path, signal) {
    const res = await fetch(`${RAW}/${enc(owner)}/${enc(repo)}/${enc(ref)}/${enc(path)}`, { signal });
    if (res.ok) return { text: await res.text() };

    const token = tokenOf();
    if (res.status !== 404 || !token) return { status: res.status };

    // "HEAD" is a raw host alias for the default branch, not a ref the API accepts.
    const query = !ref || /^HEAD$/i.test(ref) ? '' : `?ref=${encodeURIComponent(ref)}`;
    const api = await fetch(`${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${enc(path)}${query}`, {
      headers: { Accept: 'application/vnd.github.raw', Authorization: `Bearer ${token}` },
      signal,
    });
    if (api.ok) return { text: await api.text() };
    return {
      status: api.status,
      remaining: api.headers.get('x-ratelimit-remaining'),
      reset: Number(api.headers.get('x-ratelimit-reset') || 0) * 1000,
    };
  }

  const FULL_SHA = /^[0-9a-f]{40}$/i;

  async function githubText(owner, repo, ref, path, signal) {
    const res = await githubTextDirect(owner, repo, ref, path, signal);
    if (res.text != null || res.status !== 404 || !path.includes('/') || FULL_SHA.test(ref)) return res;
    // A pasted GitHub URL for a branch with "/" (such as feat/cross-gpu-infra) splits into ref="feat" and
    // path="cross-gpu-infra/...". On 404, check cached repo branches for a longer matching ref and retry.
    try {
      const branches = await gh(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100`);
      if (Array.isArray(branches)) {
        const full = `${ref}/${path}`;
        const hit = branches
          .map(b => b && b.name)
          .filter(n => typeof n === 'string' && n.includes('/') && full.startsWith(n + '/') && n !== ref)
          .sort((a, b) => b.length - a.length)[0];
        if (hit) {
          const realPath = full.slice(hit.length + 1);
          const retry = await githubTextDirect(owner, repo, hit, realPath, signal);
          if (retry.text != null) return { ...retry, ref: hit, path: realPath };
          return retry;
        }
      }
    } catch { /* keep the original 404 */ }
    return res;
  }

  function crumbs(owner, repo, ref, path, kind = 'tree') {
    const parts = [
      `<a href="${hashFor(owner)}">${esc(owner)}</a>`,
      path
        ? `<a href="${hashFor(owner, repo, 'tree', ref, '')}">${esc(repo)}</a>`
        : `<span aria-current="page">${esc(repo)}</span>`,
    ];
    const segs = path ? path.split('/') : [];
    segs.forEach((s, i) => {
      const last = i === segs.length - 1;
      const p = segs.slice(0, i + 1).join('/');
      parts.push(last
        ? `<span aria-current="page">${esc(s)}</span>`
        : `<a href="${hashFor(owner, repo, 'tree', ref, p)}">${esc(s)}</a>`);
    });
    return parts.join('<span class="sep">/</span>') +
      `<details class="menu menu-left ref-menu" data-owner="${esc(owner)}" data-repo="${esc(repo)}" data-ref="${esc(ref)}" data-kind="${esc(kind)}" data-path="${esc(path || '')}">` +
      `<summary class="ref" title="Switch branch or tag">${esc(ref)}</summary>` +
      `<div class="menu-list ref-list"><p class="ref-status">Loading branches and tags...</p></div>` +
      `</details>`;
  }

  // Loads branches and tags only when the reader clicks the ref pill, keeping normal page views at zero extra API calls.
  async function loadRefMenu(menu) {
    if (menu.dataset.loaded) return;
    menu.dataset.loaded = '1';
    const box = menu.querySelector('.ref-list');
    const { owner, repo, ref, kind, path } = menu.dataset;
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    try {
      const [brRes, tgRes] = await Promise.allSettled([
        gh(`${base}/branches?per_page=100`),
        gh(`${base}/tags?per_page=100`),
      ]);
      const branches = brRes.status === 'fulfilled' && Array.isArray(brRes.value)
        ? brRes.value.map(b => b && b.name).filter(Boolean) : [];
      const tags = tgRes.status === 'fulfilled' && Array.isArray(tgRes.value)
        ? tgRes.value.map(t => t && t.name).filter(Boolean) : [];
      if (!branches.length && !tags.length) {
        const err = brRes.status === 'rejected' ? brRes.reason : tgRes.status === 'rejected' ? tgRes.reason : null;
        const msg = err instanceof ViewError ? err.title : 'No branches or tags found.';
        setHtml(box, `<p class="ref-status">${esc(msg)}</p>`);
        delete menu.dataset.loaded;
        return;
      }
      const total = branches.length + tags.length;
      const itemLink = (name, group) => {
        const href = kind === 'notebooks'
          ? hashFor(owner, repo, 'notebooks', name)
          : hashFor(owner, repo, kind === 'blob' ? 'blob' : 'tree', name, path);
        const cur = name === ref ? ' aria-current="true"' : '';
        return `<a class="ref-item" data-ref-name="${esc(name.toLowerCase())}" href="${href}"${cur}>${esc(name)}<span class="ref-kind">${group}</span></a>`;
      };
      const html = [];
      if (total > 10) {
        html.push('<input type="search" class="ref-filter" placeholder="Filter branches or tags" aria-label="Filter branches or tags" autocomplete="off" spellcheck="false">');
      }
      for (const b of branches) html.push(itemLink(b, 'branch'));
      for (const t of tags) html.push(itemLink(t, 'tag'));
      html.push('<p class="ref-status ref-empty" hidden>No matching branches or tags.</p>');
      setHtml(box, html.join(''));
      const filter = box.querySelector('.ref-filter');
      const empty = box.querySelector('.ref-empty');
      if (filter) {
        filter.addEventListener('input', () => {
          const q = filter.value.trim().toLowerCase();
          let shown = 0;
          for (const a of box.querySelectorAll('.ref-item')) {
            const match = !q || (a.dataset.refName || '').includes(q);
            a.hidden = !match;
            if (match) shown++;
          }
          if (empty) empty.hidden = shown > 0;
        });
      }
    } catch {
      setHtml(box, '<p class="ref-status">Couldn’t load branches or tags.</p>');
      delete menu.dataset.loaded;
    }
  }

  // Recents live in localStorage, which anything on this origin can edit, so every read is checked.
  const MAX_RECENT_HASH = 2000;
  const MAX_TOC = 500; // entries in the Contents menu
  const clip = (v, n) => { const t = String(v == null ? '' : v); return t.length > n ? t.slice(0, n - 3) + '...' : t; };

  function getRecents() {
    const list = store.get('nbv.recent', []);
    if (!Array.isArray(list)) return [];
    return list
      .filter(r => r && typeof r === 'object' && typeof r.hash === 'string' && r.hash.startsWith('#/') && r.hash.length <= MAX_RECENT_HASH && typeof r.title === 'string')
      .map(r => ({ kind: r.kind === 'nb' ? 'nb' : 'repo', hash: r.hash, title: clip(r.title, 120), sub: clip(r.sub, 120) }))
      .slice(0, 8);
  }

  function addRecent(entry) {
    if (entry.hash.length > MAX_RECENT_HASH) return; // a huge link would eat the storage quota
    const list = getRecents().filter(r => r.hash !== entry.hash);
    list.unshift({ ...entry, title: clip(entry.title, 120), sub: clip(entry.sub, 120) });
    store.set('nbv.recent', list.slice(0, 8));
  }

  /* ---------- views ---------- */

  function showLoading(msg) {
    setHtml(app, `<div class="loading" role="status"><span class="prompt in">In [<span class="star">*</span>]:</span><span>${esc(msg)}</span></div>`);
  }

  function renderError(e) {
    const title = e.title || 'Something went wrong';
    const detail = e.detail || e.message || 'An unexpected error occurred.';
    const choose = e.opts && e.opts.access && appSignedIn();
    setHtml(app, `
      <div class="error-box" role="alert">
        <h1>${esc(title)}</h1>
        <p>${esc(detail)}</p>
        <div class="toolbar">
          ${choose ? `<a class="btn primary" id="err-repos" href="${esc(installUrl())}" target="_blank" rel="noopener">Choose repositories</a>`
            : e.opts && e.opts.token ? `<button class="btn primary" id="err-token" type="button">${signInEnded() ? 'Sign in again' : 'Add GitHub token'}</button>` : ''}
          <a class="btn" href="#/">Back to start</a>
        </div>
      </div>`);
    const b = document.getElementById('err-token');
    if (b) b.addEventListener('click', openSettings);
    if (choose) document.getElementById('err-repos').addEventListener('click', refreshOnReturn);
    if (!(e instanceof ViewError)) console.error(e);
  }

  /* ---------- offline copies ----------
   * A notebook opened once is kept in IndexedDB so it still reads with no network. The copy never leaves this
   * browser, is never sent anywhere, and the home page can remove all of it. Two caps keep it small: at most
   * OFF_MAX notebooks and OFF_MAX_BYTES of text, oldest dropped first, and very large notebooks are not kept. */
  const OFF_DB = 'nbv-offline', OFF_MAX = 12, OFF_MAX_BYTES = 8 * 1024 * 1024, OFF_MAX_TEXT = 2 * 1024 * 1024;

  function offOpen() {
    return new Promise(resolve => {
      if (!('indexedDB' in window)) return resolve(null);
      let req;
      try { req = indexedDB.open(OFF_DB, 1); } catch { return resolve(null); }
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('files')) req.result.createObjectStore('files', { keyPath: 'url' }); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    });
  }

  const offDone = req => new Promise(resolve => { req.onsuccess = () => resolve(req.result); req.onerror = () => resolve(null); });

  async function offAll() {
    const db = await offOpen();
    if (!db) return [];
    try { return (await offDone(db.transaction('files', 'readonly').objectStore('files').getAll())) || []; } catch { return []; }
  }

  async function offGet(url) {
    const saved = await offAll();
    return saved.find(f => f && f.url === url) || null;
  }

  async function offDelete(url) {
    const db = await offOpen();
    if (!db) return;
    try { await offDone(db.transaction('files', 'readwrite').objectStore('files').delete(url)); } catch { /* best effort */ }
  }

  async function offClear() {
    const db = await offOpen();
    if (!db) return;
    try { await offDone(db.transaction('files', 'readwrite').objectStore('files').clear()); } catch { /* nothing to clear */ }
  }

  async function offPut(entry) {
    if (!entry || typeof entry.text !== 'string' || !entry.text || entry.text.length > OFF_MAX_TEXT) return;
    const db = await offOpen();
    if (!db) return;
    try { await offDone(db.transaction('files', 'readwrite').objectStore('files').put(entry)); } catch { return; }
    const all = (await offAll()).sort((a, b) => (b.saved || 0) - (a.saved || 0));
    const drop = [];
    let bytes = 0;
    all.forEach((f, i) => { bytes += (f.text || '').length; if (i >= OFF_MAX || bytes > OFF_MAX_BYTES) drop.push(f.url); });
    if (!drop.length) return;
    try {
      const store = db.transaction('files', 'readwrite').objectStore('files');
      for (const url of drop) store.delete(url);
    } catch { /* the caps are best effort */ }
  }

  const offWhen = t => new Date(Number(t) || Date.now()).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

  function offHashFor(item) {
    if (item && typeof item.hash === 'string' && item.hash.startsWith('#/') && item.hash.length <= MAX_RECENT_HASH) return item.hash;
    const m = item && typeof item.url === 'string' ? parseRawGithub(item.url) : null;
    if (m) return hashFor(m.owner, m.repo, 'blob', m.ref, m.path);
    return item && item.url ? '#/url/' + encodeURIComponent(item.url) : '#/';
  }

  function renderHome() {
    document.title = 'nbview: Jupyter notebook viewer for GitHub';
    const recents = getRecents();
    setHtml(app, `
      <div class="home">
        <h1 class="home-title">Read Jupyter notebooks from any GitHub repo.</h1>
        <form class="hero-cell" id="hero-form">
          <span class="prompt in" id="hero-prompt">In [ ]:</span>
          <input id="hero-input" type="text" placeholder="karpathy/nn-zero-to-hero"
                 aria-label="Repo, link or notebook URL" autocomplete="off" spellcheck="false">
          <button class="btn primary" type="submit">Open</button>
        </form>
        <p class="hint">Takes a username, <code>owner/repo</code>, any GitHub or nbviewer link, or a direct URL to an <code>.ipynb</code> file.
          Try <a href="#/github/jakevdp/PythonDataScienceHandbook">jakevdp/PythonDataScienceHandbook</a>. Private repos work when you add a read-only token from the top bar.</p>
        <p class="hint">Want to see what changed? <a href="#/compare">Compare two notebooks</a>, or use Compare on any GitHub notebook.</p>
        <div class="drop" id="drop">
          Have the file already? Drop an .ipynb here or <label>choose one<input type="file" id="file-input" accept=".ipynb,application/json" hidden></label>.
        </div>
        <p class="hint guides">Two short guides: <a href="/view-ipynb-from-github">how to open a .ipynb from GitHub</a>, and <a href="/compare-jupyter-notebooks">how to compare two notebooks</a>.</p>
        <p class="hint"><a href="/privacy">Privacy</a>: what nbview stores in this browser, and what leaves it.</p>
        <section class="offline-shelf" id="offline-home" hidden></section>
        ${recents.length ? `
          <section class="recent">
            <h2>Recently opened</h2>
            <ul class="listing" id="recent-list">
              ${recents.map(r => `
                <li class="entry ${r.kind === 'nb' ? 'is-nb' : 'is-dir'}" data-hash="${esc(r.hash)}">
                  <a href="${esc(r.hash)}">${r.kind === 'nb' ? ICONS.nb : ICONS.repo}
                    <span class="stack"><span class="name">${esc(r.title)}</span>${r.sub ? `<span class="desc">${esc(r.sub)}</span>` : ''}</span>
                  </a><span class="size"></span>
                </li>`).join('')}
            </ul>
          </section>` : ''}
      </div>`);

    document.getElementById('hero-form').addEventListener('submit', e => {
      e.preventDefault();
      const ok = go(document.getElementById('hero-input').value);
      if (ok) setHtml(document.getElementById('hero-prompt'), 'In [<span class="star">*</span>]:');
    });
    document.getElementById('file-input').addEventListener('change', e => openLocal(e.target.files[0]));

    const paintOffline = async () => {
      const box = document.getElementById('offline-home');
      if (!box) return;
      const saved = (await offAll()).filter(f => f && typeof f.url === 'string' && typeof f.text === 'string').sort((a, b) => (b.saved || 0) - (a.saved || 0));
      const savedHashes = new Set(saved.map(offHashFor));
      const recList = document.getElementById('recent-list');
      if (recList) {
        for (const li of recList.querySelectorAll('.entry')) {
          const sz = li.querySelector('.size');
          if (sz) setHtml(sz, savedHashes.has(li.dataset.hash) ? '<span class="tag">offline</span>' : '');
        }
      }
      if (!saved.length) {
        box.hidden = true;
        box.textContent = '';
        return;
      }
      const n = saved.length;
      box.hidden = false;
      setHtml(box, `
        <div class="offline-head">
          <h2>Saved for offline reading</h2>
          <p class="hint">${n} notebook${n === 1 ? '' : 's'} saved in this browser for offline reading.</p>
          <button class="btn" id="offline-clear" type="button">Clear saved notebooks</button>
        </div>
        <ul class="listing offline-list">
          ${saved.map(item => {
            const href = offHashFor(item);
            const sub = [item.sub || '', `saved ${offWhen(item.saved)}`, fmtSize(item.text.length)].filter(Boolean).join(' · ');
            return `<li class="entry is-nb">
              <a href="${esc(href)}">${ICONS.nb}<span class="stack"><span class="name">${esc(item.name || 'notebook.ipynb')}</span><span class="desc">${esc(sub)}</span></span></a>
              <span class="size"><button class="btn off-rm" type="button" data-off-url="${esc(item.url)}" aria-label="Remove ${esc(item.name || 'notebook')} from offline storage">Remove</button></span>
            </li>`;
          }).join('')}
        </ul>`);
      document.getElementById('offline-clear').addEventListener('click', async () => {
        await offClear();
        await paintOffline();
      });
      for (const rm of box.querySelectorAll('[data-off-url]')) {
        rm.addEventListener('click', async () => {
          await offDelete(rm.dataset.offUrl);
          await paintOffline();
        });
      }
    };
    paintOffline();
  }

  // Client-side filter for long repo, folder and notebook listings: zero extra API requests.
  function setupListFilter({ input, list, countEl, emptyEl, formatCount, isIncluded }) {
    if (!input || !list) return () => {};
    const apply = () => {
      const q = input.value.trim().toLowerCase();
      let shown = 0;
      for (const li of list.querySelectorAll('.entry:not(.is-up)')) {
        const hay = (li.dataset.filter || '').toLowerCase();
        const match = !q || hay.includes(q);
        li.hidden = !match;
        if (match && (!isIncluded || isIncluded(li))) shown++;
      }
      if (countEl) countEl.textContent = formatCount(shown, q);
      if (emptyEl) emptyEl.hidden = shown > 0 || !q;
    };
    input.addEventListener('input', apply);
    return apply;
  }

  const OWN_REPOS = '/user/repos?affiliation=owner&per_page=100&sort=updated';

  // Repositories are picked in a GitHub tab. Coming back from it reloads a view the new choice may have changed.
  let awaitingReturn = false;
  function refreshOnReturn() {
    if (awaitingReturn) return;
    awaitingReturn = true;
    const back = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', back);
      awaitingReturn = false;
      const none = document.getElementById('oauth-none');
      if (none) none.hidden = true;
      try { sessionStorage.removeItem('nbv.c:' + OWN_REPOS); } catch { /* storage unavailable */ }
      if (app.querySelector('.error-box, #list-repos')) route();
    };
    document.addEventListener('visibilitychange', back);
  }

  async function viewUser(owner, id) {
    showLoading(`Loading repositories for ${owner}`);
    // /users/:owner/repos is public-only, even for the signed-in account itself, so ask the authenticated
    // endpoint when the saved token belongs to this owner. The login is cached with the token.
    const me = await whoami();
    const own = Boolean(me) && me.toLowerCase() === owner.toLowerCase();
    const publicList = `/users/${encodeURIComponent(owner)}/repos?per_page=100&sort=updated`;
    const viaApp = own && appSignedIn();
    // The App only answers for the repositories picked for it, so the public ones are asked for as well.
    const [listed, open] = await Promise.all([gh(own ? OWN_REPOS : publicList), viaApp ? gh(publicList).catch(() => []) : []]);
    if (stale(id)) return;
    let repos = listed;
    if (viaApp && Array.isArray(listed) && Array.isArray(open)) {
      const byName = new Map([...listed, ...open].filter(r => r && r.full_name).map(r => [r.full_name, r]));
      repos = [...byName.values()].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || ''))).slice(0, 100);
    }
    if (!Array.isArray(repos)) throw new ViewError('Unexpected answer from GitHub', 'The repository list was not in the expected format. Try again later.');
    repos = repos.filter(r => r && typeof r.name === 'string' && r.owner && typeof r.owner.login === 'string');
    document.title = `${owner} | nbview`;
    const baseCount = own
      ? (repos.length === 100 ? 'The 100 most recently updated repositories' : `${repos.length} repositories`)
      : (repos.length === 100 ? 'The 100 most recently updated public repositories' : `${repos.length} public repositories`);
    setHtml(app, `
      <div class="page">
        <nav class="crumbs"><a href="#/">Home</a><span class="sep">/</span><span aria-current="page">${esc(owner)}</span></nav>
        <header class="page-head">
          <h1>${esc(owner)}</h1>
          <div class="toolbar"><a class="btn" href="https://github.com/${encodeURIComponent(owner)}" target="_blank" rel="noopener">View on GitHub</a>${viaApp ? `<a class="btn" id="list-repos" href="${esc(installUrl())}" target="_blank" rel="noopener">Choose private repositories</a>` : ''}</div>
          <p class="count" id="list-count">${baseCount}</p>
        </header>
        ${repos.length >= 8 ? '<div class="list-controls"><input type="search" id="list-filter" class="list-filter" placeholder="Filter repositories" aria-label="Filter repositories" autocomplete="off" spellcheck="false"></div>' : ''}
        ${repos.length ? `<ul class="listing" id="listing">${repos.map(r => `
          <li class="entry is-dir" data-filter="${esc(`${r.name} ${r.description || ''}`)}">
            <a href="${hashFor(r.owner.login, r.name)}">${ICONS.repo}
              <span class="stack"><span class="name">${esc(r.name)}</span>${r.description ? `<span class="desc">${esc(r.description)}</span>` : ''}</span>
            </a>
            <span class="size">${r.private ? '<span class="tag">private</span>' : ''}${r.language === 'Jupyter Notebook' ? '<span class="tag">notebooks</span>' : esc(r.language || '')}</span>
          </li>`).join('')}</ul><p class="empty" id="list-empty" hidden>No matching repositories.</p>` : `<p class="empty">${esc(owner)} has no ${own ? '' : 'public '}repositories.</p>`}
      </div>`);
    if (viaApp) document.getElementById('list-repos').addEventListener('click', refreshOnReturn);
    setupListFilter({
      input: document.getElementById('list-filter'),
      list: document.getElementById('listing'),
      countEl: document.getElementById('list-count'),
      emptyEl: document.getElementById('list-empty'),
      formatCount: (shown, q) => (q ? `${shown} of ${repos.length} ${own ? '' : 'public '}repositories` : baseCount),
    });
  }

  async function viewTree(owner, repo, ref, path, id) {
    showLoading('Loading files');
    let items = await gh(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents${path ? '/' + enc(path) : ''}?ref=${encodeURIComponent(ref)}`
    );
    if (stale(id)) return;

    if (!Array.isArray(items)) {
      // The path is a single file, not a folder.
      const target = isNbName(path)
        ? hashFor(owner, repo, 'blob', ref, path)
        : hashFor(owner, repo, 'tree', ref, path.split('/').slice(0, -1).join('/'));
      location.replace(target);
      return;
    }

    items = items.filter(it => it && typeof it.name === 'string' && typeof it.type === 'string' && typeof it.path === 'string');
    items.sort((a, b) =>
      (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) ||
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    const nbCount = items.filter(it => it.type === 'file' && isNbName(it.name)).length;
    const onlyNb = store.get('nbv.onlyNb', false);
    const parent = path ? path.split('/').slice(0, -1).join('/') : null;
    document.title = `${path ? path.split('/').pop() : `${owner}/${repo}`} | nbview`;
    if (!path) addRecent({ kind: 'repo', hash: location.hash, title: `${owner}/${repo}`, sub: ref });

    const rows = items.map(it => {
      const isDir = it.type === 'dir';
      const isNb = it.type === 'file' && isNbName(it.name);
      const cls = isDir ? 'is-dir' : isNb ? 'is-nb' : 'is-file';
      const href = isDir ? hashFor(owner, repo, 'tree', ref, it.path)
        : isNb ? hashFor(owner, repo, 'blob', ref, it.path)
        : it.html_url;
      const ext = !isDir && !isNb ? ' target="_blank" rel="noopener"' : '';
      const icon = isDir ? ICONS.dir : isNb ? ICONS.nb : ICONS.file;
      return `<li class="entry ${cls}" data-filter="${esc(it.name)}"><a href="${esc(href || '#')}"${ext}>${icon}<span class="name">${esc(it.name)}</span></a><span class="size">${isDir ? '' : fmtSize(it.size)}</span></li>`;
    }).join('');
    const baseTreeCount = `${nbCount === 1 ? '1 notebook' : `${nbCount} notebooks`} in this folder`;

    setHtml(app, `
      <div class="page">
        <nav class="crumbs">${crumbs(owner, repo, ref, path)}</nav>
        <header class="page-head">
          <h1>${esc(path ? path.split('/').pop() : repo)}</h1>
          <div class="toolbar">
            <label class="check"><input type="checkbox" id="only-nb"${onlyNb ? ' checked' : ''}> Notebooks only</label>
            <a class="btn" href="${hashFor(owner, repo, 'notebooks', ref)}">All notebooks</a>
            <a class="btn" href="https://github.com/${enc(owner)}/${enc(repo)}/tree/${enc(ref)}${path ? '/' + enc(path) : ''}" target="_blank" rel="noopener">View on GitHub</a>
          </div>
          <p class="count" id="list-count">${baseTreeCount}</p>
        </header>
        ${items.length >= 8 ? '<div class="list-controls"><input type="search" id="list-filter" class="list-filter" placeholder="Filter files in this folder" aria-label="Filter files" autocomplete="off" spellcheck="false"></div>' : ''}
        <ul class="listing${onlyNb ? ' only-nb' : ''}" id="listing">
          ${parent !== null ? `<li class="entry is-dir is-up"><a href="${hashFor(owner, repo, 'tree', ref, parent)}">${ICONS.up}<span class="name">..</span></a><span class="size"></span></li>` : ''}
          ${rows || '<li class="empty">This folder is empty.</li>'}
        </ul>
        <p class="empty" id="list-empty" hidden>No matching files in this folder.</p>
        <div id="readme"></div>
      </div>`);

    const listing = document.getElementById('listing');
    const onlyNbBox = document.getElementById('only-nb');
    const reapplyTree = setupListFilter({
      input: document.getElementById('list-filter'),
      list: listing,
      countEl: document.getElementById('list-count'),
      emptyEl: document.getElementById('list-empty'),
      isIncluded: li => !(onlyNbBox.checked && li.classList.contains('is-file')),
      formatCount: (shown, q) => (q ? `${shown} matching item${shown === 1 ? '' : 's'} in this folder` : baseTreeCount),
    });

    onlyNbBox.addEventListener('change', e => {
      store.set('nbv.onlyNb', e.target.checked);
      listing.classList.toggle('only-nb', e.target.checked);
      reapplyTree();
    });

    const readme = items.find(it => it.type === 'file' && /^readme(\.md|\.markdown)?$/i.test(it.name));
    if (readme && readme.download_url) {
      fetch(readme.download_url)
        .then(r => (r.ok ? r.text() : null))
        .then(async md => {
          if (!md || stale(id)) return;
          const needHljs = /(?:```|~~~)\s*(?!python|python3|ipython3?|py\b)[a-z]/i.test(md);
          const needKatex = /\$[\s\S]+\$|\\\(|\\\[|\\begin\{/.test(md);
          if (needHljs || needKatex) await ensureRenderLibs({ hljs: needHljs, katex: needKatex });
          if (stale(id)) return;
          const box = document.getElementById('readme');
          setHtml(box, `<h2 class="readme-title">${esc(readme.name)}</h2><div class="prose"></div>`);
          katexMacros = {};
          renderMarkdown(box.lastElementChild, md, { owner, repo, ref, dir: path, rawBase: readme.download_url });
        })
        .catch(() => { /* README is optional */ });
    }
  }

  // The notebook index dates at most this many notebooks, a few history requests at a time. Past the cap a visit would
  // spend minutes and hundreds of requests, so the list keeps the path order that costs nothing.
  const NBC_DATE_MAX = 100, NBC_DATE_PARALLEL = 5;

  // A last-commit date from GitHub's ISO timestamp, the way the rest of the page writes dates.
  function fmtDate(iso) {
    const t = Date.parse(iso);
    return Number.isFinite(t)
      ? new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
      : '';
  }

  // Last-commit dates for a list of notebooks, keyed by path. GitHub gives one file's history per request, so this
  // runs a few at a time and stops at the first refusal that would only repeat: a missing date leaves the list in its
  // path order rather than failing the page.
  async function notebookDates(owner, repo, ref, files) {
    const dated = new Map();
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits`;
    let at = 0, stop = false;
    const worker = async () => {
      while (!stop && at < files.length) {
        const file = files[at++];
        try {
          const list = await gh(`${base}?path=${enc(file.path)}&sha=${encodeURIComponent(ref)}&per_page=1`);
          // The commits endpoint answers with a list, even for per_page=1.
          const c = Array.isArray(list) ? list[0] : list;
          const when = c && c.commit && ((c.commit.committer || {}).date || (c.commit.author || {}).date);
          if (when && fmtDate(when)) dated.set(file.path, String(when));
        } catch (e) {
          if (e instanceof ViewError && e.opts && (e.opts.rateLimited || e.opts.token)) stop = true;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(NBC_DATE_PARALLEL, files.length) }, worker));
    return dated;
  }

  // Every notebook in a repository, from one recursive tree request, for repos that are a collection of notebooks
  // rather than a tree to walk folder by folder. A tree carries no dates, and GitHub gives a file's last commit one
  // request at a time: signed out that would spend the whole hourly allowance on a single visit, so the dates (and the
  // newest-first order they allow) are only fetched when a token is saved.
  async function viewNotebooks(owner, repo, ref, id) {
    showLoading('Finding notebooks');
    const tree = await gh(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    if (stale(id)) return;
    if (!tree || !Array.isArray(tree.tree)) {
      throw new ViewError('Unexpected answer from GitHub', 'The file list was not in the expected format. Try again later.');
    }
    const byPath = (a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' });
    const files = tree.tree
      .filter(n => n && n.type === 'blob' && typeof n.path === 'string' && isNbName(n.path))
      .sort(byPath);

    const token = Boolean(store.get('nbv.token')) && !signInEnded();
    const overCap = token && files.length > NBC_DATE_MAX;
    let dates = null;
    if (token && files.length && !overCap) {
      showLoading(files.length === 1 ? 'Reading the last commit of this notebook' : `Reading the last commit of each of ${files.length} notebooks`);
      dates = await notebookDates(owner, repo, ref, files);
      if (stale(id)) return;
    }

    const dated = dates && dates.size ? dates : null;
    const when = p => (dated && dated.get(p)) || '';
    // Newest first, with anything GitHub gave no date for after it in path order, the only order it has.
    const byDate = dated ? files.slice().sort((a, b) => {
      const da = when(a.path), db = when(b.path);
      if (da && db && da !== db) return db < da ? -1 : 1;
      if (da && !db) return -1;
      if (!da && db) return 1;
      return byPath(a, b);
    }) : files;
    let sortMode = dated ? 'date' : 'path';
    const count = files.length === 1 ? '1 notebook' : `${files.length} notebooks`;
    const note = !token || dated ? ''
      : overCap
        ? `<p class="hint">This repository has more than ${NBC_DATE_MAX} notebooks, and GitHub gives a last-commit date one file at a time, so the list is ordered by path instead.</p>`
        : '<p class="hint">GitHub didn’t return last-commit dates, so the list is ordered by path.</p>';

    const renderRows = list => list.map(n => {
      const iso = when(n.path);
      const meta = [iso ? `<time datetime="${esc(iso)}">${esc(fmtDate(iso))}</time>` : '', fmtSize(n.size)].filter(Boolean).join(' · ');
      return `
      <li class="entry is-nb" data-filter="${esc(n.path)}">
        <a href="${hashFor(owner, repo, 'blob', ref, n.path)}">${ICONS.nb}<span class="name">${esc(n.path)}</span></a>
        <span class="size">${meta}</span>
      </li>`;
    }).join('');

    const orderLabel = () => (sortMode === 'date' ? 'newest first' : 'ordered by path');

    document.title = `${files.length} notebook${files.length === 1 ? '' : 's'} in ${owner}/${repo} | nbview`;
    setHtml(app, `
      <div class="page">
        <nav class="crumbs">${crumbs(owner, repo, ref, '', 'notebooks')}</nav>
        <header class="page-head">
          <h1>Notebooks in ${esc(repo)}</h1>
          <div class="toolbar"><a class="btn" href="${hashFor(owner, repo, 'tree', ref, '')}">Browse folders</a></div>
          <p class="count" id="list-count">${count} in this repository, ${orderLabel()}</p>
        </header>
        ${tree.truncated ? '<p class="hint">This repository is large, so GitHub returned only the first part of its file list. Browse folders for the rest.</p>' : ''}
        ${note}
        ${files.length > 1 ? `<div class="list-controls">
          <input type="search" id="list-filter" class="list-filter" placeholder="Filter notebooks by path" aria-label="Filter notebooks" autocomplete="off" spellcheck="false">
          ${dated ? '<button class="btn" id="list-sort" type="button">Order by path</button>' : ''}
        </div>` : ''}
        ${files.length ? `<ul class="listing" id="listing">${renderRows(byDate)}</ul><p class="empty" id="list-empty" hidden>No matching notebooks.</p>` : '<p class="empty">This repository has no notebooks on this branch.</p>'}
      </div>`);

    const listing = document.getElementById('listing');
    const reapply = setupListFilter({
      input: document.getElementById('list-filter'),
      list: listing,
      countEl: document.getElementById('list-count'),
      emptyEl: document.getElementById('list-empty'),
      formatCount: (shown, q) => (q ? `${shown} of ${count} in this repository, ${orderLabel()}` : `${count} in this repository, ${orderLabel()}`),
    });
    const sortBtn = document.getElementById('list-sort');
    if (sortBtn && listing) {
      sortBtn.addEventListener('click', () => {
        sortMode = sortMode === 'date' ? 'path' : 'date';
        sortBtn.textContent = sortMode === 'date' ? 'Order by path' : 'Newest first';
        setHtml(listing, renderRows(sortMode === 'date' ? byDate : files));
        reapply();
      });
    }
  }

  const GIST_REV = /^[0-9a-f]{7,40}$/i;

  async function viewGist(gistId, extra, id) {
    showLoading('Fetching gist');
    let rev = '', wanted = '';
    const segs = Array.isArray(extra) ? extra.filter(Boolean) : [];
    if (segs.length === 1) {
      if (isNbName(segs[0])) wanted = segs[0];
      else if (GIST_REV.test(segs[0])) rev = segs[0];
    } else if (segs.length >= 2) {
      if (GIST_REV.test(segs[0])) { rev = segs[0]; wanted = segs.slice(1).join('/'); }
      else wanted = segs.join('/');
    }
    const g = await gh(`/gists/${encodeURIComponent(gistId)}${rev ? '/' + encodeURIComponent(rev) : ''}`);
    if (stale(id)) return;
    const nbs = Object.values((g && g.files) || {})
      .filter(f => f && typeof f.filename === 'string' && isNbName(f.filename) && typeof f.raw_url === 'string')
      .sort((a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true, sensitivity: 'base' }));
    if (!nbs.length) throw new ViewError('No notebook in this gist', "The gist doesn’t contain an .ipynb file.");
    const file = wanted ? nbs.find(f => f.filename === wanted) : nbs[0];
    if (!file) throw new ViewError('Notebook not found in gist', `This gist doesn’t have a notebook named ${clip(wanted, 80)}.`);
    return await viewNotebook({
      url: file.raw_url,
      gist: {
        id: gistId,
        rev,
        owner: g && g.owner && typeof g.owner.login === 'string' ? g.owner.login : '',
        description: g && typeof g.description === 'string' ? g.description : '',
        htmlUrl: g && typeof g.html_url === 'string' ? g.html_url : `https://gist.github.com/${encodeURIComponent(gistId)}`,
        files: nbs.map(f => f.filename),
        current: file.filename,
      },
    }, id);
  }

  function showBigWarning(name, text, onOpen) {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = URL.createObjectURL(new Blob([text], { type: 'application/x-ipynb+json' }));
    setHtml(app, `
      <div class="error-box" role="alert">
        <h1>This notebook is large (${esc(fmtSize(text.length))})</h1>
        <p>Big embedded outputs, such as images and tables, can make this tab slow or freeze it while the notebook renders. You can open it anyway or download the file instead.</p>
        <div class="toolbar">
          <button class="btn primary" id="big-open" type="button">Open anyway</button>
          <a class="btn" id="big-dl" download="${esc(name)}">Download</a>
          <a class="btn" href="#/">Back to start</a>
        </div>
      </div>`);
    document.getElementById('big-dl').href = downloadUrl;
    document.getElementById('big-open').addEventListener('click', onOpen);
  }

  // A notebook served from a gist's raw URL can be compared with earlier revisions of that gist.
  function gistInfo(url) {
    const m = String(url).match(/^https:\/\/gist\.githubusercontent\.com\/([^/]+)\/([0-9a-f]+)\/raw\//i);
    return m ? { gist: m[2], url } : null;
  }

  // A Drive file is behind a Google sign-in, so a plain fetch gets a login page or nothing. The viewer and Compare say
  // the same thing, rather than showing a network or parse error for a link that can never work.
  const DRIVE_HOST = /^(colab\.research\.google\.com|drive\.google\.com|docs\.google\.com)$/i;
  function refuseDrive(url) {
    let h = '';
    try { h = new URL(url).hostname; } catch { return; }
    if (DRIVE_HOST.test(h)) {
      throw new ViewError('Google Drive and Colab files can’t be opened', 'Those links need a Google sign-in, so nbview cannot read them. Download the .ipynb and drop it on the home page, or use a link to the notebook on GitHub.');
    }
  }

  async function viewNotebook(src, id) {
    showLoading('Fetching notebook');
    const isGh = !src.url;
    const gm = src.gist || null;
    if (!isGh && !/^https?:\/\//i.test(src.url)) {
      throw new ViewError('Unsupported link', 'Only http and https notebook links can be opened.');
    }
    const url = isGh
      ? `${RAW}/${enc(src.owner)}/${enc(src.repo)}/${enc(src.ref)}/${enc(src.path)}`
      : src.url;

    if (!isGh) refuseDrive(src.url);

    let text = '', offline = '';
    if (isGh) {
      let r;
      try {
        r = await githubText(src.owner, src.repo, src.ref, src.path, AbortSignal.timeout(60000));
      } catch (e) {
        if (e instanceof ViewError) throw e;
        const saved = await offGet(url);
        if (saved && saved.text) {
          text = saved.text;
          offline = `The network is unavailable, so this is the copy saved in this browser on ${offWhen(saved.saved)}.`;
        } else if (e && e.name === 'TimeoutError') throw new ViewError('The server took too long', 'The file did not arrive within a minute. Try again later.');
        else throw new ViewError("Couldn’t load the file", 'The network request failed. Check your connection and try again.');
      }
      if (!text) {
        if (r.text == null) throw ghTextError(r, 'Notebook not found', `Check the path and branch. ${accessHint()}`, { token: true, access: true });
        if (r.ref && r.path) { src.ref = r.ref; src.path = r.path; }
        text = r.text;
      }
    } else {
      let res;
      try {
        res = await fetch(secureUrl(url), { signal: AbortSignal.timeout(60000) });
      } catch (e) {
        const saved = await offGet(url);
        if (saved && saved.text) {
          text = saved.text;
          offline = `The network is unavailable, so this is the copy saved in this browser on ${offWhen(saved.saved)}.`;
        } else if (e && e.name === 'TimeoutError') throw new ViewError('The server took too long', 'The file did not arrive within a minute. Try again later.');
        else throw new ViewError("Couldn’t load the file", "The site hosting this file doesn’t let other pages read it (CORS). GitHub, GitLab raw and gist raw links work.");
      }
      if (!text) {
        if (!res.ok) {
          throw res.status === 404
            ? new ViewError('Notebook not found', 'Check the link, path and branch.')
            : new ViewError(`Request failed (${res.status})`, 'The server refused the request. Try again in a moment.');
        }
        text = await res.text();
      }
    }
    if (stale(id)) return;

    if (text.length > BIG_NB && !bigOk.has(location.hash)) {
      const name = clip(isGh ? src.path.split('/').pop() : gm ? gm.current : (safeDecode(new URL(url).pathname.split('/').pop()) || 'notebook.ipynb'), 120);
      showBigWarning(name, text, () => { bigOk.add(location.hash); route(); });
      return;
    }

    let nb;
    try { nb = JSON.parse(text); } catch {
      throw new ViewError('Not a readable notebook', "The file isn’t valid JSON, so it can’t be opened as .ipynb.");
    }

    const host = isGh ? null : new URL(url).host;
    const name = clip(isGh ? src.path.split('/').pop() : gm ? gm.current : (safeDecode(new URL(url).pathname.split('/').pop()) || 'notebook.ipynb'), 120);
    const ghPath = isGh ? `${enc(src.owner)}/${enc(src.repo)}/blob/${enc(src.ref)}/${enc(src.path)}` : null;
    const ctx = isGh
      ? { owner: src.owner, repo: src.repo, ref: src.ref, path: src.path, dir: src.path.split('/').slice(0, -1).join('/'), rawBase: url }
      : { rawBase: url };
    const sub = isGh ? `${src.owner}/${src.repo}` : gm ? (gm.owner ? `gist by ${gm.owner}` : `gist ${gm.id.slice(0, 7)}`) : host;
    const cleanHash = location.hash.replace(/\?cell=\d+$/, '');

    addRecent({ kind: 'nb', hash: cleanHash, title: name, sub });
    if (!offline) offPut({ url, hash: cleanHash, sub, text, name, saved: Date.now() });

    const gistCrumbs = gm
      ? `<a href="#/">Home</a><span class="sep">/</span>${gm.owner ? `<a href="${hashFor(gm.owner)}">${esc(gm.owner)}</a><span class="sep">/</span>` : ''}<span>Gist ${esc(gm.id.slice(0, 7))}</span><span class="sep">/</span><span aria-current="page">${esc(gm.current)}</span>${gm.rev ? `<span class="ref" title="Gist revision">${esc(gm.rev.slice(0, 7))}</span>` : ''}`
      : null;

    await showNotebook(nb, ctx, {
      name,
      text,
      offline,
      shareable: true,
      gist: gm,
      crumbs: isGh
        ? crumbs(src.owner, src.repo, src.ref, src.path, 'blob')
        : gistCrumbs || `<a href="#/">Home</a><span class="sep">/</span><span aria-current="page">${esc(host)}</span>`,
      github: isGh ? `https://github.com/${ghPath}` : gm ? gm.htmlUrl : null,
      colab: isGh ? `https://colab.research.google.com/github/${ghPath}` : null,
      // Binder runs the notebook in standard JupyterLab; a ref with slashes must be encoded as one segment.
      binder: isGh ? `https://mybinder.org/v2/gh/${enc(src.owner)}/${enc(src.repo)}/${encodeURIComponent(src.ref)}?urlpath=${encodeURIComponent('lab/tree/' + src.path)}` : null,
      source: isGh || gm ? null : url,
      compare: isGh ? { owner: src.owner, repo: src.repo, ref: src.ref, path: src.path } : gm ? { gist: gm.id, url } : gistInfo(url),
      seed: !isGh && !gm && !gistInfo(url) ? { link: url } : null,
    }, id);
  }

  function openLocal(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const id = ++routeId;
      document.body.classList.remove('is-home');
      keepFocus();
      const text = reader.result;
      const open = async () => {
        try {
          let nb;
          try { nb = JSON.parse(text); } catch {
            throw new ViewError('Not a readable notebook', `${file.name} isn’t valid JSON, so it can’t be opened as .ipynb.`);
          }
          await showNotebook(nb, {}, {
            name: file.name,
            text,
            seed: { file },
            crumbs: '<a href="#/">Home</a><span class="sep">/</span><span aria-current="page">Local file</span>',
          }, id);
        } catch (e) {
          if (!stale(id)) renderError(e);
        }
      };
      if (text.length > BIG_NB) showBigWarning(file.name, text, open);
      else open();
    };
    reader.readAsText(file);
  }

  /* ---------- notebook rendering ---------- */

  function normalize(nb) {
    if (!nb || typeof nb !== 'object' || Array.isArray(nb)) {
      throw new ViewError('Not a notebook', "The file is valid JSON, but it doesn’t look like a Jupyter notebook.");
    }
    if (Array.isArray(nb.cells)) return { cells: nb.cells, meta: nb.metadata || {} };
    if (Array.isArray(nb.worksheets)) {
      // nbformat 3
      const ws = nb.worksheets[0] || {};
      const cells = (Array.isArray(ws.cells) ? ws.cells : []).filter(c => c && typeof c === 'object').map(c => {
        if (c.cell_type === 'code') {
          const outs = (Array.isArray(c.outputs) ? c.outputs : []).filter(o => o && typeof o === 'object');
          return { cell_type: 'code', source: c.input, execution_count: c.prompt_number, outputs: outs.map(v3Output) };
        }
        if (c.cell_type === 'heading') {
          const level = Math.min(6, Math.max(1, Math.trunc(Number(c.level)) || 1));
          return { cell_type: 'markdown', source: '#'.repeat(level) + ' ' + join(c.source) };
        }
        return c;
      });
      return { cells, meta: nb.metadata || {} };
    }
    throw new ViewError('Unsupported notebook', 'No cells were found. nbformat 3 and 4 notebooks are supported.');
  }

  function v3Output(o) {
    const MIME = { png: 'image/png', jpeg: 'image/jpeg', svg: 'image/svg+xml', html: 'text/html', latex: 'text/latex', text: 'text/plain', json: 'application/json' };
    if (o.output_type === 'pyout' || o.output_type === 'display_data') {
      const data = {};
      for (const [k, v] of Object.entries(o)) if (MIME[k]) data[MIME[k]] = v;
      return { output_type: o.output_type === 'pyout' ? 'execute_result' : 'display_data', data, execution_count: o.prompt_number, metadata: o.metadata || {} };
    }
    if (o.output_type === 'pyerr') return { output_type: 'error', ename: o.ename, evalue: o.evalue, traceback: o.traceback };
    if (o.output_type === 'stream') return { output_type: 'stream', name: o.stream || 'stdout', text: o.text };
    return o;
  }

  async function showNotebook(nb, ctx, info, id) {
    const { cells, meta } = normalize(nb);
    const li = meta.language_info || {};
    const ks = meta.kernelspec || {};
    const lang = String(li.name || ks.language || meta.language || 'python').toLowerCase();
    const needs = notebookNeeds(cells, lang);
    if (needs.hljs || needs.katex) {
      await ensureRenderLibs(needs); // load only the vendor bundles this notebook actually uses
      if (stale(id)) return;
    }
    if (EMBED) count('embed'); else count('open');
    const wstate = meta.widgets && meta.widgets['application/vnd.jupyter.widget-state+json'];
    ctx.widgets = wstate && wstate.state && typeof wstate.state === 'object' ? wstate.state : null;
    const kernel = ks.display_name || li.name || '';

    katexMacros = {};
    mathMs = 0;
    mathCount = 0;
    document.title = `${info.name} | nbview`;
    const embedOpts = EMBED && window.NBV_EMBED_OPTS && typeof window.NBV_EMBED_OPTS === 'object' ? window.NBV_EMBED_OPTS : null;
    document.body.classList.toggle('hide-code', Boolean(embedOpts && embedOpts.hideCode));
    document.body.classList.toggle('hide-outputs', Boolean(embedOpts && embedOpts.hideOutputs));

    const health = analyzeNotebook(cells);
    const healthHtml = renderHealthHtml(health);
    const gistFilesHtml = info.gist && info.gist.files && info.gist.files.length > 1
      ? `<nav class="gist-files" aria-label="Notebooks in this gist">${info.gist.files.map(fn => {
          const href = `#/gist/${encodeURIComponent(info.gist.id)}${info.gist.rev ? '/' + encodeURIComponent(info.gist.rev) : ''}/${encodeURIComponent(fn)}`;
          const cur = fn === info.gist.current ? ' aria-current="page"' : '';
          return `<a class="btn gist-tab" href="${href}"${cur}>${esc(fn)}</a>`;
        }).join('')}</nav>`
      : '';

    setHtml(app, `
      <article class="nb">
        <nav class="crumbs">${info.crumbs || ''}</nav>
        <header class="nb-head">
          <h1 class="nb-title">${esc(info.name).replace(/([_.-])/g, '$1<wbr>')}</h1>
          <div class="toolbar">
            <details class="menu menu-left" id="toc-menu" hidden>
              <summary class="btn" title="Contents (press t)">Contents</summary>
              <div class="menu-list toc-list" id="toc-list"></div>
            </details>
            <button class="btn" id="find-btn" type="button" aria-expanded="false" aria-controls="findbar" title="Find in this notebook (press / )">Find</button>
            <button class="btn" id="toggle-code" type="button" aria-pressed="false" title="Hide or show code (press c)">Hide code</button>
            <button class="btn" id="toggle-outputs" type="button" aria-pressed="false" title="Hide or show outputs (press o)">Hide outputs</button>
            <button class="btn" id="toggle-lines" type="button" aria-pressed="false" title="Line numbers (press l)">Line numbers</button>
            <button class="btn" id="toggle-wrap" type="button" aria-pressed="false" title="Wrap lines (press w)">Wrap lines</button>
            <a class="btn" id="dl">Download</a>
            <details class="menu" id="export-menu">
              <summary class="btn">Export</summary>
              <div class="menu-list">
                ${lang === 'python' ? '<button type="button" data-export="py">Python script (.py)</button>' : ''}
                <button type="button" data-export="md">Markdown (.md)</button>
                <button type="button" data-export="html">HTML page (.html)</button>
                <button type="button" data-export="ipynb">Notebook, no outputs (.ipynb)</button>
                <button type="button" data-export="ipynb-md">Notebook, markdown only (.ipynb)</button>
                <button type="button" data-export="print">Print / Save as PDF</button>
              </div>
            </details>
            ${info.compare ? '<button class="btn" id="compare-btn" type="button">Compare</button>' : info.seed ? '<button class="btn" id="compare-seed-btn" type="button">Compare</button>' : ''}
            ${info.shareable ? '<button class="btn" id="copy-link" type="button">Copy link</button>' : ''}
            ${info.shareable && !EMBED ? '<button class="btn" id="embed-btn" type="button">Embed</button>' : ''}
            ${info.binder ? `<a class="btn" href="${esc(info.binder)}" target="_blank" rel="noopener">Open in Binder</a>` : ''}
            ${info.colab ? `<a class="btn" href="${esc(info.colab)}" target="_blank" rel="noopener">Open in Colab</a>` : ''}
            ${info.github ? `<a class="btn" href="${esc(info.github)}" target="_blank" rel="noopener">View on GitHub</a>` : ''}
            ${info.source ? `<a class="btn" href="${esc(info.source)}" target="_blank" rel="noopener">Source</a>` : ''}
          </div>
          <p class="nb-meta">${kernel ? `<span>${esc(kernel)}</span>` : ''}<span>${cells.length} cells</span></p>
          ${healthHtml}
          ${info.offline ? `<p class="hint" id="offline-note">${esc(info.offline)}</p>` : ''}
        </header>
        ${gistFilesHtml}
        <div class="findbar" id="findbar" role="search" hidden>
          <input id="find-input" type="search" aria-label="Find in this notebook" autocomplete="off" spellcheck="false" placeholder="Find in this notebook">
          <span class="find-count" id="find-count" role="status" aria-live="polite"></span>
          <button class="btn" id="find-prev" type="button" aria-label="Previous match">&uarr;</button>
          <button class="btn" id="find-next" type="button" aria-label="Next match">&darr;</button>
          <button class="btn" id="find-close" type="button">Close</button>
        </div>
        <div class="cells" id="cells"></div>
      </article>`);

    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = URL.createObjectURL(new Blob([info.text], { type: 'application/x-ipynb+json' }));
    const dl = document.getElementById('dl');
    dl.href = downloadUrl;
    dl.download = info.name;

    const copy = document.getElementById('copy-link');
    if (copy) {
      copy.addEventListener('click', async () => {
        copy.disabled = true;
        const link = await pinnedShareUrl(ctx);
        copy.disabled = false;
        const at = link === shareUrl() ? 'Copied' : 'Copied, at this commit';
        try { await navigator.clipboard.writeText(link); copy.textContent = at; }
        catch { copy.textContent = 'Press Ctrl+C'; window.prompt('Copy this link', link); }
        setTimeout(() => { copy.textContent = 'Copy link'; }, 2200);
      });
    }

    const embedBtn = document.getElementById('embed-btn');
    if (embedBtn) embedBtn.addEventListener('click', openEmbed);

    const toggle = document.getElementById('toggle-code');
    toggle.addEventListener('click', () => {
      const hidden = document.body.classList.toggle('hide-code');
      toggle.setAttribute('aria-pressed', String(hidden));
      toggle.textContent = hidden ? 'Show code' : 'Hide code';
    });

    const cmpBtn = document.getElementById('compare-btn');
    if (cmpBtn) cmpBtn.addEventListener('click', () => openCompare(info.compare));
    const seedBtn = document.getElementById('compare-seed-btn');
    if (seedBtn) seedBtn.addEventListener('click', () => { compareSeed = info.seed; location.hash = '#/compare'; });

    const toggleOut = document.getElementById('toggle-outputs');
    toggleOut.addEventListener('click', () => {
      const hidden = document.body.classList.toggle('hide-outputs');
      toggleOut.setAttribute('aria-pressed', String(hidden));
      toggleOut.textContent = hidden ? 'Show outputs' : 'Hide outputs';
    });

    // Contents menu: filled with the markdown headings as cells render.
    const tocMenu = document.getElementById('toc-menu');
    const tocList = document.getElementById('toc-list');
    let tocCount = 0;
    const addHeadings = el => {
      for (const h of el.querySelectorAll('h1, h2, h3, h4')) {
        const text = clip((h.textContent || '').replace(/\s+/g, ' ').trim(), 80);
        if (!text || tocCount >= MAX_TOC) continue;
        tocCount++;
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `toc-item toc-l${h.tagName[1]}`;
        b.textContent = text;
        b.addEventListener('click', () => { tocMenu.open = false; h.scrollIntoView({ block: 'start' }); });
        tocList.append(b);
      }
      if (tocCount) tocMenu.hidden = false;
    };

    for (const [btnId, cls, key] of [['toggle-lines', 'line-numbers', 'lines'], ['toggle-wrap', 'wrap-code', 'wrap']]) {
      const btn = document.getElementById(btnId);
      const apply = on => { document.body.classList.toggle(cls, on); btn.setAttribute('aria-pressed', String(on)); };
      apply(pref.get(key));
      btn.addEventListener('click', () => { const on = !document.body.classList.contains(cls); apply(on); pref.set(key, on); });
    }

    let done;
    current = { name: info.name, cells, lang, rendered: new Promise(r => { done = r; }) };
    document.getElementById('export-menu').addEventListener('click', e => {
      const item = e.target.closest('[data-export]');
      if (!item) return;
      e.currentTarget.open = false;
      runExport(item.dataset.export, current).catch(err => console.error('Export failed', err));
    });

    // Render in batches so huge notebooks stay responsive.
    const host = document.getElementById('cells');
    const healthEl = document.getElementById('nb-health');
    if (healthEl) {
      healthEl.addEventListener('click', async e => {
        const btn = e.target.closest('[data-jump-cell]');
        if (!btn) return;
        const idx = Number(btn.dataset.jumpCell) - 1;
        if (!host.children[idx]) await current.rendered;
        const target = host.children[idx];
        if (!target) return;
        for (const prev of host.querySelectorAll('.cell-target')) prev.classList.remove('cell-target');
        target.classList.add('cell-target');
        focusCell(target);
      });
    }
    setupFind(host, () => current.rendered);
    const embedRange = embedOpts && Array.isArray(embedOpts.cells) ? embedOpts.cells : null;
    try {
      const wanted = targetCell;
      let firstChunk = true;
      for (let i = 0; i < cells.length;) {
        if (stale(id)) return;
        const limit = firstChunk ? 24 : 60;
        const end = Math.min(cells.length, i + limit);
        const preMd = batchMarkdown(cells, i, end, embedRange);
        const frag = document.createDocumentFragment();
        let wantedEl = null;
        const chunkStart = performance.now();
        for (; i < end; i++) {
          if (stale(id)) return;
          if (embedRange && (i + 1 < embedRange[0] || i + 1 > embedRange[1])) continue;
          try {
            const el = renderCell(cells[i], ctx, lang, preMd && preMd.get(i));
            if (el) {
              if (cells[i].cell_type === 'code') {
                const src = join(cells[i].source);
                if (/\S/.test(src)) addCellCopy(el, i + 1, src);
              }
              if (info.shareable) addCellLink(el, i + 1, ctx);
              frag.append(el);
              if (cells[i].cell_type === 'markdown') addHeadings(el);
              if (i + 1 === wanted) { el.classList.add('cell-target'); wantedEl = el; }
            }
          } catch (err) {
            console.error('Cell failed to render', i, err);
            frag.append(failedCell(cells[i]));
          }
          if (i + 1 < end && performance.now() - chunkStart > 24) { i++; break; }
        }
        host.append(frag);
        if (wantedEl) focusCell(wantedEl);
        if (i < cells.length) {
          await (firstChunk ? nextFrame() : yieldTask());
          firstChunk = false;
        }
      }
    } finally { done(); }
    // Rendering above the target can shift it, so go there once more when everything is in.
    const hit = host.querySelector('.cell-target');
    if (hit && !stale(id)) focusCell(hit);
  }

  // Single-pass notebook diagnostics: flags out-of-order runs, unexecuted code cells, tracebacks and heavy outputs.
  function analyzeNotebook(cells) {
    const outOfOrder = [], unexecuted = [], errors = [], heavy = [];
    let lastCount = null, totalOut = 0;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      if (!c || typeof c !== 'object' || c.cell_type !== 'code') continue;
      const num = i + 1;
      const src = join(c.source);
      const ec = typeof c.execution_count === 'number' && Number.isFinite(c.execution_count) ? c.execution_count : null;
      if (ec !== null) {
        if (lastCount !== null && ec <= lastCount) outOfOrder.push({ cell: num, count: ec, prev: lastCount });
        lastCount = ec;
      } else if (src.trim()) {
        unexecuted.push({ cell: num });
      }
      const outs = Array.isArray(c.outputs) ? c.outputs : [];
      let cellBytes = 0;
      let errName = '';
      for (const o of outs) {
        if (!o || typeof o !== 'object') continue;
        cellBytes += outputSize(o);
        if (o.output_type === 'error' && !errName) errName = String(o.ename || 'Error');
      }
      if (errName) errors.push({ cell: num, ename: errName });
      totalOut += cellBytes;
      if (cellBytes >= 256 * 1024) heavy.push({ cell: num, bytes: cellBytes });
    }
    heavy.sort((a, b) => b.bytes - a.bytes);
    const bigOutputs = totalOut >= 1024 * 1024 || (heavy.length > 0 && heavy[0].bytes >= 512 * 1024);
    return { outOfOrder, unexecuted, errors, heavy: bigOutputs ? heavy.slice(0, 5) : [], totalOut: bigOutputs ? totalOut : 0 };
  }

  function renderHealthHtml(h) {
    const summary = [];
    if (h.errors.length) summary.push(`${h.errors.length} error${h.errors.length === 1 ? '' : 's'}`);
    if (h.outOfOrder.length) summary.push(`${h.outOfOrder.length} cell${h.outOfOrder.length === 1 ? '' : 's'} out of order`);
    if (h.unexecuted.length) summary.push(`${h.unexecuted.length} unexecuted code cell${h.unexecuted.length === 1 ? '' : 's'}`);
    if (h.totalOut) summary.push(`${fmtSize(h.totalOut)} in outputs`);
    if (!summary.length) return '';

    const items = [];
    for (const e of h.errors.slice(0, 8)) {
      items.push(`<li><button type="button" class="health-jump" data-jump-cell="${e.cell}">Cell ${e.cell}</button>: ${esc(e.ename)}</li>`);
    }
    for (const o of h.outOfOrder.slice(0, 8)) {
      items.push(`<li><button type="button" class="health-jump" data-jump-cell="${o.cell}">Cell ${o.cell}</button>: ran as In [${o.count}] after In [${o.prev}]</li>`);
    }
    if (h.unexecuted.length) {
      const shown = h.unexecuted.slice(0, 6).map(u => `<button type="button" class="health-jump" data-jump-cell="${u.cell}">Cell ${u.cell}</button>`).join(', ');
      const extra = h.unexecuted.length > 6 ? ` and ${h.unexecuted.length - 6} more` : '';
      items.push(`<li>Unexecuted code: ${shown}${extra}</li>`);
    }
    for (const b of h.heavy) {
      items.push(`<li><button type="button" class="health-jump" data-jump-cell="${b.cell}">Cell ${b.cell}</button>: ${esc(fmtSize(b.bytes))} in outputs</li>`);
    }
    return `<details class="nb-health" id="nb-health"><summary>Notebook notes: ${esc(summary.join(' · '))}</summary><ul class="health-list">${items.join('')}</ul></details>`;
  }

  // The address to share. GitHub notebooks and gists use the path form (nbview.org/github/... or /gist/...), which
  // answers link-preview crawlers with a card and sends people straight into the viewer.
  function shareUrl() {
    const m = /^#\/((?:github|gist)\/.+)$/.exec(location.hash.replace(/\?cell=\d+$/, ''));
    if (m && (m[1].startsWith('gist/') || /\/blob\//.test(m[1]))) return location.origin + '/' + m[1];
    // Inside an embed the address to share is the viewer's, not /embed/.
    if (EMBED) return location.origin + '/' + location.hash.replace(/^#\//, '');
    return location.origin + location.pathname + location.search + location.hash;
  }

  const COMMIT_SHA = /^[0-9a-f]{40}$/;

  // A link that keeps working: built on the commit the notebook has now instead of the branch it was read from, so a
  // link pasted into a paper, a chat or a class still shows the same notebook after the branch moves on. This costs one
  // API request, and none at all when the address already names a commit.
  async function pinnedShareUrl(ctx) {
    const here = shareUrl();
    if (!ctx || !ctx.owner || !/\/blob\//.test(here) || COMMIT_SHA.test(String(ctx.ref))) return here;
    let sha = null;
    try {
      const list = await gh(`/repos/${enc(ctx.owner)}/${enc(ctx.repo)}/commits?path=${enc(ctx.path)}&sha=${enc(ctx.ref)}&per_page=1`);
      // The commits endpoint answers with a list, even for per_page=1.
      const newest = Array.isArray(list) ? list[0] : list;
      sha = newest && COMMIT_SHA.test(newest.sha) ? newest.sha : null;
    } catch { /* offline, rate-limited, or a file with no history: the branch link still works */ }
    if (!sha) return here;
    return location.origin + '/' + hashFor(ctx.owner, ctx.repo, 'blob', sha, ctx.path).slice(2);
  }


  // The iframe snippet, with optional query flags for cell range, hidden code/outputs, and theme.
  function embedSnippet() {
    let base = shareUrl();
    const urlMatch = /^#\/url\/(.+)$/.exec(location.hash.replace(/\?cell=\d+$/, ''));
    if (urlMatch) base = location.origin + '/url/' + urlMatch[1];
    let src = base.replace(location.origin + '/', location.origin + '/embed/');
    const q = new URLSearchParams();
    const cellsEl = document.getElementById('embed-cells');
    const cellsVal = cellsEl ? cellsEl.value.trim() : '';
    if (/^\d{1,5}(?:-\d{1,5})?$/.test(cellsVal)) {
      const [a, b] = cellsVal.split('-').map(Number);
      if (a >= 1 && (!b || b >= a)) q.set('cells', cellsVal);
    }
    const hc = document.getElementById('embed-hide-code');
    if (hc && hc.checked) q.set('hide-code', '1');
    const ho = document.getElementById('embed-hide-outputs');
    if (ho && ho.checked) q.set('hide-outputs', '1');
    const th = document.getElementById('embed-theme');
    if (th && (th.value === 'light' || th.value === 'dark')) q.set('theme', th.value);
    const qs = q.toString();
    if (qs) src += '?' + qs;
    return '<iframe src="' + src + '" title="Jupyter notebook" width="100%" height="600" loading="lazy" '
      + 'style="border:1px solid #d0d7de;border-radius:6px"></iframe>';
  }

  function openEmbed() {
    const dlgEmbed = document.getElementById('embed-dialog');
    const box = document.getElementById('embed-code');
    if (!dlgEmbed || !box) return;
    const cellsEl = document.getElementById('embed-cells');
    const hc = document.getElementById('embed-hide-code');
    const ho = document.getElementById('embed-hide-outputs');
    const th = document.getElementById('embed-theme');
    if (cellsEl) cellsEl.value = '';
    if (hc) hc.checked = false;
    if (ho) ho.checked = false;
    if (th) th.value = '';
    box.value = embedSnippet();
    dlgEmbed.showModal();
    box.select();
  }

  function cellActionBox(el) {
    let box = el.querySelector(':scope > .cell-actions');
    if (!box) {
      box = document.createElement('div');
      box.className = 'cell-actions';
      el.prepend(box);
    }
    return box;
  }

  // Copies the raw source of a code cell without line numbers or highlighting markup.
  function addCellCopy(el, n, source) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn cell-copy';
    b.textContent = 'Copy';
    b.title = `Copy code from cell ${n}`;
    b.setAttribute('aria-label', `Copy code from cell ${n}`);
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(source); b.textContent = 'Copied'; }
      catch { window.prompt('Copy this code', source); }
      setTimeout(() => { b.textContent = 'Copy'; }, 1800);
    });
    cellActionBox(el).append(b);
  }

  // A link to one cell. It goes through the same commit lookup as Copy link, so a cell shared into a class or a
  // review comment still points at the cell it was copied from after the branch moves on.
  function addCellLink(el, n, ctx) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cell-link';
    b.textContent = '#';
    b.title = `Copy link to cell ${n}`;
    b.setAttribute('aria-label', `Copy link to cell ${n}`);
    b.addEventListener('click', async () => {
      b.disabled = true;
      const base = (await pinnedShareUrl(ctx)).replace(/\?cell=\d+$/, '');
      const url = base + '?cell=' + n;
      b.disabled = false;
      try { await navigator.clipboard.writeText(url); b.textContent = 'Copied'; }
      catch { window.prompt('Copy this link', url); }
      setTimeout(() => { b.textContent = '#'; }, 1800);
    });
    cellActionBox(el).append(b);
  }

  function focusCell(el) {
    el.tabIndex = -1;
    el.scrollIntoView({ block: 'start' });
    el.focus({ preventScroll: true });
  }

  /* ---------- find in notebook ---------- */

  const MAX_FIND = 3000;
  const HAS_HIGHLIGHTS = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function';
  const FIND_SKIP = '.prompt, .gutter, .cell-actions, .cell-link, .cell-copy, .cell-reveal, .out-actions, .plotly-ui, script, style, [aria-hidden="true"]';

  function clearFindHighlights() {
    if (HAS_HIGHLIGHTS) { CSS.highlights.delete('nbv-find'); CSS.highlights.delete('nbv-find-current'); }
    document.querySelectorAll('.find-cell').forEach(e => e.classList.remove('find-cell'));
  }

  // Looks through the text that is on the page (so it matches what a reader sees, including rendered markdown and
  // outputs), skipping hidden parts such as code while "Hide code" is on. Highlights use the CSS Custom Highlight API.
  function setupFind(host, whenRendered) {
    const bar = document.getElementById('findbar');
    const input = document.getElementById('find-input');
    const count = document.getElementById('find-count');
    const openBtn = document.getElementById('find-btn');
    let ranges = [], at = -1, timer = 0, token = 0;

    const show = () => {
      if (!bar.hidden) { input.focus(); input.select(); return; }
      bar.hidden = false;
      openBtn.setAttribute('aria-expanded', 'true');
      input.focus();
      if (input.value) search();
    };
    const hide = () => {
      bar.hidden = true;
      openBtn.setAttribute('aria-expanded', 'false');
      ranges = []; at = -1;
      clearFindHighlights();
      count.textContent = '';
      openBtn.focus();
    };

    function collect(query) {
      const q = query.toLowerCase();
      const out = [];
      const seen = new Map();
      const visible = el => {
        if (!seen.has(el)) seen.set(el, el.checkVisibility ? el.checkVisibility() : el.getClientRects().length > 0);
        return seen.get(el);
      };
      const filter = {
        acceptNode: n => (n.nodeType === 1
          ? (n.matches(FIND_SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP)
          : NodeFilter.FILTER_ACCEPT),
      };
      for (const cell of host.children) {
        if (out.length >= MAX_FIND) break;
        const raw = cell.textContent;
        if (!raw || !raw.toLowerCase().includes(q)) continue;
        const walker = document.createTreeWalker(cell, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, filter);
        for (let n = walker.nextNode(); n && out.length < MAX_FIND; n = walker.nextNode()) {
          const text = n.nodeValue;
          const lower = text.toLowerCase();
          if (lower.length !== text.length || !lower.includes(q) || !visible(n.parentElement)) continue;
          for (let i = lower.indexOf(q); i >= 0 && out.length < MAX_FIND; i = lower.indexOf(q, i + q.length)) {
            const r = document.createRange();
            r.setStart(n, i);
            r.setEnd(n, i + q.length);
            out.push(r);
          }
        }
      }
      return out;
    }

    function paint() {
      clearFindHighlights();
      if (!ranges.length) return;
      const r = ranges[at];
      const el = r.startContainer.parentElement;
      if (HAS_HIGHLIGHTS) {
        CSS.highlights.set('nbv-find', new Highlight(...ranges));
        CSS.highlights.set('nbv-find-current', new Highlight(r));
      } else if (el) {
        const cell = el.closest('.cell');
        if (cell) cell.classList.add('find-cell');
      }
      if (el) el.scrollIntoView({ block: 'center', inline: 'nearest' });
      count.textContent = `${at + 1} of ${ranges.length}${ranges.length >= MAX_FIND ? '+' : ''}`;
    }

    async function search() {
      const mine = ++token;
      const q = input.value.trim();
      if (!q) { ranges = []; at = -1; clearFindHighlights(); count.textContent = ''; return; }
      await whenRendered();
      if (mine !== token) return;
      ranges = collect(q);
      at = ranges.length ? 0 : -1;
      if (!ranges.length) { clearFindHighlights(); count.textContent = 'No matches'; return; }
      paint();
    }

    const step = d => {
      if (!ranges.length) return;
      at = (at + d + ranges.length) % ranges.length;
      paint();
    };

    openBtn.addEventListener('click', () => (bar.hidden ? show() : hide()));
    document.getElementById('find-close').addEventListener('click', hide);
    document.getElementById('find-next').addEventListener('click', () => step(1));
    document.getElementById('find-prev').addEventListener('click', () => step(-1));
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 150); });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); clearTimeout(timer); if (token && ranges.length && input.value.trim()) step(e.shiftKey ? -1 : 1); else search(); }
      else if (e.key === 'Escape') { e.preventDefault(); hide(); }
    });
    // The page's own buttons that change what is visible make the old matches stale.
    for (const id of ['toggle-code', 'toggle-outputs']) document.getElementById(id).addEventListener('click', () => { if (!bar.hidden && input.value.trim()) search(); });

    if (findKey) document.removeEventListener('keydown', findKey);
    findKey = e => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (!document.getElementById('find-btn')) return;
      e.preventDefault();
      show();
    };
    document.addEventListener('keydown', findKey);
  }
  let findKey = null;

  /* ---------- export ---------- */

  function saveFile(filename, text, mime) {
    const url = URL.createObjectURL(new Blob([text], { type: mime + ';charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  // Styles of the page itself (same-origin sheets only), with relative url() paths made absolute.
  function pageCss() {
    let css = '';
    for (const sheet of document.styleSheets) {
      if (!sheet.href || !sheet.href.startsWith(location.origin)) continue;
      const base = sheet.href;
      try {
        for (const rule of sheet.cssRules) {
          css += rule.cssText.replace(/url\((["']?)(?!https?:|data:)([^)"']+)\1\)/g, (m, q, u) => 'url("' + new URL(u, base).href + '")') + '\n';
        }
      } catch { /* unreadable sheet */ }
    }
    return css;
  }

  async function runExport(kind, nbState) {
    if (!nbState) return;
    if (kind === 'print') { await nbState.rendered; window.print(); return; }
    const base = nbState.name.replace(/\.ipynb$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_') || 'notebook';
    if (kind === 'py') return saveFile(base + '.py', window.nbvExport.toPython(nbState.cells, nbState.name), 'text/x-python');
    if (kind === 'md') return saveFile(base + '.md', window.nbvExport.toMarkdown(nbState.cells, nbState.lang), 'text/markdown');
    if (kind === 'ipynb') return saveFile(base + '.ipynb', window.nbvExport.toNotebook(nbState.cells, { lang: nbState.lang }), 'application/x-ipynb+json');
    if (kind === 'ipynb-md') return saveFile(base + ' (markdown).ipynb', window.nbvExport.toNotebook(nbState.cells, { lang: nbState.lang, markdownOnly: true }), 'application/x-ipynb+json');
    if (kind === 'html') {
      await nbState.rendered;
      const host = document.getElementById('cells').cloneNode(true);
      for (const x of host.querySelectorAll('.cell-actions, .cell-link, .cell-copy, .cell-reveal, .out-reveal-row, .out-actions')) x.remove();
      for (const x of host.querySelectorAll('.is-src-collapsed, .is-out-collapsed')) {
        x.classList.remove('is-src-collapsed', 'is-out-collapsed');
      }
      for (const x of host.querySelectorAll('.plotly-box')) {
        const n = document.createElement('div');
        n.className = 'note';
        n.textContent = 'Interactive chart not included in this file.';
        x.replaceWith(n);
      }
      for (const x of host.querySelectorAll('.cell-target')) x.classList.remove('cell-target');
      for (const big of host.querySelectorAll('.output-big')) {
        const note = document.createElement('div');
        note.className = 'output note';
        note.textContent = 'Large output omitted.';
        big.replaceWith(note);
      }
      const keep = ['hide-code', 'hide-outputs', 'line-numbers', 'wrap-code'].filter(c => document.body.classList.contains(c)).join(' ');
      return saveFile(base + '.html', window.nbvExport.toHtml({ name: nbState.name, cellsHtml: host.innerHTML, css: pageCss(), origin: location.origin, bodyClass: keep }), 'text/html');
    }
  }

  function makeRow(label, kind) {
    const row = document.createElement('div');
    row.className = 'row';
    const p = document.createElement('div');
    p.className = `prompt ${kind}`;
    p.textContent = label;
    if (!label) p.setAttribute('aria-hidden', 'true');
    const c = document.createElement('div');
    c.className = 'content';
    row.append(p, c);
    return row;
  }

  // Honors standard JupyterLab, nbconvert and Jupyter Book cell collapse metadata and tags.
  function cellMetadataFlags(cell) {
    const m = cell && cell.metadata && typeof cell.metadata === 'object' ? cell.metadata : {};
    const j = m.jupyter && typeof m.jupyter === 'object' ? m.jupyter : {};
    const tags = new Set(Array.isArray(m.tags) ? m.tags.map(t => String(t).toLowerCase()) : []);
    return {
      hideSource: Boolean(j.source_hidden || tags.has('hide-input') || tags.has('hide_input')),
      hideOutputs: Boolean(m.collapsed || j.outputs_hidden || tags.has('hide-output') || tags.has('hide_output')),
    };
  }

  function makePromptToggle(label, kind, title, ariaLabel) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn prompt prompt-toggle ${kind}`;
    b.textContent = label;
    b.title = title;
    b.setAttribute('aria-label', ariaLabel);
    b.setAttribute('aria-expanded', 'true');
    return b;
  }

  // Shown instead of a cell that threw while rendering, with its raw source so nothing is silently lost.
  function failedCell(cell) {
    const sec = document.createElement('section');
    sec.className = 'cell cell-failed';
    const row = makeRow('', '');
    const box = row.lastChild;
    box.classList.add('cell-error');
    box.append(document.createTextNode("This cell couldn’t be displayed."));
    let src = '';
    try { src = cell && typeof cell === 'object' ? join(cell.source) : ''; } catch { /* unreadable source */ }
    if (src) {
      const det = document.createElement('details');
      const sum = document.createElement('summary');
      sum.textContent = 'Show raw source';
      const pre = document.createElement('pre');
      pre.textContent = src.length > 20000 ? src.slice(0, 20000) + `\n... (${fmtSize(src.length)} in total, truncated)` : src;
      det.append(sum, pre);
      box.append(det);
    }
    sec.append(row);
    return sec;
  }

  function failedOutput() {
    const d = document.createElement('div');
    d.className = 'output output-failed';
    d.textContent = "This output couldn’t be displayed.";
    return d;
  }

  function renderCell(cell, ctx, lang, preMd) {
    const sec = document.createElement('section');
    sec.className = `cell cell-${cell.cell_type}`;

    if (cell.cell_type === 'markdown') {
      const row = makeRow('', '');
      row.lastChild.classList.add('prose');
      renderMarkdown(row.lastChild, join(cell.source), ctx, cell.attachments, preMd);
      sec.append(row);
      return sec;
    }

    if (cell.cell_type === 'code') {
      const flags = cellMetadataFlags(cell);
      const ec = cell.execution_count;
      const inLabel = `In [${ec ?? ' '}]:`;
      const input = makeRow('', 'in');
      input.classList.add('input');
      const inToggle = makePromptToggle(inLabel, 'in', 'Collapse or expand code', `Collapse or expand code for ${inLabel}`);
      input.firstChild.replaceWith(inToggle);

      const pre = document.createElement('pre');
      pre.tabIndex = 0; // long lines scroll sideways, so keyboard users need to reach it
      const code = document.createElement('code');
      code.className = 'hljs';
      const source = join(cell.source);
      setTokens(code, highlight(source, lang));
      if (source.length <= MAX_HIGHLIGHT) {
        const gutter = document.createElement('span');
        gutter.className = 'gutter';
        gutter.setAttribute('aria-hidden', 'true');
        gutter.textContent = Array.from({ length: source.replace(/\n$/, '').split('\n').length }, (_, i) => i + 1).join('\n');
        pre.append(gutter);
      }
      pre.append(code);
      let srcReveal = null;
      const setSrcCollapsed = on => {
        sec.classList.toggle('is-src-collapsed', on);
        inToggle.setAttribute('aria-expanded', String(!on));
        if (on && !srcReveal) {
          srcReveal = document.createElement('button');
          srcReveal.type = 'button';
          srcReveal.className = 'btn cell-reveal cell-reveal-src';
          srcReveal.textContent = 'Show code';
          srcReveal.addEventListener('click', () => setSrcCollapsed(false));
          input.lastChild.append(srcReveal);
        } else if (!on && srcReveal) {
          srcReveal.remove();
          srcReveal = null;
        }
      };
      inToggle.addEventListener('click', () => setSrcCollapsed(!sec.classList.contains('is-src-collapsed')));
      input.lastChild.append(pre);
      sec.append(input);
      if (flags.hideSource) setSrcCollapsed(true);

      const outs = Array.isArray(cell.outputs) ? cell.outputs.filter(o => o && typeof o === 'object') : [];
      const outRows = [];
      for (const out of mergeStreams(outs)) {
        let content;
        try { content = renderOutput(out, ctx); } catch (err) {
          console.error('Output failed to render', err);
          content = failedOutput();
        }
        if (!content) continue;
        const label = out.output_type === 'execute_result' ? `Out[${out.execution_count ?? ec ?? ' '}]:` : '';
        const row = makeRow(label, 'out');
        row.classList.add('output-row');
        row.lastChild.append(content);
        sec.append(row);
        outRows.push(row);
      }

      if (outRows.length) {
        const firstOut = outRows[0];
        const outLabel = firstOut.firstChild.textContent || '';
        const outToggle = makePromptToggle(outLabel, 'out', 'Collapse or expand output', outLabel ? `Collapse or expand output for ${outLabel}` : 'Collapse or expand output');
        firstOut.firstChild.replaceWith(outToggle);
        let outRevealRow = null;
        const setOutCollapsed = on => {
          sec.classList.toggle('is-out-collapsed', on);
          outToggle.setAttribute('aria-expanded', String(!on));
          if (on && !outRevealRow) {
            outRevealRow = makeRow('', 'out');
            outRevealRow.className = 'row out-reveal-row';
            const outReveal = document.createElement('button');
            outReveal.type = 'button';
            outReveal.className = 'btn cell-reveal cell-reveal-out';
            outReveal.textContent = outRows.length === 1 ? 'Show output' : `Show ${outRows.length} outputs`;
            outReveal.addEventListener('click', () => setOutCollapsed(false));
            outRevealRow.lastChild.append(outReveal);
            sec.append(outRevealRow);
          } else if (!on && outRevealRow) {
            outRevealRow.remove();
            outRevealRow = null;
          }
        };
        outToggle.addEventListener('click', () => setOutCollapsed(!sec.classList.contains('is-out-collapsed')));
        if (flags.hideOutputs) setOutCollapsed(true);
      }
      return sec;
    }

    // raw cells
    const row = makeRow('', '');
    const pre = document.createElement('pre');
    pre.className = 'raw';
    pre.textContent = join(cell.source);
    row.lastChild.append(pre);
    sec.append(row);
    return sec;
  }

  function mergeStreams(outs) {
    const res = [];
    for (const o of outs) {
      const prev = res[res.length - 1];
      if (o.output_type === 'stream' && prev && prev.output_type === 'stream' && prev.name === o.name) {
        prev.text = join(prev.text) + join(o.text);
      } else {
        res.push(o.output_type === 'stream' ? { ...o } : o);
      }
    }
    return res;
  }

  // Keeps only the last \r segment of each line, which is how terminals show progress bars.
  const collapseCR = s => (!s.includes('\r') ? s : s.split('\n').map(l => {
    if (!l.includes('\r')) return l;
    return l.split('\r').filter(Boolean).pop() || '';
  }).join('\n'));

  // Outputs bigger than this wait behind a button so one heavy cell can't freeze the tab.
  const BIG_OUT = 1024 * 1024;

  const outSizeCache = new WeakMap();
  function valueSize(v, seen) {
    if (v == null) return 0;
    if (typeof v === 'string') return v.length;
    if (typeof v !== 'object') return String(v).length;
    if (Array.isArray(v)) {
      let n = 0;
      for (let i = 0; i < v.length; i++) {
        const x = v[i];
        n += typeof x === 'string' ? x.length : valueSize(x, seen) + 1;
      }
      return n;
    }
    if (!seen) seen = new Set();
    if (seen.has(v)) return 0;
    seen.add(v);
    let n = 2;
    for (const k in v) {
      if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
      n += k.length + 4 + valueSize(v[k], seen);
    }
    return n;
  }

  function outputSize(out) {
    if (!out || typeof out !== 'object') return 0;
    const hit = outSizeCache.get(out);
    if (hit !== undefined) return hit;
    let n = 0;
    if (out.output_type === 'stream') n = valueSize(out.text);
    else if (out.output_type === 'error') n = valueSize(out.traceback);
    else if (out.data && typeof out.data === 'object') {
      for (const v of Object.values(out.data)) n += valueSize(v);
    }
    outSizeCache.set(out, n);
    return n;
  }

  function renderOutput(out, ctx) {
    const size = outputSize(out);
    if (size <= BIG_OUT) return renderOutputNow(out, ctx);
    const wrap = document.createElement('div');
    wrap.className = 'output output-big';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.textContent = `Show output (${fmtSize(size)})`;
    btn.addEventListener('click', () => {
      btn.disabled = true;
      btn.textContent = 'Rendering...';
      requestAnimationFrame(() => setTimeout(() => {
        const real = renderOutputNow(out, ctx);
        if (real) wrap.replaceWith(real); else wrap.remove();
      }, 0));
    });
    wrap.append(btn);
    return wrap;
  }

  function renderOutputNow(out, ctx) {
    const wrap = document.createElement('div');
    wrap.className = 'output';

    if (out.output_type === 'stream') {
      const pre = document.createElement('pre');
      pre.className = 'stream' + (out.name === 'stderr' ? ' stderr' : '');
      setTokens(pre, ansiToHtml(collapseCR(join(out.text))));
      wrap.append(pre);
      return wrap;
    }

    if (out.output_type === 'error') {
      const pre = document.createElement('pre');
      pre.className = 'error';
      const tb = out.traceback && out.traceback.length ? out.traceback.join('\n') : `${out.ename}: ${out.evalue}`;
      setTokens(pre, ansiToHtml(tb));
      wrap.append(pre);
      return wrap;
    }

    if (out.output_type === 'execute_result' || out.output_type === 'display_data') {
      const data = out.data && typeof out.data === 'object' && !Array.isArray(out.data) ? out.data : {};
      return renderMime(wrap, data, out.metadata || {}, ctx) ? wrap : null;
    }
    return null;
  }

  const MIME_ORDER = [
    'text/html', 'image/svg+xml', 'image/png', 'image/jpeg', 'image/gif',
    'audio/wav', 'audio/mpeg', 'audio/ogg', 'audio/flac', 'audio/webm', 'audio/mp4',
    'video/mp4', 'video/webm', 'video/ogg',
    'text/markdown', 'text/latex', 'application/json', 'text/plain',
  ];

  const MEDIA_EXT = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/svg+xml': 'svg',
    'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/webm': 'webm', 'audio/mp4': 'm4a',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/ogg': 'ogv',
  };
  const B64_DATA = /^[A-Za-z0-9+/=]+$/;

  // Converts an HTML output table into RFC 4180 CSV text, preserving column spans.
  function tableToCsv(table) {
    const csvCell = s => {
      const clean = String(s).replace(/\s+/g, ' ').trim();
      return /[",\r\n]/.test(clean) ? '"' + clean.replace(/"/g, '""') + '"' : clean;
    };
    const rows = [];
    for (const tr of table.rows) {
      const cols = [];
      for (const cell of tr.cells) {
        cols.push(csvCell(cell.textContent || ''));
        const span = Math.min(Number(cell.colSpan) || 1, 50);
        for (let k = 1; k < span; k++) cols.push('');
      }
      rows.push(cols.join(','));
    }
    return rows.join('\n') + '\n';
  }

  // Adds Copy CSV and Download CSV controls to top-level HTML tables (typically pandas DataFrames).
  function enhanceTables(root) {
    for (const table of root.querySelectorAll('table')) {
      if (!table.rows.length || (table.parentElement && table.parentElement.closest('table'))) continue;
      const box = document.createElement('div');
      box.className = 'table-out';
      const actions = document.createElement('div');
      actions.className = 'out-actions';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn out-btn table-copy-csv';
      copyBtn.textContent = 'Copy CSV';
      copyBtn.addEventListener('click', async () => {
        const csv = tableToCsv(table);
        try { await navigator.clipboard.writeText(csv); copyBtn.textContent = 'Copied'; }
        catch { window.prompt('Copy this CSV', csv); }
        setTimeout(() => { copyBtn.textContent = 'Copy CSV'; }, 1800);
      });
      const dlBtn = document.createElement('button');
      dlBtn.type = 'button';
      dlBtn.className = 'btn out-btn table-dl-csv';
      dlBtn.textContent = 'CSV';
      dlBtn.title = 'Download table as CSV';
      dlBtn.setAttribute('aria-label', 'Download table as CSV');
      dlBtn.addEventListener('click', () => {
        const base = (current && current.name ? current.name.replace(/\.ipynb$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_') : 'table') || 'table';
        saveFile(base + '-table.csv', tableToCsv(table), 'text/csv');
      });
      actions.append(copyBtn, dlBtn);
      table.replaceWith(box);
      box.append(actions, table);
    }
  }

  // Reads the pixel size from the first bytes of a PNG, GIF or JPEG so the browser can reserve space.
  function imageSize(type, b64) {
    try {
      const bin = atob(b64.slice(0, type === 'image/jpeg' ? 87380 : 44));
      const u16 = i => (bin.charCodeAt(i) << 8) | bin.charCodeAt(i + 1);
      const u32 = i => u16(i) * 65536 + u16(i + 2);
      if (type === 'image/png' && bin.startsWith('\x89PNG')) return [u32(16), u32(20)];
      if (type === 'image/gif' && bin.startsWith('GIF8')) return [bin.charCodeAt(6) | (bin.charCodeAt(7) << 8), bin.charCodeAt(8) | (bin.charCodeAt(9) << 8)];
      if (type === 'image/jpeg' && u16(0) === 0xFFD8) {
        for (let i = 2; i + 9 < bin.length;) {
          if (bin.charCodeAt(i) !== 0xFF) return null;
          const marker = bin.charCodeAt(i + 1);
          if (marker >= 0xC0 && marker <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(marker)) return [u16(i + 7), u16(i + 5)];
          i += 2 + u16(i + 2);
        }
      }
    } catch { /* unknown size: fine */ }
    return null;
  }

  function renderMime(wrap, data, meta, ctx) {
    let skippedScript = false;
    const fig = plotlyFigure(data);
    if (fig) wrap.append(plotlyBox(fig));
    const view = data['application/vnd.jupyter.widget-view+json'];
    if (view && typeof view === 'object' && !fig) {
      const w = renderWidget(view.model_id, ctx);
      if (w) { wrap.append(w); return true; }
      if (!('text/plain' in data) && !('text/html' in data)) {
        const n = document.createElement('div');
        n.className = 'note';
        n.textContent = 'Interactive widget. It needs a running notebook, so only its saved state can be shown here.';
        wrap.append(n);
        return true;
      }
    }

    for (const type of MIME_ORDER) {
      if (!(type in data)) continue;
      const raw = data[type];
      const v = type === 'application/json' ? raw : join(raw);

      if (type === 'text/html') {
        const scope = newScope();
        const d = document.createElement('div');
        d.append(sanitizeFrag(v, scope));
        const visible = d.textContent.trim() || d.querySelector('img,svg,table,video,audio,canvas');
        if (!visible) {
          // Typically Plotly/Bokeh/widget output that only works with JavaScript.
          skippedScript = /<script/i.test(v);
          continue;
        }
        d.className = `html-out ${scope}`;
        guardMedia(d, ctx);
        openLinksAway(d);
        enhanceTables(d);
        wrap.append(d);
        return true;
      }

      if (type.startsWith('image/')) {
        const img = new Image();
        img.alt = 'Cell output';
        img.decoding = 'async';
        const b64 = type === 'image/svg+xml' ? '' : v.replace(/\s/g, '');
        img.src = type === 'image/svg+xml'
          ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(v)
          : `data:${type};base64,${b64}`;
        const m = meta[type] || meta;
        const size = imageSize(type, b64);
        const w = (m && m.width) || (size && size[0]);
        const h = (m && m.height) || (size && size[1]);
        if (w) img.width = w;
        if (h) img.height = h;
        // Lazy loading only when the size is known, so the page doesn't jump as images arrive.
        if (w && h) img.loading = 'lazy';
        const box = document.createElement('div');
        box.className = 'img-out';
        const actions = document.createElement('div');
        actions.className = 'out-actions';
        const save = document.createElement('a');
        save.className = 'btn out-btn img-save';
        save.href = img.src;
        save.download = `output.${MEDIA_EXT[type] || 'png'}`;
        save.textContent = 'Save';
        save.title = 'Save image';
        save.setAttribute('aria-label', 'Save image');
        actions.append(save);
        box.append(actions, img);
        wrap.append(box);
        return true;
      }

      if (type.startsWith('audio/') || type.startsWith('video/')) {
        const b64 = v.replace(/\s/g, '');
        if (!b64 || !B64_DATA.test(b64)) continue;
        const src = `data:${type};base64,${b64}`;
        const isVideo = type.startsWith('video/');
        const el = document.createElement(isVideo ? 'video' : 'audio');
        el.controls = true;
        el.preload = 'metadata';
        if (isVideo) el.playsInline = true;
        el.src = src;
        const box = document.createElement('div');
        box.className = 'media-out';
        const actions = document.createElement('div');
        actions.className = 'out-actions';
        const save = document.createElement('a');
        save.className = 'btn out-btn media-save';
        save.href = src;
        save.download = `output.${MEDIA_EXT[type] || (isVideo ? 'mp4' : 'wav')}`;
        save.textContent = 'Save';
        save.title = isVideo ? 'Save video' : 'Save audio';
        save.setAttribute('aria-label', save.title);
        actions.append(save);
        box.append(el, actions);
        wrap.append(box);
        return true;
      }

      if (type === 'text/markdown') {
        const d = document.createElement('div');
        d.className = 'prose';
        renderMarkdown(d, v, ctx);
        wrap.append(d);
        return true;
      }

      if (type === 'text/latex') {
        const d = document.createElement('div');
        d.textContent = v;
        typeset(d);
        wrap.append(d);
        return true;
      }

      const pre = document.createElement('pre');
      setTokens(pre, type === 'application/json' ? esc(JSON.stringify(v, null, 2)) : ansiToHtml(v));
      wrap.append(pre);
      if (skippedScript && !fig) wrap.append(scriptNote());
      return true;
    }

    if (fig) return true;
    if (skippedScript) {
      wrap.append(scriptNote());
      return true;
    }
    return false;
  }

  /* ---------- widgets (saved state, shown read-only) ---------- */

  const MAX_WIDGETS = 400; // per output, so a huge widget tree can't stall the page

  // A static picture of an ipywidget from the notebook's saved widget state: progress bars, labels, HTML, values and
  // the boxes that hold them. Nothing is interactive and nothing runs. Returns null for anything unrecognised.
  function renderWidget(modelId, ctx, budget = { n: MAX_WIDGETS }, depth = 0) {
    const states = ctx && ctx.widgets;
    if (!states || typeof modelId !== 'string' || depth > 6 || --budget.n < 0) return null;
    const m = Object.prototype.hasOwnProperty.call(states, modelId) ? states[modelId] : null;
    const st = m && m.state && typeof m.state === 'object' ? m.state : null;
    const kind = m && typeof m.model_name === 'string' ? m.model_name.replace(/Model$/, '') : '';
    if (!st || !kind) return null;
    const text = v => (v == null ? '' : String(v));
    const row = (label, content) => {
      const d = document.createElement('div');
      d.className = 'widget-row';
      if (st.description) {
        const l = document.createElement('span');
        l.className = 'widget-label';
        l.textContent = text(st.description);
        d.append(l);
      }
      d.append(content);
      return d;
    };
    const span = (t, cls) => { const e = document.createElement('span'); e.textContent = t; if (cls) e.className = cls; return e; };

    if (/^(HBox|VBox|Box|GridBox|Accordion|Tab)$/.test(kind)) {
      const box = document.createElement('div');
      box.className = `widget-box widget-${kind === 'HBox' ? 'h' : 'v'}`;
      const kids = Array.isArray(st.children) ? st.children : [];
      for (const ref of kids) {
        const child = renderWidget(text(ref).replace(/^IPY_MODEL_/, ''), ctx, budget, depth + 1);
        if (child) box.append(child);
      }
      return box.childNodes.length ? box : null;
    }
    if (/^(Float|Int)Progress$/.test(kind)) {
      const max = Number(st.max) || 100, min = Number(st.min) || 0, val = Number(st.value);
      if (!Number.isFinite(val)) return null;
      const bar = document.createElement('progress');
      bar.max = max - min;
      bar.value = Math.min(Math.max(val - min, 0), max - min);
      bar.setAttribute('aria-label', st.description ? text(st.description) : 'Progress');
      if (st.bar_style) bar.className = `bar-${text(st.bar_style).replace(/[^a-z]/gi, '')}`;
      const pct = span(`${Math.round(((val - min) / ((max - min) || 1)) * 100)}%`, 'widget-value');
      const wrapRow = row(st.description, bar);
      wrapRow.append(pct);
      return wrapRow;
    }
    if (kind === 'HTML' || kind === 'HTMLMath') {
      const scope = newScope();
      const d = document.createElement('div');
      d.className = `widget-html html-out ${scope}`;
      d.append(sanitizeFrag(text(st.value), scope));
      guardMedia(d, ctx);
      openLinksAway(d);
      return row(st.description, d);
    }
    if (kind === 'Label') return row(st.description, span(text(st.value)));
    if (kind === 'Button') return span(text(st.description) || 'Button', 'widget-button');
    const SIMPLE = /^(Int|Float|BoundedInt|BoundedFloat|IntSlider|FloatSlider|IntRangeSlider|FloatRangeSlider|IntText|FloatText|BoundedIntText|BoundedFloatText|Text|Textarea|Checkbox|ToggleButton|Combobox|Valid|DatePicker|ColorPicker|SelectionSlider|Play)$/;
    if (SIMPLE.test(kind) && 'value' in st) {
      return row(st.description, span(Array.isArray(st.value) ? st.value.join(' to ') : text(st.value), 'widget-value'));
    }
    // Dropdowns and similar keep the chosen position and the labels, not a value.
    if (/^(Dropdown|RadioButtons|Select|ToggleButtons)$/.test(kind) && Array.isArray(st._options_labels) && Number.isInteger(st.index)) {
      return row(st.description, span(text(st._options_labels[st.index]), 'widget-value'));
    }
    return null;
  }

  /* ---------- interactive charts (Plotly) ---------- */

  // Only Plotly figures (data, no code) can run, and only in a sandboxed frame after the reader clicks.
  // The frame has an opaque origin, so it can't reach this page, its storage or the network.
  const MAX_FIGURE_VALUES = 3000000;
  const MAX_CHART_FRAMES = 8;

  // A copy made of plain objects, arrays and primitives only, without keys that could tamper with prototypes.
  function plainCopy(v, budget, depth = 0) {
    if (--budget.n < 0 || depth > 40) throw new Error('too large');
    if (Array.isArray(v)) return v.map(x => plainCopy(x, budget, depth + 1));
    if (v && typeof v === 'object') {
      const o = {};
      for (const k of Object.keys(v)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        o[k] = plainCopy(v[k], budget, depth + 1);
      }
      return o;
    }
    return typeof v === 'function' || typeof v === 'symbol' ? null : v;
  }

  function plotlyFigure(data) {
    const f = data['application/vnd.plotly.v1+json'];
    if (!f || typeof f !== 'object' || Array.isArray(f) || !Array.isArray(f.data) || f.data.length > 200) return null;
    if (f.layout != null && (typeof f.layout !== 'object' || Array.isArray(f.layout))) return null;
    return f;
  }

  function plotlyBox(fig) {
    const box = document.createElement('div');
    box.className = 'plotly-box';
    const bar = document.createElement('div');
    bar.className = 'plotly-ui';
    const note = document.createElement('span');
    note.className = 'note';
    note.id = `plotly-note-${++scopeSeq}`;
    note.textContent = 'Interactive chart. It runs in an isolated frame, and no notebook code is executed.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn plotly-run';
    btn.textContent = 'Run interactive chart';
    btn.setAttribute('aria-describedby', note.id);
    bar.append(btn, note);
    box.append(bar);

    let frame = null, listener = null, timer = 0;
    const stop = msg => {
      clearTimeout(timer);
      if (listener) window.removeEventListener('message', listener);
      listener = null;
      if (frame) frame.remove();
      frame = null;
      btn.textContent = 'Run interactive chart';
      btn.setAttribute('aria-pressed', 'false');
      if (msg) note.textContent = msg;
    };
    btn.addEventListener('click', () => {
      if (frame) { stop('Interactive chart stopped.'); return; }
      if (document.querySelectorAll('.plotly-frame').length >= MAX_CHART_FRAMES) {
        note.textContent = `Only ${MAX_CHART_FRAMES} charts can run at once. Stop another one first.`;
        return;
      }
      let payload;
      try {
        const budget = { n: MAX_FIGURE_VALUES };
        payload = { data: plainCopy(fig.data, budget), layout: plainCopy(fig.layout || {}, budget), config: plainCopy(fig.config || {}, budget) };
      } catch { note.textContent = 'This chart is too large to run here.'; return; }
      const lh = Number(payload.layout.height);
      const height = Math.min(1200, Math.max(120, Number.isFinite(lh) && lh > 0 ? lh : 450));

      frame = document.createElement('iframe');
      frame.className = 'plotly-frame';
      frame.title = 'Interactive chart';
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.referrerPolicy = 'no-referrer';
      frame.style.height = height + 'px';
      frame.src = '/sandbox/plotly/';
      listener = e => {
        if (!frame || e.source !== frame.contentWindow) return;
        const m = e.data;
        if (!m || typeof m !== 'object') return;
        if (m.type === 'ready') frame.contentWindow.postMessage({ type: 'render', ...payload, height }, '*');
        else if (m.type === 'rendered') { clearTimeout(timer); note.textContent = 'Interactive chart running in an isolated frame.'; }
        else if (m.type === 'error') stop("This chart couldn’t be drawn.");
      };
      window.addEventListener('message', listener);
      timer = setTimeout(() => stop('The chart took too long to start.'), 20000);
      btn.textContent = 'Stop interactive chart';
      btn.setAttribute('aria-pressed', 'true');
      note.textContent = 'Starting the chart...';
      box.append(frame);
    });
    return box;
  }

  function scriptNote() {
    const n = document.createElement('div');
    n.className = 'note';
    n.textContent = 'Interactive output that needs JavaScript is not run here. Open in Binder or Colab to run it.';
    return n;
  }

  /* ---------- HTML sanitizing ---------- */

  // Notebook HTML is untrusted. Forms and form controls are removed (no fake sign-in boxes), and author CSS
  // keeps colors, borders and fonts but loses anything that can position, cover or restyle the page.
  const SAFE_HTML = {
    FORBID_TAGS: ['form', 'input', 'button', 'textarea', 'select', 'option', 'optgroup', 'fieldset', 'link', 'meta', 'base', 'dialog', 'template'],
    // srcset, poster and background each fetch a file the moment the HTML is shown, and none has a click to wait for.
    FORBID_ATTR: ['formaction', 'form', 'ping', 'srcset', 'imagesrcset', 'poster', 'background',
      // Attributes that act on the page around the cell: its tab order, and layers above everything else.
      'tabindex', 'popover', 'popovertarget', 'popovertargetaction'],
    // The page keeps its own state in data attributes, so a notebook may not bring any. data-nbv-b is batchMarkdown's.
    ALLOW_DATA_ATTR: false,
    ADD_ATTR: ['data-nbv-b'],
    FORCE_BODY: true, // keep a leading <style> (pandas Styler starts with one) instead of dropping it
  };
  const BAD_PROP = /^(position|z-index|inset(-.*)?|top|left|right|bottom)$/;
  const BAD_VALUE = /url\s*\(|image-set\s*\(|expression\s*\(|@import|javascript:|-moz-binding|behavior\s*:/i;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  // url(#id) points inside the picture. Anything else, a CSS escape included, could name another file.
  const EXTERNAL_REF = /url\s*\((?!\s*["']?\s*#)|\\|image-set\s*\(/i;
  let scopeSeq = 0;
  let activeScope = '';

  // Whether a src may load as soon as the HTML exists: saved in the notebook, or a full address on a GitHub file host or
  // this site. Anything else waits, a relative path included, because Safari asks for it before it can be pointed at the repo.
  function loadsNow(src) {
    let u;
    try { u = new URL(src); } catch { return false; }
    return u.protocol === 'data:' || u.protocol === 'blob:' || u.origin === location.origin || IMG_OK.test(u.hostname);
  }

  const newScope = () => `nbv-s${++scopeSeq}`;

  // The browser keeps the author's own spelling inside var() and custom properties, so u\72l( has to be read as url(.
  const cssUnescape = v => (v.includes('\\') ? v.replace(/\\(?:([0-9a-f]{1,6})\s?|([\s\S]))/gi, (m, hex, ch) => {
    if (!hex) return ch;
    const n = parseInt(hex, 16);
    return n && n <= 0x10ffff ? String.fromCodePoint(n) : '';
  }) : v);
  const badCss = v => BAD_VALUE.test(cssUnescape(v));

  function cleanDecls(style) {
    for (const p of [...style]) {
      if (BAD_PROP.test(p) || badCss(style.getPropertyValue(p))) style.removeProperty(p);
    }
    if (!badCss(style.cssText)) return;
    // A shorthand holding var() reports every longhand as empty, so the loop above cannot see what it carries.
    for (const p of [...style]) if (!style.getPropertyValue(p)) style.removeProperty(p);
    if (badCss(style.cssText)) style.cssText = '';
  }

  // Names a notebook chose are kept apart from the page's own. Every id gets a prefix, the one GitHub uses, and so does
  // everything that refers to an id. A class gets it only when the site's stylesheet uses the same name, so a notebook's
  // "btn" or "menu" neither looks nor behaves like the page's, while a class of its own stays as written. The token classes
  // of highlighted code are left alone: they only set colors, and code in markdown cells arrives here already highlighted.
  const USER = 'user-content-';
  const CODE_CLASS = /^(?:hljs.*|language-.*|katex.*|mathnormal|mathit|class_|function_|c1?|cm|k[cdnprt]?|n[bcdefn]|ow|bp|s|mf?|mi|o)$/;
  let siteClasses = null;

  function isSiteClass(name) {
    if (!siteClasses) {
      siteClasses = new Set();
      const read = rules => {
        for (const rule of rules) {
          if (rule.selectorText) for (const m of rule.selectorText.matchAll(/\.(-?[a-z_][\w-]*)/gi)) siteClasses.add(m[1]);
          if (rule.cssRules) read(rule.cssRules);
        }
      };
      for (const sheet of document.styleSheets) {
        try { if (/\/assets\/css\/style\.css/.test(sheet.href || '')) read(sheet.cssRules); } catch { /* not readable: nothing to keep apart */ }
      }
    }
    return name.startsWith('nbv-') || (siteClasses.has(name) && !CODE_CLASS.test(name));
  }

  const userName = v => (v.startsWith(USER) ? v : USER + v);
  const userNames = v => v.replace(/\S+/g, userName);
  const userClasses = v => v.replace(/\S+/g, c => (isSiteClass(c) ? userName(c) : c));
  const userRef = v => v.replace(/^\s*#(?!\/)(.+)$/s, (m, id) => '#' + userName(id)); // "#/..." is an address in the app
  const RENAME = {
    id: userName, name: userName, class: userClasses, href: userRef, 'xlink:href': userRef, usemap: userRef,
  };
  for (const k of ['for', 'headers', 'aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-owns', 'aria-details',
    'aria-flowto', 'aria-activedescendant', 'aria-errormessage']) RENAME[k] = userNames;

  // The same names in a selector. Strings and attribute tests are stepped over, so a "." or "#" in one is not a name.
  const SELECTOR_NAME = /\[\s*id\s*\^?=\s*["']?|\[[^\]"']*(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')?|([#.])((?:\\[0-9a-f]{1,6}\s?|\\[^\n]|[\w\-\u0080-\uffff])+)/gi;
  const userSelector = sel => sel.replace(SELECTOR_NAME, (m, kind, name) => {
    if (!kind) return /^\[\s*id\s*\^?=/i.test(m) ? m.replace(/(=\s*["']?)/, `$1${USER}`) : m;
    return kind === '#' || isSiteClass(cssUnescape(name)) ? kind + userName(name) : m;
  });

  // Keeps plain style rules, filters their declarations, and confines every selector to one cell.
  function scopeCss(text, scope) {
    let sheet;
    try { sheet = new CSSStyleSheet(); sheet.replaceSync(text); } catch { return ''; }
    let out = '';
    for (const rule of sheet.cssRules) {
      if (!(rule instanceof CSSStyleRule)) continue;
      cleanDecls(rule.style);
      if (rule.style.length) out += `.${scope} :is(${userSelector(rule.selectorText)}) { ${rule.style.cssText} }\n`;
    }
    return out;
  }

  if (window.DOMPurify) {
    DOMPurify.setConfig({ ...SAFE_HTML, RETURN_DOM_FRAGMENT: true });
    DOMPurify.addHook('uponSanitizeElement', (node, data) => {
      if (data.tagName === 'style') node.textContent = scopeCss(node.textContent || '', activeScope);
    });
    DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
      const rename = Object.hasOwn(RENAME, data.attrName) && RENAME[data.attrName];
      if (rename && data.attrValue) data.attrValue = rename(data.attrValue);
    });
    DOMPurify.addHook('afterSanitizeAttributes', node => {
      if (!node.hasAttribute || !node.hasAttribute('style') || !node.style) return;
      cleanDecls(node.style);
      if (!node.style.length) node.removeAttribute('style');
    });
    // Nothing in a notebook may call another host by itself, so every attribute that fetches is checked before the HTML
    // reaches the page. A browser fetches an img the moment it has a src attribute, so replacing the element afterwards
    // still leaks the request. An image, audio or video that has to wait is parked in data-nbv-src for guardMedia.
    DOMPurify.addHook('afterSanitizeAttributes', node => {
      if (!node.tagName) return;
      const src = node.getAttribute('src');
      if (src && !loadsNow(src)) {
        node.setAttribute('data-nbv-src', src);
        node.removeAttribute('src');
      }
      // Outside a link, href is a fetch: an SVG image, filter or gradient pulls in the file it names.
      if (!/^(?:a|area)$/i.test(node.tagName)) {
        for (const name of ['href', 'xlink:href']) {
          const v = node.getAttribute(name);
          if (v && !/^\s*(?:#|data:)/i.test(v)) node.removeAttribute(name);
        }
      }
      // SVG takes url(...) in plain attributes such as fill, mask and filter. Only a reference into the same picture stays.
      if (node.namespaceURI === SVG_NS) {
        for (const a of [...node.attributes]) {
          if (a.name === 'style') continue;
          if (EXTERNAL_REF.test(a.value)) node.removeAttribute(a.name);
          else if (/url\s*\(/i.test(a.value)) node.setAttribute(a.name, a.value.replace(/(url\s*\(\s*["']?\s*#)(?!user-content-)/gi, `$1${USER}`));
        }
      }
    });
  }

  // Returns a sanitized DocumentFragment; the caller adds the same `scope` class to the element that receives it.
  function sanitizeFrag(html, scope) {
    activeScope = scope;
    return DOMPurify.sanitize(html);
  }

  /* ---------- markdown + math ---------- */

  /* Python highlighter that emits Pygments token classes, so code looks like nbviewer's.
   * highlight.js leaves operators and module names unmarked, which CSS can't recover. */
  const PY_KW = new Set('and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield'.split(' '));
  const PY_OPWORD = new Set(['and', 'or', 'not', 'in', 'is']);
  const PY_CONST = new Set(['True', 'False', 'None']);
  const PY_BUILTIN = new Set(('abs aiter all anext any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex ' +
    'delattr dict dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash help hex id input int ' +
    'isinstance issubclass iter len list locals map max memoryview min next object oct open ord pow print property range repr ' +
    'reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip').split(' '));
  const PY_EXC = /^[A-Z]\w*(?:Error|Exception|Warning)$/;
  const PY_TOKEN = new RegExp([
    /(#[^\n]*)/,
    /((?:[rRbBuUfF]{1,2})?(?:'''[\s\S]*?(?:'''|$)|"""[\s\S]*?(?:"""|$)|'(?:\\[\s\S]|[^'\\\n])*'?|"(?:\\[\s\S]|[^"\\\n])*"?))/,
    /(0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?[jJ]?)/,
    /([A-Za-z_]\w*)/,
    /(@[\w.]+)/,
    /(\*\*=?|\/\/=?|<<=?|>>=?|->|:=|!=|[<>=+\-*/%&|^@]=?|~)/,
    /(\n)/,
    /([ \t]+)/,
    /([^\sA-Za-z0-9_#"'@<>=+\-*/%&|^~!.&<>]+)/,
    /([\s\S])/,
  ].map(r => r.source).join('|'), 'g');

  function pyHighlight(code) {
    let out = '';
    let m;
    let mode = null;      // 'from' or 'mod' while module names follow; 'alias' right after `as`
    let lineStart = true; // only whitespace seen since the last newline
    let after = null;     // 'def' or 'class' when the next identifier names it
    let prevDot = false;
    PY_TOKEN.lastIndex = 0;
    while ((m = PY_TOKEN.exec(code))) {
      if (m[8]) { out += m[8]; continue; } // whitespace run (spaces/tabs)
      if (m[7]) { out += '\n'; lineStart = true; mode = null; after = null; prevDot = false; continue; }
      if (m[4]) {
        const t = m[4];
        const bol = lineStart;
        lineStart = false;
        if (prevDot && !mode) { out += t; prevDot = false; continue; }
        prevDot = false;
        if (mode === 'alias') { out += t; mode = 'mod'; continue; }
        if (t === 'as' && mode) { out += `<span class="kn">${t}</span>`; mode = 'alias'; continue; }
        if (t === 'import' && (bol || mode === 'from')) { out += `<span class="kn">${t}</span>`; mode = mode === 'from' ? null : 'mod'; continue; }
        if (t === 'from' && bol) { out += `<span class="kn">${t}</span>`; mode = 'from'; continue; }
        if (mode) { out += `<span class="nn">${t}</span>`; continue; }
        if (after) { out += `<span class="${after === 'def' ? 'nf' : 'nc'}">${t}</span>`; after = null; continue; }
        after = (t === 'def' || t === 'class') ? t : null;
        if (PY_OPWORD.has(t)) out += `<span class="ow">${t}</span>`;
        else if (PY_CONST.has(t)) out += `<span class="kc">${t}</span>`;
        else if (PY_KW.has(t)) out += `<span class="k">${t}</span>`;
        else if (PY_BUILTIN.has(t)) out += `<span class="nb">${t}</span>`;
        else if (t === 'self' || t === 'cls') out += `<span class="bp">${t}</span>`;
        else if (PY_EXC.test(t) || t === 'StopIteration' || t === 'KeyboardInterrupt') out += `<span class="ne">${t}</span>`;
        else out += t;
        continue;
      }
      if (m[9]) {
        const t = m[9];
        lineStart = false;
        prevDot = false;
        if (mode === 'alias' && t.includes(',')) mode = 'mod';
        out += t;
        continue;
      }
      if (m[1]) { out += `<span class="c1">${esc(m[1])}</span>`; continue; }
      if (m[2]) { out += `<span class="s">${esc(m[2])}</span>`; lineStart = false; after = null; prevDot = false; continue; }
      if (m[3]) { out += `<span class="m">${m[3]}</span>`; lineStart = false; after = null; prevDot = false; continue; }
      if (m[5]) {
        if (lineStart) { out += `<span class="nd">${m[5]}</span>`; lineStart = false; after = null; prevDot = false; continue; }
        out += '<span class="o">@</span>';
        PY_TOKEN.lastIndex = m.index + 1;
        lineStart = false; after = null; prevDot = false;
        continue;
      }
      if (m[6]) { out += `<span class="o">${esc(m[6])}</span>`; lineStart = false; after = null; prevDot = false; continue; }
      const t = m[0];
      if (!/\s/.test(t)) lineStart = false;
      prevDot = t === '.';
      if (t === ',' && mode === 'alias') mode = 'mod';
      out += esc(t);
    }
    return out;
  }

  // Above this size, plain text: the highlighter makes about 350 DOM nodes per KB of source.
  const MAX_HIGHLIGHT = 200000;

  function highlight(code, lang) {
    if (code.length > MAX_HIGHLIGHT) return esc(code);
    if (/^(python|python3|ipython3?|py)$/.test(lang || '')) return pyHighlight(code);
    if (window.hljs && lang && hljs.getLanguage(lang)) {
      try { return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value; } catch { /* fall through */ }
    }
    return esc(code);
  }

  if (window.marked) {
    marked.use({
      gfm: true,
      renderer: {
        // Fenced code goes through the same highlighter as code cells.
        code({ text, lang }) {
          const l = ((lang || '').match(/\S*/) || [''])[0].toLowerCase();
          return `<pre><code class="hljs${l ? ' language-' + esc(l) : ''}">${highlight(text, l)}</code></pre>\n`;
        },
      },
    });
  }

  const CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/g;
  const MATH_RE = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\\begin\{([a-zA-Z*]+)\}[\s\S]+?\\end\{\1\}|(?<!\\)\$(?=\S)(?:\\\$|[^$\n])+?(?<=\S)\$/g;
  const MAYBE_MATH = /\$[\s\S]+\$|\\\(|\\\[|\\begin\{/;
  const UNSAFE_BATCH_HTML = /<style\b|<!--|<\/?(?:section|svg|math|table|template|script|noscript|textarea|title|xmp|iframe|object|select)\b/i;

  // Pulls math out before markdown parsing so underscores and asterisks inside it survive.
  function protectMath(src) {
    const code = [];
    const math = [];
    let s = src.replace(CODE_RE, m => `XCODEX${code.push(m) - 1}X`);
    s = s.replace(MATH_RE, m => `XMATHX${math.push(m) - 1}X`);
    s = s.replace(/XCODEX(\d+)X/g, (_, i) => code[+i]);
    return { text: s, math };
  }

  function markdownToHtml(src, attachments) {
    if (attachments) {
      src = src.replace(/attachment:([^\s)"'>]+)/g, (m, name) => {
        const a = attachments[name] || attachments[safeDecode(name)];
        if (!a) return m;
        const [type, b64] = Object.entries(a)[0] || [];
        return type ? `data:${type};base64,${join(b64).replace(/\s/g, '')}` : m;
      });
    }
    const hasMath = MAYBE_MATH.test(src);
    if (!hasMath) return { html: marked.parse(src), hasMath: false };
    const { text, math } = protectMath(src);
    let html = marked.parse(text);
    if (math.length) html = html.replace(/XMATHX(\d+)X/g, (_, i) => esc(math[+i]));
    return { html, hasMath: true };
  }

  // An unclosed <a>, <b> or <font> is carried into whatever follows it, so a cell with one cannot share a parse with others.
  const FORMATTING = /<(\/?)(a|b|big|code|em|font|i|nobr|s|small|strike|strong|tt|u)\b/gi;
  function leavesOpen(html) {
    const open = {};
    for (const [, close, tag] of html.matchAll(FORMATTING)) {
      const t = tag.toLowerCase();
      open[t] = (open[t] || 0) + (close ? -1 : 1);
    }
    return Object.values(open).some(n => n !== 0);
  }

  // Sanitizes all eligible markdown cells of a render chunk in one DOMPurify call (~5x faster than one call per cell).
  // Cells with <style> tags or complex raw HTML fall back to isolated per-cell sanitization so scoping and error isolation hold.
  function batchMarkdown(cells, start, end, embedRange) {
    const batch = [];
    for (let i = start; i < end; i++) {
      if (embedRange && (i + 1 < embedRange[0] || i + 1 > embedRange[1])) continue;
      const c = cells[i];
      if (!c || c.cell_type !== 'markdown') continue;
      const src = join(c.source);
      if (src.length > 65536) continue;
      try {
        const { html, hasMath } = markdownToHtml(src, c.attachments);
        if (UNSAFE_BATCH_HTML.test(html) || leavesOpen(html)) continue;
        batch.push({ i, html, hasMath });
      } catch { /* let per-cell renderCell() catch and show failedCell() */ }
    }
    if (batch.length < 2) return null;
    const joined = batch.map((b, k) => `<section data-nbv-b="${k}">${b.html}</section>`).join('');
    const frag = sanitizeFrag(joined, '');
    if (frag.children.length !== batch.length) return null;
    const out = new Map();
    for (let k = 0; k < batch.length; k++) {
      const node = frag.children[k];
      if (!node || node.tagName !== 'SECTION' || node.getAttribute('data-nbv-b') !== String(k)) return null;
      out.set(batch[k].i, { node, hasMath: batch[k].hasMath });
    }
    return out;
  }

  function renderMarkdown(el, src, ctx = {}, attachments, pre) {
    let hasMath;
    if (pre) {
      hasMath = pre.hasMath;
      while (pre.node.firstChild) el.append(pre.node.firstChild);
    } else {
      const parsed = markdownToHtml(src, attachments);
      hasMath = parsed.hasMath;
      const scope = newScope();
      el.classList.add(scope);
      el.append(sanitizeFrag(parsed.html, scope));
    }
    fixLinks(el, ctx);
    if (hasMath) typeset(el);
  }

  // Quick scan so plain Python notebooks without math don't wait on highlight.min.js or KaTeX before painting.
  function notebookNeeds(cells, lang) {
    let hljs = !/^(python|python3|ipython3?|py)$/.test(lang || '');
    let katex = false;
    const NON_PY_FENCE = /(?:```|~~~)\s*(?!python|python3|ipython3?|py\b)[a-z]/i;
    for (let i = 0; i < cells.length && !(hljs && katex); i++) {
      const c = cells[i];
      if (!c || typeof c !== 'object') continue;
      if (c.cell_type === 'markdown') {
        const src = join(c.source);
        if (!katex && MAYBE_MATH.test(src)) katex = true;
        if (!hljs && NON_PY_FENCE.test(src)) hljs = true;
      } else if (c.cell_type === 'code' && !katex && Array.isArray(c.outputs)) {
        for (const o of c.outputs) {
          if (o && o.data && typeof o.data === 'object' && ('text/latex' in o.data || 'text/markdown' in o.data)) { katex = true; break; }
        }
      }
    }
    return { hljs, katex };
  }

  // Math limits: one huge or deeply nested equation can freeze the tab, so oversize input is shown as text
  // and a notebook gets a fixed time budget for all of its equations.
  const MAX_MATH_CHARS = 4000;
  const MAX_MATH_DEPTH = 40;
  const MATH_BUDGET_MS = 4000;
  const MAX_MATH_COUNT = 2000; // each equation is about 30 DOM nodes, and layout cost is not in the time budget
  let mathMs = 0;       // time spent on equations so far in this notebook
  let mathStart = 0;    // start of the typeset call in progress, 0 when idle
  let mathCount = 0;    // equations rendered so far in this notebook

  function mathTooBig(tex) {
    if (tex.length > MAX_MATH_CHARS) return true;
    let depth = 0;
    for (const c of tex) {
      if (c === '{') { if (++depth > MAX_MATH_DEPTH) return true; } else if (c === '}') depth--;
    }
    return false;
  }

  // Syntax highlighting and math are only needed once a notebook is shown, so they load then (and stay cached).
  const loadedFiles = new Map();
  function loadFile(tag, attr, url, extra) {
    if (!loadedFiles.has(url)) {
      loadedFiles.set(url, new Promise(resolve => {
        const el = document.createElement(tag);
        Object.assign(el, extra);
        el[attr] = tag === 'script' ? trusted.createScriptURL(url) : url;
        el.onload = () => resolve(true);
        el.onerror = () => resolve(false); // the notebook still opens, just without that library
        document.head.append(el);
      }));
    }
    return loadedFiles.get(url);
  }

  let hljsPromise = null, katexPromise = null, katexPatched = false;
  function ensureRenderLibs() {
    const need = arguments[0] || { hljs: true, katex: true };
    const wait = [];
    if (need.hljs) {
      if (!hljsPromise) hljsPromise = loadFile('script', 'src', 'assets/vendor/highlight.min.js');
      wait.push(hljsPromise);
    }
    if (need.katex) {
      if (!katexPromise) {
        katexPromise = Promise.all([
          loadFile('link', 'href', 'assets/vendor/katex/katex.min.css', { rel: 'stylesheet' }),
          loadFile('script', 'src', 'assets/vendor/katex/katex.min.js').then(ok => ok && loadFile('script', 'src', 'assets/vendor/katex/auto-render.min.js')),
        ]).then(patchKatex);
      }
      wait.push(katexPromise);
    }
    return Promise.all(wait);
  }

  function patchKatex() {
    if (katexPatched || !(window.katex && katex.render)) return;
    katexPatched = true;
    const render = katex.render.bind(katex);
    katex.render = (tex, el, opts) => {
      const spent = mathMs + (mathStart ? performance.now() - mathStart : 0);
      if (spent > MATH_BUDGET_MS || ++mathCount > MAX_MATH_COUNT || mathTooBig(tex)) {
        el.textContent = tex;
        el.className = 'math-skipped';
        el.title = 'Equation too large to render here';
        return;
      }
      render(tex, el, opts);
    };
  }

  function typeset(el) {
    if (!window.renderMathInElement) return;
    mathStart = performance.now();
    try { typesetNow(el); } finally { mathMs += performance.now() - mathStart; mathStart = 0; }
  }

  function typesetNow(el) {
    renderMathInElement(el, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '\\[', right: '\\]', display: true },
        { left: '\\(', right: '\\)', display: false },
        { left: '$', right: '$', display: false },
        { left: '\\begin{equation}', right: '\\end{equation}', display: true },
        { left: '\\begin{equation*}', right: '\\end{equation*}', display: true },
        { left: '\\begin{align}', right: '\\end{align}', display: true },
        { left: '\\begin{align*}', right: '\\end{align*}', display: true },
        { left: '\\begin{gather}', right: '\\end{gather}', display: true },
        { left: '\\begin{gather*}', right: '\\end{gather*}', display: true },
      ],
      ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'],
      throwOnError: false,
      macros: katexMacros,
      globalGroup: true,
    });
  }

  const slug = s => s.toLowerCase().replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-');

  function jumpTo(id) {
    // Only a target inside a notebook or README counts, never one of the page's own ids.
    const name = id.startsWith(USER) ? id.slice(USER.length) : id;
    let t = document.getElementById(USER + name) || app.querySelector(`a[name="${CSS.escape(USER + name)}"]`);
    if (!t) {
      const want = name.toLowerCase();
      t = [...app.querySelectorAll('h1,h2,h3,h4,h5,h6')].find(h => {
        const txt = h.textContent.trim();
        return txt.replace(/\s+/g, '-').toLowerCase() === want || slug(txt) === want;
      });
    }
    if (t) t.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
  }

  // An image in a notebook calls the server named in its src the moment the page shows it, which hands that server the
  // reader's address and, in the Referer, the notebook they are reading. So every image from any other host is replaced
  // by a button that names the host, and the picture is fetched only if the reader asks for it.
  // The sanitizer parks every other src in data-nbv-src. A relative path means a file beside the notebook, so it is read
  // from the repo, or dropped when there is none (a local file): asking this site for it would tell the server its name.
  function guardMedia(el, ctx) {
    for (const m of el.querySelectorAll('[data-nbv-src]')) {
      let u = null;
      try { u = new URL(m.getAttribute('data-nbv-src'), (ctx && ctx.rawBase) || 'https://repo.invalid/'); } catch { /* not an address */ }
      m.removeAttribute('data-nbv-src');
      if (!u || u.hostname === 'repo.invalid' || m.hasAttribute('src')) continue;
      m.setAttribute(IMG_OK.test(u.hostname) ? 'src' : 'data-nbv-src', u.href);
    }
    for (const media of el.querySelectorAll('video,audio')) blockMedia(media);
    for (const img of el.querySelectorAll('img')) {
      if (img.dataset.imgGuard) continue;
      const src = img.getAttribute('src') || img.getAttribute('data-nbv-src');
      if (!src) continue;
      img.dataset.imgGuard = '1';
      let u;
      try { u = new URL(src, location.href); } catch { continue; }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;   // data: and blob: never leave the page
      img.referrerPolicy = 'no-referrer';
      if (IMG_OK.test(u.hostname)) { img.loading = 'lazy'; continue; }
      blockImage(img, u);
    }
  }

  // A blocked video or audio file becomes a link that names the host, so the content does not vanish without a word.
  // It opens in its own tab: the site's policy only plays media from GitHub or saved inside the notebook.
  function blockMedia(media) {
    if (media.hasAttribute('src') || media.querySelector('source[src]')) return;
    const parked = media.hasAttribute('data-nbv-src') ? media : media.querySelector('source[data-nbv-src]');
    if (!parked) return;
    let u;
    try { u = new URL(parked.getAttribute('data-nbv-src'), location.href); } catch { return; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
    const a = document.createElement('a');
    a.className = 'img-blocked';
    a.href = u.href;
    a.target = '_blank';
    a.rel = 'noopener';
    a.referrerPolicy = 'no-referrer';
    a.title = `Open this file from ${u.host} in a new tab? It will see your IP address.`;
    const host = document.createElement('span');
    host.textContent = `${media.tagName === 'VIDEO' ? 'Video' : 'Audio'} from ${u.host}`;
    const go = document.createElement('span');
    go.className = 'img-blocked-go';
    go.textContent = 'Open';
    a.append(host, ' ', go);
    media.replaceWith(a);
  }

  function blockImage(img, u) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'img-blocked';
    btn.title = `Load this image from ${u.host}? It will see your IP address.`;
    btn.setAttribute('aria-label', `Show the image from ${u.host}`);
    const host = document.createElement('span');
    host.textContent = `Image from ${u.host}`;
    const go = document.createElement('span');
    go.className = 'img-blocked-go';
    go.textContent = 'Show';
    btn.append(host, go);
    btn.addEventListener('click', () => {
      const out = new Image();
      out.alt = img.alt || '';
      out.referrerPolicy = 'no-referrer';
      out.loading = 'lazy';
      if (img.width) out.width = img.width;
      if (img.height) out.height = img.height;
      if (img.title) out.title = img.title;
      if (img.className) out.className = img.className;
      out.src = u.href;
      btn.replaceWith(out);
    });
    img.replaceWith(btn);
  }

  const jumpOnClick = a => {
    const id = a.getAttribute('href').slice(1);
    a.addEventListener('click', e => { e.preventDefault(); jumpTo(safeDecode(id)); });
  };

  // Links in an HTML output open in a new tab, except those to a place in the same notebook.
  function openLinksAway(el) {
    for (const a of el.querySelectorAll('a[href]')) {
      if (/^#(?!\/)/.test(a.getAttribute('href'))) { jumpOnClick(a); continue; }
      a.target = '_blank';
      a.rel = 'noopener';
    }
  }

  // Makes relative images and links in markdown point at the right place.
  function fixLinks(el, ctx) {
    guardMedia(el, ctx);

    el.querySelectorAll('a[href]').forEach(a => {
      const href = a.getAttribute('href');
      if (href.startsWith('#')) {
        jumpOnClick(a);
        return;
      }
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) {
        a.target = '_blank';
        a.rel = 'noopener';
        return;
      }
      if (ctx.owner) {
        const u = new URL(href, `https://repo.invalid/${ctx.dir ? enc(ctx.dir) + '/' : ''}`);
        const path = safeDecode(u.pathname.replace(/^\//, ''));
        if (isNbName(path)) {
          a.href = hashFor(ctx.owner, ctx.repo, 'blob', ctx.ref, path);
        } else {
          a.href = `https://github.com/${enc(ctx.owner)}/${enc(ctx.repo)}/blob/${enc(ctx.ref)}/${enc(path)}${u.hash}`;
          a.target = '_blank';
          a.rel = 'noopener';
        }
      } else if (ctx.rawBase) {
        try { a.href = new URL(href, ctx.rawBase).href; } catch { /* leave as is */ }
        a.target = '_blank';
        a.rel = 'noopener';
      }
    });
  }

  /* ---------- ANSI colors (tracebacks, colored logs) ---------- */

  function ansiToHtml(str) {
    if (!str.includes('\x1b')) return esc(str);
    const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
    const re = /\x1b\[([0-9;]*)([A-Za-z])/g;
    let fg = null, bg = null, bold = false, out = '', last = 0, m;

    const push = t => {
      if (!t) return;
      const st = [];
      if (fg) st.push(`color:var(--a-${fg})`);
      if (bg) st.push(`background:color-mix(in srgb,var(--a-${bg}) 28%,transparent)`);
      if (bold) st.push('font-weight:700');
      out += st.length ? `<span style="${st.join(';')}">${esc(t)}</span>` : esc(t);
    };

    while ((m = re.exec(str))) {
      push(str.slice(last, m.index));
      last = re.lastIndex;
      if (m[2] !== 'm') continue;
      const codes = m[1] === '' ? [0] : m[1].split(';').map(Number);
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i];
        if (c === 0) { fg = bg = null; bold = false; }
        else if (c === 1) bold = true;
        else if (c === 22) bold = false;
        else if (c >= 30 && c <= 37) fg = NAMES[c - 30];
        else if (c >= 90 && c <= 97) fg = NAMES[c - 90];
        else if (c === 39) fg = null;
        else if (c >= 40 && c <= 47) bg = NAMES[c - 40];
        else if (c >= 100 && c <= 107) bg = NAMES[c - 100];
        else if (c === 49) bg = null;
        else if (c === 38 || c === 48) i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
      }
    }
    push(str.slice(last));
    return out;
  }

  /* ---------- compare ---------- */

  const compareHash = (owner, repo, base, head, path) =>
    `#/compare/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(base)}...${encodeURIComponent(head)}/${enc(path)}`;
  const pullHash = (owner, repo, number, path) => `#/compare/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${number}/${enc(path)}`;
  const changesHash = (owner, repo, base, head, path) =>
    `#/compare/github/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/changes/${encodeURIComponent(base)}...${encodeURIComponent(head)}/${enc(path)}`;
  const shortRef = r => (FULL_SHA.test(r) ? r.slice(0, 7) : r);

  function parseCells(text, label) {
    if (text.length > BIG_NB) throw new ViewError('Too large to compare', `${label} is over ${fmtSize(BIG_NB)}. Open it on its own instead.`);
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new ViewError('Not a readable notebook', `${label} isn’t valid JSON, so it can’t be compared.`); }
    return normalize(parsed).cells;
  }

  async function fetchCells(owner, repo, ref, path) {
    let r;
    try {
      r = await githubText(owner, repo, ref, path, AbortSignal.timeout(60000));
    } catch (e) {
      if (e instanceof ViewError) throw e;
      throw new ViewError("Couldn’t load a version", e && e.name === 'TimeoutError' ? 'The server took too long to answer.' : 'The network request failed. Check your connection and try again.');
    }
    if (r.text == null) {
      if (r.status === 404) throw ghTextError(r, `Not found at ${shortRef(ref)}`, `The file ${path} doesn’t exist at “${ref}”, or that branch, tag or commit doesn’t exist. ${accessHint()}`, { token: true, access: true, missing: true });
      throw ghTextError(r);
    }
    return parseCells(r.text, shortRef(ref));
  }

  // GitHub's own comparison of two versions: the commit where they split, and what changed on `head` since then.
  const ghCompare = (owner, repo, base, head) =>
    gh(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);

  // What happened to `path` between the two versions, from that comparison: renamed, added, removed or nothing known.
  function fileChange(cmp, path) {
    const files = (cmp && Array.isArray(cmp.files) ? cmp.files : []).filter(f => f && typeof f.filename === 'string');
    const moved = files.find(f => f.status === 'renamed' && typeof f.previous_filename === 'string' && f.previous_filename && (f.filename === path || f.previous_filename === path));
    if (moved) return { status: 'renamed', from: moved.previous_filename, to: moved.filename };
    const hit = files.find(f => f.filename === path);
    return { status: hit ? hit.status : '' };
  }

  // The notebook at both versions. One that is missing at a version is looked up under its other name, which costs a
  // request only when a side comes back missing. If it was added or deleted in between, that side has no cells.
  // `cmp` is GitHub's comparison when the caller has it already: both versions are then commits GitHub just named, so
  // a file that is not there is known to be absent.
  async function fetchBoth(owner, repo, base, head, path, cmp) {
    const load = async (ref, p) => {
      try { return { cells: await fetchCells(owner, repo, ref, p), path: p }; }
      catch (err) { return { err, path: p }; }
    };
    let [a, b] = await Promise.all([load(base, path), load(head, path)]);
    if (!a.err && !b.err) return { a, b };
    const known = Boolean(cmp);
    if (!cmp) { try { cmp = await ghCompare(owner, repo, base, head); } catch { cmp = null; } }
    const change = fileChange(cmp, path);
    let note = '';
    if (change.status === 'renamed') {
      [a, b] = await Promise.all([a.err ? load(base, change.from) : a, b.err ? load(head, change.to) : b]);
      if (!a.err && !b.err) note = `Renamed from <code>${esc(change.from)}</code>${change.to === path ? '' : ` to <code>${esc(change.to)}</code>`} between these versions; comparing the same notebook.`;
    }
    const missing = side => Boolean(side.err && side.err.opts && side.err.opts.missing);
    if (missing(a) && !b.err && (known || change.status === 'added')) {
      a = { cells: [], path, absent: true };
      note = 'This notebook is new, so every cell counts as added.';
    } else if (missing(b) && !a.err && (known || change.status === 'removed')) {
      b = { cells: [], path, absent: true };
      note = 'This notebook was deleted, so every cell counts as removed.';
    }
    if (a.err) throw a.err;
    if (b.err) throw b.err;
    return { a, b, note };
  }

  // `view` is set when the two versions were worked out from a pull request or a pair of branches: the comparison they
  // came from, and how to name and link what is being shown.
  async function viewCompareGh(owner, repo, base, head, path, id, view = {}) {
    if (!base || !head || !path) throw new ViewError('Incomplete compare link', 'A compare link needs two versions and a notebook path.');
    showLoading('Fetching both versions');
    const { a, b, note } = await fetchBoth(owner, repo, base, head, path, view.cmp);
    if (stale(id)) return;
    const shown = b.absent ? { ref: base, path: a.path } : { ref: head, path: b.path };
    const name = shown.path.split('/').pop();
    const notebook = hashFor(owner, repo, 'blob', shown.ref, shown.path);
    const swap = a.absent || b.absent ? ''
      : a.path === b.path ? compareHash(owner, repo, head, base, b.path)
      : compareLinksHash(rawUrl(owner, repo, head, b.path), rawUrl(owner, repo, base, a.path));
    // Between two branches this page also shows what only `base` gained, as if `head` had undone it.
    const branches = !view.cmp && !FULL_SHA.test(base) && !FULL_SHA.test(head);
    renderDiff({
      note: [view.note, note].filter(Boolean).join(' '),
      title: name,
      crumbs: `<a href="#/">Home</a><span class="sep">/</span><a href="${notebook}">${esc(name)}</a><span class="sep">/</span><span aria-current="page">Compare</span>`,
      labelA: view.labelA || shortRef(base),
      labelB: view.labelB || shortRef(head),
      entries: nbvDiff.diffCells(a.cells, b.cells),
      shareUrl: location.origin + '/' + (view.hash || compareHash(owner, repo, base, head, path)).slice(2),
      links: (branches ? `<a class="btn" href="${changesHash(owner, repo, base, head, path)}" title="What ${esc(head)} changed, leaving out what changed on ${esc(base)} in the meantime">Only what changed on ${esc(clip(head, 20))}</a>` : '') +
        (swap ? `<a class="btn" href="${swap}">Swap versions</a>` : '') +
        `<a class="btn" href="${notebook}">Back to notebook</a>` +
        (view.link || `<a class="btn" href="https://github.com/${enc(owner)}/${enc(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}" target="_blank" rel="noopener">Commits on GitHub</a>`),
    });
  }

  const splitPoint = cmp => {
    const sha = cmp && cmp.merge_base_commit && cmp.merge_base_commit.sha;
    if (!FULL_SHA.test(sha || '')) throw new ViewError('No common starting point', 'GitHub found no commit that both versions share, so there is nothing to compare from.');
    return sha;
  };

  // What a pull request changes: its latest commit against the commit where it split from its base branch. Commits of a
  // pull request from a fork can be read through the repository it was opened on.
  async function viewComparePull(owner, repo, number, path, id) {
    if (!path) throw new ViewError('Incomplete compare link', 'A pull request link needs a notebook path.');
    showLoading('Looking up the pull request');
    let pr;
    try { pr = await gh(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`); } catch (err) {
      const status = err && err.opts && err.opts.status;
      if (status !== 403 && status !== 404) throw err;
      if (tokenOf()) return viewPullByCommits(owner, repo, number, path, id);
      throw new ViewError('Pull request not found', `${owner}/${repo} has no pull request #${number}, or it is private. ${accessHint()}`, { token: true, access: true });
    }
    if (stale(id)) return;
    const from = pr && pr.base, to = pr && pr.head;
    if (!from || !to || !FULL_SHA.test(to.sha || '')) throw new ViewError('Couldn’t read the pull request', 'GitHub’s answer had no commits in it. Try again in a moment.');
    // While it is open the base branch keeps moving. Once it is merged that branch contains the pull request, so the
    // commit GitHub recorded is the one to use.
    const cmp = await ghCompare(owner, repo, pr.state === 'open' ? from.ref : from.sha, to.sha);
    if (stale(id)) return;
    const base = splitPoint(cmp);
    const fork = !to.repo || !from.repo || to.repo.full_name !== from.repo.full_name;
    return viewCompareGh(owner, repo, base, to.sha, path, id, {
      cmp,
      hash: pullHash(owner, repo, number, path),
      labelA: `${from.ref} (${shortRef(base)})`,
      labelB: `${fork && to.label ? to.label : to.ref} (${shortRef(to.sha)})`,
      note: `What pull request #${number} changes, leaving out anything merged into <code>${esc(from.ref)}</code> since it started.`,
      link: `<a class="btn" href="https://github.com/${enc(owner)}/${enc(repo)}/pull/${number}" target="_blank" rel="noopener">Pull request on GitHub</a>`,
    });
  }

  // A read-only sign-in may read a private repository's contents but not its pull requests. The commits of a pull request
  // count as contents, so it can still be compared; the branch it targets is unknown and taken to be the default one.
  async function viewPullByCommits(owner, repo, number, path, id) {
    let cmp;
    try { cmp = await ghCompare(owner, repo, 'HEAD', `refs/pull/${number}/head`); } catch (err) {
      if (!(err && err.opts && err.opts.status === 404)) throw err;
      throw new ViewError('Pull request not found', `${owner}/${repo} has no pull request #${number}, or nbview can’t see it. ${accessHint()}`, { token: true, access: true });
    }
    if (stale(id)) return;
    const commits = Array.isArray(cmp.commits) ? cmp.commits : [];
    if (!commits.length || commits.length !== cmp.total_commits) {
      throw new ViewError('Couldn’t work out this pull request', commits.length
        ? 'It has more commits than GitHub lists at once, and your sign-in can read the repository’s files but not its pull requests.'
        : 'It is already merged, and your sign-in can read the repository’s files but not its pull requests, so nbview can’t tell where it started. Compare two commits from the notebook’s page instead.');
    }
    const base = splitPoint(cmp), head = commits[commits.length - 1].sha;
    return viewCompareGh(owner, repo, base, head, path, id, {
      cmp,
      hash: pullHash(owner, repo, number, path),
      labelA: `default branch (${shortRef(base)})`,
      labelB: `#${number} (${shortRef(head)})`,
      note: `What pull request #${number} changes since it split from the default branch. Your sign-in can’t read which branch it targets, so if that is another one, this shows more than the pull request does.`,
      link: `<a class="btn" href="https://github.com/${enc(owner)}/${enc(repo)}/pull/${number}" target="_blank" rel="noopener">Pull request on GitHub</a>`,
    });
  }

  // The same for two branches: only what `head` changed since it split from `base`.
  async function viewCompareChanges(owner, repo, base, head, path, id) {
    if (!base || !head || !path) throw new ViewError('Incomplete compare link', 'A compare link needs two versions and a notebook path.');
    showLoading('Finding where the versions split');
    const cmp = await ghCompare(owner, repo, base, head);
    if (stale(id)) return;
    const start = splitPoint(cmp);
    // The last commit listed is the tip of `head`. Long lists come in pages, and then the name itself is used.
    const commits = Array.isArray(cmp.commits) ? cmp.commits : [];
    const last = commits.length && commits.length === cmp.total_commits ? commits[commits.length - 1].sha : cmp.total_commits === 0 ? start : '';
    return viewCompareGh(owner, repo, start, last || head, path, id, {
      cmp,
      hash: changesHash(owner, repo, base, head, path),
      labelA: `${shortRef(base)} (${shortRef(start)})`,
      labelB: last && last !== head ? `${shortRef(head)} (${shortRef(last)})` : shortRef(head),
      note: `What changed on <code>${esc(shortRef(head))}</code> since it split from <code>${esc(shortRef(base))}</code>.`,
      link: `<a class="btn" href="${compareHash(owner, repo, base, head, path)}">Compare the two as they are now</a>` +
        `<a class="btn" href="https://github.com/${enc(owner)}/${enc(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}" target="_blank" rel="noopener">Commits on GitHub</a>`,
    });
  }

  let compareSeed = null; // a notebook handed over from its page to the Compare page: { file } or { link }
  const GH_OWNER = /^[A-Za-z0-9-]+$/;
  const GH_REPO = /^[A-Za-z0-9_.-]+$/;
  const rawUrl = (owner, repo, ref, path) => `${RAW}/${enc(owner)}/${enc(repo)}/${enc(ref)}/${enc(path)}`;
  const compareLinksHash = (a, b) => `#/compare/links/${encodeURIComponent(a)}/${encodeURIComponent(b)}`;
  const RAW_GH = /^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/;
  const parseRawGithub = url => {
    const m = String(url).match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+?)(?:[?#].*)?$/i);
    return m ? { owner: safeDecode(m[1]), repo: safeDecode(m[2]), ref: safeDecode(m[3]), path: safeDecode(m[4]) } : null;
  };

  // Turns what someone typed (GitHub link, raw link, owner/repo/path.ipynb or any notebook URL) into a fetchable http(s) URL.
  function notebookUrl(input) {
    const text = String(input || '').trim();
    if (!text) throw new ViewError('A link is missing', 'Enter a notebook link, or owner/repo/path/to/notebook.ipynb, for both notebooks.');
    let m = text.match(/^([^/\s:]+)\/([^/\s:]+)\/(.+\.ipynb)$/i);
    if (m && GH_OWNER.test(m[1]) && GH_REPO.test(m[2]) && !/^(blob|tree)\//.test(m[3])) return rawUrl(m[1], m[2], 'HEAD', safeDecode(m[3]));
    if ((/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && !/^https?:/i.test(text)) || /^(javascript|data|file|vbscript):/i.test(text)) {
      throw new ViewError("That link can’t be used", `“${clip(text, 80)}” isn’t a GitHub notebook link or an http(s) link to an .ipynb file.`);
    }
    m = text.match(/^(?:https?:\/\/)?gist\.github\.com\/(?:[^/]+\/)?([0-9a-f]+)\/([0-9a-f]{40})(?:[/?#].*)?$/i);
    if (m) return `gist:${m[1]}@${m[2]}`;
    const hash = parseInput(text);
    const parts = hash ? hash.replace(/^#\//, '').split('/').map(safeDecode) : [];
    if (parts[0] === 'github') {
      const [, owner, repo, kind, ref, ...rest] = parts;
      const path = rest.join('/');
      if (kind === 'blob' && ref && isNbName(path)) return rawUrl(owner, repo, ref, path);
      throw new ViewError('That is not a notebook link', `“${clip(text, 80)}” points to a repo or folder. Use a link to one .ipynb file, or owner/repo/path/to/notebook.ipynb.`);
    }
    if (parts[0] === 'gist' && parts[1]) return `gist:${parts[1]}`;
    if (parts[0] === 'url' && /^https?:\/\//i.test(parts[1] || '')) return parts[1];
    throw new ViewError("That link can’t be used", `“${clip(text, 80)}” isn’t a GitHub notebook link or an http(s) link to an .ipynb file.`);
  }

  const GIST_SRC = /^gist:([0-9a-f]+)(?:@([0-9a-f]{7,40}))?$/i;

  const labelOf = url => {
    const g = url.match(GIST_SRC);
    if (g) return `gist ${g[1].slice(0, 7)}${g[2] ? '@' + g[2].slice(0, 7) : ''}`;
    const m = url.match(RAW_GH);
    if (m) return `${safeDecode(m[1])}/${safeDecode(m[2])}@${safeDecode(m[3])}`;
    try { const u = new URL(url); return `${u.host}${u.pathname.length > 40 ? '/...' + u.pathname.slice(-30) : u.pathname}`; } catch { return clip(url, 40); }
  };
  const fileNameOf = url => { try { return safeDecode(new URL(url).pathname.split('/').pop()) || 'notebook.ipynb'; } catch { return 'notebook.ipynb'; } };
  const openLinkOf = url => {
    const m = url.match(RAW_GH);
    return m ? hashFor(safeDecode(m[1]), safeDecode(m[2]), 'blob', safeDecode(m[3]), safeDecode(m[4])) : null;
  };

  // A gist source ("gist:ID" or "gist:ID@revision") becomes the raw URL of its first notebook, via the GitHub API.
  async function resolveSource(src) {
    const g = src.match(GIST_SRC);
    if (!g) return { url: src, name: fileNameOf(src), label: labelOf(src) };
    const data = await gh(`/gists/${encodeURIComponent(g[1])}${g[2] ? '/' + g[2] : ''}`);
    const file = Object.values((data && data.files) || {}).find(f => f && isNbName(String(f.filename)) && typeof f.raw_url === 'string');
    if (!file) throw new ViewError('No notebook in this gist', `${labelOf(src)} doesn’t contain an .ipynb file.`);
    return { url: file.raw_url, name: file.filename, label: labelOf(src) };
  }

  async function fetchUrlCells(url, labelOverride) {
    const label = labelOverride || labelOf(url);
    if (!/^https?:\/\//i.test(url)) throw new ViewError('Unsupported link', 'Only http and https notebook links can be compared.');
    refuseDrive(url);
    const gh = parseRawGithub(url);
    if (gh) {
      let r;
      try {
        r = await githubText(gh.owner, gh.repo, gh.ref, gh.path, AbortSignal.timeout(60000));
      } catch (e) {
        if (e instanceof ViewError) throw e;
        throw new ViewError(`Couldn’t load ${label}`, e && e.name === 'TimeoutError' ? 'The server took too long to answer.' : 'The network request failed. Check your connection and try again.');
      }
      if (r.text == null) {
        if (r.status === 404) throw ghTextError(r, `Not found: ${label}`, `Check the link, branch and path. ${accessHint()}`, { token: true, access: true });
        throw ghTextError(r);
      }
      return parseCells(r.text, label);
    }
    let res;
    try {
      res = await fetch(secureUrl(url), { signal: AbortSignal.timeout(60000) });
    } catch (e) {
      throw new ViewError(`Couldn’t load ${label}`, e && e.name === 'TimeoutError' ? 'The server took too long to answer.'
        : "The site hosting this file doesn’t let other pages read it (CORS). GitHub, GitLab raw and gist raw links work.");
    }
    if (res.status === 404) throw new ViewError(`Not found: ${label}`, 'Check the link, branch and path.');
    if (!res.ok) throw new ViewError(`Request failed (${res.status})`, `${label} could not be loaded. Try again in a moment.`);
    return parseCells(await res.text(), label);
  }

  async function viewCompareLinks(urlA, urlB, id) {
    showLoading('Fetching both notebooks');
    const [srcA, srcB] = await Promise.all([resolveSource(urlA), resolveSource(urlB)]);
    if (stale(id)) return;
    const [a, b] = await Promise.all([fetchUrlCells(srcA.url, srcA.label), fetchUrlCells(srcB.url, srcB.label)]);
    if (stale(id)) return;
    const nameA = srcA.name, nameB = srcB.name;
    const open = (src, word) => { const h = openLinkOf(src.url); return h ? `<a class="btn" href="${h}">Open ${word}</a>` : `<a class="btn" href="#/url/${encodeURIComponent(src.url)}">Open ${word}</a>`; };
    renderDiff({
      title: nameA === nameB ? nameA : `${nameA} and ${nameB}`,
      crumbs: '<a href="#/">Home</a><span class="sep">/</span><a href="#/compare">Compare</a><span class="sep">/</span><span aria-current="page">Two notebooks</span>',
      labelA: srcA.label,
      labelB: srcB.label,
      entries: nbvDiff.diffCells(a, b),
      links: `<a class="btn" href="${compareLinksHash(urlB, urlA)}">Swap sides</a>${open(srcA, 'original')}${open(srcB, 'modified')}<a class="btn" href="#/compare">New comparison</a>`,
    });
  }

  // Pick two notebooks: local files (never leave the browser), two links, or one of each.
  function viewComparePick() {
    document.title = 'Compare notebooks | nbview';
    const picks = { a: null, b: null, mixed: null };
    // A file has no address, so a diff with a file on either side swaps in place instead of linking to a new order.
    const fileDiffLinks = '<button class="btn" id="d-swap-sides" type="button">Swap sides</button><a class="btn" href="#/compare">New comparison</a>';
    const slot = (key, label) => `
      <label class="drop compare-slot" id="slot-${key}">
        <strong>${label}</strong>
        <span class="muted" id="name-${key}">Choose or drop an .ipynb file</span>
        <input type="file" id="file-${key}" accept=".ipynb,application/json" hidden>
      </label>`;
    setHtml(app, `
      <div class="page">
        <nav class="crumbs"><a href="#/">Home</a><span class="sep">/</span><span aria-current="page">Compare</span></nav>
        <header class="page-head"><h1>Compare two notebooks</h1></header>
        <div class="toolbar compare-modes">
          <button class="btn" id="mode-links" type="button" aria-pressed="true">Two links</button>
          <button class="btn" id="mode-files" type="button" aria-pressed="false">Two files</button>
          <button class="btn" id="mode-mixed" type="button" aria-pressed="false">One of each</button>
        </div>
        <section id="panel-links">
          <p class="hint">Paste a link to each notebook, or <code>owner/repo/path/to/notebook.ipynb</code>. They can be in different repos or branches. Private repos work when a GitHub token with access to them is saved.</p>
          <form id="links-form" class="compare-links">
            <label for="link-a">Original</label>
            <input id="link-a" type="text" placeholder="https://github.com/owner/repo/blob/main/notebook.ipynb" autocomplete="off" spellcheck="false">
            <label for="link-b">Modified</label>
            <input id="link-b" type="text" placeholder="owner/other-repo/notebooks/notebook.ipynb" autocomplete="off" spellcheck="false">
            <div class="toolbar compare-go"><button class="btn primary" type="submit">Compare</button></div>
          </form>
        </section>
        <section id="panel-files" hidden>
          <p class="hint">Pick or drop two <code>.ipynb</code> files to see which cells were added, removed or changed. The files stay in your browser.</p>
          <div class="compare-slots">${slot('a', 'Original')}${slot('b', 'Modified')}</div>
          <div class="toolbar compare-go"><button class="btn primary" id="compare-go" type="button" disabled>Compare</button></div>
        </section>
        <section id="panel-mixed" hidden>
          <p class="hint">Paste a link to one notebook and choose the other from your disk. The link is the original and the file is the modified version; <strong>Swap sides</strong> on the diff flips them. The file stays in your browser, so this comparison has no link to share.</p>
          <form id="mixed-form" class="compare-mixed">
            <div class="compare-links">
              <label for="link-mixed">Original (link)</label>
              <input id="link-mixed" type="text" placeholder="https://github.com/owner/repo/blob/main/notebook.ipynb" autocomplete="off" spellcheck="false">
            </div>
            ${slot('mixed', 'Modified (file)')}
            <div class="toolbar compare-go"><button class="btn primary" id="compare-mixed" type="submit">Compare</button></div>
          </form>
        </section>
        <p class="hint form-error" id="compare-msg" role="alert" hidden></p>
      </div>`);
    const modes = ['links', 'files', 'mixed'];
    const setMode = mode => {
      for (const m of modes) {
        document.getElementById(`panel-${m}`).hidden = m !== mode;
        document.getElementById(`mode-${m}`).setAttribute('aria-pressed', String(m === mode));
      }
      document.getElementById('compare-msg').hidden = true;
    };
    for (const m of modes) document.getElementById(`mode-${m}`).addEventListener('click', () => setMode(m));
    const msg = document.getElementById('compare-msg');
    document.getElementById('links-form').addEventListener('submit', e => {
      e.preventDefault();
      try {
        const a = notebookUrl(document.getElementById('link-a').value), b = notebookUrl(document.getElementById('link-b').value);
        msg.hidden = true;
        location.hash = compareLinksHash(a, b);
      } catch (err) {
        msg.textContent = err.detail || err.message;
        msg.hidden = false;
      }
    });
    const go = document.getElementById('compare-go');
    const take = (key, file) => {
      if (!file) return;
      picks[key] = file;
      document.getElementById(`name-${key}`).textContent = `${file.name} (${fmtSize(file.size)})`;
      go.disabled = !(picks.a && picks.b);
    };
    for (const key of ['a', 'b', 'mixed']) {
      const slotEl = document.getElementById(`slot-${key}`);
      document.getElementById(`file-${key}`).addEventListener('change', e => take(key, e.target.files[0]));
      slotEl.addEventListener('dragover', e => { e.preventDefault(); slotEl.classList.add('over'); });
      slotEl.addEventListener('dragleave', () => slotEl.classList.remove('over'));
      slotEl.addEventListener('drop', e => { e.preventDefault(); slotEl.classList.remove('over'); take(key, e.dataTransfer.files[0]); });
    }
    const seed = compareSeed;
    compareSeed = null;
    if (seed && seed.file) { setMode('files'); take('a', seed.file); }
    else if (seed && seed.link) { document.getElementById('link-a').value = seed.link; document.getElementById('link-b').focus(); }
    go.addEventListener('click', async () => {
      msg.hidden = true;
      try {
        const [textA, textB] = await Promise.all([picks.a.text(), picks.b.text()]);
        const fromA = { cells: parseCells(textA, picks.a.name), label: picks.a.name, name: picks.a.name };
        const fromB = { cells: parseCells(textB, picks.b.name), label: picks.b.name, name: picks.b.name };
        // Local files have no address either, so Swap re-renders in place instead of linking.
        const draw = (a, b) => {
          renderDiff({
            title: a.name === b.name ? a.name : `${a.name} and ${b.name}`,
            crumbs: '<a href="#/">Home</a><span class="sep">/</span><span aria-current="page">Compare</span>',
            labelA: a.label,
            labelB: b.label,
            entries: nbvDiff.diffCells(a.cells, b.cells),
            links: fileDiffLinks,
          });
          document.getElementById('d-swap-sides').addEventListener('click', () => draw(b, a));
        };
        draw(fromA, fromB);
      } catch (e) {
        msg.textContent = e.detail || e.message;
        msg.hidden = false;
      }
    });
    document.getElementById('mixed-form').addEventListener('submit', async e => {
      e.preventDefault();
      msg.hidden = true;
      try {
        if (!picks.mixed) throw new ViewError('A file is missing', 'Choose or drop an .ipynb file for the modified notebook.');
        const input = document.getElementById('link-mixed').value;
        if (!String(input).trim()) throw new ViewError('A link is missing', 'Paste a notebook link, or owner/repo/path/to/notebook.ipynb, for the original.');
        const src = await resolveSource(notebookUrl(input));
        const [cellsA, textB] = await Promise.all([fetchUrlCells(src.url, src.label), picks.mixed.text()]);
        const cellsB = parseCells(textB, picks.mixed.name);
        const fromLink = { cells: cellsA, label: src.label, name: src.name };
        const fromFile = { cells: cellsB, label: picks.mixed.name, name: picks.mixed.name };
        // One side is a file, so neither order can go in the address. Swap re-renders in place instead of linking.
        const draw = (a, b) => {
          renderDiff({
            title: a.name === b.name ? a.name : `${a.name} and ${b.name}`,
            crumbs: '<a href="#/">Home</a><span class="sep">/</span><span aria-current="page">Compare</span>',
            labelA: a.label,
            labelB: b.label,
            entries: nbvDiff.diffCells(a.cells, b.cells),
            links: fileDiffLinks,
          });
          document.getElementById('d-swap-sides').addEventListener('click', () => draw(b, a));
        };
        draw(fromLink, fromFile);
      } catch (e) {
        msg.textContent = e.detail || e.message;
        msg.hidden = false;
      }
    });
  }

  /* diff rendering: every piece of notebook text goes in with textContent, never as HTML */

  const mk = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const KIND_LABEL = { added: 'Added', removed: 'Removed', modified: 'Modified', moved: 'Moved', same: 'Output changed' };
  const TYPE_LABEL = { code: 'Code cell', markdown: 'Markdown cell', raw: 'Raw cell' };
  const FOLD_AFTER = 8; // equal lines in a row before the middle is folded away
  const FOLD_KEEP = 3;

  // Gives each line its number in the old (o) and new (n) text, like GitHub's diff gutters.
  function numberLines(lines) {
    let o = 0, n = 0;
    for (const l of lines) {
      l.o = l.t === 'add' ? 0 : ++o;
      l.n = l.t === 'del' ? 0 : ++n;
    }
    return lines;
  }

  // where: 'u' = one column (both numbers), 'l' / 'r' = left or right side of the side-by-side view.
  function diffLine(line, where) {
    const row = mk('div', `dline ${line.t}`);
    const num = where === 'l' ? line.o : where === 'r' ? line.n : null;
    if (where === 'u') {
      row.append(mk('span', 'dnum', line.o || ''), mk('span', 'dnum', line.n || ''));
    } else {
      row.append(mk('span', 'dnum', num || ''));
    }
    for (const n of row.querySelectorAll('.dnum')) n.setAttribute('aria-hidden', 'true');
    row.append(mk('span', 'dsign', line.t === 'add' ? '+' : line.t === 'del' ? '-' : ' '));
    if (line.t !== 'eq') row.lastChild.setAttribute('aria-hidden', 'true');
    if (line.t !== 'eq') row.append(mk('span', 'sr-only', line.t === 'add' ? 'added: ' : 'removed: '));
    const text = mk('span', 'dtext');
    if (line.parts) {
      for (const part of line.parts) {
        if (part.t === 'chg') text.append(mk('span', 'dw', part.text));
        else text.append(document.createTextNode(part.text));
      }
    } else text.textContent = line.text === '' ? ' ' : line.text;
    row.append(text);
    return row;
  }

  // Lines for one-column view; long runs of unchanged lines fold into a button.
  function unifiedBody(lines) {
    const box = mk('div', 'dunified');
    for (let i = 0; i < lines.length;) {
      let j = i;
      if (lines[i].t === 'eq') {
        while (j < lines.length && lines[j].t === 'eq') j++;
        const run = lines.slice(i, j);
        if (run.length > FOLD_AFTER) {
          run.slice(0, FOLD_KEEP).forEach(l => box.append(diffLine(l, 'u')));
          const hidden = run.slice(FOLD_KEEP, run.length - FOLD_KEEP);
          const btn = mk('button', 'dfold', `Show ${hidden.length} unchanged lines`);
          btn.type = 'button';
          btn.addEventListener('click', () => { btn.replaceWith(...hidden.map(l => diffLine(l, 'u'))); });
          box.append(btn);
          run.slice(run.length - FOLD_KEEP).forEach(l => box.append(diffLine(l, 'u')));
        } else run.forEach(l => box.append(diffLine(l, 'u')));
      } else {
        while (j < lines.length && lines[j].t !== 'eq') j++;
        lines.slice(i, j).forEach(l => box.append(diffLine(l, 'u')));
      }
      i = j;
    }
    return box;
  }

  // Pairs removed and added lines side by side.
  function splitRows(lines) {
    const rows = [];
    for (let i = 0; i < lines.length;) {
      if (lines[i].t === 'eq') { rows.push({ l: lines[i], r: lines[i] }); i++; continue; }
      const dels = [], adds = [];
      while (i < lines.length && lines[i].t === 'del') dels.push(lines[i++]);
      while (i < lines.length && lines[i].t === 'add') adds.push(lines[i++]);
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) rows.push({ l: dels[k] || null, r: adds[k] || null });
    }
    return rows;
  }

  function splitBody(lines) {
    const box = mk('div', 'dsplit');
    const cell = (line, side) => (line ? diffLine(line, side) : mk('div', `dline empty ${side}`));
    const put = row => { box.append(cell(row.l, 'l'), cell(row.r, 'r')); };
    const all = splitRows(lines);
    for (let i = 0; i < all.length;) {
      let j = i;
      if (all[i].l && all[i].l === all[i].r) {
        while (j < all.length && all[j].l && all[j].l === all[j].r) j++;
        const run = all.slice(i, j);
        if (run.length > FOLD_AFTER) {
          run.slice(0, FOLD_KEEP).forEach(put);
          const hidden = run.slice(FOLD_KEEP, run.length - FOLD_KEEP);
          const btn = mk('button', 'dfold', `Show ${hidden.length} unchanged lines`);
          btn.type = 'button';
          btn.addEventListener('click', () => {
            const frag = document.createDocumentFragment();
            for (const row of hidden) frag.append(cell(row.l, 'l'), cell(row.r, 'r'));
            btn.replaceWith(frag);
          });
          box.append(btn);
          run.slice(run.length - FOLD_KEEP).forEach(put);
        } else run.forEach(put);
      } else {
        while (j < all.length && !(all[j].l && all[j].l === all[j].r)) j++;
        all.slice(i, j).forEach(put);
      }
      i = j;
    }
    return box;
  }

  const textLines = (text, t) => (text === '' ? [] : numberLines(text.split('\n').map(x => ({ t, text: x }))));

  function renderDiff(d) {
    count('compare');
    const entries = d.entries;
    const sum = nbvDiff.summarize(entries);
    const saved = store.get('nbv.diffLayout');
    const state = { layout: saved === 'split' ? 'split' : 'unified', outputs: false };

    document.title = `Compare ${d.title} | nbview`;
    setHtml(app, `
      <article class="nb diffview">
        <nav class="crumbs">${d.crumbs}</nav>
        <header class="nb-head">
          <h1 class="nb-title">${esc(d.title).replace(/([_.-])/g, '$1<wbr>')}</h1>
          <div class="toolbar">
            <button class="btn" id="d-unified" type="button" aria-pressed="false">Unified</button>
            <button class="btn" id="d-split" type="button" aria-pressed="false">Side by side</button>
            <button class="btn" id="d-outputs" type="button" aria-pressed="false" title="Show or hide output changes (press o)">Show output changes</button>
            <button class="btn" id="d-expand" type="button">Expand unchanged</button>
            <button class="btn" id="d-prev" type="button" title="Previous change (press k)">Previous change</button>
            <button class="btn" id="d-next" type="button" title="Next change (press j)">Next change</button>
            <button class="btn" id="d-export-html" type="button">Export HTML</button>
            ${d.shareUrl ? '<button class="btn" id="d-copy-link" type="button">Copy link</button>' : ''}
            ${d.links || ''}
          </div>
          <p class="nb-meta"><span class="dlabels"></span><span id="d-summary"></span><span id="d-pos" aria-live="polite"></span></p>
          ${d.note ? `<p class="hint">${d.note}</p>` : ''}
        </header>
        <div id="d-body" class="diff"></div>
      </article>`);
    const labels = app.querySelector('.dlabels');
    labels.append(mk('span', 'dl-del', d.labelA), document.createTextNode(' to '), mk('span', 'dl-add', d.labelB));

    const body = document.getElementById('d-body');
    let changes = [], at = -1;

    const isChange = e => e.kind !== 'same' || (state.outputs && e.outputsChanged);

    const sourceLines = e => (e.kind === 'added' ? textLines(e.b.text, 'add') : e.kind === 'removed' ? textLines(e.a.text, 'del') : e.kind === 'modified' || e.kind === 'moved' ? e.lines : []);
    const outputLinesOf = e => {
      if (e.kind === 'added') return textLines(e.b.outputs, 'add');
      if (e.kind === 'removed') return textLines(e.a.outputs, 'del');
      return e.outputsChanged ? e.outputLines : [];
    };
    const draw = lines => (state.layout === 'split' ? splitBody(numberLines(lines)) : unifiedBody(numberLines(lines)));

    const imgSrc = img => (img.mime === 'image/svg+xml'
      ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(img.data)}`
      : `data:${img.mime};base64,${img.data}`);

    const loadImgEl = src => new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('image failed'));
      im.src = src;
    });

    const MAX_DIFF_DIM = 2048;

    // Zero-dependency pixel-by-pixel diff on a canvas, highlighting changed pixels in magenta.
    async function paintPixelDiff(oldSrc, newSrc, host) {
      host.textContent = 'Computing pixel diff...';
      try {
        const [a, b] = await Promise.all([loadImgEl(oldSrc), loadImgEl(newSrc)]);
        const aw = a.naturalWidth || a.width || 1, ah = a.naturalHeight || a.height || 1;
        const bw = b.naturalWidth || b.width || 1, bh = b.naturalHeight || b.height || 1;
        const maxW = Math.max(aw, bw), maxH = Math.max(ah, bh);
        const scale = Math.min(1, MAX_DIFF_DIM / Math.max(maxW, maxH));
        const w = Math.max(1, Math.round(maxW * scale));
        const h = Math.max(1, Math.round(maxH * scale));
        const readPixels = (im, iw, ih) => {
          const c = document.createElement('canvas');
          c.width = w; c.height = h;
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(im, 0, 0, Math.max(1, Math.round(iw * scale)), Math.max(1, Math.round(ih * scale)));
          return ctx.getImageData(0, 0, w, h).data;
        };
        const da = readPixels(a, aw, ah);
        const db = readPixels(b, bw, bh);
        const out = document.createElement('canvas');
        out.width = w; out.height = h;
        const ctx = out.getContext('2d');
        const imgData = ctx.createImageData(w, h);
        const dst = imgData.data;
        const total = w * h;
        const da32 = new Uint32Array(da.buffer, da.byteOffset, total);
        const db32 = new Uint32Array(db.buffer, db.byteOffset, total);
        let diff = 0;
        for (let p = 0, i = 0; p < total; p++, i += 4) {
          if (da32[p] !== db32[p] && (Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]) + Math.abs(da[i + 3] - db[i + 3])) > 12) {
            diff++;
            dst[i] = 224; dst[i + 1] = 36; dst[i + 2] = 122; dst[i + 3] = 255;
          } else {
            const g = (255 - (255 - (db[i] * 0.299 + db[i + 1] * 0.587 + db[i + 2] * 0.114)) * 0.22 + 0.5) | 0;
            dst[i] = g; dst[i + 1] = g; dst[i + 2] = g; dst[i + 3] = 255;
          }
        }
        ctx.putImageData(imgData, 0, 0);
        const pct = ((diff / total) * 100).toFixed(diff && diff / total < 0.001 ? 3 : 1);
        const sizeNote = aw !== bw || ah !== bh ? ` · sizes differ (${aw} x ${ah} vs ${bw} x ${bh})` : '';
        const info = mk('p', 'imgmeta', (diff ? `${diff.toLocaleString()} pixel${diff === 1 ? '' : 's'} differ (${pct}%)` : 'No pixel differences') + sizeNote);
        host.replaceChildren(out, info);
      } catch {
        host.textContent = 'Couldn’t compute a pixel diff for these images.';
      }
    }

    // A changed plot is the thing output review is for, so images are shown rather than described as text.
    const sideBySide = e => {
      const oldImgs = (e.a && e.a.images) || [], newImgs = (e.b && e.b.images) || [];
      if (!oldImgs.length && !newImgs.length) return null;
      const side = mk('div', 'imgdiff');
      for (const [list, cls, label] of [[oldImgs, 'old', 'before'], [newImgs, 'new', 'after']]) {
        const fig = mk('figure', `imgside ${cls}`);
        fig.append(mk('figcaption', 'imgside-head', label));
        if (!list.length) fig.append(mk('p', 'muted', 'no image on this side'));
        for (const img of list) {
          const el = document.createElement('img');
          el.loading = 'lazy';
          el.alt = `${label} image output`;
          el.src = imgSrc(img);
          const meta = mk('span', 'imgmeta', '');
          el.addEventListener('load', () => { meta.textContent = `${el.naturalWidth} x ${el.naturalHeight}`; });
          fig.append(el, meta);
        }
        side.append(fig);
      }
      if (!oldImgs.length || !newImgs.length) return side;

      const box = mk('div', 'imgdiff-wrap');
      const modes = mk('div', 'imgdiff-modes');
      const sliderBox = mk('div', 'imgdiff-slider');
      sliderBox.hidden = true;
      const pixelBox = mk('div', 'imgdiff-canvas');
      pixelBox.hidden = true;
      let sliderBuilt = false, pixelBuilt = false;

      const pairs = Math.min(oldImgs.length, newImgs.length);
      const buildSlider = () => {
        if (sliderBuilt) return;
        sliderBuilt = true;
        for (let i = 0; i < pairs; i++) {
          const card = mk('div', 'slider-pair');
          const stage = mk('div', 'slider-stage');
          stage.style.setProperty('--split', '50%');
          const after = document.createElement('img');
          after.alt = 'after image output';
          after.src = imgSrc(newImgs[i]);
          const beforeWrap = mk('div', 'slider-before');
          const before = document.createElement('img');
          before.alt = 'before image output';
          before.src = imgSrc(oldImgs[i]);
          beforeWrap.append(before);
          const line = mk('div', 'slider-line');
          stage.append(after, beforeWrap, line);
          const range = document.createElement('input');
          range.type = 'range';
          range.min = '0';
          range.max = '100';
          range.value = '50';
          range.className = 'slider-range';
          range.setAttribute('aria-label', 'Slide between before and after images');
          range.addEventListener('input', () => stage.style.setProperty('--split', range.value + '%'));
          const cap = mk('div', 'slider-labels');
          cap.append(mk('span', 'dl-del', 'before'), mk('span', 'dl-add', 'after'));
          card.append(stage, range, cap);
          sliderBox.append(card);
        }
      };

      const buildPixel = () => {
        if (pixelBuilt) return;
        pixelBuilt = true;
        for (let i = 0; i < pairs; i++) {
          const slot = mk('div', 'pixel-pair');
          pixelBox.append(slot);
          paintPixelDiff(imgSrc(oldImgs[i]), imgSrc(newImgs[i]), slot);
        }
      };

      const btns = [
        ['side', 'Side by side'],
        ['slider', 'Slider'],
        ['pixel', 'Pixel diff'],
      ].map(([key, label]) => {
        const b = mk('button', 'btn out-btn', label);
        b.type = 'button';
        b.dataset.imgMode = key;
        b.setAttribute('aria-pressed', String(key === 'side'));
        b.addEventListener('click', () => {
          for (const x of btns) x.setAttribute('aria-pressed', String(x === b));
          side.hidden = key !== 'side';
          sliderBox.hidden = key !== 'slider';
          pixelBox.hidden = key !== 'pixel';
          if (key === 'slider') buildSlider();
          if (key === 'pixel') buildPixel();
        });
        modes.append(b);
        return b;
      });

      box.append(modes, side, sliderBox, pixelBox);
      return box;
    };

    const changeBox = e => {
      const box = mk('section', `dcell dcell-${e.kind}`);
      box.dataset.change = '1';
      box.tabIndex = -1;
      const head = mk('header', 'dcell-head');
      const badge = KIND_LABEL[e.kind] + (e.kind === 'moved' && e.a.text !== e.b.text ? ' and modified' : '');
      head.append(mk('span', `dbadge ${e.kind}`, badge), mk('span', 'dtype', TYPE_LABEL[(e.b || e.a).type] || 'Cell'));
      const where = e.kind === 'added' ? `new cell ${e.b.index + 1}` : e.kind === 'removed' ? `old cell ${e.a.index + 1}` : e.kind === 'moved' ? `was cell ${e.a.index + 1}, now cell ${e.b.index + 1}` : e.a.index === e.b.index ? `cell ${e.a.index + 1}` : `cell ${e.a.index + 1} to ${e.b.index + 1}`;
      head.append(mk('span', 'muted', where));
      box.append(head);
      const src = sourceLines(e);
      if (src.length) box.append(draw(src));
      if (state.outputs) {
        const pictures = sideBySide(e);
        if (pictures) box.append(pictures);
        const out = outputLinesOf(e);
        if (out.length) { box.append(mk('div', 'dout-label', 'Output')); box.append(draw(out)); }
      }
      return box;
    };

    const groupBox = run => {
      const det = mk('details', 'dgroup');
      det.append(mk('summary', null, `${run.length} unchanged cell${run.length === 1 ? '' : 's'}`));
      let built = false;
      det.addEventListener('toggle', () => {
        if (!det.open || built) return;
        built = true;
        for (const e of run) {
          const c = mk('div', 'dsame');
          c.append(mk('div', 'muted dsame-head', `${TYPE_LABEL[e.b.type] || 'Cell'}, cell ${e.b.index + 1}`));
          c.append(mk('pre', 'dsame-text', e.b.text.length > 20000 ? e.b.text.slice(0, 20000) + '\n...' : e.b.text));
          det.append(c);
        }
      });
      return det;
    };

    const paint = () => {
      body.replaceChildren();
      let run = [];
      const flush = () => { if (run.length) { body.append(groupBox(run)); run = []; } };
      for (const e of entries) {
        if (isChange(e)) { flush(); body.append(changeBox(e)); } else run.push(e);
      }
      flush();
      changes = [...body.querySelectorAll('[data-change]')];
      at = -1;
      document.getElementById('d-pos').textContent = '';
      app.querySelector('.diffview').classList.toggle('is-split', state.layout === 'split');
      document.getElementById('d-split').setAttribute('aria-pressed', String(state.layout === 'split'));
      document.getElementById('d-unified').setAttribute('aria-pressed', String(state.layout === 'unified'));
      document.getElementById('d-outputs').setAttribute('aria-pressed', String(state.outputs));
      const parts = [];
      if (sum.modified) parts.push(`${sum.modified} modified`);
      if (sum.moved) parts.push(`${sum.moved} moved`);
      if (sum.added) parts.push(`${sum.added} added`);
      if (sum.removed) parts.push(`${sum.removed} removed`);
      let text = parts.length ? parts.join(', ') + ` (${sum.same} unchanged)` : `No differences in cell source (${sum.same} cells)`;
      if (!state.outputs && sum.outputsChanged) text += `. Outputs differ in ${sum.outputsChanged} cell${sum.outputsChanged === 1 ? '' : 's'}; use Show output changes to see them`;
      document.getElementById('d-summary').textContent = text;
      if (!entries.length) body.append(mk('p', 'empty', 'Both notebooks are empty.'));
    };

    const go = step => {
      if (!changes.length) return;
      at = (at + step + changes.length) % changes.length;
      const target = changes[at];
      target.scrollIntoView({ block: 'start' });
      target.focus({ preventScroll: true });
      document.getElementById('d-pos').textContent = `Change ${at + 1} of ${changes.length}`;
    };

    const setLayout = l => { state.layout = l; store.set('nbv.diffLayout', l); paint(); };
    document.getElementById('d-split').addEventListener('click', () => setLayout('split'));
    document.getElementById('d-unified').addEventListener('click', () => setLayout('unified'));
    document.getElementById('d-outputs').addEventListener('click', () => { state.outputs = !state.outputs; paint(); });
    document.getElementById('d-expand').addEventListener('click', () => body.querySelectorAll('details.dgroup').forEach(x => { x.open = true; }));
    document.getElementById('d-prev').addEventListener('click', () => go(-1));
    document.getElementById('d-next').addEventListener('click', () => go(1));
    document.getElementById('d-export-html').addEventListener('click', () => {
      const clone = body.cloneNode(true);
      for (const x of clone.querySelectorAll('.imgdiff-modes, .imgdiff-slider, .imgdiff-canvas')) x.remove();
      for (const x of clone.querySelectorAll('.imgdiff[hidden]')) x.hidden = false;
      const base = String(d.title || 'diff').replace(/\.ipynb$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_') || 'diff';
      const html = window.nbvExport.toDiffHtml({
        title: d.title,
        labelA: d.labelA,
        labelB: d.labelB,
        summary: document.getElementById('d-summary').textContent,
        split: state.layout === 'split',
        diffHtml: clone.innerHTML,
        css: pageCss(),
        origin: location.origin,
      });
      saveFile(base + '-diff.html', html, 'text/html');
    });
    const dCopy = document.getElementById('d-copy-link');
    if (dCopy && d.shareUrl) {
      dCopy.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(d.shareUrl); dCopy.textContent = 'Copied'; }
        catch { window.prompt('Copy this link', d.shareUrl); }
        setTimeout(() => { dCopy.textContent = 'Copy link'; }, 2000);
      });
    }
    paint();
  }

  /* ---------- router ---------- */

  let targetCell = 0; // cell number from a ?cell=N link, 1-based

  // The old view is about to be replaced. If focus was in it (or nowhere), park it on the main region so keyboard and
  // screen reader users continue from the new content instead of from the top of the page.
  let firstView = true;
  function keepFocus() {
    const a = document.activeElement;
    // Not on a fresh page load, where focus should stay untouched so the page does not jump on arrival.
    if (!firstView && (!a || a === document.body || app.contains(a))) app.focus({ preventScroll: true });
    firstView = false;
  }

  async function route() {
    const id = ++routeId;
    const cellAt = /\?cell=(\d{1,6})$/.exec(location.hash);
    targetCell = cellAt ? Number(cellAt[1]) : 0;
    const raw = location.hash.replace(/^#/, '').replace(/\?cell=\d+$/, '');
    const parts = raw.split('/').filter(Boolean).map(safeDecode);
    // A guide page arrives with its document already in <main> (the Function marks it .doc): there is no hash to
    // route, and the home view must not replace the server-rendered text. Only the top bar is live on those pages.
    if (!parts.length && app.classList.contains('doc')) {
      document.body.classList.remove('is-home');
      return;
    }
    document.body.classList.toggle('is-home', parts.length === 0);
    window.scrollTo(0, 0);
    clearFindHighlights();
    kbCell = -1;

    if (!window.marked || !window.DOMPurify) {
      renderError(new ViewError("Couldn’t load the rendering libraries", 'A script failed to load. Reload the page, or check for content blockers.'));
      return;
    }

    try {
      if (!parts.length) return renderHome();

      if ((parts[0] === 'url' || parts[0] === 'urls') && parts[1]) {
        return await viewNotebook({ url: nbviewerUrl(parts[0], parts.slice(1).join('/')) }, id);
      }

      if (parts[0] === 'gist' && parts[1]) return await viewGist(parts[1], parts.slice(2), id);

      if (parts[0] === 'compare') {
        if (!parts[1]) return viewComparePick();
        if (parts[1] === 'links' && parts[2] && parts[3]) return await viewCompareLinks(parts[2], parts[3], id);
        if (parts[1] === 'github' && parts[2] && parts[3] && parts[4] === 'pull' && /^[1-9]\d{0,9}$/.test(parts[5] || '')) {
          return await viewComparePull(parts[2], parts[3], parts[5], parts.slice(6).join('/'), id);
        }
        if (parts[1] === 'github' && parts[2] && parts[3] && parts[4] === 'changes' && parts[5]) {
          const [from, ...to] = parts[5].split('...');
          return await viewCompareChanges(parts[2], parts[3], from, to.join('...'), parts.slice(6).join('/'), id);
        }
        if (parts[1] === 'github' && parts[2] && parts[3] && parts[4]) {
          const cut = parts[4].indexOf('...');
          return await viewCompareGh(parts[2], parts[3], cut < 0 ? '' : parts[4].slice(0, cut), cut < 0 ? '' : parts[4].slice(cut + 3), parts.slice(5).join('/'), id);
        }
      }

      if (parts[0] === 'github' && parts[1]) {
        const [, owner, repo, kind, ref, ...rest] = parts;
        const path = rest.join('/');
        if (!repo) return await viewUser(owner, id);
        if (!kind || !ref) {
          showLoading('Finding the default branch');
          const info = await gh(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
          if (!info || typeof info.default_branch !== 'string' || !info.default_branch) {
            throw new ViewError("Couldn’t find the default branch", 'GitHub gave an unexpected answer for this repo. Try again later.');
          }
          if (!stale(id)) location.replace(hashFor(owner, repo, 'tree', info.default_branch, ''));
          return;
        }
        if (kind === 'tree') return await viewTree(owner, repo, ref, path, id);
        if (kind === 'notebooks') return await viewNotebooks(owner, repo, ref, id);
        if (kind === 'blob') {
          // A link to some other file (README.md, a script) shows its folder instead of a JSON error.
          if (!isNbName(path)) { location.replace(hashFor(owner, repo, 'tree', ref, path.split('/').slice(0, -1).join('/'))); return; }
          return await viewNotebook({ owner, repo, ref, path }, id);
        }
      }

      throw new ViewError('Unknown address', 'Paste a repo or notebook link into the box at the top.');
    } catch (e) {
      if (!stale(id)) renderError(e);
    }
  }

  function go(input) {
    const h = parseInput(input);
    if (!h) return false;
    if (h === location.hash) route();
    else location.hash = h;
    return true;
  }

  // Keyboard shortcuts across the home page, listings, notebooks and Compare.
  const shortcutsBtn = document.getElementById('shortcuts-btn');
  if (shortcutsBtn) {
    shortcutsBtn.addEventListener('click', () => {
      const dlg = document.getElementById('shortcuts-dialog');
      if (dlg && !dlg.open) dlg.showModal();
    });
  }
  let kbCell = -1;
  document.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;

    const shortcutsDlg = document.getElementById('shortcuts-dialog');
    if (e.key === '?') {
      if (!shortcutsDlg) return;
      if (shortcutsDlg.open) { e.preventDefault(); shortcutsDlg.close(); return; }
      if (document.querySelector('dialog[open]')) return;
      e.preventDefault();
      shortcutsDlg.showModal();
      return;
    }
    if (document.querySelector('dialog[open]')) return;

    if (e.key === '/') {
      if (document.body.classList.contains('is-home')) {
        const input = document.getElementById('hero-input');
        if (input) { e.preventDefault(); input.focus(); }
      } else if (!document.getElementById('find-btn')) {
        const filter = document.getElementById('list-filter');
        if (filter) { e.preventDefault(); filter.focus(); }
      }
      return;
    }
    if (e.shiftKey) return;

    if (e.key === 'j' || e.key === 'k') {
      const step = e.key === 'j' ? 1 : -1;
      const diffBtn = document.getElementById(step > 0 ? 'd-next' : 'd-prev');
      if (diffBtn) { e.preventDefault(); diffBtn.click(); return; }
      const host = document.getElementById('cells');
      if (!host) return;
      const list = [...host.querySelectorAll(':scope > .cell')];
      if (!list.length) return;
      e.preventDefault();
      const active = document.activeElement && document.activeElement.closest('.cell');
      const cur = active ? list.indexOf(active) : kbCell;
      const next = cur < 0 ? (step > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, cur + step));
      kbCell = next;
      focusCell(list[next]);
      return;
    }

    if (e.key === 'c') {
      const b = document.getElementById('toggle-code');
      if (b) { e.preventDefault(); b.click(); }
    } else if (e.key === 'o') {
      const b = document.getElementById('toggle-outputs') || document.getElementById('d-outputs');
      if (b) { e.preventDefault(); b.click(); }
    } else if (e.key === 'l') {
      const b = document.getElementById('toggle-lines');
      if (b) { e.preventDefault(); b.click(); }
    } else if (e.key === 'w') {
      const b = document.getElementById('toggle-wrap');
      if (b) { e.preventDefault(); b.click(); }
    } else if (e.key === 't') {
      const toc = document.getElementById('toc-menu');
      if (toc && !toc.hidden) {
        e.preventDefault();
        toc.open = !toc.open;
        if (toc.open) {
          const first = toc.querySelector('.toc-item');
          if (first) first.focus();
        }
      }
    }
  });

  /* ---------- global wiring ---------- */

  document.getElementById('jump').addEventListener('submit', e => {
    e.preventDefault();
    const input = document.getElementById('jump-input');
    if (go(input.value)) input.value = '';
    input.blur();
  });

  // Clicking a link to the current route (e.g. Home from a local file) should still re-render.
  document.addEventListener('click', e => {
    const a = e.target.closest('a[href^="#/"]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const href = a.getAttribute('href');
    if (href === location.hash || (href === '#/' && location.hash === '')) {
      e.preventDefault();
      route();
    }
  });

  // Drag and drop a local notebook onto the home page.
  document.addEventListener('dragover', e => {
    if (!document.body.classList.contains('is-home')) return;
    e.preventDefault();
    const d = document.getElementById('drop');
    if (d) d.classList.add('over');
  });
  document.addEventListener('dragleave', e => {
    if (e.relatedTarget) return;
    const d = document.getElementById('drop');
    if (d) d.classList.remove('over');
  });
  document.addEventListener('drop', e => {
    if (!document.body.classList.contains('is-home')) return;
    e.preventDefault();
    openLocal(e.dataTransfer.files[0]);
  });

  // Settings: private repos. Two ways in: Sign in with GitHub, or a hand-made token.
  const dlg = document.getElementById('settings');
  const tokInput = document.getElementById('token-input');
  const settingsBtn = document.getElementById('settings-btn');
  const oauthBlock = document.getElementById('oauth-block');
  const oauthBtn = document.getElementById('oauth-btn');
  const clearBtn = dlg.querySelector('button[value="clear"]');

  const tokError = document.getElementById('token-error');
  const saveBtn = dlg.querySelector('button[value="save"]');

  // The top-bar button names which credential is saved, so private-repo access is visible without opening it.
  // The account name is stored with the token, so naming it costs one request per sign-in, not one per load.
  const shortLogin = login => (login.length > 14 ? login.slice(0, 13) + '…' : login);

  let endTimer = 0;

  function syncSettingsBtn() {
    const hasToken = Boolean(store.get('nbv.token'));
    const ended = signInEnded();
    const stale = ended || (hasToken && Boolean(store.get('nbv.stale')));
    clearTimeout(endTimer);
    const left = Number(store.get('nbv.exp')) - Date.now();
    if (left > 0) endTimer = setTimeout(syncSettingsBtn, Math.min(left + 500, 2 ** 31 - 1));
    const signedIn = hasToken && !stale && Boolean(store.get('nbv.oauth'));
    const login = signedIn ? String(store.get('nbv.login') || '') : '';
    settingsBtn.textContent = stale ? 'Sign in again'
      : login ? '@' + shortLogin(login)
      : signedIn ? 'Signed in' : hasToken ? 'Token saved' : 'Private repos';
    settingsBtn.title = ended ? 'Your GitHub sign-in has ended. Sign in again to open private repos.'
      : stale ? 'GitHub no longer accepts the saved token. Sign in again or paste a new one.'
      : login ? `Signed in as ${login}`
      : signedIn ? 'Signed in with GitHub'
      : hasToken ? 'A GitHub token is saved in this browser'
      : 'Sign in or add a token for private repos';
  }

  // The account behind the saved token, cached beside it: one request per token, not one per view.
  // The repository list uses it to choose the public or the authenticated endpoint.
  async function whoami() {
    if (!store.get('nbv.token') || signInEnded()) return '';
    const cached = store.get('nbv.login');
    if (cached) return String(cached);
    try {
      const user = await gh('/user');
      if (!user || !user.login) return '';
      store.set('nbv.login', user.login);
      return String(user.login);
    } catch { return ''; /* a revoked or expired token leaves the public listing alone */ }
  }

  // A saved token can be revoked or expire between visits, and the button used to keep saying Token saved for a
  // credential GitHub refuses. One request per load decides: a 401 means the token is dead, and anything else (an
  // outage, the rate limit) leaves the label alone.
  async function checkSavedToken() {
    const token = store.get('nbv.token');
    if (!token || signInEnded()) return;
    let res;
    try {
      res = await fetch('https://api.github.com/user', {
        headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` },
      });
    } catch { return; /* offline: what the button says is still the best guess */ }
    if (store.get('nbv.token') !== token) return; // replaced meanwhile, and this answer is about the old one
    if (res.status === 401) {
      store.set('nbv.stale', true);
      syncSettingsBtn();
      if (dlg.open) showStaleToken(true);
      return;
    }
    if (!res.ok) return;
    let user = null;
    try { user = await res.json(); } catch { return; }
    if (!user || !user.login) return;
    store.set('nbv.login', String(user.login));
    store.del('nbv.stale');
    syncSettingsBtn();
  }

  function openSettings() {
    // Only a pasted token is shown for editing. One from signing in is replaced by signing in again.
    tokInput.value = store.get('nbv.oauth') ? '' : store.get('nbv.token') || '';
    tokError.hidden = true;
    hideSignInError();
    showStaleToken(signInEnded() || (Boolean(store.get('nbv.token')) && Boolean(store.get('nbv.stale'))));
    syncRepoChoice(false);
    // Clearing is one action, so its label says which one it means here.
    clearBtn.textContent = store.get('nbv.oauth') ? 'Sign out' : 'Remove token';
    dlg.showModal();
    tokInput.focus();
    checkOauth();
  }

  // Sign in with GitHub: the whole block appears only when the deployment has an OAuth app configured
  // (functions/auth). Without one the dialog is the token box, exactly as it was.
  let oauthChecked = false;
  const oauthRepos = document.getElementById('oauth-repos');
  const oauthInstall = document.getElementById('oauth-install');

  // Signed in through the App, the dialog offers the list of repositories instead of another sign-in.
  function syncRepoChoice(noneYet) {
    if (!oauthRepos || !oauthBtn) return;
    const on = appSignedIn();
    oauthRepos.hidden = !on;
    oauthBtn.hidden = on;
    document.getElementById('oauth-none').hidden = !noneYet;
    if (on) oauthInstall.href = installUrl();
  }
  if (oauthInstall) oauthInstall.addEventListener('click', refreshOnReturn);

  // A first sign-in can read nothing private until repositories are picked, and nothing on GitHub's side says so.
  async function askForRepos() {
    if (!appSignedIn()) return;
    try {
      const res = await fetch(`${API}/user/installations?per_page=1`, {
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${tokenOf()}` },
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok || (await res.json()).total_count !== 0) return;
    } catch { return; /* the dialog still has the button */ }
    if (dlg.open || !appSignedIn()) return;
    openSettings();
    syncRepoChoice(true);
    oauthInstall.focus();
  }

  // The older sign-in handed out tokens that can also write. Once this deployment has the read-only one, such a token
  // is revoked and the reader is asked to sign in again. One that could not be revoked, and still works, is kept so the
  // next visit can try again: forgetting it here would leave it alive with nobody able to end it.
  async function retireClassicToken() {
    const t = String(store.get('nbv.token') || '');
    if (!store.get('nbv.oauth') || !t.startsWith('gho_')) return;
    try {
      const status = await (await fetch('/auth/status', { headers: { accept: 'application/json' } })).json();
      if (!status || status.kind !== 'app') return;
      const res = await revokeToken();
      if (!(res && res.ok) && !store.get('nbv.stale')) return;
    } catch { return; }
    if (store.get('nbv.token') !== t) return; // signed in again meanwhile
    store.del('nbv.token');
    forgetSignIn();
    store.set('nbv.oauth', true);
    store.set('nbv.exp', 1);
    store.set('nbv.upgraded', true);
    syncSettingsBtn();
    if (dlg.open) showStaleToken(true);
  }

  // Everything kept beside a token about where it came from.
  function forgetSignIn() {
    for (const k of ['oauth', 'stale', 'login', 'exp', 'install', 'upgraded', 'fresh']) store.del('nbv.' + k);
  }

  async function checkOauth() {
    if (oauthChecked || !oauthBtn || !oauthBlock) return;
    oauthChecked = true;
    try {
      const res = await fetch('/auth/status', { headers: { accept: 'application/json' } });
      const data = await res.json();
      if (!data || !data.enabled) return;
      document.getElementById(data.kind === 'app' ? 'oauth-hint-app' : 'oauth-hint-classic').hidden = false;
      oauthBlock.hidden = false;
      // The block leads the dialog, so hand it the focus the token box was about to get.
      if (dlg.open && document.activeElement === tokInput) (oauthBtn.hidden ? oauthInstall : oauthBtn).focus();
    } catch { /* no Functions on this host: the token box still works */ }
  }

  // The sign-in tab hands the token back here, so it never travels in a URL.
  window.addEventListener('message', e => {
    if (e.origin !== location.origin || !e.data) return;
    if (e.data.type === 'nbv-signin-error') { showSignInError(String(e.data.error || '')); return; }
    if (e.data.type !== 'nbv-token') return;
    const t = String(e.data.token || '');
    if (!TOKEN_OK.test(t)) return;
    forgetSignIn(); // a fresh token is checked like any other, and can belong to a different account
    store.set('nbv.token', t);
    store.set('nbv.oauth', true);
    if (Number(e.data.expiresIn) > 0) store.set('nbv.exp', Date.now() + Number(e.data.expiresIn) * 1000);
    if (e.data.install) store.set('nbv.install', String(e.data.install));
    tokInput.value = '';
    syncSettingsBtn();
    hideSignInError();
    checkSavedToken();
    resetSignInLabel(); // the sign-in tab may stay open after handing the token over
    if (dlg.open) dlg.close('cancel'); // the close handler must not overwrite what just arrived
    route();
    askForRepos();
  });

  // Sign in with GitHub opens a tab of its own. A second click must not restart it: every /auth/login mints a
  // new state and replaces the one the open tab is about to come back with, which is what makes sign-in look
  // like it needs several tries. So an open tab is brought forward instead, and the button says what is
  // happening until that tab closes.
  const OAUTH_LABEL = 'Sign in with GitHub';
  const oauthErr = document.getElementById('oauth-error');
  let oauthWin = null;

  function hideSignInError() {
    if (!oauthErr) return;
    oauthErr.hidden = true;
    oauthErr.textContent = '';
  }

  const staleNote = document.getElementById('token-stale');

  // A token GitHub refused is reported where it is managed, so it is clear which credential needs replacing.
  function showStaleToken(on) {
    if (!staleNote) return;
    staleNote.hidden = !on;
    staleNote.textContent = store.get('nbv.upgraded') ? 'Signing in to nbview is now read-only. Sign in again and pick the repositories it may read.'
      : signInEnded() ? 'Your GitHub sign-in has ended. Sign in again to open private repos.'
      : 'GitHub no longer accepts the saved token. Sign in again, or paste a new token below.';
  }

  // A sign-in GitHub refused says why in the dialog that started it, so the reason is not left in a popup that
  // closes. The popup keeps its own retry link for the same reason.
  function showSignInError(message) {
    if (!oauthErr) return;
    if (!dlg.open) openSettings();
    oauthErr.textContent = message || 'Sign-in failed.';
    oauthErr.hidden = false;
  }
  let oauthWatch = 0;

  function resetSignInLabel() {
    clearInterval(oauthWatch);
    oauthWatch = 0;
    oauthWin = null;
    if (!oauthBtn) return;
    oauthBtn.textContent = OAUTH_LABEL;
    oauthBtn.title = 'Sign in with GitHub for private repositories';
  }

  function watchSignIn(w) {
    clearInterval(oauthWatch);
    oauthBtn.textContent = 'Waiting for GitHub';
    oauthBtn.title = 'Finish signing in in the GitHub tab that just opened';
    oauthWatch = setInterval(() => {
      let closed = true;
      try { closed = w.closed; } catch { /* a window from another context counts as closed */ }
      if (closed) resetSignInLabel();
    }, 500);
  }

  if (oauthBtn) {
    oauthBtn.addEventListener('click', () => {
      hideSignInError();
      if (oauthWin && !oauthWin.closed) {
        try { oauthWin.focus(); } catch { /* the tab is gone, so open a fresh one below */ }
        return;
      }
      const w = window.open('/auth/login', 'nbview-github-signin', 'width=520,height=680');
      if (!w) {
        oauthBtn.textContent = 'Allow pop-ups, then sign in';
        oauthBtn.title = 'The browser blocked the sign-in tab. Allow pop-ups for this site, then try again.';
        return;
      }
      oauthWin = w;
      watchSignIn(w);
    });
  }

  // Best effort: ask GitHub to revoke a sign-in token before this browser forgets it.
  function revokeToken() {
    const t = store.get('nbv.token');
    if (!t) return Promise.resolve(null);
    return fetch('/auth/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ access_token: t }),
    }).catch(() => null /* forget it locally either way */);
  }

  settingsBtn.addEventListener('click', openSettings);
  syncSettingsBtn();
  checkSavedToken().then(retireClassicToken);
  if (store.get('nbv.fresh')) { store.del('nbv.fresh'); askForRepos(); }
  // A timer does not run while a laptop sleeps, so the label is checked again whenever the page is looked at.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncSettingsBtn(); });
  saveBtn.addEventListener('click', e => {
    const t = tokInput.value.trim();
    if (!t || TOKEN_OK.test(t)) { tokError.hidden = true; return; }
    e.preventDefault(); // keep the dialog open and say why
    tokError.hidden = false;
    tokInput.focus();
  });
  tokInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); saveBtn.click(); }
  });
  dlg.addEventListener('close', () => {
    const v = dlg.returnValue;
    if (v === 'save') {
      const t = tokInput.value.trim();
      if (!t && store.get('nbv.oauth')) return; // the box starts empty when signed in, so this is not a sign-out
      if (t) store.set('nbv.token', t); else store.del('nbv.token');
    } else if (v === 'clear') {
      if (store.get('nbv.oauth')) revokeToken();
      store.del('nbv.token');
    } else {
      return;
    }
    forgetSignIn(); // a pasted token carries no account name and no end time
    syncSettingsBtn();
    if (app.querySelector('.error-box')) route();
  });
  // Compare dialog: choose the version to compare the open notebook with.
  const cmpDlg = document.getElementById('compare-dialog');
  const cmpBase = document.getElementById('compare-base');
  const cmpBranches = document.getElementById('compare-branches');
  const cmpOther = document.getElementById('compare-other');
  const cmpList = document.getElementById('compare-commits');
  const cmpErr = document.getElementById('compare-error');
  const cmpMore = document.getElementById('compare-load');
  const cmpFilter = document.getElementById('compare-filter');
  const cmpCount = document.getElementById('compare-count');
  const cmpRename = document.getElementById('compare-rename');
  const cmpDefault = document.getElementById('compare-default');
  const CMP_PAGE = 50; // commits per request; Load more fetches the next page
  const CMP_AUTO = 3; // pages a filter may pull in by itself before it asks for a click
  let cmpCtx = null;
  let cmpPage = 0;
  let cmpMoreLeft = false;
  let cmpBusy = false;
  let cmpAutoPages = 0;
  let cmpDefaultRef = '';

  function openCompare(c) {
    cmpCtx = c;
    const gist = !!c.gist;
    document.getElementById('compare-file').textContent = gist ? fileNameOf(c.url) : c.path;
    document.getElementById('compare-head').textContent = gist ? `gist ${c.gist.slice(0, 7)}` : shortRef(c.ref);
    document.getElementById('compare-base-label').textContent = gist ? 'An earlier revision of this gist (commit id)' : 'Another version (branch, tag or commit)';
    cmpBase.placeholder = gist ? 'a revision id, or pick one below' : 'main, v1.0 or a commit';
    cmpBusy = false;
    cmpMore.textContent = gist ? 'Load more revisions' : 'Load more commits';
    cmpMore.hidden = true;
    cmpMore.disabled = false;
    cmpBase.value = '';
    cmpBranches.replaceChildren();
    cmpBranches.hidden = true;
    cmpOther.value = '';
    cmpFilter.value = '';
    cmpCount.hidden = true;
    cmpRename.hidden = true;
    cmpAutoPages = 0;
    cmpDefaultRef = '';
    cmpDefault.hidden = true;
    cmpList.textContent = 'Loading...';
    cmpErr.replaceChildren();
    cmpErr.hidden = true;
    cmpDlg.showModal();
    cmpBase.focus();
    loadCommits();
    // Someone arriving from a pull request has the head branch open and wants it against the branch it targets.
    if (!gist) {
      gh(`/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}`)
        .then((repo) => {
          if (cmpCtx !== c || !cmpDlg.open) return;
          const branch = repo && typeof repo.default_branch === 'string' ? repo.default_branch : '';
          if (!branch || branch.toLowerCase() === String(c.ref).toLowerCase()) return; // already there
          cmpDefaultRef = branch;
          cmpDefault.textContent = `Compare with ${branch}`;
          cmpDefault.hidden = false;
        })
        .catch(() => { /* no shortcut without the answer; typing a branch still works */ });
      gh(`/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}/branches?per_page=100`)
        .then((list) => {
          if (cmpCtx !== c || !cmpDlg.open || !Array.isArray(list)) return;
          const names = list.map(b => b && b.name).filter(n => typeof n === 'string' && n && n !== c.ref);
          if (!names.length) return;
          cmpBranches.replaceChildren(...names.map(name => {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'btn branch-pill';
            b.textContent = name;
            b.setAttribute('aria-pressed', String(cmpBase.value.trim() === name));
            b.addEventListener('click', () => {
              cmpBase.value = name;
              for (const x of cmpBranches.querySelectorAll('.branch-pill')) x.setAttribute('aria-pressed', String(x === b));
              for (const x of cmpList.querySelectorAll('.commit-item')) x.setAttribute('aria-pressed', 'false');
              cmpBase.focus();
            });
            return b;
          }));
          cmpBranches.hidden = false;
        })
        .catch(() => { /* branches are optional; typing a branch still works */ });
    }
  }

  // The history is paged rather than capped, so every earlier version of the file is reachable, fifty at a time.
  async function loadCommits(more = false) {
    if (!cmpCtx || cmpBusy || (more && !cmpMoreLeft)) return;
    cmpBusy = true;
    const ctx = cmpCtx; // a dialog closed and reopened mid-request must not fill the new list
    const page = more ? cmpPage + 1 : 1;
    if (more) { cmpMore.disabled = true; cmpMore.textContent = 'Loading...'; }
    try {
      let items;
      if (cmpCtx.gist) {
        const revs = await gh(`/gists/${encodeURIComponent(cmpCtx.gist)}/commits?per_page=${CMP_PAGE}&page=${page}`);
        if (!Array.isArray(revs)) throw new ViewError('Unexpected answer from GitHub', 'The revision list was not in the expected format.');
        items = revs.map(r => ({ sha: r && r.version, commit: { message: r && r.change_status ? `+${r.change_status.additions || 0} -${r.change_status.deletions || 0}` : '', author: { date: r && r.committed_at } } }));
      } else {
        const { owner, repo, ref, path } = cmpCtx;
        items = await gh(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?path=${encodeURIComponent(path)}&sha=${encodeURIComponent(ref)}&per_page=${CMP_PAGE}&page=${page}`);
        if (!Array.isArray(items)) throw new ViewError('Unexpected answer from GitHub', 'The commit list was not in the expected format.');
      }
      if (ctx !== cmpCtx) return;
      if (page === 1) cmpList.replaceChildren();
      cmpPage = page;
      cmpMoreLeft = items.length >= CMP_PAGE;
      for (const it of items) {
        if (!it || typeof it.sha !== 'string' || !/^[0-9a-f]{40}$/i.test(it.sha)) continue;
        const c = it.commit || {};
        const when = c.author && typeof c.author.date === 'string' ? c.author.date.slice(0, 10) : '';
        const author = c.author ? String(c.author.login || c.author.name || '') : '';
        const msg = String(c.message || '').split('\n')[0];
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'commit-item';
        b.setAttribute('aria-pressed', String(cmpBase.value.trim().toLowerCase() === it.sha.toLowerCase()));
        b.title = [msg, author, when].filter(Boolean).join('\n');
        b.dataset.search = `${it.sha} ${msg} ${author} ${when}`.toLowerCase();
        b.textContent = `${it.sha.slice(0, 7)}  ${clip(msg, 70)}  ${when}`;
        b.addEventListener('click', () => {
          cmpBase.value = it.sha;
          for (const other of cmpList.querySelectorAll('.commit-item')) other.setAttribute('aria-pressed', String(other === b));
          for (const other of cmpBranches.querySelectorAll('.branch-pill')) other.setAttribute('aria-pressed', 'false');
          cmpBase.focus();
        });
        const row = document.createElement('div');
        row.className = 'commit-row';
        row.dataset.search = b.dataset.search;
        row.append(b);
        // What this commit changed: the same file at the parent and at this commit, which is the question a
        // history row is usually asked. A merge is diffed against its first parent, and a first commit has
        // nothing before it, so it gets no action.
        const parent = Array.isArray(it.parents) && it.parents[0] && typeof it.parents[0].sha === 'string' ? it.parents[0].sha : '';
        if (parent && !cmpCtx.gist) {
          const d = document.createElement('button');
          d.type = 'button';
          d.className = 'commit-diff';
          d.textContent = 'Changes';
          d.title = `What ${it.sha.slice(0, 7)} changed against ${parent.slice(0, 7)}`;
          d.setAttribute('aria-label', `Compare ${it.sha.slice(0, 7)} with the version before it`);
          d.addEventListener('click', () => {
            cmpDlg.close();
            location.hash = compareHash(ctx.owner, ctx.repo, parent, it.sha, ctx.path);
          });
          row.append(d);
        }
        cmpList.append(row);
      }
      if (!cmpList.children.length) {
        cmpMoreLeft = false;
        cmpList.textContent = cmpCtx.gist ? 'This gist has no earlier revisions.' : 'This file has no earlier commits.';
      }
      cmpMore.hidden = !cmpMoreLeft;
      // A history that ends inside the first page is either a young file or a moved one, and the list cannot
      // tell the two apart: commits from before a rename are filed under the old path.
      cmpRename.hidden = !(!cmpCtx.gist && !cmpMoreLeft && cmpList.children.length > 0);
      applyFilter();
    } catch (err) {
      if (page === 1) cmpList.replaceChildren();
      showCommitError(err);
      cmpCount.hidden = true;
      cmpMoreLeft = false;
      cmpMore.hidden = true;
    } finally {
      cmpBusy = false;
      cmpMore.disabled = false;
      cmpMore.textContent = cmpCtx && cmpCtx.gist ? 'Load more revisions' : 'Load more commits';
    }
  }

  cmpMore.addEventListener('click', () => loadCommits(true));
  cmpFilter.addEventListener('input', () => { cmpAutoPages = 0; applyFilter(); });
  cmpDefault.addEventListener('click', () => {
    if (!cmpCtx || cmpCtx.gist || !cmpDefaultRef) return;
    const { owner, repo, ref, path } = cmpCtx;
    cmpDlg.close();
    location.hash = compareHash(owner, repo, cmpDefaultRef, ref, path);
  });

  // Where to read the same history when GitHub will not serve it to us.
  function historyUrl() {
    if (cmpCtx.gist) return `https://gist.github.com/${encodeURIComponent(cmpCtx.gist)}/revisions`;
    const path = String(cmpCtx.path || '').split('/').map(encodeURIComponent).join('/');
    return `https://github.com/${encodeURIComponent(cmpCtx.owner)}/${encodeURIComponent(cmpCtx.repo)}/commits/${encodeURIComponent(cmpCtx.ref)}/${path}`;
  }

  function showCommitError(err) {
    const limited = Boolean(err && err.opts && err.opts.rateLimited);
    const reset = err && err.opts && err.opts.reset;
    const mins = reset ? Math.max(1, Math.ceil((reset - Date.now()) / 60000)) : 0;
    cmpErr.replaceChildren();
    cmpErr.append(document.createTextNode(limited
      ? `GitHub’s limit for signed-out requests is used up${mins ? ` and resets in about ${mins} min` : ''}. Add a GitHub token in Settings to raise it, or `
      : (err.detail || err.message || 'Could not load the commit history. A branch, tag or commit can still be typed above.')));
    if (limited) {
      const a = document.createElement('a');
      a.href = historyUrl();
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = cmpCtx && cmpCtx.gist ? 'open this gist’s revisions on GitHub' : 'open this file’s history on GitHub';
      cmpErr.append(a, document.createTextNode('.'));
    }
    cmpErr.hidden = false;
  }

  // Filtering only sees what is loaded, so the count says when older commits are still behind Load more.
  function applyFilter() {
    const terms = cmpFilter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const items = [...cmpList.querySelectorAll('.commit-row')];
    let shown = 0;
    for (const row of items) {
      const hit = terms.every(t => (row.dataset.search || '').includes(t));
      row.hidden = !hit;
      if (hit) shown++;
    }
    if (!items.length || !terms.length) { cmpCount.hidden = true; return; }
    // A filter that finds nothing in what is loaded keeps looking, up to a small cap, instead of asking the reader
    // to press Load more on a long history. The count always says how much was searched.
    if (!shown && cmpMoreLeft && cmpAutoPages < CMP_AUTO) {
      cmpAutoPages++;
      // Deferred: this runs inside the request that is still holding cmpBusy.
      setTimeout(() => loadCommits(true), 0);
      return;
    }
    const older = cmpMoreLeft ? ' Older commits are not loaded yet, so try Load more.' : '';
    const looked = cmpPage > 1 ? ` Looked through ${cmpPage} pages.` : '';
    cmpCount.textContent = shown
      ? `${shown} of ${items.length} loaded commits match.${older}${looked}`
      : `No loaded commit matches.${older}${looked}`;
    cmpCount.hidden = false;
  }

  document.getElementById('compare-form').addEventListener('submit', e => {
    e.preventDefault();
    const base = cmpBase.value.trim();
    const other = cmpOther.value.trim();
    const fail = (msg, field) => { cmpErr.textContent = msg; cmpErr.hidden = false; field.focus(); };
    if (base && other) return fail('Fill in only one of the two fields.', cmpOther);
    const current = cmpCtx.gist ? cmpCtx.url : rawUrl(cmpCtx.owner, cmpCtx.repo, cmpCtx.ref, cmpCtx.path);
    if (other) {
      try {
        const url = notebookUrl(other);
        cmpDlg.close();
        location.hash = compareLinksHash(url, current);
      } catch (err) { fail(err.detail || err.message, cmpOther); }
      return;
    }
    if (cmpCtx.gist) {
      if (!/^[0-9a-f]{7,40}$/i.test(base)) return fail('Enter a revision id (7 to 40 hex characters), pick one below, or another notebook.', cmpBase);
      cmpDlg.close();
      location.hash = compareLinksHash(`gist:${cmpCtx.gist}@${base}`, current);
      return;
    }
    if (!base || /\s|\.\./.test(base)) return fail('Enter a branch, tag or commit with no spaces, or another notebook.', cmpBase);
    cmpDlg.close();
    location.hash = compareHash(cmpCtx.owner, cmpCtx.repo, base, cmpCtx.ref, cmpCtx.path);
  });
  document.getElementById('compare-cancel').addEventListener('click', () => cmpDlg.close());

  const embedDlg = document.getElementById('embed-dialog');
  if (embedDlg) {
    const box = document.getElementById('embed-code');
    const syncEmbed = () => { box.value = embedSnippet(); };
    for (const id of ['embed-cells', 'embed-hide-code', 'embed-hide-outputs', 'embed-theme']) {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener('input', syncEmbed);
        el.addEventListener('change', syncEmbed);
      }
    }
    document.getElementById('embed-copy').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(box.value); } catch { box.select(); }
    });
  }

  // Lazy branch/tag switcher: fetches branches and tags only when the reader opens the ref menu.
  document.addEventListener('toggle', e => {
    const m = e.target;
    if (m && m.classList && m.classList.contains('ref-menu') && m.open) loadRefMenu(m);
  }, true);

  // The toolbar menus (Contents, Export) close on an outside click or Escape.
  document.addEventListener('click', e => {
    for (const m of document.querySelectorAll('.menu[open]')) if (!m.contains(e.target)) m.open = false;
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    for (const m of document.querySelectorAll('.menu[open]')) { m.open = false; const s = m.querySelector('summary'); if (s) s.focus(); }
  });

  // Theme toggle: follows the system until the user picks one, then remembers it.
  const themeBtn = document.getElementById('theme-btn');
  const systemDark = matchMedia('(prefers-color-scheme: dark)');
  const currentTheme = () =>
    document.documentElement.dataset.theme || (systemDark.matches ? 'dark' : 'light');

  function syncThemeBtn() {
    const t = currentTheme();
    const label = t === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    themeBtn.dataset.current = t;
    themeBtn.setAttribute('aria-label', label);
    themeBtn.title = label;
  }

  themeBtn.addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    store.set('nbv.theme', next);
    syncThemeBtn();
  });
  systemDark.addEventListener('change', syncThemeBtn);
  syncThemeBtn();
  window.addEventListener('hashchange', route);
  route();
})();