// Starts a static server for the repo, launches Chromium, and stubs GitHub so tests never touch the network.
const http = require('http');
const fs = require('fs');
const path = require('path');
const pw = require('playwright');
const engine = pw[process.env.BROWSER || 'chromium'];

const ROOT = path.join(__dirname, '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.txt': 'text/plain', '.xml': 'application/xml' };

const nb = (cells, meta = {}) => ({ nbformat: 4, nbformat_minor: 5, metadata: { kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' }, ...meta }, cells });
const md = s => ({ cell_type: 'markdown', metadata: {}, source: [s] });
const code = (s, outputs = [], n = 1) => ({ cell_type: 'code', execution_count: n, metadata: {}, source: [s], outputs });

// The host of a URL, parsed (never a substring match).
const hostOf = u => { try { return new URL(u).hostname; } catch { return ''; } };

let server, browser, base;
const refused = []; // everything the Trusted Types policy turned away in this run, whichever test it happened in

// The headers Cloudflare Pages will send, read from the repo's own _headers file, so tests run under the real
// Content-Security-Policy and a violation shows up as a failing test instead of a surprise in production.
function readHeaders() {
  const rules = [];
  let current = null;
  for (const raw of fs.readFileSync(path.join(ROOT, '_headers'), 'utf8').split('\n')) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    if (!/^\s/.test(raw)) { current = { pattern: raw.trim(), headers: {}, drop: [] }; rules.push(current); continue; }
    if (current && raw.trim().startsWith('!')) { current.drop.push(raw.trim().slice(1).trim()); continue; }
    const i = raw.indexOf(':');
    if (current && i > 0) current.headers[raw.slice(0, i).trim()] = raw.slice(i + 1).trim();
  }
  return rules;
}
const matches = (pattern, p) => (pattern.endsWith('*') ? p.startsWith(pattern.slice(0, -1)) : p === pattern);

async function start() {
  const rules = readHeaders();
  server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split('?')[0]);
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(ROOT, p);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
    const headers = { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' };
    // As Cloudflare applies them: in order, "!" removes a header an earlier rule set, and a header set twice is sent as both.
    for (const rule of rules) {
      if (!matches(rule.pattern, req.url.split('?')[0])) continue;
      for (const k of rule.drop) delete headers[k];
      for (const [k, v] of Object.entries(rule.headers)) headers[k] = headers[k] && k !== 'Content-Type' ? `${headers[k]}, ${v}` : v;
    }
    // Safari does not match 'self' inside the sandboxed chart frame, so the policy also names the site; here the site is the test server.
    for (const k of Object.keys(headers)) headers[k] = headers[k].replace('https://nbview.org', base);
    // Production is https, where `connect-src https:` already allows the worker to fetch the site's own files. These tests
    // serve over http, so name the test origin too, or the worker's fetch of its precache list fails and anything the page
    // asks for after the worker takes over (the notebook's fonts among them) is answered with Response.error().
    if (headers['Content-Security-Policy']) headers['Content-Security-Policy'] = headers['Content-Security-Policy'].replace('connect-src https:', `connect-src https: ${base}`);
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  browser = await engine.launch(process.env.CHROMIUM_PATH && !process.env.BROWSER ? { executablePath: process.env.CHROMIUM_PATH } : {});
  return base;
}

async function stop() {
  if (browser) await browser.close();
  if (server) server.close();
}

// The site's font stacks end in system faces, which a bare Linux box does not have, so text there lays out with no glyph
// metrics at all: every line box collapses and scroll, wrap and position tests measure
// zero. The repo's own faces stand in for the system stacks, so a test measures the same layout on every machine instead
// of depending on the fonts a host happens to have installed.
const TEST_FONTS = `
@font-face { font-family: 'nbv-test-sans'; font-style: normal; font-weight: 400 700; src: url('/assets/fonts/inter-latin.woff2') format('woff2'); }
@font-face { font-family: 'nbv-test-serif'; font-style: normal; font-weight: 400 700; src: url('/assets/fonts/source-serif-4-latin.woff2') format('woff2'); }
@font-face { font-family: 'nbv-test-serif'; font-style: italic; font-weight: 400; src: url('/assets/fonts/source-serif-4-italic-latin.woff2') format('woff2'); }
@font-face { font-family: 'nbv-test-mono'; font-style: normal; font-weight: 400 600; src: url('/assets/fonts/jetbrains-mono-latin.woff2') format('woff2'); }
:root {
  --serif: "Source Serif 4", 'nbv-test-serif', serif;
  --mono: "JetBrains Mono", 'nbv-test-mono', monospace;
  --nb-sans: 'nbv-test-sans', sans-serif;
  --nb-mono: 'nbv-test-mono', monospace;
}`;
// Runs in the page, so the CSS comes in as an argument: the function is serialized, not called in this process.
const useBundledFonts = (css) => {
  // Only the page itself: the sandboxed chart frame allows data: fonts alone, and it is not site layout.
  if (window !== window.top) return;
  const style = document.createElement('style');
  style.textContent = css;
  // An init script runs before the parser has made <html>, so wait for it rather than throwing the fonts away.
  const add = () => (document.head || document.documentElement).append(style);
  if (document.documentElement) add();
  else document.addEventListener('DOMContentLoaded', add, { once: true });
};

// opts: { hash, raw, api, other, viewport, init, settle, timeout, waitFor, scheme, serviceWorkers }
// serviceWorkers: 'block' is for tests that must see every request. In WebKit a page the worker controls sends its
// requests past the route below, so stubs go unanswered and a request to another host goes unnoticed: there the worker
// is blocked unless a test asks for it.
// raw/api/other: a value (JSON body) or a function(url) returning { status, body, type, abort } or null.
async function open(opts = {}) {
  const ctx = await browser.newContext({ viewport: opts.viewport || { width: 1100, height: 800 }, colorScheme: opts.scheme || 'light', acceptDownloads: true, serviceWorkers: opts.serviceWorkers || (process.env.BROWSER === 'webkit' ? 'block' : 'allow') });
  await ctx.addInitScript(useBundledFonts, TEST_FONTS);
  if (opts.init) await ctx.addInitScript(opts.init);
  const requests = [];
  await ctx.route('**/*', route => {
    const u = route.request().url();
    if (u.startsWith(base)) return route.continue();
    const host = hostOf(u);
    if (host === 'fonts.googleapis.com' || host === 'fonts.gstatic.com') return route.fulfill({ body: '', contentType: 'text/css' });
    // A request with an Authorization header needs a CORS preflight. Let it through with the headers the real API allows.
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, OPTIONS',
          'access-control-allow-headers': 'authorization, accept',
        },
      });
    }
    requests.push(u);
    const pick = (src) => {
      if (typeof src !== 'function') {
        return src === undefined ? null : { body: typeof src === 'string' || Buffer.isBuffer(src) ? src : JSON.stringify(src) };
      }
      const v = src(u, route.request());
      if (v === undefined || v === null) return null;
      return { ...v, body: v.body === undefined ? '' : typeof v.body === 'string' || Buffer.isBuffer(v.body) ? v.body : JSON.stringify(v.body) };
    };
    let h = null;
    if (host === 'raw.githubusercontent.com') h = pick(opts.raw);
    else if (host === 'api.github.com') h = pick(opts.api);
    if (!h && opts.other) h = pick(opts.other);
    if (!h || h.abort) return route.abort();
    const headers = { 'access-control-allow-origin': '*', ...(h.headers || {}) };
    // Custom response headers (the rate limit ones) are unreadable to page JS unless the response exposes them, as GitHub does.
    if (h.headers) headers['access-control-expose-headers'] = Object.keys(h.headers).join(', ');
    // Playwright cannot answer 304 in WebKit; dropping that request fails its own test instead of ending the run.
    if (h.status === 304 && process.env.BROWSER === 'webkit') return route.abort();
    return route.fulfill({ status: h.status || 200, body: h.status === 304 ? undefined : (h.body === undefined ? '' : h.body), contentType: h.type || 'application/json', headers });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message)));
  page.on('console', m => { if (/Trusted ?(?:Type|HTML|Script)/i.test(m.text())) refused.push(m.text().slice(0, 200)); });
  await page.goto(base + '/' + (opts.hash || ''), { waitUntil: 'load' });
  await page.waitForSelector(opts.waitFor || '.cell, .error-box, #big-open, .home, .listing, .diffview, .compare-slots, .compare-links', { timeout: opts.timeout || 20000 }).catch(() => {});
  if (opts.settle) await page.waitForTimeout(opts.settle);
  return { page, ctx, requests, errors, base };
}

// The words a reader sees, with the notebook's own words left out: source, output, rendered markdown and diff lines
// belong to the file being read, and a quote there is the author's or the syntax of code. KaTeX is skipped for the same
// reason the vendor bundle is: its math spacing characters are not our copy. Hidden panels, closed dialogs and
// collapsed details have no boxes, so only what is on screen is read.
const visibleCopy = page => page.evaluate(() => {
  const SKIP = 'script, style, pre, code, textarea, template, .katex, .katex-display, .prose, .dtext';
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const parts = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || el.closest(SKIP) || (el.closest('.html-out') && !el.closest('.out-actions')) || !el.getClientRects().length) continue;
    parts.push(node.nodeValue);
  }
  return parts.join('\n');
});

const state = page => page.evaluate(() => ({
  cells: document.querySelectorAll('.cell').length,
  err: (document.querySelector('.error-box h1') || {}).textContent || null,
  errText: (document.querySelector('.error-box p') || {}).textContent || null,
  hscroll: document.documentElement.scrollWidth > window.innerWidth + 1,
  title: document.title,
}));

module.exports = { refused, start, stop, open, state, visibleCopy, nb, md, code, hostOf, get base() { return base; } };
